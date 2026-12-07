/**
 * BACKGROUND SERVICE WORKER
 *
 * This is the "brain" of the extension. It runs in the background and handles:
 * 1. Opening the side panel when the user clicks the extension icon
 * 2. Archiving Session transcripts to the learning service and driving the
 *    panel's server-side AI (ticket 6.6): the rolling-summary ticks, the
 *    overview read and the end-of-Session digest (contract-r4 §6/§7), plus
 *    the stateless explain-selection call
 * 3. Note storage
 * 4. Sending results back to the side panel
 *
 * Think of it like a backend server — it does the heavy lifting
 * so the UI (side panel) can stay fast and responsive.
 */

// Import safe defaults and validation helpers. The AI credential lives on
// the learning service (the Worker/API configure their own AI Provider);
// the plugin presents only its linked account credential.
// report-render.js is the one pure module shared by all three contexts: the
// worker reads its REPORT_STORAGE_KEY_PREFIX to persist the artifact.
importScripts("api-client.js", "site-capabilities.js", "transcript-shapes.js", "settings.js", "speech-transcription.js", "session-pipeline.js", "session-timeline.js", "session-persistence.js", "source-platforms.js", "session-segmenter.js", "panel-ai.js", "report-render.js", "auth-gate.js", "collect.js", "learning-start.js", "notes.js", "session-archive.js", "transcript-pipeline.js", "bilibili-captions.js", "youtube-captions.js", "contracts/platform-video-id.js");

const DEBUG = false;
// Startup marker: opening the service worker console must show this line
// immediately. If it is absent after a reload, the DevTools window is
// attached to a stale worker and every later "no logs" reading is bogus.
console.log(
  "[Learning Digest] background started, version:",
  chrome.runtime.getManifest().version,
);
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

// Keep storage limited to trusted extension contexts.
chrome.storage.local
  .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
  .catch((error) =>
    console.warn("[Learning Digest] Could not restrict storage access:", error),
  );

async function getSettings() {
  const stored = await chrome.storage.local.get(YTD_SETTINGS.STORAGE_KEY);
  const normalized = YTD_SETTINGS.normalize(stored[YTD_SETTINGS.STORAGE_KEY]);
  // Persist the (possibly migrated) blob once so the version stamp lands in
  // storage and every later read stays on the fast path.
  if (stored[YTD_SETTINGS.STORAGE_KEY]?.settingsVersion !== normalized.settingsVersion) {
    await chrome.storage.local
      .set({ [YTD_SETTINGS.STORAGE_KEY]: normalized })
      .catch((error) =>
        console.error(
          "[Learning Digest] settings migration persist failed:",
          error?.message || error,
        ),
      );
  }
  return normalized;
}

// ============================================================
// AUTHORIZATION GATE (P6, decision 3 of #49)
// ============================================================
//
// A valid linked credential is the precondition of every feature. The
// credential is presented to GET /v1/me (the API's credential probe); only
// a 401 counts as "authorization died" — a network failure reports
// "unreachable" so a dev server blip never logs the learner out.

// Snapshot of the last auth verdict, so the icon-click path can skip
// capture without an await (the click's capture gesture cannot survive
// one; see the ordering notes in handleActionClicked).
let authCache = { authorized: null, checkedAtMs: 0 };
const AUTH_CACHE_TTL_MS = 60_000;

// Tabs this worker opened for linking: the only tab URLs the gate ever
// reads, and only for the one-time link code in the success address.
// The set mirrors into chrome.storage.session: the learner spends minutes
// on the Web confirmation page (email code round-trip), the MV3 worker is
// idle-collected inside that window, and an in-memory set dies with it —
// the success redirect would then be ignored and the learner stranded on
// the 「关联码已生成」 page (1.1 acceptance finding, 2026-11-19). Session
// storage survives worker restarts and clears with the browser: exactly
// the lifetime a pending-tab registration wants.
const PENDING_LINK_TABS_KEY = "ytd_pending_link_tabs";
const pendingLinkTabs = new Set();
let pendingLinkTabsRestored = null;

function persistPendingLinkTabs() {
  // Best-effort mirror: a failed write only costs the restart resilience —
  // the in-memory set keeps this worker lifetime correct either way.
  return chrome.storage.session
    .set({ [PENDING_LINK_TABS_KEY]: [...pendingLinkTabs] })
    .catch(() => {});
}

function restorePendingLinkTabs() {
  if (!pendingLinkTabsRestored) {
    pendingLinkTabsRestored = chrome.storage.session
      .get(PENDING_LINK_TABS_KEY)
      .then((stored) => {
        const ids = stored?.[PENDING_LINK_TABS_KEY];
        if (Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === "number") pendingLinkTabs.add(id);
          }
        }
      })
      .catch(() => {})
      .then(() => undefined);
  }
  return pendingLinkTabsRestored;
}

restorePendingLinkTabs();

function readStoredAuthCredential() {
  return chrome.storage.local
    .get(YTD_AUTH_GATE.CREDENTIAL_STORAGE_KEY)
    .then(
      (stored) =>
        YTD_AUTH_GATE.parseStoredCredential(
          stored[YTD_AUTH_GATE.CREDENTIAL_STORAGE_KEY],
        ),
      () => null,
    );
}

function recordAuthBreadcrumb(key, payload) {
  chrome.storage.local
    .set({ [key]: { at: Date.now(), ...payload } })
    .catch(() => {});
}

/**
 * Full probe: stored credential + configured API base -> GET /v1/me.
 * Every verdict lands in the storage breadcrumbs (the extension's main
 * debug channel) and refreshes the click-path cache.
 */
async function checkAuthNow() {
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  let verdict;
  try {
    verdict = await YTD_AUTH_GATE.checkAuthorization({
      fetchImpl: fetch,
      apiBaseUrl: settings.apiBaseUrl,
      credential,
    });
  } catch (error) {
    verdict = { authorized: false, reason: "unreachable" };
    console.error("[Learning Digest] auth probe crashed:", error?.message || error);
  }
  authCache = { authorized: verdict.authorized, checkedAtMs: Date.now() };
  recordAuthBreadcrumb("ytd_last_auth_check", {
    authorized: verdict.authorized,
    reason: verdict.reason || null,
    hasCredential: !!credential,
  });
  return verdict;
}

/**
 * The icon-click fast path: true unless the last probe said unauthorized.
 * Unknown (cold worker) fails open here — handleStartLearning runs the
 * authoritative await-based check before any capture starts.
 */
function isAuthorizedCached() {
  if (authCache.authorized === null) return true;
  if (authCache.authorized !== true) return false;
  // A stale "authorized" is still fine: the hard gate re-checks.
  return true;
}

/**
 * The authoritative gate probe + P7 verdict split shared by the deliberate
 * panel actions (collect, note save): a definitive 401 verdict (group
 * revoked elsewhere) also stops a running capture; unreachable/unconfigured
 * verdicts only point at the guide. Returns the verdict so each caller
 * keeps its own refusal copy.
 */
async function gateForPanelAction() {
  const auth = await checkAuthNow();
  if (!auth.authorized) {
    if (auth.reason === "unauthorized") {
      void handleCredentialsInvalidated(auth.reason);
    } else {
      void notifyPanel({
        action: "authState",
        authorized: false,
        reason: auth.reason || "unauthorized",
      });
    }
  }
  return auth;
}

/**
 * Open the Web confirmation page (apps/web link.html) in a tab this worker
 * owns and remember it: the link flow reads that tab's final URL for the
 * one-time code. chrome.tabs URL visibility needs the "tabs" permission —
 * host_permissions stay untouched (ticket #26 stays open).
 */
async function handleOpenAuthPage() {
  const settings = await getSettings();
  const pageUrl = YTD_AUTH_GATE.buildLinkPageUrl(settings.webAppBaseUrl);
  if (!pageUrl) {
    return { success: false, error: "授权页地址无效，请在设置中检查 Web 应用地址。" };
  }
  recordAuthBreadcrumb("ytd_last_auth_link_opened", { url: pageUrl });
  const tab = await chrome.tabs.create({ url: pageUrl });
  if (typeof tab?.id === "number") {
    pendingLinkTabs.add(tab.id);
    await persistPendingLinkTabs();
  }
  return { success: true, tabId: tab?.id ?? null };
}

/** Open a collected Resource in the Web library without exposing credentials. */
async function handleOpenResourceDetail(message) {
  const settings = await getSettings();
  const pageUrl = YTD_AUTH_GATE.buildResourceDetailUrl(
    settings.webAppBaseUrl,
    message && message.resourceId,
  );
  if (!pageUrl) {
    return { success: false, error: "资料详情地址无效，请检查 Web 地址和资料标识。" };
  }
  const tab = await chrome.tabs.create({ url: pageUrl });
  return { success: true, tabId: tab?.id ?? null };
}

/**
 * Deliver one message to the panel with brief retries: the panel may still
 * be loading when the link flow finishes. The first attempt goes out
 * immediately; the waits sit BETWEEN attempts, so a no-op setTimeout (test
 * sandbox) cannot park this promise forever.
 */
async function notifyPanel(payload) {
  for (const delayMs of [0, 900, 2400]) {
    try {
      await chrome.runtime.sendMessage(payload);
      return true;
    } catch (_error) {
      // Panel not ready (or closed); wait, then retry.
    }
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return false;
}

/**
 * The extension read `?link=<code>` from its own tab: exchange the code for
 * a live extension credential and store it. The issued credential joins the
 * confirming Web session's credential group server-side (P7 linked logout).
 */
async function handleLinkCodeCaptured(tabId, code) {
  pendingLinkTabs.delete(tabId);
  await persistPendingLinkTabs();
  chrome.tabs.remove(tabId).catch(() => {});
  const settings = await getSettings();
  const result = await YTD_AUTH_GATE.exchangeLinkCode({
    fetchImpl: fetch,
    apiBaseUrl: settings.apiBaseUrl,
    code,
  });
  if (!result.ok || !result.credential) {
    recordAuthBreadcrumb("ytd_last_auth_link", {
      outcome: "exchangeFailed",
      detail: result.message || "unknown",
    });
    console.error("[Learning Digest] link exchange failed:", result.message);
    await notifyPanel({
      action: "authState",
      authorized: false,
      reason: "linkFailed",
      message: result.message,
    });
    return { success: false, error: result.message };
  }
  await chrome.storage.local.set({
    [YTD_AUTH_GATE.CREDENTIAL_STORAGE_KEY]: result.credential,
  });
  authCache = { authorized: true, checkedAtMs: Date.now() };
  recordAuthBreadcrumb("ytd_last_auth_link", {
    outcome: "linked",
    email: result.credential.email,
  });
  console.log(
    `[Learning Digest] 插件已关联学习库账号: ${result.credential.email || "(unknown email)"}`,
  );
  await notifyPanel({ action: "authAuthorized", email: result.credential.email });
  return { success: true };
}

/**
 * P7 linked logout, capture side: the credential group was revoked (a
 * logout on any device), so the capture stream and the local Session
 * advancement stop now. The Session ends WITHOUT the end-of-session AI
 * pass — the learner is logged out; the panel's 开始总结 retry can still
 * produce the digest after a re-login. Snapshots and storage breadcrumbs
 * are kept, only the live pipeline stops.
 *
 * Boundary with the P6 gate semantics: the gate decides whether a capture
 * may START (and an in-progress Session's resume is deliberately not
 * gated); this path is only for a credential the server has definitively
 * rejected (401) or an explicit logout — never for
 * unreachable/unconfigured probes, whose verdicts must not log the
 * learner out.
 *
 * @returns {Promise<string|null>} the stopped Session's id, null when no
 *   capture was running
 */
async function stopActiveCaptureForCredentials(reason) {
  const context = await ensureCaptureResumed();
  if (!context) return null;
  await endActiveSession(context, { reason, report: false });
  return context.state.sessionId;
}

/**
 * P7 linked logout, push path: the server rejected the credential with a
 * 401 — its whole group was revoked by a logout on the Web (or another
 * device). Stops a running capture and pushes the panel back to the
 * guide. Live 401 sources today: the gate probe (handleCheckAuth) and
 * P8's collect/resolve calls; P10's progress writes will route here too.
 */
async function handleCredentialsInvalidated(reason = "unauthorized") {
  const stoppedSessionId = await stopActiveCaptureForCredentials("credentialsInvalidated");
  if (stoppedSessionId) {
    console.log(
      `[Learning Digest] 凭据已被联动撤销，采集已停止: ${stoppedSessionId}`,
    );
  }
  await notifyPanel({ action: "authState", authorized: false, reason });
  return { success: true, stoppedSessionId };
}

/**
 * P7 linked logout, explicit action: the panel's 退出登录 entry. Revokes
 * the whole credential group server-side (the Web session dies with it —
 * contract §1: 401 = expired OR linked-revoked), clears the stored
 * extension credential, stops a running capture, and lets the panel
 * return to the guide. Best effort: a network failure must not trap the
 * learner in the panel, so the local cleanup happens regardless.
 */
async function handleLogout() {
  const stoppedSessionId = await stopActiveCaptureForCredentials("logout");
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  if (credential) {
    const url = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, "/v1/auth/logout");
    if (url) {
      try {
        await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${credential.token}`,
          },
          body: "{}",
        });
      } catch (_error) {
        // Server unreachable: the local logout still happens; the group
        // stays live until a connected surface logs out.
      }
    }
  }
  await chrome.storage.local.remove(YTD_AUTH_GATE.CREDENTIAL_STORAGE_KEY);
  authCache = { authorized: false, checkedAtMs: Date.now() };
  recordAuthBreadcrumb("ytd_last_auth_logout", {
    outcome: "loggedOut",
    hadCredential: !!credential,
    stoppedSessionId,
  });
  return { success: true };
}

/**
 * The panel's gate check (the checkAuth message): probe, and on a
 * DEFINITIVE 401 verdict (the group was revoked elsewhere) drive the
 * invalidated path above. "unreachable"/"unconfigured" verdicts never
 * stop a capture — only the server itself can.
 */
async function handleCheckAuth() {
  const verdict = await checkAuthNow();
  if (!verdict.authorized && verdict.reason === "unauthorized") {
    await handleCredentialsInvalidated(verdict.reason);
  }
  return verdict;
}

// The link completion watcher: only tabs this worker opened for linking are
// inspected, and only the success address's ?link= parameter is extracted.
// The success address is applied via history.replaceState (LinkApp), which
// still fires onUpdated — but the event may be what WAKES a fresh worker,
// so the session-restore must complete before the ownership check.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void restorePendingLinkTabs().then(() => {
    if (!pendingLinkTabs.has(tabId)) return;
    const url = changeInfo.url || tab?.url;
    if (!url) return;
    const code = YTD_AUTH_GATE.extractLinkCode(url);
    if (!code) return; // confirmation page still loading, or an unrelated nav
    void handleLinkCodeCaptured(tabId, code).catch((error) =>
      console.error("[Learning Digest] link handling failed:", error?.message || error),
    );
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (pendingLinkTabs.delete(tabId)) {
    void persistPendingLinkTabs();
  }
});

// ============================================================
// SITE CAPABILITIES (ticket 6.3, issue #88)
// ============================================================
//
// The extension's view of the server-side site capability registry (6.1's
// GET /v1/site-capabilities, any logged-in user, full table). The capability
// store caches the fetched rows with a TTL (site-capabilities.js DEFAULT_
// TTL_MS, 10 minutes) and serves the BUILT-IN DEFAULT TABLE whenever the
// API is unreachable, times out or fails — a capability outage must never
// change what the learner can do, only a server-expressed row may. The
// gating data source is 能力表 ∪ 适配器自身声明: the final captions
// capability is the server switch AND the Source Platform adapter's own
// captionsReader declaration (the registry seam), and the start gating
// reads the merged rows.
//
// Refresh points: the panel startup path (getCourseTabs — fire-and-forget,
// the list never waits on it) and the pre-start path (handleStartLearning —
// awaited, force=true, so the gating verdict at the moment of start is as
// fresh as one GET). A 401 is a definitive dead credential: the P7
// linked-logout path re-gates the panel, exactly like the collect/resolve
// mid-action 401s.

const capabilityStore = YTD_SITE_CAPABILITIES.createCapabilityStore({
  // fetch/timers are passed explicitly (never defaulted): the worker's own
  // globals here, and in the Node tests the sandbox's injectable seams.
  fetchImpl: (url, init) => fetch(url, init),
  setTimeoutImpl: (fn, delay) => setTimeout(fn, delay),
  clearTimeoutImpl: (id) => clearTimeout(id),
  declaresCaptionsReader: YTD_SOURCE_PLATFORMS.captionsReaderFor,
  onUnauthorized: () => {
    void handleCredentialsInvalidated("unauthorized");
  },
});

/**
 * Refreshes the capability cache when it is stale (or always, when forced).
 * Requires a linked credential — without one the store simply keeps serving
 * the defaults, and the panel is auth-gated anyway. Returns the refresh
 * verdict ("ok" | "unauthorized" | "error") so the start path can route P7.
 */
async function refreshSiteCapabilities({ force = false } = {}) {
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  if (!credential) return { kind: "error", unconfigured: true };
  return capabilityStore.ensureFresh({
    apiBaseUrl: settings.apiBaseUrl,
    token: credential.token,
    force,
  });
}

/** The current capability view, for the gating decisions below. */
function siteCapabilityFor(platformId) {
  return capabilityStore.capabilityFor(platformId);
}

/** The effective captions capability: 服务端开关 AND reader 可用. */
function siteCaptionsEnabled(platformId) {
  return capabilityStore.captionsEnabledFor(platformId);
}

// ============================================================
// COLLECT CURRENT PAGE (P8, issue #58)
// ============================================================
//
// The side panel's 收藏当前页 entry turns the learner's active tab into a
// favorite: POST /v1/resources with the tab URL, the page title and the
// platform video identity extracted client-side by the shared
// contracts/platform-video-id.js module. The read-only sibling POST
// /v1/sources/resolve answers "is this source already in the library"
// without writing (contract §3.4).

/**
 * The page bridge's real document titles per tab, collected session-less:
 * the bridge reports document.title on every xiaoe page it is injected
 * into, whether or not a Session is running. The collect path prefers
 * this over chrome.tabs' tab title; entries die with their tab.
 *
 * bug b（验收 1.3）：每个条目同时记下上报时的页面 URL。bridge 标题只在
 * URL 仍匹配当前标签页时才胜出 —— 同一标签页内切换分集/硬导航后、bridge
 * 尚未重新上报前发起的收藏，若沿用旧标题会把别的分集标题记进资料。
 */
const bridgePageTitles = new Map();

function recordBridgePageTitle(sender, message) {
  const tabId = sender && sender.tab ? sender.tab.id : null;
  const title = message && typeof message.title === "string" ? message.title.trim() : "";
  if (typeof tabId !== "number" || title === "") return;
  const pageUrl = sender.tab && typeof sender.tab.url === "string" ? sender.tab.url : null;
  bridgePageTitles.set(tabId, { url: pageUrl, title });
}

/**
 * The bridge's real document title for one tab, or null when it has not
 * reported one (an empty title counts as none). Shared preference rule: the
 * bridge title wins over chrome.tabs' own, on the collect path and the
 * course-tab list alike. The win is conditional on the reported URL still
 * identifying the same lesson: a stale entry from before an in-page episode
 * switch or a navigation yields to chrome.tabs' own (fresh) title.
 */
function bridgeTitleForTab(tab) {
  const entry = bridgePageTitles.get(tab ? tab.id : null);
  if (!entry || typeof entry.title !== "string" || entry.title === "") return null;
  // 任一侧没有 URL 可校验（旧 bridge 消息无 url 字段 / 调用方没给 url）时
  // 保持历史行为：bridge 标题胜出。
  if (entry.url === null || !tab || typeof tab.url !== "string" || tab.url === "") {
    return entry.title;
  }
  const reportedIdentity = YTD_PLATFORM_VIDEO_ID.extractVideoIdentity(entry.url);
  const currentIdentity = YTD_PLATFORM_VIDEO_ID.extractVideoIdentity(tab.url);
  if (reportedIdentity && currentIdentity) {
    const sameLesson =
      reportedIdentity.platformId === currentIdentity.platformId &&
      reportedIdentity.platformVideoId === currentIdentity.platformVideoId &&
      String(reportedIdentity.episodeId ?? "") === String(currentIdentity.episodeId ?? "") &&
      String(reportedIdentity.platformScopeId ?? "") === String(currentIdentity.platformScopeId ?? "");
    return sameLesson ? entry.title : null;
  }
  return entry.url === tab.url ? entry.title : null;
}

/** The collect target: url + best title + identity for the active tab. */
function collectTargetFromTab(tab) {
  if (!tab || typeof tab.url !== "string" || tab.url === "") return null;
  const bridgeTitle = bridgeTitleForTab(tab);
  const title =
    bridgeTitle !== null
      ? bridgeTitle
      : typeof tab.title === "string"
        ? tab.title.trim()
        : "";
  return {
    tabId: typeof tab.id === "number" ? tab.id : null,
    url: tab.url,
    title,
    identity: YTD_PLATFORM_VIDEO_ID.extractVideoIdentity(tab.url),
  };
}

/**
 * The POST /v1/resources favorite core (contract §3.1) — extracted from the
 * P8 collectTabTarget so the ticket 5.6 (#95) learning-start paths reuse the
 * exact same request, breadcrumbs and 401 handoff instead of copying.
 * The caller owns the authoritative auth gate and the collectable-URL
 * checks; a 401 from the API routes through the P6 authorization guide
 * here, and every outcome lands in the ytd_last_collect breadcrumb.
 */
async function postResourceFavorite(target) {
  if (!target || !YTD_COLLECT.isCollectableUrl(target.url)) {
    return { ok: false, message: "当前标签页没有可收藏的网页地址。" };
  }
  const request = YTD_COLLECT.buildCollectRequest(target);
  if (!request) {
    return { ok: false, message: "当前标签页没有可收藏的网页地址。" };
  }
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, YTD_COLLECT.RESOURCES_PATH);
  if (!apiUrl || !credential) {
    recordAuthBreadcrumb("ytd_last_collect", { outcome: "failed", url: target.url, detail: "unconfigured" });
    return {
      ok: false,
      message: "学习服务地址未配置或账号未关联，请在设置中检查后重试。",
    };
  }
  let response;
  try {
    response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
    });
  } catch (_error) {
    recordAuthBreadcrumb("ytd_last_collect", { outcome: "unreachable", url: target.url });
    return { ok: false, message: "无法连接学习服务，请稍后重试。" };
  }
  let data = null;
  try {
    data = await response.json();
  } catch (_error) {
    data = null;
  }
  const result = YTD_COLLECT.parseCollectResponse({ status: response.status, data });
  if (result.ok) {
    recordAuthBreadcrumb("ytd_last_collect", {
      outcome: result.outcome,
      url: target.url,
      resourceId: result.resource.id,
      sourceId: result.source.id,
    });
    return {
      ok: true,
      outcome: result.outcome,
      tabId: typeof target.tabId === "number" ? target.tabId : null,
      resource: result.resource,
      source: result.source,
    };
  }
  recordAuthBreadcrumb("ytd_last_collect", {
    outcome: "failed",
    url: target.url,
    status: response.status,
    detail: result.message,
  });
  if (response.status === 401) {
    // P7 linked logout: the credential died mid-action (group revoked
    // elsewhere) — stop any running capture too, not just the panel view.
    // Awaited so the guide push lands before the action's result does.
    await handleCredentialsInvalidated("unauthorized");
  }
  return { ok: false, message: result.message };
}

/**
 * POST /v1/resources for one tab target (contract §3.1) — the P8
 * 收藏当前页 / 一键收藏 entry over the shared favorite core. Authoritative
 * gate first (a collect click is a deliberate action, same shape as
 * handleStartLearning).
 */
async function collectTabTarget(target) {
  const auth = await gateForPanelAction();
  if (!auth.authorized) {
    return {
      ok: false,
      message: "学习库账号未关联或授权已失效：请先在侧边栏完成账号关联，再收藏当前页。",
    };
  }
  return postResourceFavorite(target);
}

/**
 * Ticket 5.6 (#95): the auto-favorite behind 开始学习. The chosen page's
 * resolve missed (matched:false) — favorite it with the P8 collect core,
 * then re-resolve: decision-1 idempotence guarantees the POST returned the
 * SAME Resource, so the fresh resolve hits the SAME Source and the start
 * proceeds without a duplicate.
 *
 * The failure semantics are the helper's own (r5-7 review fix: the three
 * call sites' duplicated !ok / !matched blocks collapse into this one
 * judgment — call sites convert ok:false to their failure envelope and
 * otherwise proceed on the success path only). The return is the FINAL
 * verdict: ok:true means the favorite landed AND the re-resolve hit a
 * Source; every other outcome is ok:false carrying the user-facing copy —
 * the favorite's own message, the 收藏失败 fallback when nothing more
 * specific exists, or the 已收藏-无学习源 inconsistency copy. The favorite
 * that DID land is kept — the next attempt re-resolves first and finds the
 * favorite already in place. The shape mirrors resolveSourceForTarget so
 * call sites consume both uniformly.
 */
async function favoriteLearningTarget(target) {
  const FAVORITE_FALLBACK = "收藏失败，请稍后重试。";
  const favorited = await postResourceFavorite(target);
  if (!favorited.ok) {
    return {
      ok: false,
      matched: false,
      identityPresent: false,
      resource: null,
      source: null,
      message: favorited.message || FAVORITE_FALLBACK,
    };
  }
  const resolution = await resolveSourceForTarget(target);
  if (!resolution.ok) {
    // The re-resolve itself died (network; a 401 handed off inside the
    // core): the resolve's own message — or the favorite fallback when the
    // resolve answered without one.
    return {
      ok: false,
      matched: false,
      identityPresent: resolution.identityPresent,
      resource: null,
      source: null,
      message: resolution.message || FAVORITE_FALLBACK,
    };
  }
  if (!resolution.matched || !resolution.source?.id) {
    // §3.1 says a successful favorite's re-resolve hits; anything else is a
    // server-side inconsistency — an honest failure beats starting without
    // a Source.
    return {
      ok: false,
      matched: false,
      identityPresent: resolution.identityPresent,
      resource: null,
      source: null,
      message: "该页面已收藏，但学习库尚未建立对应的学习源，请稍后重试。",
    };
  }
  return resolution;
}

/**
 * POST /v1/resources for the learner's active tab (contract §3.1) — the
 * panel's 收藏当前页 entry.
 */
async function handleCollectCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return collectTabTarget(collectTargetFromTab(tab));
}

/**
 * Resolve the active page. For ordinary pages, compare locally with the
 * account's saved sources so opening the panel never sends the current URL.
 */
async function handleResolveCurrentSource() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const target = collectTargetFromTab(tab);
  if (!target || !YTD_COLLECT.isCollectableUrl(target.url)) {
    return resolveSourceForTab({ target });
  }
  const resolution = target.identity
    ? await resolveSourceForTab({ target })
    : await findCollectedPage(target.url);
  const domain = new URL(target.url).hostname;
  return { ...resolution, page: { title: target.title || domain, domain, isCourse: isStartablePageUrl(target.url) } };
}

async function findCollectedPage(url) {
  const miss = { ok: true, matched: false, identityPresent: false, resource: null, source: null };
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, YTD_COLLECT.RESOURCES_PATH);
  if (!credential || !apiUrl) return miss;
  const normalized = YTD_PLATFORM_VIDEO_ID.normalizeUrl(url);
  try {
    const response = await fetch(apiUrl, { headers: { Authorization: `Bearer ${credential.token}` } });
    if (response.status === 401) await handleCredentialsInvalidated("unauthorized");
    if (response.status !== 200) return { ...miss, ok: false };
    const data = await response.json();
    if (!Array.isArray(data?.resources)) return { ...miss, ok: false };
    for (const item of data.resources) {
      const source = item.sources?.find((source) =>
        YTD_PLATFORM_VIDEO_ID.normalizeUrl(source.url) === normalized,
      );
      if (source && item.resource?.id) {
        return { ...miss, matched: true, resource: item.resource, source };
      }
    }
    return miss;
  } catch (_error) {
    return { ...miss, ok: false };
  }
}

/**
 * The POST /v1/sources/resolve pipeline both resolve paths share:
 * settings → stored credential → URL → POST → parse. Returns one of:
 * - { verdict: "miss" }    no stored credential, or an unconfigured URL;
 * - { verdict: "network" } the fetch threw;
 * - { verdict: "result", result, status }  the parsed resolve outcome.
 * Miss shapes, identity-present flags, breadcrumbs and the mid-action 401
 * handoff stay with the callers: the passive panel-open probe misses
 * quietly and locally, while the learning-start path is full-fidelity and
 * breadcrumb-free — collapsing those policies would reorder the pinned
 * breadcrumb and message sequences.
 */
async function postResolveRequest(target) {
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  if (!credential) return { verdict: "miss" };
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, YTD_COLLECT.RESOLVE_PATH);
  if (!apiUrl) return { verdict: "miss" };
  let response;
  try {
    response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(YTD_COLLECT.buildCollectRequest(target)),
    });
  } catch (_error) {
    return { verdict: "network" };
  }
  let data = null;
  try {
    data = await response.json();
  } catch (_error) {
    data = null;
  }
  return {
    verdict: "result",
    result: YTD_COLLECT.parseResolveResponse({ status: response.status, data }),
    status: response.status,
  };
}

/**
 * The resolve probe for one already-queried tab (shared by the panel's
 * pre-collect announcement and the P12 note entry, which needs BOTH the
 * matched source and the tab's media position from one consistent page).
 * Same read-only semantics as handleResolveCurrentSource.
 *
 * A deliberate note save passes requireIdentity:false so a favorited
 * PLAIN WEBPAGE still resolves by its normalized address (contract §3.4
 * matches those server-side) and can take notes.
 */
async function resolveSourceForTab({ target, requireIdentity = true }) {
  const identityPresent = !!(
    target &&
    YTD_COLLECT.isCollectableUrl(target.url) &&
    target.identity
  );
  const miss = { ok: true, matched: false, identityPresent, resource: null, source: null };
  if (requireIdentity && !identityPresent) return miss;
  if (!target || !YTD_COLLECT.isCollectableUrl(target.url)) return miss;
  const posted = await postResolveRequest(target);
  if (posted.verdict === "miss") return miss;
  if (posted.verdict === "network") {
    return { ...miss, ok: false, message: "无法连接学习服务，请稍后重试。" };
  }
  const { result, status } = posted;
  if (!result.ok) {
    recordAuthBreadcrumb("ytd_last_collect_resolve", {
      matched: false,
      url: target.url,
      status,
      detail: result.message,
    });
    if (status === 401) {
      // P7 linked logout: same stop semantics as the collect 401 above.
      await handleCredentialsInvalidated("unauthorized");
    }
    return { ok: false, matched: false, identityPresent, message: result.message };
  }
  recordAuthBreadcrumb("ytd_last_collect_resolve", {
    matched: result.matched,
    url: target.url,
    resourceId: result.resource ? result.resource.id : null,
  });
  return {
    ok: true,
    matched: result.matched,
    identityPresent,
    resource: result.resource,
    source: result.source,
  };
}

async function readSourceHistory(target, resolved = null) {
  resolved ??= await resolveSourceForTarget(target);
  if (!resolved.ok || !resolved.source?.id || !resolved.resource?.id) return resolved;
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const get = async (path) => {
    const outcome = await callPanelAiRoute({ credential,
      url: YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, path), method: "GET" });
    if (outcome.kind === "unauthorized") await handleCredentialsInvalidated("unauthorized");
    return outcome;
  };
  const detail = await get(`/v1/resources/${encodeURIComponent(resolved.resource.id)}`);
  if (detail.kind !== "ok" || !Array.isArray(detail.data?.sessions)) {
    return { ok: false, message: detail.message || "无法读取学习历史，请稍后重试。" };
  }
  const recorded = detail.data.sessions.filter((session) =>
    session.sourceId === resolved.source.id && session.transcript?.recordCount > 0);
  const sessions = recorded.filter((session) => session.status === "finished");
  return { ...resolved, sessions, hasArchive: recorded.length > 0, notes: detail.data.notes ?? [], get };
}

async function handleGetSourceHistory({ tabId, url, sessionId }) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.url !== url) return { ok: false };
  const target = collectTargetFromTab(tab);
  if (!target?.identity) return { ok: true };
  const { get, sessions, hasArchive, notes, resource, source, ...result } = await readSourceHistory(target);
  if (!sessions?.length) return hasArchive ? { ok: false, message: "正在保存上一次学习记录，请稍后重试。" } : result;
  const session = sessionId ? sessions.find((entry) => entry.id === sessionId) : sessions[0];
  if (!session) return { ok: false, message: "找不到该来源的学习会话。" };
  const [transcript, summary, overviewResult, legacyDigest] = await Promise.all([
    get(YTD_SESSION_ARCHIVE.transcriptPath(session.id)),
    readCourseSummary({ resourceId: resource.id, get }),
    get(YTD_PANEL_AI.overviewPath(session.id)),
    get(YTD_PANEL_AI.digestPath(session.id)),
  ]);
  const view = YTD_SESSION_ARCHIVE.parseTranscriptView(transcript.data);
  if (transcript.kind !== "ok" || !view || view.sessionId !== session.id || view.sourceId !== source.id) {
    return { ok: false, message: "无法读取历史逐字稿。" };
  }
  const artifact = summary?.report ? { sessionId: session.id, report: summary.report,
    meta: { title: resource.title, generatedAtMs: Date.parse(summary.report.generatedAt) } } : null;
  const oldDigest = YTD_PANEL_AI.parseDigest(legacyDigest.data);
  const oldOverview = oldDigest && YTD_PANEL_AI.digestToReportArtifact({ digest: oldDigest, sessionId: session.id }).report;
  const rollingTopics = YTD_PANEL_AI.overviewLiveTopics(YTD_PANEL_AI.parseOverview(overviewResult.data));
  return {
    ok: true,
    history: {
      tabId, url, artifact, source, resourceId: resource.id,
      sessions: sessions.map(({ id, startedAt }) => ({ id, startedAt })),
      state: { sessionId: session.id, resourceTitle: resource.title, status: "ended",
        transcriptOrigin: view.origin, transcriptRecords: YTD_SESSION_ARCHIVE.transcriptViewToTranscriptRecords(view) },
      overview: rollingTopics.length ? rollingTopics : oldOverview?.topics ?? [],
      overviewQuotes: rollingTopics.length ? [] : oldOverview?.quotes ?? [],
      notes: notes.map((note) => libraryNoteForPanel(note, session.id, source.id, resource.title)).reverse(),
    },
  };
}

// --- Library notes (P12, #61) ----------------------------------------------

/**
 * Sample the tab's media position at click time through the page-bridge
 * (the same primary-media source the per-second stream reads). Returns
 * null when nothing answers — the note then goes out as a plain note
 * without a timestamp instead of guessing.
 */
async function readTabMediaPosition(tabId) {
  if (typeof tabId !== "number") return null;
  try {
    const answer = await chrome.tabs.sendMessage(tabId, { action: "getMediaPosition" });
    return answer && answer.success ? answer.position : null;
  } catch (_error) {
    // No receiver (non-xiaoe page) or the tab navigated away mid-click.
    return null;
  }
}

/**
 * POST /v1/resources/{id}/notes for the learner's current page (contract
 * §3.6; ticket #61). Shape mirrors handleCollectCurrentPage: authoritative
 * gate first, then the pure module builds the request, and a 401 routes
 * the panel back through the P6 authorization guide.
 *
 * Timestamp rule: when the current page resolves to a library Source, the
 * note is stamped with the tab's current media position (a video page);
 * when the position cannot be read (no bridged media, or a plain webpage),
 * it goes out as a plain note without sourceId/positionMs.
 *
 * Draft policy (YTD_NOTES): the request is stashed locally BEFORE the
 * first send attempt; a network failure keeps it and the panel offers a
 * retry that resends the SAME clientRequestId (重发不换). A send success
 * (201 or 200) clears it; a 400-style rejection clears it too (the request
 * itself is poison; the learner rewrites the note). A 401 keeps it for the
 * re-linked session.
 */
async function handleSaveNoteToLibrary({ sessionId, text } = {}) {
  const trimmedText = typeof text === "string" ? text.trim() : "";
  if (!trimmedText) return { ok: false, message: "先写点笔记内容，再保存。" };

  const course = await resolveCourseNoteSession(sessionId);
  if (!course.ok) return course;
  const { resourceId, sourceId: courseSourceId } = course.view;
  const draft = await YTD_NOTES.readDraft(chrome.storage.local, resourceId);
  const retry = draft?.text === trimmedText ? draft : null;

  let positionMs = retry?.positionMs ?? null;
  if (!retry) {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const target = collectTargetFromTab(tab);
    if (target?.identity) {
      const resolved = await resolveSourceForTab({ target });
      if (resolved.ok && resolved.source?.id === courseSourceId) {
        const position = await readTabMediaPosition(tab.id);
        const current = await chrome.tabs.get(tab.id).catch(() => null);
        if (current?.url === tab.url) positionMs = YTD_NOTES.positionMsFromSeconds(position);
      }
    }
  }
  const sourceId = positionMs === null ? null : retry?.sourceId ?? courseSourceId;
  const clientRequestId = retry?.clientRequestId ?? YTD_NOTES.createClientRequestId();

  const requestBody = YTD_NOTES.buildNoteRequest({
    clientRequestId,
    text: trimmedText,
    sourceId,
    positionMs,
  });
  if (!requestBody) {
    return { ok: false, message: "先写点笔记内容，再保存。" };
  }

  // Draft before the send attempt: the note survives a network drop.
  const draftRecord = YTD_NOTES.buildDraft({
    resourceId,
    sourceId,
    positionMs,
    text: requestBody.text,
    clientRequestId: requestBody.clientRequestId,
    savedAt: Date.now(),
  });
  await YTD_NOTES.writeDraft(chrome.storage.local, draftRecord, resourceId);

  const { settings, credential } = course;
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_NOTES.buildNotesPath(resourceId),
  );
  if (!apiUrl || !credential) {
    recordAuthBreadcrumb("ytd_last_note", { outcome: "failed", detail: "unconfigured" });
    return {
      ok: false,
      draftKept: true,
      message: "学习服务地址未配置或账号未关联：笔记已保留为草稿，配置好后可重试。",
    };
  }

  const result = await postLibraryNote(apiUrl, credential, { ...requestBody, kind: "manual" });
  if (!result) {
    recordAuthBreadcrumb("ytd_last_note", {
      outcome: "unreachable",
      resourceId,
      clientRequestId: requestBody.clientRequestId,
    });
    return {
      ok: false,
      draftKept: true,
      message: "无法连接学习服务：笔记已保留为草稿，稍后点「保存笔记」即可重试。",
    };
  }
  if (result.ok) {
    // 201 created or 200 idempotent resend: the note is in the library.
    await YTD_NOTES.clearDraft(chrome.storage.local, resourceId, clientRequestId);
    recordAuthBreadcrumb("ytd_last_note", {
      outcome: result.outcome,
      resourceId,
      noteId: result.note.id,
      sourceId,
      positionMs,
    });
    await cacheSavedLibraryNote(result.note, credential, {
      videoId: sessionId,
      videoTitle: course.title,
      positionMs,
    });
    return { ok: true, outcome: result.outcome, note: result.note, title: course.title };
  }
  recordAuthBreadcrumb("ytd_last_note", {
    outcome: "failed",
    resourceId,
    status: result.status,
    detail: result.message,
  });
  if (result.unauthorized) {
    // The credential died mid-action: the draft survives for the
    // re-linked session; the panel flips to the guide on its own.
    await handleCredentialsInvalidated("unauthorized");
    return {
      ok: false,
      draftKept: true,
      message: result.message || YTD_NOTES.UNAUTHORIZED_MESSAGE,
    };
  }
  // A 4xx/5xx verdict on the request itself: the draft is poison, drop it
  // so a retry cannot hammer the same rejected request.
  await YTD_NOTES.clearDraft(chrome.storage.local, resourceId, clientRequestId);
  return { ok: false, draftKept: false, message: result.message };
}

async function postLibraryNote(url, credential, body) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    return YTD_NOTES.parseNoteResponse({ status: response.status, data });
  } catch (_error) {
    return null;
  }
}

async function resolveCourseNoteSession(sessionId, connection) {
  const missing = { ok: false, message: "请先打开一门已收藏的课程，再写笔记。" };
  if (typeof sessionId !== "string" || !sessionId) return missing;
  const snapshot = await YTD_SESSION_PERSISTENCE.loadSessionSnapshot(chrome.storage.local, sessionId);
  const serverSessionId = snapshot?.serverSessionId || sessionId;
  const { settings, credential } = connection ?? {
    settings: await getSettings(),
    credential: await readStoredAuthCredential(),
  };
  const url = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_SESSION_ARCHIVE.transcriptPath(serverSessionId),
  );
  if (!url || !credential) return { ok: false, message: "请先关联学习库账号，再保存笔记。" };

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${credential.token}` },
    });
  } catch (_error) {
    return { ok: false, message: "暂时连不上学习库，请稍后重试。" };
  }
  const data = await response.json().catch(() => null);
  const result = YTD_SESSION_ARCHIVE.parseTranscriptResponse({ status: response.status, data });
  if (!result.ok) {
    if (result.kind === "unauthorized") await handleCredentialsInvalidated("unauthorized");
    return { ok: false, message: result.message };
  }
  const { view } = result;
  if (view.sessionId !== serverSessionId || !view.resourceId || !view.sourceId) return missing;
  let title = snapshot?.resourceTitle || snapshot?.title;
  if (!title) {
    // Older snapshots may predate the bridge's title event.
    const detailUrl = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, `/v1/resources/${encodeURIComponent(view.resourceId)}`);
    try {
      const detail = await fetch(detailUrl, { headers: { Authorization: `Bearer ${credential.token}` } });
      if (detail.status === 200) title = (await detail.json()).resource?.title;
    } catch (_error) {
      // The transcript already verified the association, so keep note saving available.
    }
  }
  return { ok: true, view, settings, credential, title };
}

async function handleGetNoteDraft({ sessionId } = {}) {
  const course = await resolveCourseNoteSession(sessionId);
  if (!course.ok) return course;
  const draft = await YTD_NOTES.readDraft(chrome.storage.local, course.view.resourceId);
  return { ok: true, draft, title: course.title };
}

async function handleDiscardNoteDraft({ sessionId } = {}) {
  const course = await resolveCourseNoteSession(sessionId);
  if (!course.ok) return course;
  await YTD_NOTES.clearDraft(chrome.storage.local, course.view.resourceId);
  return { ok: true };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  bridgePageTitles.delete(tabId);
});

// ============================================================
// LEARNING START (P10, issue #59) — 决策 4 的开始侧
// ============================================================
//
// The panel's course tab list and 开始学习 flow, on top of the PoC capture
// machinery: list the open http(s) tabs (video pages first), choose a
// target, resolve it against the library (contract §3.4), and only the
// explicit 开始学习 click opens the local Session and starts recording
// progress to PUT /v1/sources/{id}/progress (contract §3.5). While a
// Session records, the target is LOCKED (decision 4 of #49): browser focus
// and tab switches cannot change it, and the list unlocks only when the
// Session ends. All contract logic lives in learning-start.js (pure, Node-
// tested); this section is the thin browser wiring around it.

const LEARNING_TARGET_KEY = "ytd_learning_target";
// In-memory target state + the active Session's progress writer. Both
// rebuild from storage after a service-worker restart (see
// rebuildProgressTracking), so a restart never drops the recording target
// or the optimistic-concurrency revision.
let learningTargetState = YTD_LEARNING_START.createTargetState();
let learningTargetLoaded = false;
let learningProgressWriter = null;
let learningProgressTicker = null;

async function loadLearningTargetState() {
  if (learningTargetLoaded) return;
  learningTargetLoaded = true;
  const stored = await chrome.storage.local.get(LEARNING_TARGET_KEY);
  learningTargetState =
    YTD_LEARNING_START.parseTarget(stored[LEARNING_TARGET_KEY]) ||
    YTD_LEARNING_START.createTargetState();
}

async function saveLearningTargetState() {
  const snapshot = YTD_LEARNING_START.serializeTarget(learningTargetState);
  if (snapshot) {
    await chrome.storage.local.set({ [LEARNING_TARGET_KEY]: snapshot });
  } else {
    await chrome.storage.local.remove(LEARNING_TARGET_KEY);
  }
}

/** Registered Source Platform playback pages can start captures. */
function isStartablePageUrl(url) {
  return YTD_SOURCE_PLATFORMS.recognizePage(url).kind !== "none";
}

/** Video pages sort first in the list: identity pages + registered platforms. */
function learningVideoPageChecker() {
  return (url) =>
    !!YTD_PLATFORM_VIDEO_ID.extractVideoIdentity(url) || isStartablePageUrl(url);
}

/**
 * Full-fidelity §3.4 resolve for one tab target: the identity when the URL
 * carries one, the plain (normalized) URL otherwise — the contract accepts
 * both, unlike the passive panel-open probe which stays identity-only so
 * ordinary browsing never calls the service. Rides the shared
 * postResolveRequest pipeline; its own miss semantics are failure-shaped
 * (ok:false) because a chosen learning target needs a real verdict.
 */
async function resolveSourceForTarget(target) {
  if (!target || !YTD_COLLECT.isCollectableUrl(target.url)) {
    return { ok: false, matched: false, identityPresent: false, resource: null, source: null };
  }
  if (!YTD_COLLECT.buildCollectRequest(target)) {
    return { ok: false, matched: false, identityPresent: false, resource: null, source: null };
  }
  const posted = await postResolveRequest(target);
  if (posted.verdict === "miss") {
    return { ok: false, matched: false, identityPresent: !!target.identity, resource: null, source: null };
  }
  if (posted.verdict === "network") {
    return {
      ok: false,
      matched: false,
      identityPresent: !!target.identity,
      resource: null,
      source: null,
      message: "无法连接学习服务，请稍后重试。",
    };
  }
  const { result, status } = posted;
  if (!result.ok) {
    if (status === 401) {
      // P7 handoff: same routing as collect/notes mid-action 401s.
      await handleCredentialsInvalidated("unauthorized");
    }
    return {
      ok: false,
      matched: false,
      identityPresent: !!target.identity,
      resource: null,
      source: null,
      message: result.message,
    };
  }
  return {
    ok: true,
    matched: result.matched,
    identityPresent: !!target.identity,
    resource: result.resource,
    source: result.source,
  };
}

async function handleGetCourseTabs() {
  // Ticket 6.3 (#88): the panel-open capability refresh — fire-and-forget:
  // the list never waits on it, and until it lands the store serves the
  // built-in default table (the same table an unreachable API would).
  void refreshSiteCapabilities().catch(() => {});
  await loadLearningTargetState();
  const tabs = await chrome.tabs.query({});
  // The page bridge's real document titles win over chrome.tabs' own, the
  // same preference the collect path applies (bridgeTitleForTab).
  const withTitles = (Array.isArray(tabs) ? tabs : []).map((tab) => ({
    id: tab?.id,
    url: tab?.url,
    title: bridgeTitleForTab(tab) ?? tab?.title,
  }));
  const info = YTD_LEARNING_START.targetInfo(learningTargetState);
  const list = YTD_LEARNING_START.buildCourseTabList({
    tabs: withTitles,
    lockedTabId: info ? info.target.tabId : null,
    isVideoPage: learningVideoPageChecker(),
  });
  const chosen =
    learningTargetState.status === "chosen" ? learningTargetState.target : null;
  return {
    ok: true,
    tabs: list,
    locked: YTD_LEARNING_START.isLocked(learningTargetState),
    target: info ? { ...info.target, sourceId: info.sourceId, sessionId: info.sessionId } : null,
    chosenTabId: chosen ? chosen.tabId : null,
  };
}

/**
 * The panel picked one course tab: store the choice, then resolve it so the
 * panel can show 在你的学习库 + the resume position, or the 先收藏 prompt.
 * Refused outright while a Session records — the locked target cannot be
 * switched (decision 4).
 */
async function handleChooseLearningTarget({ tabId } = {}) {
  await loadLearningTargetState();
  if (YTD_LEARNING_START.isLocked(learningTargetState)) {
    return {
      ok: false,
      reason: "locked",
      target: YTD_LEARNING_START.targetInfo(learningTargetState),
    };
  }
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_error) {
    return { ok: false, reason: "tabNotFound" };
  }
  const target = collectTargetFromTab(tab);
  const chosen = YTD_LEARNING_START.chooseTarget(
    learningTargetState,
    target ? { tabId: target.tabId, url: target.url, title: target.title } : null,
  );
  if (!chosen.ok) return { ok: false, reason: chosen.reason };
  learningTargetState = chosen.state;
  await saveLearningTargetState();
  const resolution = await resolveSourceForTarget(target);
  // Ticket 6.3 (#88): the chosen target's start gating rides the answer —
  // a server-disabled site keeps the choice and the 一键收藏 available
  // (收藏不受影响) but the panel disables 开始学习 with the
  // 「站点未开放学习」 copy. The hard refuse still lives in
  // handleStartLearning (the toolbar-icon path has no choose step). The
  // refresh is TTL-gated (not forced): a fresh cache answers instantly, a
  // cold one pays one GET — the same table the panel-open refresh shares.
  await refreshSiteCapabilities();
  const gating = YTD_LEARNING_START.evaluateStartGating({
    url: target.url,
    recognizePage: YTD_SOURCE_PLATFORMS.recognizePage,
    capabilityFor: siteCapabilityFor,
  });
  return {
    ok: true,
    target: learningTargetState.target,
    // Capture starts on registered Source Platform pages only; other
    // stations (and plain pages) stay listable/resolvable/favoritable.
    startable: isStartablePageUrl(target.url) && gating.allowed,
    siteDisabled: !gating.allowed,
    resolve: resolution,
  };
}

/**
 * The panel's 一键收藏 for the chosen course tab (the P8 collect POST, but
 * for an explicit tab instead of the active one).
 */
async function handleCollectLearningTarget({ tabId } = {}) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_error) {
    return { ok: false, message: "目标标签页已关闭。" };
  }
  return collectTabTarget(collectTargetFromTab(tab));
}

/**
 * P11 (decision 4): the panel's 继续学习 / 从头开始 for a chosen target
 * with existing progress. Both are POSITIONING only — the page bridge's
 * seekMedia lands the player at positionMs (0 for 从头开始) and nothing
 * else: no progress write (the writer does not even exist before 开始学习,
 * so the preview can never落账), no Session, no state change. The tab
 * check keeps a dead/closed tab an honest failure instead of a silent
 * no-op; the seek itself rides the same bridge command the Session-view
 * 从头开始 button uses.
 */
async function handleSeekLearningTarget({ tabId, positionMs, url } = {}) {
  const position = Number(positionMs);
  if (!Number.isInteger(tabId) || !Number.isFinite(position) || position < 0) {
    return { success: false, error: "定位参数无效。" };
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (url && tab.url !== url) return { success: false, error: "课程页面已切换。" };
  } catch (_error) {
    return { success: false, error: "目标标签页已关闭。" };
  }
  try {
    const result = await chrome.tabs.sendMessage(tabId, {
      action: "seekMedia",
      positionMs: Math.round(position),
    });
    if (result?.pending) return { success: true, pending: true };
    if (result?.success) return { success: true, position: result.position };
    return {
      success: false,
      error: result?.error || "页面上没有找到可定位的视频，请刷新课程页后重试",
    };
  } catch (_error) {
    // No bridge on the tab (closed mid-seek, or not an injected page).
    return { success: false, error: "课程页桥接不可用，请刷新课程页后重试" };
  }
}

/**
 * Ticket 2.5 (#68) + 2.6 (#69): the captions path — 可用字幕优先直归档，全程
 * 零 ASR. The bridge's captions answer is read per platform (bilibili's
 * getBilibiliCaptions, youtube's getYouTubeCaptions) and normalized by that
 * platform's reader module; anything malformed, unreachable or timed out
 * reads as 无字幕 (不猜、不误报), which hands the start back to the capture
 * flow. A platform with no captions reader never probes at all.
 */
const CAPTIONS_READ_TIMEOUT_MS = 5_000;
const CAPTIONS_READ_TIMEOUT_REASON = "captions_read_timeout";
const CAPTIONS_POLL_INTERVAL_MS = 15_000;

const CAPTIONS_READERS = {
  bilibili: {
    command: "getBilibiliCaptions",
    parse: (response) => YTD_BILIBILI_CAPTIONS.parseBridgeCaptionResponse(response),
  },
  youtube: {
    command: "getYouTubeCaptions",
    // Ticket 5.7 (#96): the PO-token retry's authorized re-read.
    authorizedCommand: "getYouTubeCaptionsAuthorized",
    parse: (response) => YTD_YOUTUBE_CAPTIONS.parseBridgeCaptionResponse(response),
  },
};

/**
 * Ticket 2.7 (#70): the studied interval for the captions coverage check —
 * the position the learner resumes into (本次学习起点) and the video's own
 * duration (the honest start-time bound of 本次学习止点). Best-effort by
 * design: a live stream (duration null), a not-yet-loaded player, or an
 * unreachable bridge leaves the interval unknown, and the coverage check
 * then never fires — the captions archive exactly as 2.5 shipped. A failed
 * probe must never read as "captions unavailable": this runs BEFORE the
 * captions read and its result only feeds the interval.
 */
async function probeCoverageInterval(tabId) {
  try {
    const answer = await chrome.tabs.sendMessage(tabId, { action: "getMediaPosition" });
    if (!answer?.success) return null;
    const position = Number(answer.position);
    const duration = Number(answer.duration);
    if (!Number.isFinite(position) || position < 0) return null;
    if (!Number.isFinite(duration) || duration <= 0) return null;
    if (duration <= position) return null;
    return {
      intervalStartMs: Math.round(position * 1000),
      intervalEndMs: Math.round(duration * 1000),
    };
  } catch (_error) {
    return null;
  }
}

/** Reads YouTube's live player tracks so SPA navigation cannot leave the
 * captions reader on the previous video's embedded initial response. A
 * scripting failure falls back to the original bridge discovery. */
async function readYouTubeLiveCaptionSource(tabId, expectedVideoId) {
  try {
    if (typeof chrome.scripting?.executeScript !== "function") return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: YTD_YOUTUBE_CAPTIONS.readYouTubePlayerCaptionTracks,
      args: [expectedVideoId],
    });
    const source = results?.[0]?.result;
    return source && source.videoId === expectedVideoId && Array.isArray(source.captionTracks)
      ? source
      : null;
  } catch (_error) {
    return null;
  }
}

/** Reads Bilibili's MAIN-world track metadata. Current players keep the old
 * subtitle_url empty and expose signed body URLs in the protobuf web/view
 * response instead; hydrate those URLs through the worker's host access. */
async function readBilibiliLiveCaptionSource(tabId, expectedVideoId) {
  try {
    if (typeof chrome.scripting?.executeScript !== "function") return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: YTD_BILIBILI_CAPTIONS.readBilibiliPlayerCaptionSource,
      args: [expectedVideoId],
    });
    const source = results?.[0]?.result;
    if (!source || source.videoId !== expectedVideoId || !Array.isArray(source.subtitle?.list)) {
      return null;
    }
    if (source.subtitle.list.some((track) => track?.subtitle_url)) return source;
    if (!source.subtitleViewUrl) return source;
    try {
      const viewUrl = new URL(source.subtitleViewUrl);
      if (viewUrl.origin !== "https://api.bilibili.com" || viewUrl.pathname !== "/x/v2/subtitle/web/view") {
        return source;
      }
      const response = await fetch(viewUrl.href, { credentials: "include" });
      if (!response.ok) return source;
      const list = YTD_BILIBILI_CAPTIONS.parseBilibiliSubtitleView(await response.arrayBuffer());
      return list.length
        ? { ...source, source: "subtitle_web_view", subtitle: { list } }
        : source;
    } catch (_error) {
      return source;
    }
  } catch (_error) {
    return null;
  }
}

/** The subtitle CDN does not grant the watch page CORS access. The extension
 * worker reads the same signed URL with narrow host permissions instead. */
async function readBilibiliWorkerCaptions(captionSource, interval) {
  const reader = YTD_BILIBILI_CAPTIONS.createBilibiliCaptionReader({
    fetch: (url) => fetch(url, { credentials: "include" }),
  });
  return reader.read({ ...(interval || {}), captionSource });
}

const CAPTION_BRIDGE_FILES = [
  "contracts/platform-video-id.js",
  "transcript-shapes.js",
  "bilibili-captions.js",
  "youtube-captions.js",
  "page-bridge.js",
];

function isMissingCaptionBridgeError(error) {
  const message = String(error?.message || error || "");
  return (
    message.includes("Could not establish connection") ||
    message.includes("Receiving end does not exist") ||
    message.includes("Extension context invalidated")
  );
}

/** Reopening an existing Session must also revive its position stream after
 * an extension reload invalidated the page's old content-script context. */
async function restorePageBridgeAfterReload(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(
      tabId,
      { action: "getMediaPosition" },
      { frameId: 0 },
    );
    if (response?.success) return true;
  } catch (error) {
    if (!isMissingCaptionBridgeError(error)) return false;
  }
  try {
    if (typeof chrome.scripting?.executeScript !== "function") return false;
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: CAPTION_BRIDGE_FILES,
    });
    return true;
  } catch (_injectionError) {
    return false;
  }
}

async function readTabCaptions(
  tabId,
  platformId,
  interval = null,
  playerRequestUrl = null,
  captionSource = null,
) {
  const reader = CAPTIONS_READERS[platformId];
  if (!reader) return { available: false, reason: "captions_not_supported" };
  // Ticket 2.7: the interval rides the command when known — the page-side
  // reader computes the coverage block over it (2.5/2.6 prepared this seam);
  // without one the reader omits coverage instead of guessing an interval.
  const message = { action: reader.command };
  if (captionSource) message.captionSource = captionSource;
  if (interval) {
    message.intervalStartMs = interval.intervalStartMs;
    message.intervalEndMs = interval.intervalEndMs;
  }
  // Ticket 5.7 (#96): the PO-token retry's authorized re-read carries the
  // player-issued caption request URL; only the youtube reader declares
  // the command, and the bridge merges the authorization page-side over
  // the same same-origin transport the direct read uses.
  if (playerRequestUrl !== null && reader.authorizedCommand) {
    message.action = reader.authorizedCommand;
    message.playerRequestUrl = playerRequestUrl;
  }
  const readOnce = async () => {
    const response = await Promise.race([
      // A MAIN-world live source is read from the watch tab's top frame.
      // Broadcasting it to every frame lets an unrelated frame answer first
      // with player_response_unavailable before the owning frame's read.
      chrome.tabs.sendMessage(tabId, message, captionSource ? { frameId: 0 } : undefined),
      new Promise((resolve) =>
        setTimeout(
          () => resolve({ success: true, available: false, reason: CAPTIONS_READ_TIMEOUT_REASON }),
          CAPTIONS_READ_TIMEOUT_MS,
        ),
      ),
    ]);
    return reader.parse(response);
  };
  const unavailable = () => ({ available: false, reason: "bridge_unreachable" });
  try {
    return await readOnce();
  } catch (error) {
    if (!isMissingCaptionBridgeError(error)) return unavailable();
    // Reloading an extension invalidates content scripts in pages that are
    // already open. Restore the manifest-ordered bridge in the top frame,
    // then retry once so the learner need not manually refresh the page.
    try {
      if (typeof chrome.scripting?.executeScript !== "function") return unavailable();
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: CAPTION_BRIDGE_FILES,
      });
    } catch (_injectionError) {
      return unavailable();
    }
    try {
      return await readOnce();
    } catch (_retryError) {
      return unavailable();
    }
  }
}

// Ticket 5.7 (#96): the MAIN-world capture's wall-clock budget — the
// upstream value: long enough for the player's own captions request, short
// enough not to stall the start click.
const CAPTIONS_CAPTURE_TIMEOUT_MS = 8000;

/**
 * Ticket 5.7 (#96), the PO-token retry (upstream background.js :860 flow,
 * adapted to this repo's transport split): YouTube gates every caption body
 * on the PO Token its player puts only on the requests it issues itself
 * (2026-11-15 real-page measurement — HTTP 200 with an empty body, manual
 * tracks included), so a direct read answers the reader's gate-emptied
 * verdict (GATE_EMPTIED_REASON) with candidates in hand. This injects
 * capturePlayerCaptionRequest into the watch tab's MAIN world, takes the
 * captured player request URL, and re-reads the captions through the bridge
 * with the authorization merge as the reader's authorizeUrl. The fetch
 * itself stays page-side (the bridge's same-origin transport) — the worker
 * only owns the injection, which is why the retry is a background
 * orchestration over two bridge commands. Anything short of an available
 * read — capture unavailable (no chrome.scripting, no injection answer, no
 * player request, wrong shape) or an authorized read that still finds
 * nothing — returns the direct failure unchanged (reason 保留): the honest
 * 无字幕 record that hands the start to the ASR pipeline.
 */
async function retryYouTubeCaptionsWithPlayerAuthorization(
  message,
  interval,
  directResult,
  captionSource = null,
) {
  const identity = YTD_PLATFORM_VIDEO_ID.extractVideoIdentity(message.url);
  if (!identity || identity.platformId !== "youtube" || !identity.platformVideoId) {
    return directResult;
  }
  let playerRequestUrl = null;
  try {
    if (
      typeof chrome.scripting === "undefined" ||
      typeof chrome.scripting.executeScript !== "function"
    ) {
      return directResult;
    }
    const injectionResults = await chrome.scripting.executeScript({
      target: { tabId: message.tabId },
      world: "MAIN",
      func: YTD_YOUTUBE_CAPTIONS.capturePlayerCaptionRequest,
      args: [identity.platformVideoId, CAPTIONS_CAPTURE_TIMEOUT_MS],
    });
    const captured = injectionResults?.[0]?.result;
    playerRequestUrl = typeof captured === "string" && captured ? captured : null;
  } catch (error) {
    // Capture unavailable: keep the readable direct-fetch failure. The
    // injection failure stays observable (r5-7 review fix) — the same
    // storage breadcrumb channel as the page-scope verdict, marked
    // capture_unavailable so a silent injection death cannot masquerade as
    // an honest 无字幕 page.
    recordAuthBreadcrumb("ytd_last_page_scope", {
      outcome: "capture_unavailable",
      url: message.url,
      detail: error?.message || "inject-failed",
    });
    return directResult;
  }
  if (!playerRequestUrl) return directResult;
  const retryResult = await readTabCaptions(
    message.tabId,
    "youtube",
    interval,
    playerRequestUrl,
    captionSource,
  );
  return retryResult.available ? retryResult : directResult;
}

/** The §3.1 create (session-archive.js): empty body, the resolved source. */
async function postSessionCreate(settings, credential, sourceId) {
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_SESSION_ARCHIVE.createSessionPath(sourceId),
  );
  if (!apiUrl || !credential) {
    return { ok: false, kind: "error", message: "学习服务地址未配置或账号未关联。" };
  }
  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(YTD_SESSION_ARCHIVE.buildCreateSessionRequest()),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    return YTD_SESSION_ARCHIVE.parseSessionResponse({ status: response.status, data });
  } catch (_error) {
    return { ok: false, kind: "error", message: "无法连接学习服务，请稍后重试。" };
  }
}

/** The §3.3 archive: as-read segments; one idempotent resend on network drop. */
async function postCaptionsArchive(settings, credential, sessionId, body) {
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_SESSION_ARCHIVE.captionsArchivePath(sessionId),
  );
  if (!apiUrl || !credential) {
    return { ok: false, kind: "error", message: "学习服务地址未配置或账号未关联。" };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let response = null;
    try {
      response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch (_error) {
      // Network drop: the resend is explicitly safe (§3.3 首存为准).
      continue;
    }
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    return YTD_SESSION_ARCHIVE.parseCaptionsArchiveResponse({ status: response.status, data });
  }
  return { ok: false, kind: "error", message: "无法连接学习服务，字幕归档失败。" };
}

/**
 * Archives the read captions for a running captions Session and lands the
 * returned TranscriptView as Session state. Every non-ok verdict surfaces
 * honestly (conflict feedback included) — the Session keeps running, and
 * the origin stays unlocked locally when nothing was archived.
 */
async function archiveCaptionsForContext(context, captions) {
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const body = YTD_SESSION_ARCHIVE.buildCaptionsArchiveRequest({
    segments: captions.segments,
  });
  if (!body) {
    broadcastSession(context.state, {
      captureNotice: "字幕读取结果无法归档，本次学习继续，但不会保存字幕逐字稿。",
    });
    return;
  }
  const outcome = await postCaptionsArchive(
    settings,
    credential,
    context.serverSessionId,
    body,
  );
  if (outcome.ok) {
    context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
      type: "captionsSynced",
      origin: outcome.transcript.origin,
      records: outcome.transcript.records,
    });
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
    broadcastSession(context.state);
    return;
  }
  if (outcome.kind === "unauthorized") {
    await handleCredentialsInvalidated("unauthorized");
  }
  // 如实呈现: the D15 verdicts carry the server's own message — the
  // conflict feedback must never invent a kinder story.
  broadcastSession(context.state, {
    captureNotice: outcome.message || "字幕归档失败，本次学习继续。",
  });
}

/** The §3.5 poll: re-sync the server view onto the Session state. */
async function pollServerTranscript(context) {
  if (!context || context.ended || !context.serverSessionId) return false;
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_SESSION_ARCHIVE.transcriptPath(context.serverSessionId),
  );
  if (!apiUrl || !credential) return false;
  let response = null;
  try {
    response = await fetch(apiUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${credential.token}` },
    });
  } catch (_error) {
    return false;
  }
  let data = null;
  try {
    data = await response.json();
  } catch (_error) {
    data = null;
  }
  const parsed = YTD_SESSION_ARCHIVE.parseTranscriptResponse({ status: response.status, data });
  if (!parsed.ok) {
    // Ticket 2.4: the ASR poll does not swallow auth loss — a revoked
    // credential routes the P7 handoff (capture stops, panel re-gates).
    if (context.capturePath === "asr" && parsed.kind === "unauthorized") {
      void handleCredentialsInvalidated("unauthorized");
    }
    return false;
  }
  if (context.capturePath === "captions") {
    const before = context.state;
    for (const segment of YTD_SESSION_ARCHIVE.transcriptViewToPendingSegments(parsed.view)) {
      context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
        type: "segmentCaptured",
        segment,
      });
    }
    context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
      type: "captionsSynced",
      origin: parsed.view.origin,
      records: parsed.view.records,
    });
    if (context.state !== before) {
      await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
      broadcastSession(context.state);
    }
    return true;
  }
  // Ticket 2.4 (ASR): the transcript tab renders the Worker's rows, the
  // 契约文案 failure rows and the 转写中 pendings, all from one mapped view.
  await adoptAsrTranscriptView(context, parsed.view);
  // §3.5's terminal semantics: finished with nothing pending is the final
  // archive (状态单调) — the poll stands down; a finished-but-draining view
  // rides the end-budget rule in the schedule chain.
  if (
    parsed.view.sessionStatus === "finished" &&
    parsed.view.pending.length === 0
  ) {
    context.transcriptPollDone = true;
    stopTranscriptPoll(context);
  }
  return true;
}

function startTranscriptPoll(context) {
  stopTranscriptPoll(context);
  if (context.capturePath === "captions") {
    // 2.5's captions cadence: one slow re-sync keeps the tab honest without
    // hammering the service for an archive that never changes.
    context.transcriptTimer = setInterval(() => {
      void pollServerTranscript(context).catch((error) =>
        debugLog("[Learning Digest BG] transcript poll error:", error),
      );
    }, CAPTIONS_POLL_INTERVAL_MS);
    return;
  }
  // Ticket 2.4 (ASR): the Worker turns a Segment around within seconds, so
  // a tighter fixed cadence drives the 转写中 → row transitions; a network
  // miss doubles the wait (capped) instead of hammering a dead service.
  // After the Session ends (P11 收尾) the poll keeps draining on a budget —
  // the tail Segments' results land visibly — and stands down when the
  // budget runs out or the terminal view arrives.
  const scheduleNext = () => {
    // The terminal view stood the poll down (状态单调): no re-arm, even
    // from pollTranscriptNow's post-beat startTranscriptPoll.
    if (context.transcriptPollDone) return;
    if (context.ended) {
      context.transcriptDrainBudget = (context.transcriptDrainBudget ?? 0) - 1;
      if (context.transcriptDrainBudget < 0) {
        return;
      }
    }
    const failures = context.transcriptBackoffFailures || 0;
    const delay = failures
      ? Math.min(
          YTD_TRANSCRIPT_PIPELINE.MAX_TRANSCRIPT_POLL_BACKOFF_MS,
          YTD_TRANSCRIPT_PIPELINE.TRANSCRIPT_POLL_INTERVAL_MS * 2 ** failures,
        )
      : YTD_TRANSCRIPT_PIPELINE.TRANSCRIPT_POLL_INTERVAL_MS;
    context.transcriptTimer = setTimeout(async () => {
      context.transcriptTimer = null;
      try {
        const answered = await pollServerTranscript(context);
        context.transcriptBackoffFailures = answered
          ? 0
          : (context.transcriptBackoffFailures || 0) + 1;
      } catch (error) {
        debugLog("[Learning Digest BG] transcript poll error:", error);
        context.transcriptBackoffFailures = (context.transcriptBackoffFailures || 0) + 1;
      }
      scheduleNext();
    }, delay);
  };
  scheduleNext();
}

function stopTranscriptPoll(context) {
  if (!context) return;
  if (context.transcriptTimer) {
    clearTimeout(context.transcriptTimer);
    clearInterval(context.transcriptTimer);
    context.transcriptTimer = null;
  }
}

/** The poll's first beat happens now (the render must not wait for the cadence). */
async function pollTranscriptNow(context) {
  try {
    await pollServerTranscript(context);
  } catch (error) {
    debugLog("[Learning Digest BG] transcript poll error:", error);
  }
  startTranscriptPoll(context);
}

/**
 * The §3.2 finish (contract-r2 §3.2). The captions path reports no gaps
 * (D15 — the subtitle track's own holes are not gaps); the ASR path
 * reports the Session's seek-skipped ranges (ticket 2.4: the §3.2 gaps are
 * exactly the ranges the learner skipped past and no transcript will ever
 * cover — re-watched fills already shrank their markers). A repeat finish
 * (already finished elsewhere) is a calm no-op; a credential loss routes
 * through the P7 handoff.
 */
async function finishServerSession(context) {
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_SESSION_ARCHIVE.finishPath(context.serverSessionId),
  );
  const gaps =
    context.capturePath === "captions"
      ? []
      : YTD_TRANSCRIPT_PIPELINE.buildFinishGaps(
          context.state.transcriptRecords.filter((record) =>
            YTD_SESSION_PIPELINE.isGapSkippedRecord(record),
          ),
        );
  const body = YTD_SESSION_ARCHIVE.buildFinishRequest({ gaps });
  if (!apiUrl || !credential || !body) {
    console.error(
      "[Learning Digest] 学习服务不可用，服务端会话未收尾:",
      context.serverSessionId,
    );
    return;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let response = null;
    try {
      response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch (_error) {
      continue;
    }
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    const parsed = YTD_SESSION_ARCHIVE.parseFinishResponse({ status: response.status, data });
    if (parsed.ok || parsed.kind === "alreadyFinished") return;
    if (parsed.kind === "unauthorized") {
      await handleCredentialsInvalidated("unauthorized");
      return;
    }
    break;
  }
  console.error("[Learning Digest] 服务端会话收尾失败:", context.serverSessionId);
}

/**
 * The captions-path start (Ticket 2.5): resolve, create the server Session
 * (§3.1), then hand out a capture context whose capturePath is "captions"
 * — the P10 lock and progress writer arm exactly as on the capture flow,
 * while no audio capture, no Speech Provider and no offscreen document is
 * ever involved (全程零 ASR).
 */
async function startCaptionsSession(message, recognition, captions) {
  const settings = await getSettings();
  const collectTarget = collectTargetFromTab({
    id: message.tabId,
    url: message.url,
    title: typeof message.title === "string" ? message.title : "",
  });
  let resolution = await resolveSourceForTarget(collectTarget);
  if (!resolution.ok) {
    return { success: false, error: resolution.message || "来源解析失败，请稍后重试。" };
  }
  if (!resolution.matched) {
    // Ticket 5.6 (#95): the icon path's captions branch favorites inline
    // too — 开始学习 = 收藏 + 开始, no 先收藏 intermediate step. The
    // favorite's final judgment (failure copy included) lives in the
    // helper; the call site only converts a failed verdict.
    resolution = await favoriteLearningTarget(collectTarget);
    if (!resolution.ok) {
      return { success: false, error: resolution.message };
    }
  }
  const credential = await readStoredAuthCredential();
  const created = await postSessionCreate(settings, credential, resolution.source.id);
  if (!created.ok) {
    if (created.kind === "unauthorized") {
      await handleCredentialsInvalidated("unauthorized");
    }
    return { success: false, error: created.message || "学习会话创建失败，请稍后重试。" };
  }

  // The local transcriptOrigin stays null until the server answers the
  // archive (D15: the FIRST submission locks the origin) — captionsSynced
  // stamps it from the server's own view, so a rejected archive can never
  // read as "captions locked" locally.
  const state = YTD_SESSION_PIPELINE.createSession({
    sessionId: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  });
  // Ticket 6.6: the server Session id rides the local state (the ended
  // snapshot's digest retry reads it from there).
  const resourceTitle = resolution.resource?.title || collectTarget.title || null;
  const stampedState = { ...state, serverSessionId: created.session.id, resourceTitle };
  const context = createCaptureContext({
    sessionId: stampedState.sessionId,
    tabId: message.tabId,
    platformId: recognition.platformId,
    kind: recognition.kind,
    timestampKind: recognition.timestampKind,
    startedAtMs: Date.now(),
    sourceUrl: message.url,
    segmentLengthSeconds: settings.segmentLengthSeconds,
    state: stampedState,
    segmenter: YTD_SEGMENTER.createSegmenter({
      segmentLengthSeconds: settings.segmentLengthSeconds,
    }),
    capturePath: "captions",
    serverSessionId: created.session.id,
  });
  captureContext = context;
  await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, stampedState);
  await persistContextPointer(context);

  // P10 (decision 4): the lock and the progress writer are the capture
  // flow's own — 字幕路径走 P10 的目标锁定/进度写入不变.
  await beginProgressTracking(context);

  // Ticket 2.7 (#70, D15): a read that does NOT cover the studied interval
  // DEFERS the archive — the path commits when the learner chooses (字幕
  // 按原样归档 via the panel's archive action or the finish-time default,
  // or 强制转写 via the same-Session switch). The pending decision and the
  // deferred as-read segments land in the Session state: the durable copy
  // every resolution point reads, across worker restarts included. Nothing
  // is submitted yet, so the server's origin lock can never conflict (the
  // client-side timing is the first of the two 同区间单一路径 safeguards).
  const coverage = captions.coverage;
  if (coverage && coverage.covered === false && Array.isArray(coverage.uncovered) && coverage.uncovered.length > 0) {
    context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
      type: "captionsCoveragePending",
      coveredRange: {
        startMs: captions.segments.reduce(
          (min, segment) => Math.min(min, segment.startMs),
          Number.POSITIVE_INFINITY,
        ),
        endMs: captions.segments.reduce(
          (max, segment) => Math.max(max, segment.endMs),
          0,
        ),
      },
      uncovered: coverage.uncovered,
      segments: captions.segments,
    });
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
    broadcastSession(context.state, { capturePath: "captions" });
    console.log(
      `[Learning Digest] 字幕学习已开始（覆盖不全，归档已推迟）: session=${context.sessionId} ` +
        `serverSession=${context.serverSessionId} segments=${captions.segments.length}`,
    );
    chrome.storage.local.remove("ytd_last_start_failure").catch(() => {});
    return {
      success: true,
      sessionId: context.sessionId,
      kind: context.kind,
      timestampKind: context.timestampKind,
      capturePath: "captions",
      state: context.state,
    };
  }

  broadcastSession(context.state, { capturePath: "captions" });

  // §3.3: archive as-read, then §3.5: poll the server view (first beat
  // now, then the slow re-sync while the Session is active).
  await archiveCaptionsForContext(context, captions);
  await pollTranscriptNow(context);
  console.log(
    `[Learning Digest] 字幕学习已开始: session=${context.sessionId} ` +
      `serverSession=${context.serverSessionId} segments=${captions.segments.length}`,
  );
  chrome.storage.local.remove("ytd_last_start_failure").catch(() => {});
  return {
    success: true,
    sessionId: context.sessionId,
    kind: context.kind,
    timestampKind: context.timestampKind,
    capturePath: "captions",
    state: context.state,
  };
}

function needsLearningFavorite(target, resolution) {
  return !resolution.matched || !resolution.source?.id ||
    (target.identity?.platformId === "xiaoyuzhou" && resolution.source.platformId === null);
}

/**
 * The 开始学习 click for the chosen course tab: resolve first (fresh
 * expectedRevision at start time); a missing favorite or legacy podcast
 * uses the P8 collect core and re-resolves (ticket 5.6 #95: 开始学习 = 收藏 +
 * 开始 — the 先收藏 intermediate step is retired), then hands over to the
 * capture flow, whose success path locks the target and arms the progress
 * writer.
 */
async function handleStartLearningForTarget({ tabId } = {}) {
  await loadLearningTargetState();
  if (YTD_LEARNING_START.isLocked(learningTargetState)) {
    return { success: false, error: "已有进行中的学习会话，请先结束本次学习。" };
  }
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_error) {
    return { success: false, error: "目标标签页已关闭。" };
  }
  const target = collectTargetFromTab(tab);
  if (!target || !YTD_COLLECT.isCollectableUrl(target.url)) {
    return { success: false, error: "目标标签页没有可学习的网页地址。" };
  }
  let resolution = await resolveSourceForTarget(target);
  if (!resolution.ok) {
    return {
      success: false,
      error: resolution.message || "来源解析失败，请稍后重试。",
    };
  }
  if (target.identity && !needsLearningFavorite(target, resolution)) {
    const history = await readSourceHistory(target, resolution);
    if (!history.ok) return { success: false, error: history.message };
    if (history.hasArchive) return { success: false, error: "该来源已有逐字稿，请打开原视频查看学习记录或继续播放。" };
  }
  if (needsLearningFavorite(target, resolution)) {
    // Favorite network failure / 401 (the P7 handoff ran inside the
    // core) / unconfigured / the 已收藏-无学习源 inconsistency: the
    // helper's final verdict carries the copy — the error surfaces,
    // nothing starts. The favorite that DID land is kept — the retry
    // re-resolves first.
    resolution = await favoriteLearningTarget(target);
    if (!resolution.ok) {
      return { success: false, error: resolution.message };
    }
  }
  const started = await handleStartLearning({ url: target.url, tabId: target.tabId, title: target.title });
  if (!started.success) return started;
  return { ...started, resource: resolution.resource, source: resolution.source };
}

/**
 * Locks the target for a running Session and arms the progress writer.
 * Runs on EVERY successful start (panel flow and toolbar-icon flow alike):
 * the resolve is re-issued here so expectedRevision is fresh at write time.
 * An unmatched page still locks (capture is running; the list shows the
 * target) — progress simply has nowhere to write and says so in the
 * breadcrumb.
 */
async function beginProgressTracking(context) {
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const target = {
    tabId: context.tabId,
    url: typeof context.sourceUrl === "string" ? context.sourceUrl : "",
    title: context.state.resourceTitle || context.pageTitle || "",
  };
  let sourceId = null;
  let expectedRevision = 0;
  if (credential && YTD_COLLECT.isCollectableUrl(target.url)) {
    const resolution = await resolveSourceForTarget(
      collectTargetFromTab({ id: target.tabId, url: target.url, title: target.title }),
    );
    if (resolution.ok && resolution.matched && resolution.source) {
      sourceId = resolution.source.id;
      expectedRevision = Number.isInteger(resolution.source.progress?.revision)
        ? resolution.source.progress.revision
        : 0;
    } else {
      recordAuthBreadcrumb("ytd_last_learning_progress", {
        outcome: "noSource",
        url: target.url,
        matched: resolution.matched,
      });
    }
  }
  const lock = YTD_LEARNING_START.lockTarget(learningTargetState, {
    ...target,
    sessionId: context.sessionId,
    sourceId,
    expectedRevision,
  });
  if (!lock.ok) {
    // "locked" means a Session is already recording — the double-start guard
    // in handleStartLearning makes this unreachable in practice.
    return;
  }
  learningTargetState = lock.state;
  await saveLearningTargetState();
  if (sourceId && credential) {
    startProgressWriter(context, { settings, credential, sourceId, expectedRevision });
  }
  void notifyPanel({
    action: "learningTargetChanged",
    target: YTD_LEARNING_START.targetInfo(learningTargetState),
  });
}

function startProgressWriter(context, { settings, credential, sourceId, expectedRevision }) {
  if (!YTD_LEARNING_START.buildProgressApiUrl(settings.apiBaseUrl, sourceId)) return;
  learningProgressWriter = YTD_LEARNING_START.createProgressWriter({
    fetchImpl: fetch,
    apiBaseUrl: settings.apiBaseUrl,
    token: credential.token,
    sourceId,
    expectedRevision,
    onUnauthorized: () => void handleProgressAuthLoss(),
  });
  // Live (wallclock) sources record elapsed session time as positionMs
  // (contract §2.3); recorded sources ride the bridge's position stream.
  // The ticker stands down the moment the Session anchors to video time.
  if (context.timestampKind === "wallclock") {
    learningProgressTicker = setInterval(() => {
      if (!learningProgressWriter || context.ended) {
        stopProgressTicker();
        return;
      }
      if (context.timestampKind !== "wallclock") return;
      learningProgressWriter.reportPosition(
        Math.max(0, Date.now() - context.startedAtMs),
      );
    }, 5_000);
  }
}

function stopProgressTicker() {
  if (learningProgressTicker !== null) {
    clearInterval(learningProgressTicker);
    learningProgressTicker = null;
  }
}

/**
 * The bridge's position stream (bound to the SAME capture tabId the Session
 * records) feeds the writer with media-position milliseconds. Focus and tab
 * switches never reroute this: the stream is sender-checked by
 * handleMediaPosition, and the writer only knows its source.
 */
function feedLearningPosition(context, positionSeconds, { paused = false, duration, thumbnailUrl } = {}) {
  if (!learningProgressWriter || !context || context.ended) return;
  if (context.timestampKind !== "video") return;
  const positionMs = Math.round(Number(positionSeconds) * 1000);
  if (!Number.isFinite(positionMs) || positionMs < 0) return;
  const media = {
    durationMs: Math.round(duration * 1000),
    thumbnailUrl: context.platformId === "bilibili" ? thumbnailUrl : null,
  };
  if (paused) {
    // P11 (decision 4): 暂停 is a key event — the exact paused position
    // writes immediately; the writer (and the Session) stays live, and
    // resuming playback keeps recording into the same one.
    learningProgressWriter.reportPause(positionMs, media);
  } else {
    learningProgressWriter.reportPosition(positionMs, media);
  }
}

/**
 * Session end (explicit 结束学习 or media-end): one final flush of the
 * latest position — bounded by design (throttle-bypassing cycles never wait
 * on the network) — then the writer stops and the list unlocks (决策 4:
 * 结束本次学习后列表恢复可选).
 */
async function releaseLearningTarget(context) {
  stopProgressTicker();
  if (learningProgressWriter) {
    try {
      await learningProgressWriter.flush();
    } catch (_error) {
      // The final write already deferred internally; nothing to recover.
    }
    learningProgressWriter.stop();
    learningProgressWriter = null;
  }
  await loadLearningTargetState();
  const info = YTD_LEARNING_START.targetInfo(learningTargetState);
  if (info && (!context || info.sessionId === context.sessionId)) {
    learningTargetState = YTD_LEARNING_START.endTarget(learningTargetState);
    await saveLearningTargetState();
    void notifyPanel({ action: "learningTargetChanged", target: null });
  }
}

/**
 * P11 finish trigger (decision 4): the recording tab was CLOSED. The
 * offscreen recorder's own death notice (captureEnded) stays as the
 * backstop; this direct tabs event is the deterministic primary — no wait
 * for the stream to be noticed inactive, and it also covers the corner
 * where no capture stream is alive to die (a restart that already failed
 * on the missing tab). The end itself matches captureEnded: transcript and
 * report are produced from whatever was collected.
 */
async function handleTabRemoved(tabId) {
  const context = await ensureCaptureResumed();
  if (!context || context.ended || context.tabId !== tabId) return;
  broadcastSession(context.state, {
    captureNotice: "课程标签页已关闭，本次学习已自动结束并保存进度。",
  });
  await endActiveSession(context, { reason: "tabClosed" });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void handleTabRemoved(tabId).catch((error) =>
    console.error(
      "[Learning Digest] tab-close handling failed:",
      error?.message || error,
    ),
  );
});

/**
 * P11 finish trigger (decision 4): the recording tab navigated to a
 * DIFFERENT video/episode — the hard-navigation sibling of the position
 * stream's pageUrl check above, caught the moment the URL commits instead
 * of when the capture stream is noticed dead. The same identity comparison
 * gates it, so same-source churn (the stations' ?t= replaceState, a
 * same-episode reload) never ends a Session here; a genuinely different
 * source finishes it once (the ended guard absorbs the duplicate the
 * pageUrl check or the captureEnded notice would raise).
 */
async function handleTabNavigated(tabId, url) {
  if (typeof url !== "string" || url === "") return;
  const context = await ensureCaptureResumed();
  if (!context || context.ended || context.tabId !== tabId) return;
  if (
    !YTD_LEARNING_START.didLearningSourceSwitch(
      context.sourceUrl,
      url,
      YTD_PLATFORM_VIDEO_ID.extractVideoIdentity,
    )
  ) {
    return;
  }
  console.log(
    `[Learning Digest] 课程标签页已导航到其他视频/分集，自动结束会话: session=${context.sessionId}`,
  );
  broadcastSession(context.state, {
    captureNotice: "课程页已切换到其他视频或分集，本次学习已自动结束并保存进度。",
  });
  await endActiveSession(context, { reason: "sourceSwitched", report: false });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // URL-bearing updates only: status/title/favicon churn is the common case
  // and never a navigation.
  if (!changeInfo || typeof changeInfo.url !== "string" || changeInfo.url === "") return;
  void handleTabNavigated(tabId, changeInfo.url).catch((error) =>
    console.error(
      "[Learning Digest] tab navigation handling failed:",
      error?.message || error,
    ),
  );
});

/**
 * 401 from a progress write: the credential died mid-recording. Stop the
 * writer, route the panel back through the authorization gate and end the
 * Session (capture included) — the P7 linked-logout path takes over the
 * stop-capture semantics from here.
 */
async function handleProgressAuthLoss() {
  // P7 handoff: the writer stops here; the capture stop, the session end
  // and the panel's guide re-route ride the shared credentialsInvalidated
  // path (stopActiveCaptureForCredentials ends the Session without the AI
  // pass and pushes the authState broadcast).
  stopProgressTicker();
  if (learningProgressWriter) {
    learningProgressWriter.stop();
    learningProgressWriter = null;
  }
  await handleCredentialsInvalidated("unauthorized");
}

/**
 * Service-worker restart with a recording Session: rebuild the progress
 * writer from the persisted target so the optimistic-concurrency revision
 * survives (no manufactured 409s), and release locks whose Session died.
 */
async function rebuildProgressTracking(context) {
  await loadLearningTargetState();
  const info = YTD_LEARNING_START.targetInfo(learningTargetState);
  if (!info) return;
  if (info.sessionId !== context.sessionId) {
    learningTargetState = YTD_LEARNING_START.endTarget(learningTargetState);
    await saveLearningTargetState();
    return;
  }
  if (!info.sourceId) return;
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  if (!credential) return;
  startProgressWriter(context, {
    settings,
    credential,
    sourceId: info.sourceId,
    expectedRevision: info.expectedRevision,
  });
}

// Warm the click-path cache on every worker start; the breadcrumb trail
// records the verdict (storage breadcrumbs are the main debug channel).
void checkAuthNow();

// ============================================================
// PANEL AI, SERVER-SIDE (ticket 6.6, issue #91; contract-r4 §6/§7)
// ============================================================
//
// The panel's three AI features ride the learning service now — the Bearer
// is the linked account credential, and every failure verdict carries the
// server's envelope message verbatim (如实呈现):
//
// - POST /v1/sessions/{id}/rolling-summary (§6.2): the content-driven tick
//   (≥ the configured coverage interval AND ≥ 10 new records — the PoC's
//   debounce kept in panel-ai.js) POSTs an empty body; the server assembles
//   the input from its archived transcript. The response overview is
//   adopted as the Session's live Topic timeline and the debounce cursor
//   advances to the server's lastCoveredMs. Append-only (ADR 0002/D21).
// - GET /v1/sessions/{id}/overview (§6.2): one read per worker restart so
//   the resumed Session re-adopts the server timeline; 404
//   overview_not_generated is the fresh-Session reality and stays quiet.
// - POST /v1/sessions/{id}/digest (§7.2, D22): after the §3.2 finish, one
//   full pass over the finished Session; the five-key digest maps into the
//   persisted report_<sessionId> artifact the panel and report page render.
// - POST /v1/ai/explain (§7.2): stateless; no transcript passes through the
//   plugin and no AI credentials live in it anymore.

/**
 * One POST/GET attempt against a panel-AI route → verdict. Never throws on
 * HTTP failures: the classifier turns every status into a verdict carrying
 * the server's envelope message. The parsed body rides back as `data` for
 * the ok verdict's payload parsers.
 */
async function callPanelAiRoute({ settings, credential, url, method, body }) {
  if (!url || !credential) {
    return { kind: "error", message: "学习服务地址未配置或账号未关联。" };
  }
  try {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${credential.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    return {
      ...YTD_PANEL_AI.classifyPanelAiOutcome({ status: response.status, data }),
      data,
    };
  } catch (_error) {
    return YTD_PANEL_AI.classifyPanelAiOutcome({
      network: true,
      networkMessage: "无法连接学习服务，请稍后重试。",
    });
  }
}

/**
 * Adopts a parsed server overview onto the capture context: the live Topic
 * timeline (mapped to panel seconds) and the debounce cursor (the server's
 * lastCoveredMs), persisted with the pointer so a restart keeps the pace.
 */
async function adoptSessionOverview(context, overview) {
  context.overview = YTD_PANEL_AI.overviewLiveTopics(overview);
  context.summaryCursorSeconds = YTD_PANEL_AI.overviewCursorSeconds(overview);
  await persistContextPointer(context);
  broadcastSession(context.state, { overview: context.overview });
}

/**
 * GET /v1/sessions/{id}/overview (§6.2): re-adopts the server's Topic
 * timeline. Used on the worker-restart resume path (the rebuilt context
 * knows nothing about ticks the previous worker made); a fresh Session's
 * 404 overview_not_generated is a quiet no-op. Returns true when an
 * overview was adopted.
 */
async function fetchSessionOverview(context) {
  if (!context || context.ended || !context.serverSessionId) return false;
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(
    settings.apiBaseUrl,
    YTD_PANEL_AI.overviewPath(context.serverSessionId),
  );
  const outcome = await callPanelAiRoute({ settings, credential, url: apiUrl, method: "GET" });
  if (outcome.kind === "ok") {
    const overview = YTD_PANEL_AI.parseOverview(outcome.data);
    if (overview) {
      await adoptSessionOverview(context, overview);
      return true;
    }
    return false;
  }
  if (outcome.kind === "unauthorized") {
    await handleCredentialsInvalidated("unauthorized");
    return false;
  }
  // notGenerated: the fresh-Session reality. Any other verdict: quiet — the
  // tick responses carry the overview anyway.
  debugLog("[Learning Digest BG] overview read:", outcome.message || outcome.kind);
  return false;
}

/**
 * One rolling-summary tick (§6.2): the fixed 60-second check cadence runs
 * the content-driven decision (isRollingSummaryDue); a due tick POSTs the
 * empty body and adopts the response overview. The server owns the
 * append-only timeline — a failed or quiet tick touches nothing locally,
 * and the next check retries. D21 semantics live server-side.
 */
async function maybeRunTopicTick(context, { finish = false } = {}) {
  if ((!finish && context.ended) || context.summaryInFlight) return;
  if (finish && (context.overview?.length || !context.state.transcriptRecords?.length ||
      YTD_SESSION_PIPELINE.allSegmentsFailed(context.state))) return;
  const settings = await getSettings();
  const due = YTD_PANEL_AI.isRollingSummaryDue({
    state: context.state,
    cursorSeconds: context.summaryCursorSeconds ?? 0,
    intervalMinutes: settings.summaryIntervalMinutes,
  });
  if (!finish && !due) return;

  context.summaryInFlight = true;
  try {
    const credential = await readStoredAuthCredential();
    const apiUrl = YTD_AUTH_GATE.buildApiUrl(
      settings.apiBaseUrl,
      YTD_PANEL_AI.rollingSummaryPath(context.serverSessionId),
    );
    const outcome = await callPanelAiRoute({
      settings,
      credential,
      url: apiUrl,
      method: "POST",
      body: {},
    });
    if (outcome.kind === "ok") {
      const overview = YTD_PANEL_AI.parseOverview(outcome.data);
      if (overview) {
        if (finish || context.ended) context.overview = YTD_PANEL_AI.overviewLiveTopics(overview);
        else await adoptSessionOverview(context, overview);
      }
      return;
    }
    if (outcome.kind === "unauthorized") {
      // P7: the credential died mid-Session — capture stops, panel re-gates.
      await handleCredentialsInvalidated("unauthorized");
      return;
    }
    // 502 rolling_summary_failed / 409 no_session_transcript_to_summarize:
    // the server landed nothing (D16/D18) — the cursor stays, the next
    // check retries. Quiet on purpose (the same PoC failure policy).
    debugLog("[Learning Digest BG] rolling summary tick:", outcome.message || outcome.kind);
  } finally {
    context.summaryInFlight = false;
  }
}

/** The fixed cadence at which the content-driven tick decision is re-run. */
const SUMMARY_CHECK_INTERVAL_MS = 60_000;

function startSummaryTimer(context) {
  // The callback returns the tick promise: setInterval ignores it, and the
  // tick body catches its own errors, so nothing can turn unhandled — but
  // tests can await one check through the captured callback.
  context.summaryTimer = setInterval(() => {
    return maybeRunTopicTick(context);
  }, SUMMARY_CHECK_INTERVAL_MS);
}

/**
 * The Session Digest for a finished Session (§7.2, D22): one POST after the
 * §3.2 finish, the five-key response mapped into the persisted
 * report_<sessionId> artifact (panel-ai.js owns the mapping; the renderers
 * and the D7 startup scan keep their shape). Never throws — every failure
 * becomes a renderable payload with the server's message verbatim:
 *
 * - 502 digest_failed / 400 / network → { report: { error } } (the panel's
 *   retry entry stays live: regenerateReport POSTs again);
 * - 409 no_session_transcript_to_summarize → { report: { skipped } } — the
 *   same honest "nothing to summarize" surface the local pass used;
 * - 401 → the P7 credentials-invalidated path plus the error payload.
 *
 * @param {{serverSessionId: string|null, localSessionId: string, state: object, meta: object|null}} input
 * @returns {Promise<{report: object, persisted: boolean}>}
 */
async function readCourseSummary({ resourceId, get }) {
  const listed = await get(`/v1/resources/${encodeURIComponent(resourceId)}/summaries`);
  const id = listed.data?.summaries?.[0]?.id;
  if (!id) return null;
  const current = await get(`/v1/summaries/${encodeURIComponent(id)}`);
  const summary = current.data?.summary;
  return current.kind === "ok" && typeof summary?.content === "string" ? { report: summary } : null;
}

async function requestCourseSummary({ resourceId, serverSessionId, state, meta }) {
  if (state && (!state.transcriptRecords?.length || YTD_SESSION_PIPELINE.allSegmentsFailed(state))) {
    return { report: { skipped: "noTranscript" }, persisted: false };
  }
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const request = async (path, method, body) => {
    const result = await callPanelAiRoute({ credential, method, body,
      url: YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, path) });
    if (result.kind === "unauthorized") await handleCredentialsInvalidated("unauthorized");
    return result;
  };
  if (!resourceId && serverSessionId) {
    const view = await request(YTD_SESSION_ARCHIVE.transcriptPath(serverSessionId), "GET");
    resourceId = view.data?.resourceId;
  }
  if (!resourceId) return { report: { error: "无法确定课程资料，请重新打开课程。" }, persisted: false };
  const outcome = await request(`/v1/resources/${encodeURIComponent(resourceId)}/summaries`, "POST", {});
  if (outcome.code === "no_transcript_to_summarize") return { report: { skipped: "noTranscript" }, persisted: false };
  const summary = outcome.data?.summary;
  if (outcome.kind !== "ok" || typeof summary?.content !== "string") {
    return { report: { error: outcome.message || "服务端返回的纪要无法识别，请重试。" }, persisted: false };
  }
  return { report: { ...summary, ...(meta ? { viewMeta: { ...meta, generatedAtMs: Date.parse(summary.generatedAt) } } : {}) }, persisted: true };
}

// ============================================================
// SIDE PANEL SETUP
// ============================================================

/**
 * Icon click is the single capture entry point. Chrome only allows
 * tabCapture after the user has INVOKED the extension on the target tab,
 * and a click inside the side panel does not count — so the toolbar icon
 * click must carry both the invocation and the gesture that authorizes
 * capture. From Chrome 116 the action click can also open the side panel
 * programmatically, so one click does both: open the panel, and when the
 * active tab is a recognized learning page, start the Session immediately.
 */
// The icon click MUST reach chrome.action.onClicked: it is the single
// capture entry, opening the panel AND starting the Session. Chrome
// persists the open-panel-on-action-click behavior per extension, and the
// seed-era code (≤0.1.11) set it true — with the pref stuck, clicks open
// the panel natively instead of firing onClicked, so no Session ever
// starts. Reset it on every worker start; the handler opens the panel
// itself via chrome.sidePanel.open().
try {
  const behaviorSet = chrome.sidePanel.setPanelBehavior({
    openPanelOnActionClick: false,
  });
  // Chrome returns a promise; test stubs may return undefined.
  if (behaviorSet && typeof behaviorSet.catch === "function") {
    behaviorSet.catch((error) =>
      console.error(
        "[Learning Digest] setPanelBehavior failed:",
        error?.message || error,
      ),
    );
  }
} catch (error) {
  console.error(
    "[Learning Digest] setPanelBehavior failed:",
    error?.message || error,
  );
}

chrome.action.onClicked.addListener((tab) => {
  // Log BEFORE any await: if this line never appears, the click never
  // reached the extension and the problem is outside this code path.
  console.log("[Learning Digest] icon clicked:", tab?.url || "(no url)");
  // Storage breadcrumb for the same purpose: console attachment has proven
  // unreliable in the field, so the click itself is recorded in storage.
  chrome.storage.local
    .set({ ytd_last_icon_click: { at: Date.now(), url: tab?.url ?? null } })
    .catch(() => {});
  void handleActionClicked(tab);
});

async function openPanelQuietly(tab) {
  try {
    await chrome.sidePanel.open({ tabId: tab.id, windowId: tab.windowId });
  } catch (_error) {
    // The panel may already be open for this tab; opening is best-effort.
  }
}

/**
 * True when the active Session already belongs to the page the icon was
 * clicked on. Prefers the URL persisted with the 0.1.57+ pointer (exact
 * course identity); pre-0.1.57 pointers carry no sourceUrl, so the tab id is
 * the only available signal — same tab means same course there.
 */
function isSameCourse(context, url, tabId) {
  if (context.sourceUrl) {
    if (context.sourceUrl === url) return true;
    const extract = YTD_PLATFORM_VIDEO_ID.extractVideoIdentity;
    return !!(extract(context.sourceUrl) && extract(url)) && !YTD_LEARNING_START.didLearningSourceSwitch(context.sourceUrl, url, extract);
  }
  return context.tabId === tabId;
}

async function handleActionClicked(tab) {
  // Without the "tabs" permission tab.url is only populated when the
  // extension has host access to the page; on unrecognized hosts it is
  // simply absent and we only open the panel.
  if (!tab?.url) {
    console.error("[Learning Digest] icon click ignored: tab.url is empty", tab);
    await recordStartAttempt("tab.url is empty");
    await openPanelQuietly(tab);
    return;
  }
  const recognition = YTD_SOURCE_PLATFORMS.recognizePage(tab.url);
  if (recognition.kind === "none") {
    // Ticket 5.4 (#93): an unrecognized page is a normal place to click the
    // icon, not an extension error — nothing lands on the chrome://extensions
    // error list. The panel still opens, the verdict stays a plain storage
    // breadcrumb, and the panel shows the neutral scope notice (collect
    // remains usable from it).
    await openPanelQuietly(tab);
    recordAuthBreadcrumb("ytd_last_page_scope", {
      outcome: "unrecognized",
      url: tab.url,
    });
    await notifyPanel({ action: "panelNotice", kind: "unrecognizedPage" });
    return;
  }

  // Both privileged calls are issued in the click's task, before ANY await:
  // the panel open needs the live gesture (sidePanel.open validates the
  // gesture when CALLED), and the streamId fetch needs the fresh invocation
  // (0.1.22). The 0.1.22 ordering awaited the fetch first, which let the
  // gesture unwind — the panel then silently failed to open whenever the
  // fetch threw (e.g. an already-active capture on this tab).
  const panelOpening = openPanelQuietly(tab);

  // P6 gate fast path: a cached "unauthorized" verdict means capture cannot
  // start — skip the streamId fetch (it exists only for capture) and leave
  // the learner at the panel, which shows the authorization guide. Unknown
  // verdicts fall through; handleStartLearning runs the authoritative check.
  if (!isAuthorizedCached()) {
    console.log("[Learning Digest] icon click: not authorized, opening the panel only");
    await recordStartAttempt("not authorized: capture blocked (P6 gate)");
    await panelOpening;
    return;
  }

  let streamId = null;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  } catch (error) {
    const message = error?.message || String(error);
    // Re-clicking while this tab is already being captured is an EXPECTED
    // state (the flow continues into "a Session is already active"), not a
    // failure — keep it off the extension error page. Everything else stays
    // loud: handleStartLearning retries and maps real failures to the
    // actionable instruction the panel shows.
    if (/active stream/i.test(message)) {
      console.log(
        "[Learning Digest] early streamId fetch skipped — this tab is already being captured by the active Session.",
      );
    } else {
      console.error(
        "[Learning Digest] early streamId fetch failed:",
        message,
      );
    }
  }
  await panelOpening;

  const existing = await ensureCaptureResumed();
  if (existing) {
    if (isSameCourse(existing, tab.url, tab.id)) {
      console.log("[Learning Digest] icon click: a Session is already active");
      await restorePageBridgeAfterReload(existing.tabId);
      await recordStartAttempt(
        `a Session is already active (${existing.sessionId})`,
      );
      return; // Session already running on this course; the panel shows its state.
    }
    // 0.1.57 course switch: the still-active Session belongs to another
    // lesson (its tab/URL no longer matches). End it WITHOUT the AI report
    // pass and fall through to start a fresh Session for this course below —
    // before this, the stale Session shadowed every new course (its
    // transcript reappeared and the new lesson was never captured).
    console.log(
      "[Learning Digest] icon click on a new course while a Session is active: ending",
      existing.sessionId,
      "and starting fresh for",
      tab.url,
    );
    await recordStartAttempt(
      `course switch: ended ${existing.sessionId} (was active)`,
    );
    await endActiveSession(existing, { reason: "course-switch", report: false });
  }

  // Ticket 5.6 (#95): the tab title rides along so a start-flow auto-favorite
  // (an unmatched page) collects a titled Resource like the panel's collect
  // entry does — the bridge's document title still wins when it reported one.
  const target = collectTargetFromTab(tab);
  if (target?.identity) {
    const history = await readSourceHistory(target);
    if (!history.ok || history.hasArchive) return;
  }
  const result = await handleStartLearning({
    url: tab.url,
    tabId: tab.id,
    streamId,
    title: typeof tab.title === "string" ? tab.title : "",
  });
  if (result && !result.success) {
    // The panel just opened but may still be loading; retry briefly so the
    // failure reason is visible instead of a silently empty session view.
    const payload = { action: "sessionUpdate", startError: result.error };
    for (const delayMs of [0, 600, 1800]) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        await chrome.runtime.sendMessage(payload);
        return;
      } catch (_error) {
        // Panel not ready yet; next retry.
      }
    }
    console.error(
      "[Learning Digest] startLearning failed and the panel never received it:",
      result.error,
    );
  }
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.runtime.openOptionsPage();
});

// ============================================================
// MESSAGE HANDLING
// ============================================================

/**
 * Listen for messages from the side panel.
 * This is like a switchboard — different "actions" trigger different handlers.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // We need to return true to indicate we'll respond asynchronously
  if (message.action === "explainSelection") {
    // Explain selected text through the learning service (ticket 6.6).
    handleExplainSelection(message.selectedText, message.transcriptContext)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.action === "saveNote") {
    handleSaveNote(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "getNotes") {
    // Get all saved notes
    handleGetNotes(message.videoId, message.history)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "deleteNote") {
    // Delete a specific note
    handleDeleteNote(message.noteId)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "openOptions") {
    chrome.runtime.openOptionsPage();
    sendResponse({ success: true });
    return false;
  }

  // --- Authorization gate (P6) and linked logout (P7) ---

  if (message.action === "checkAuth") {
    handleCheckAuth()
      .then(sendResponse)
      .catch((error) =>
        sendResponse({ authorized: false, reason: "unreachable", error: error.message }),
      );
    return true;
  }

  if (message.action === "logout") {
    // P7: the panel's 退出登录 — group-wide revocation, local credential
    // cleanup, capture stop. The panel flips to the guide from the response.
    handleLogout()
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "openAuthPage") {
    handleOpenAuthPage()
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "openResourceDetail") {
    handleOpenResourceDetail(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // --- Collect current page (P8, #58) ---

  if (message.action === "collectCurrentPage") {
    handleCollectCurrentPage()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  if (message.action === "resolveCurrentSource") {
    handleResolveCurrentSource()
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ ok: false, matched: false, message: err.message }),
      );
    return true;
  }

  // --- Learning start (P10, #59): course tab list + 开始学习 ---

  if (message.action === "getCourseTabs") {
    handleGetCourseTabs()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  // --- Library notes (P12, #61) ---

  if (message.action === "saveNoteToLibrary") {
    handleSaveNoteToLibrary(message)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ ok: false, message: err.message }),
      );
    return true;
  }

  if (message.action === "getNoteDraft") {
    handleGetNoteDraft(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, draft: null, message: err.message }));
    return true;
  }

  if (message.action === "discardNoteDraft") {
    handleDiscardNoteDraft(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  if (message.action === "chooseLearningTarget") {
    handleChooseLearningTarget(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  if (message.action === "collectLearningTarget") {
    handleCollectLearningTarget(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  if (message.action === "seekLearningTarget") {
    // P11 (decision 4): 继续学习/从头开始 positioning for the chosen
    // target — seek only, no records touched (试看不落账).
    handleSeekLearningTarget(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "startLearningForTarget") {
    handleStartLearningForTarget(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // --- Session capture (xiaoe-tech Source Platform, #16) ---

  if (message.action === "startLearning") {
    handleStartLearning(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // The panel's 重新获取字幕 recheck: a side-effect-free captions probe on
  // the panel's active tab; the button owns the verdict feedback.
  if (message.action === "recheckCaptions") {
    handleRecheckCaptions(message)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ ok: false, message: err?.message || "字幕检测失败，请稍后重试。" }),
      );
    return true;
  }

  // --- Header page switcher (0.2.34): the 挂载页面 dropdown ---

  if (message.action === "getLearningPages") {
    handleGetLearningPages()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  if (message.action === "switchLearningPage") {
    handleSwitchLearningPage(message)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ ok: false, message: err?.message || "页面切换失败，请重试。" }),
      );
    return true;
  }

  if (message.action === "endLearning") {
    handleEndLearning()
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // --- Ticket 2.7 (#70): 强制转写 + the pending decision's captions branch ---

  if (message.action === "forceTranscribe") {
    handleForceTranscribe()
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "archiveCaptions") {
    handleArchiveCaptionsNow()
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "regenerateReport") {
    // Retry path for a truncated or failed end-of-session global pass (#29).
    handleRegenerateReport(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "getSessionState") {
    handleGetSessionState()
      .then(sendResponse)
      .catch((err) => sendResponse({ active: false, error: err.message }));
    return true;
  }

  if (message.action === "generateCourseSummary") {
    requestCourseSummary({ resourceId: message.resourceId }).then(sendResponse).catch(() => sendResponse({ report: { error: "生成纪要失败，请重试。" } }));
    return true;
  }

  if (message.action === "getSourceHistory") {
    handleGetSourceHistory(message).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.action === "clearSessionRecord") {
    handleClearSessionRecord(message)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "restartFromBeginning") {
    // From the panel's 从头开始 button (0.1.63): forward to the capture tab's
    // page bridge, which rewinds the lesson video to 0:00 and plays.
    handleRestartFromBeginning()
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "mediaPosition") {
    // From the xiaoe page bridge: drives replay/course Segments and the
    // media-end auto-stop. No response needed.
    handleMediaPosition(message, sender).catch((error) =>
      debugLog("[Learning Digest BG] mediaPosition error:", error),
    );
    return false;
  }

  if (message.action === "pageTitle") {
    // From the xiaoe page bridge (#32): the lesson title for the report
    // header. Sent once at page load and again on pagehide, live pages
    // included. No response needed.
    handlePageTitle(message, sender).catch((error) =>
      debugLog("[Learning Digest BG] pageTitle error:", error),
    );
    return false;
  }

  if (message.action === "captureChunk") {
    // Backstop self-cut from the offscreen recorder (worker was asleep).
    handleBackstopChunk(message).catch((error) =>
      // Loud on purpose: a dropped live chunk is otherwise invisible.
      console.error("[Learning Digest] captureChunk handling failed:", error?.message || error),
    );
    return false;
  }

  if (message.action === "captureEnded") {
    // Unsolicited one-shot notice from the offscreen recorder: the capture
    // stream went inactive mid-Session (course tab closed or navigated
    // away). Fire-and-forget, like captureChunk.
    handleCaptureEnded(message, sender).catch((error) =>
      console.error(
        "[Learning Digest] captureEnded handling failed:",
        error?.message || error,
      ),
    );
    return false;
  }

  // Unknown action - still send a response to prevent hanging
  debugLog("[Learning Digest BG] Unknown action:", message.action);
  sendResponse({ success: false, error: "Unknown action" });
  return false;
});

// ============================================================
// EXPLAIN SELECTION
// ============================================================

/**
 * Explains selected text through the learning service's stateless explain
 * endpoint (contract-r4 §7.2; ticket 6.6). The request carries {text,
 * context?} — the server assembles its own prompt (the migrated
 * prompts/explain.md, no video title) and answers {explanation}. A 401
 * routes the P7 credentials-invalidated path; every failure verdict's
 * message is the server's envelope text verbatim (如实呈现).
 *
 * @param {string} selectedText - The text the user selected
 * @param {string} transcriptContext - Surrounding transcript for context
 * @returns {Object} - { success, explanation } or { success: false, error }
 */
async function handleExplainSelection(selectedText, transcriptContext) {
  const body = YTD_PANEL_AI.buildExplainBody({
    text: selectedText,
    context: transcriptContext,
  });
  if (!body) {
    return { success: false, error: "请先选中要解释的文字。" };
  }
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const apiUrl = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, YTD_PANEL_AI.explainPath());
  const outcome = await callPanelAiRoute({ settings, credential, url: apiUrl, method: "POST", body });
  if (outcome.kind === "ok") {
    const explanation = YTD_PANEL_AI.parseExplanation(outcome.data);
    if (explanation) {
      return { success: true, explanation };
    }
    return {
      success: false,
      error: "服务端没有返回可用的解释，请重试。",
    };
  }
  if (outcome.kind === "unauthorized") {
    await handleCredentialsInvalidated("unauthorized");
  }
  return { success: false, error: outcome.message };
}

// ============================================================
// NOTE MANAGEMENT
// ============================================================

/**
 * Saves a note for the current Session. The side panel supplies the exact
 * selected transcript text, which is stored directly without an AI cleanup
 * request.
 */
async function handleSaveNote({
  sessionId, videoUrl, videoId, timestamp, videoTitle, channelName, selectedText, clientRequestId,
}) {
  try {
    const text = typeof selectedText === "string" ? selectedText.trim() : "";
    const positionMs = YTD_NOTES.positionMsFromSeconds(timestamp);
    if (!text || positionMs === null) {
      return { success: false, error: "无法读取选文或时间戳，请重新选择。" };
    }
    const auth = await gateForPanelAction();
    const credential = await readStoredAuthCredential();
    if (!auth.authorized || !credential) {
      return { success: false, error: "请先关联学习库账号，再保存笔记。" };
    }
    const settings = await getSettings();
    let resourceId;
    let sourceId;
    if (typeof sessionId === "string" && sessionId) {
      const course = await resolveCourseNoteSession(sessionId, { settings, credential });
      if (!course.ok) return { success: false, error: course.message };
      ({ resourceId, sourceId } = course.view);
      videoTitle = course.title || videoTitle;
    } else if (videoUrl) {
      const target = collectTargetFromTab({ url: videoUrl, title: videoTitle });
      const result = await resolveSourceForTab({ target });
      if (!result.ok) return { success: false, error: result.message };
      if (result.matched) {
        resourceId = result.resource?.id;
        sourceId = result.source?.id;
      }
    }
    if (!resourceId || !sourceId) {
      return { success: false, error: "找不到该逐字稿对应的学习库课程，请确认课程已收藏。" };
    }
    const requestBody = YTD_NOTES.buildNoteRequest({ clientRequestId, text, sourceId, positionMs });
    if (!requestBody) return { success: false, error: "笔记内容不完整，请重新选择。" };
    const url = YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, YTD_NOTES.buildNotesPath(resourceId));
    const result = await postLibraryNote(url, credential, { ...requestBody, kind: "excerpt" });
    if (!result) return { success: false, error: "无法确认学习库已保存，请重试。" };
    if (!result.ok) {
      if (result.unauthorized) await handleCredentialsInvalidated("unauthorized");
      return { success: false, error: result.message };
    }

    const note = await cacheSavedLibraryNote(result.note, credential, {
      videoId, videoTitle, channelName, positionMs,
    });
    return { success: true, note };
  } catch (error) {
    console.error("[Learning Digest] Save note error:", error?.message || error);
    return { success: false, error: "无法连接学习服务，请稍后重试。" };
  }
}

async function cacheSavedLibraryNote(saved, credential, { videoId, videoTitle, channelName, positionMs }) {
  const timestampSeconds = positionMs === null ? null : positionMs / 1000;
  const note = {
    id: saved.id,
    libraryAccount: credential.accountId || credential.email,
    sourceId: saved.sourceId,
    videoId,
    videoTitle: typeof videoTitle === "string" ? videoTitle.slice(0, 500) : "未命名课程",
    channelName: typeof channelName === "string" ? channelName.slice(0, 300) : "",
    timestamp: timestampSeconds === null ? "" : YTD_SPEECH_TRANSCRIPTION.formatTimestamp(timestampSeconds),
    timestampSeconds,
    text: saved.text,
    rawText: saved.text,
    createdAt: Date.now(),
  };
  if (note.libraryAccount) {
    await saveNoteToStorage(note).catch((error) => {
      console.warn("[Learning Digest] 无法刷新侧栏笔记缓存:", error?.message || error);
    });
  }
  chrome.runtime.sendMessage({ action: "noteSaved", note }).catch(() => {});
  return note;
}

/**
 * Saves a note to chrome.storage.local
 */
async function saveNoteToStorage(note) {
  const result = await chrome.storage.local.get("ytd_notes");
  const notes = (result.ytd_notes || []).filter((entry) => entry.id !== note.id);
  notes.unshift(note); // Add to beginning (newest first)

  // Keep only last 100 notes to prevent storage bloat
  if (notes.length > 100) {
    notes.splice(100);
  }

  await chrome.storage.local.set({ ytd_notes: notes });
}

/**
 * Gets notes from storage, optionally filtered by session ID
 */
function libraryNoteForPanel(note, videoId, sourceId, title) {
  const seconds = Number.isFinite(note.positionMs) ? note.positionMs / 1000 : null;
  return { ...note, libraryAccount: true,
    videoId: sourceId && note.sourceId === sourceId ? videoId : null, videoTitle: title,
    timestampSeconds: seconds, timestamp: seconds === null ? "" : YTD_SPEECH_TRANSCRIPTION.formatTimestamp(seconds) };
}

async function handleGetNotes(videoId, history) {
  try {
    const result = await chrome.storage.local.get("ytd_notes");
    const credential = await readStoredAuthCredential();
    const account = credential?.accountId || credential?.email;
    let notes = (result.ytd_notes || []).filter((note) => !note.libraryAccount || note.libraryAccount === account);

    if (credential && (history?.resourceId || !videoId)) {
      const settings = await getSettings();
      const path = history?.resourceId ? `/v1/resources/${encodeURIComponent(history.resourceId)}` : "/v1/notes";
      const outcome = await callPanelAiRoute({ credential, method: "GET", url: YTD_AUTH_GATE.buildApiUrl(settings.apiBaseUrl, path) });
      if (outcome.kind === "unauthorized") {
        await handleCredentialsInvalidated("unauthorized");
        return { success: false };
      }
      if (outcome.kind === "ok" && Array.isArray(outcome.data?.notes)) {
        const cached = new Map(notes.map((note) => [note.id, note]));
        const serverNotes = outcome.data.notes.map((note) => {
          const local = cached.get(note.id);
          return libraryNoteForPanel(note, videoId || local?.videoId, history?.sourceId || local?.sourceId,
            outcome.data.resource?.title || local?.videoTitle || "学习笔记");
        });
        return { success: true, notes: history ? serverNotes.reverse() : [...serverNotes, ...notes.filter((note) => !note.libraryAccount)] };
      }
      if (history) return { success: false };
    }

    if (videoId) {
      notes = notes.filter((n) => n.videoId === videoId);
    }

    return { success: true, notes };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Deletes a note by ID
 */
async function handleDeleteNote(noteId) {
  try {
    const result = await chrome.storage.local.get("ytd_notes");
    let notes = result.ytd_notes || [];
    notes = notes.filter((n) => n.id !== noteId || n.libraryAccount);
    await chrome.storage.local.set({ ytd_notes: notes });
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}


// Pure validators are exposed for the repository's Node tests only.
globalThis.__YTD_TRANSLATION_TESTING__ = {
  handleSaveNote,
  // Ticket 6.6: the panel AI wiring — the explain call, the rolling-summary
  // tick and the digest pass. See tests/panel-ai.test.js (the pure client)
  // and tests/background-capture.test.js (the capture wiring).
  handleExplainSelection,
  maybeRunTopicTick,
  fetchSessionOverview,
  requestCourseSummary,
  handleRegenerateReport,
  // Session capture orchestration (provider-aware start gate, resume
  // settlement of interrupted Segments) — see tests/background-capture.test.js.
  handleStartLearning,
  handleEndLearning,
  // 重新获取字幕 recheck (panel header button): the side-effect-free
  // captions probe — see tests/plugin-recheck-captions.test.js.
  handleRecheckCaptions,
  // Header 页面切换 dropdown (0.2.34): the passive learning-page list and
  // the jump / course-switch 挂载 switch — see tests/plugin-page-switcher.test.js.
  handleGetLearningPages,
  handleSwitchLearningPage,
  handleForceTranscribe,
  handleArchiveCaptionsNow,
  handleGetSessionState,
  handleGetSourceHistory,
  handleClearSessionRecord,
  handleRestartFromBeginning,
  handleActionClicked,
  handlePageTitle,
  // P12 library notes: the save-note handler (the bridge getMediaPosition
  // sample rides inside it) — see tests/plugin-note-timestamp.test.js.
  handleSaveNoteToLibrary,
  // Authorization gate (P6): the probe, the authorization-page opener and
  // the link code exchange — see tests/plugin-auth-flow.test.js.
  checkAuthNow,
  handleOpenAuthPage,
  handleOpenResourceDetail,
  handleLinkCodeCaptured,
  // Linked logout (P7): the explicit 退出登录, the credentialsInvalidated
  // stop path (P10's progress-write 401s will drive it) and the gate-check
  // composition — see tests/plugin-logout.test.js.
  handleLogout,
  handleCredentialsInvalidated,
  handleCheckAuth,
  // Collect current page (P8, #58): the favorite POST and the read-only
  // resolve probe for the learner's active tab — see
  // tests/plugin-collect-flow.test.js.
  handleCollectCurrentPage,
  handleResolveCurrentSource,
  // Learning start (P10, #59): the course tab list, the locked learning
  // target and the real-time progress writes — see
  // tests/plugin-learning-start-flow.test.js.
  handleGetCourseTabs,
  handleChooseLearningTarget,
  handleCollectLearningTarget,
  handleSeekLearningTarget,
  handleStartLearningForTarget,
  // Site capabilities (ticket 6.3, #88): the refresh helper and the store
  // view — see tests/plugin-site-capabilities-flow.test.js and
  // tests/site-capabilities.test.js.
  refreshSiteCapabilities,
  capabilityStore,
  handleProgressAuthLoss,
  // P11 finish triggers (#60): the recording tab closed / navigated to a
  // different video or episode — see tests/plugin-learning-start-flow.test.js.
  handleTabRemoved,
  handleTabNavigated,
  // Timeline anchoring + seek-awareness (#48): the bridge's position stream
  // drives the probe window, the anchor transition, seek cuts and the
  // Plan A re-listen retries — see tests/background-capture.test.js.
  handleMediaPosition,
  // Capture death (#captureEnded): the offscreen recorder's one-shot notice
  // that its stream went inactive; see tests/background-capture.test.js.
  handleCaptureEnded,
  // Ticket 2.4 (#67): the ASR archive pipeline — the segment upload and the
  // transcript poll adoption the wiring tests drive directly; see
  // tests/plugin-transcript-pipeline-flow.test.js. The poll hook resumes the
  // context (or builds it from the pointer) and takes one beat — the #48
  // capture tests drive it after uploads so the echoed server view lands.
  dispatchSegment,
  pollServerTranscript,
  pollTranscriptForTest: async () => {
    const context = await ensureCaptureResumed();
    if (context && !context.ended) await pollTranscriptNow(context);
  },
  readLastStartFailure: () => chrome.storage.local.get("ytd_last_start_failure"),
};

// ============================================================
// SESSION CAPTURE ORCHESTRATION (xiaoe-tech Source Platform)
// ============================================================
//
// The thin browser layer in front of the pure pieces:
// session-pipeline.js (state machine), session-segmenter.js (timing math),
// source-platforms.js (URL recognition), transcript-pipeline.js (the D11
// segment upload) and session-archive.js (the Session contract client),
// session-persistence.js (incremental snapshots). Everything timed or
// browser-bound lives here so the core modules stay pure and unit-tested.
//
// Shape: one active capture at a time. The capture context lives in memory
// and is mirrored to storage under ACTIVE_CAPTURE_KEY so a service-worker
// restart (or browser restart) can rebuild mid-Session without
// re-transcribing done Segments.

const ACTIVE_CAPTURE_KEY = "ytd_active_capture";
const LIVE_TICK_MS = 1000;

/**
 * #48 timeline anchoring: a wallclock Session probes for a bridged media
 * position for this long after its start. The first valid position anchors
 * the Session to the video timeline; a lapsed window stays wallclock for
 * the whole Session (the timeline never switches mid-Session).
 */
const PROBE_WINDOW_MS = 10_000;

/**
 * Forward-drag threshold: a position jump larger than this within one bridge
 * report is a drag (cut at the seek point, jump the cursor, mark the gap).
 * The page bridge's seeking/seeked events are the primary detector and fire
 * for any drag size; this constant is only the fallback for a lost event.
 * Backward moves always count as drags. 3s: shorter than any lesson
 * Segment, long enough to swallow ordinary player jitter.
 */
const FORWARD_DRAG_THRESHOLD_SECONDS = 3;

/** @type {object|null} in-memory capture context, rebuilt from storage on wake. */
let captureContext = null;

/**
 * The Session that ended last, kept for the regenerateReport fast path. A
 * service-worker restart loses it; the storage scan in
 * resolveReportTargetSessionId is the durable fallback.
 */
let lastEndedSessionId = null;

async function sendOffscreen(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    // USER_MEDIA for the getUserMedia recorder; AUDIO_PLAYBACK so the
    // offscreen loopback that keeps the captured lesson audible is allowed
    // without a user gesture (autoplay policy exemption for offscreen docs).
    reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
    justification: "Records the course tab's audio and plays it back so the learner can still hear the lesson while it is being captured.",
  });
}

function broadcastSession(state, extra = {}) {
  try {
    chrome.runtime
      .sendMessage({ action: "sessionUpdate", sessionId: state.sessionId, state, ...extra })
      .catch(() => {});
  } catch (_error) {
    // Side panel closed; the snapshot in storage is the durable record.
  }
}

async function persistContextPointer(context) {
  // Session metadata only — the API credential is re-read from storage on
  // rebuild and is never duplicated here. cursorSeconds (#48) carries the
  // segmenter cursor across a restart for the two cases where it runs ahead
  // of the persisted Segments: the mid-video anchor and the seek-forward
  // jump (the skipped range produces no Segment records).
  // summaryCursorSeconds (ticket 6.6) keeps the rolling-summary debounce
  // pace across a restart; the overview itself re-reads from the server.
  await chrome.storage.local.set({
    [ACTIVE_CAPTURE_KEY]: {
      sessionId: context.sessionId,
      tabId: context.tabId,
      platformId: context.platformId,
      kind: context.kind,
      timestampKind: context.timestampKind,
      startedAtMs: context.startedAtMs,
      segmentLengthSeconds: context.segmentLengthSeconds,
      capturePath: context.capturePath,
      serverSessionId: context.serverSessionId,
      pageTitle: context.pageTitle,
      sourceUrl: context.sourceUrl ?? null,
      cursorSeconds: context.segmenter ? context.segmenter.emittedUpTo : 0,
      summaryCursorSeconds: Math.max(0, Math.floor(Number(context.summaryCursorSeconds) || 0)),
    },
  });
}

async function readContextPointer() {
  const stored = await chrome.storage.local.get(ACTIVE_CAPTURE_KEY);
  return stored[ACTIVE_CAPTURE_KEY] || null;
}

async function clearContextPointer() {
  await chrome.storage.local.remove(ACTIVE_CAPTURE_KEY);
}

/**
 * The Session timeline position (seconds from Session start) that capture
 * has reached: the end of the last persisted Segment. This is where a
 * rebuilt segmenter resumes, so a Segment still pending whose range ends at
 * or before this cursor can never be dispatched again.
 */
function segmentsEndSeconds(state) {
  return state.segments.reduce(
    (end, segment) => Math.max(end, segment.start + segment.duration),
    0,
  );
}

/**
 * The in-memory capture context, one shape for both creation sites. The
 * factory owns every field's default so handleStartLearning (fresh Session)
 * and ensureCaptureResumed (rebuilt from storage) cannot drift apart.
 *
 * @param {object} parts - the per-site values
 * @param {string} parts.sessionId
 * @param {number} parts.tabId
 * @param {string} parts.platformId
 * @param {string} parts.kind
 * @param {string} parts.timestampKind
 * @param {number} parts.startedAtMs - wall-clock Session start
 * @param {number} parts.segmentLengthSeconds
 * @param {string} [parts.pageTitle] - page title reported by the bridge (#32)
 * @param {string} [parts.sourceUrl] - URL of the page the Session was started
 *   on (0.1.57): the icon-click flow compares it to detect a course switch
 *   and auto-end the stale Session; absent on pre-0.1.57 pointers
 * @param {object} parts.state - Session state from session-pipeline.js
 * @param {object} parts.segmenter - scheduler from session-segmenter.js
 * @param {"asr"|"captions"} [parts.capturePath] - the transcript path this
 *   Session runs on (Ticket 2.5): "captions" means the direct-archive path
 *   (no capture machinery, no Speech Provider, zero ASR); default "asr"
 *   keeps the pre-2.5 capture behavior byte-identical
 * @param {string|null} [parts.serverSessionId] - the server Session id
 *   (contract-r2 §3.1) the captions path archives against; null when the
 *   path never created one
 */
function createCaptureContext({
  sessionId,
  tabId,
  platformId,
  kind,
  timestampKind,
  startedAtMs,
  segmentLengthSeconds,
  pageTitle,
  sourceUrl,
  state,
  segmenter,
  capturePath,
  serverSessionId,
}) {
  return {
    sessionId,
    tabId,
    platformId,
    kind,
    timestampKind,
    startedAtMs,
    segmentLengthSeconds,
    // Ticket 2.5 (#68): the transcript path. "captions" skips every capture
    // scheduler/report branch; "asr" is the D10 server-side pipeline.
    capturePath: capturePath === "captions" ? "captions" : "asr",
    // The server Session (contract-r2 §3.1) both paths archive against:
    // captions archives directly, asr uploads audio Segments (ticket 2.4).
    serverSessionId:
      typeof serverSessionId === "string" && serverSessionId ? serverSessionId : null,
    // Absent until the bridge reports the page title; first write wins.
    pageTitle,
    // 0.1.57: the page URL the Session was started on, persisted with the
    // pointer so a worker restart can still tell course-switch from re-click.
    sourceUrl: typeof sourceUrl === "string" ? sourceUrl : null,
    state,
    segmenter,
    // The last position seen on the active timeline. A rebuilt context
    // resumes at the segmenter cursor (which already includes a #48 anchor
    // or seek jump carried by the pointer), so the first tick after a
    // restart never reads as a seek from 0.
    lastPosition: segmenter.emittedUpTo,
    // Drag-detection baseline: false until the first bridged position arms
    // it, so a Session opened mid-video never reads its first report as a
    // drag from 0 (the 3s fallback threshold would fire on any start
    // position). A rebuilt context resumes from the persisted cursor (> 0
    // once anything was captured), so restarts arm immediately.
    seekBaselineArmed: segmenter.emittedUpTo > 0,
    // The last VIDEO position the page bridge reported, updated on
    // every bridged report; null until the first report lands — never
    // persisted, a rebuilt context re-learns it within one bridge tick.
    lastVideoPosition: null,
    pendingChunks: [],
    // Ticket 2.4 (#67): once true, no further Segment uploads this Session
    // (the origin locked to captions, the server Session finished or
    // vanished under us) — the truth is surfaced once, then respected.
    transcriptStopped: false,
    transcriptTimer: null,
    transcriptBackoffFailures: 0,
    // The §3.5 terminal state (finished view with nothing pending) flips
    // this once: the schedule chain honors it and stands down — a re-arm
    // after the terminal beat (pollTranscriptNow's own) must not resurrect
    // a poll whose archive is final (状态单调).
    transcriptPollDone: false,
    liveTimer: null,
    summaryTimer: null,
    // #48 probe window deadline (ms): set only for a FRESH wallclock Session
    // (in handleStartLearning). A resumed wallclock Session never probes —
    // its wallclock Segments are already on the timeline and anchoring would
    // mix timelines. Anchoring (or lapsing) sets it back to null.
    probeDeadlineMs: null,
    // #48 Plan A re-listen state: non-null while playback is below the
    // segmenter cursor (re-watching covered ranges). frontier is the cursor
    // where new content resumes; attempted holds the failed Segment ids
    // already retried during this pass so each retries at most once.
    relisten: null,
    // #48 retry watch: the failed Segment whose range playback is currently
    // re-covering, {segmentId, start, end}; the retry cut fires at end.
    retryWatch: null,
    // #48 hole-fill watch: the gapSkipped hole playback is currently
    // re-watching, {filledStart, windowStart, windowEnd, holeEnd} — the fill
    // Segment over [windowStart, windowEnd] dispatches when playback crosses
    // windowEnd, and holeEnd rides the watch because the marker shrinks as
    // fills land and no longer reports the hole's extent. Memory-only like
    // retryWatch: a rebuilt context re-arms on the next below-cursor
    // position inside the (shrunken) marker.
    fillWatch: null,
    // True while a fill Segment's cut/transcription is in flight; bridge
    // ticks arriving meanwhile must not arm an overlapping fill pass.
    fillInFlight: false,
    // One Topic tick at a time; a fresh or resumed Session simply waits for
    // the first timer fire, where the content-driven trigger decides.
    summaryInFlight: false,
    // Ticket 6.6: the server-side rolling summary. `summaryCursorSeconds`
    // is the client copy of the server's coverage position (overview.
    // lastCoveredMs in panel seconds) — it paces the tick POSTs only; the
    // server's Topics are the real timeline. `overview` holds the adopted
    // live Topic timeline (mapped to panel seconds) the panel renders.
    summaryCursorSeconds: 0,
    overview: null,
    ended: false,
  };
}

/**
 * The captureStart payload for the offscreen document, one builder for both
 * call sites (handleStartLearning's fresh Session and
 * ensureCaptureResumed's mid-Session restart) so a resumed Session can
 * never drift from a fresh one. The recorder cuts Segments on this mode's
 * cadence; transcription is server-side (ticket 2.4) and never rides the
 * message.
 */
function buildCaptureStartMessage(context, streamId) {
  return {
    action: "captureStart",
    streamId,
    segmentLengthSeconds: context.segmentLengthSeconds,
    mode: context.timestampKind === "wallclock" ? "wallclock" : "video",
    ...(context.platformId === "xiaoyuzhou" ? { startPaused: true } : {}),
  };
}

/**
 * Rebuilds the in-memory capture context after a service-worker restart.
 * Resume is exactly the #12 contract: load the snapshot, resumeFromSnapshot,
 * keep feeding events — done Segments are never re-transcribed.
 */
async function ensureCaptureResumed() {
  if (captureContext) return captureContext;
  const pointer = await readContextPointer();
  if (!pointer) return null;
  const snapshot = await YTD_SESSION_PERSISTENCE.loadSessionSnapshot(
    chrome.storage.local,
    pointer.sessionId,
  );
  if (!snapshot) {
    await clearContextPointer();
    return null;
  }
  const state = YTD_SESSION_PIPELINE.resumeFromSnapshot(snapshot);
  if (state.status !== "active") {
    await clearContextPointer();
    return null;
  }

  // Segments captured but never transcribed when the previous worker died
  // were in flight; the rebuilt segmenter starts past them, so settle them
  // as failed here. Each one emits its [语音转录失败] marker record, closing
  // the transcript hole with a visible annotation instead of a silent gap.
  let resumedState = YTD_SESSION_PIPELINE.settleInterruptedSegments(state);
  if (resumedState !== state) {
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(
      chrome.storage.local,
      resumedState,
    );
  }

  const settings = await getSettings();
  const context = createCaptureContext({
    ...pointer,
    // The rolling-summary debounce cursor survives the restart in the
    // pointer (ticket 6.6); the adopted overview re-reads from the server.
    summaryCursorSeconds: pointer.summaryCursorSeconds ?? 0,
    state: resumedState,
    segmenter: YTD_SEGMENTER.createSegmenter({
      segmentLengthSeconds: pointer.segmentLengthSeconds,
      // The cursor can run ahead of the persisted Segments after a #48
      // mid-video anchor or seek-forward jump (the skipped range produces
      // no Segment records); the pointer carries it across the restart.
      startAt: Math.max(
        segmentsEndSeconds(resumedState),
        Math.floor(Number(pointer.cursorSeconds) || 0),
      ),
      startIndex: resumedState.segments.length,
    }),
  });
  void settings;
  // A resumed context always carries a meaningful drag-detection baseline
  // (the persisted cursor): the first post-restart report must detect
  // drags, not arm the baseline.
  context.seekBaselineArmed = true;
  captureContext = context;
  // P10: a recording Session that survived a worker restart keeps its
  // progress writer (and its optimistic-concurrency revision) — the
  // persisted learning target is the durable state.
  await rebuildProgressTracking(context);

  // The offscreen recorder survives a worker restart but not a browser
  // restart; only the latter needs a fresh capture stream. The captions
  // path (Ticket 2.5) runs no capture machinery at all — 全程零 ASR.
  if (
    context.capturePath !== "captions" &&
    !(await chrome.offscreen.hasDocument())
  ) {
    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({
        targetTabId: context.tabId,
      });
      await ensureOffscreen();
      const started = await sendOffscreen(
        buildCaptureStartMessage(context, streamId),
      );
      if (!started?.success) throw new Error(started?.error || "capture restart failed");
    } catch (error) {
      // Without the tab (closed or navigated away) capture cannot restart;
      // the Session stays resumable the moment the learner returns. Loud on
      // purpose: this is also the zombie-Session path — the pointer stays
      // active while nothing records, and every icon click then hits
      // "already active" with no visible reason.
      console.error(
        "[Learning Digest] capture restart failed (Session stays active without audio):",
        error?.message || error,
      );
    }
  }
  // The live tick exists to feed the scheduler on the wallclock timeline.
  if (context.timestampKind === "wallclock") {
    startLiveTimer(context);
  }
  // The captions path runs no capture machinery and no Topic ticks: its
  // transcript is the polled server view, so only the poll re-arms. The ASR
  // path (ticket 2.4) resumes BOTH: the segment scheduler feeding the
  // archive upload, and the transcript poll (its first beat re-syncs the
  // view the dying worker last saw).
  if (context.capturePath === "captions") {
    startTranscriptPoll(context);
  } else {
    // ASR: the poll re-arms first (a fresh worker must re-sync the view
    // before the first new beat elapses) and the Topic tick backstop arms
    // as on any capture Session.
    startTranscriptPoll(context);
    startSummaryTimer(context);
  }
  // Ticket 6.6: re-adopt the server's Topic timeline for the resumed
  // Session (quiet when none exists yet) so the reopened panel converges
  // on the ticks the previous worker already made. Awaited: the first
  // state poll must already carry the adopted overview.
  try {
    await fetchSessionOverview(context);
  } catch (error) {
    debugLog("[Learning Digest BG] overview resume read failed:", error);
  }
  console.log(`[Learning Digest] 采集已恢复: session=${context.sessionId} kind=${context.kind}`);
  return context;
}

/**
 * The panel's 从头开始 button (0.1.63): rewinds the lesson to 0:00 so an
 * autoplay-started course transcribes from the true beginning instead of
 * losing its first grid cell to the mid-video anchor's upward snap. The
 * rewind itself rides the existing bridge (seek events report the new
 * position immediately); the re-listen path keeps covered ranges free of
 * duplicates when the button is pressed mid-Session.
 */
async function handleRestartFromBeginning() {
  const context = await ensureCaptureResumed();
  if (!context || context.ended) {
    return { success: false, error: "当前没有进行中的转写会话" };
  }
  if (context.kind === "live") {
    return { success: false, error: "直播没有时间轴，无法从头播放" };
  }
  try {
    // 0.1.65: a late-detected live replay may have anchored at 0:15 (or any
    // later grid point) while still having no captured Segments. Merely
    // rewinding the player leaves the scheduler at that anchor, so playback
    // from 0:00 is treated as re-listening and the prefix is never captured.
    // For a genuinely empty segment Session, reopen the prefix at zero before
    // the bridge's seek events arrive. Sessions with existing coverage keep
    // the normal re-listen/no-duplicate behavior.
    if (
      context.state.segments.length === 0 &&
      context.state.transcriptRecords.length === 0
    ) {
      await discardRecordedAudio(context);
      context.segmenter = YTD_SEGMENTER.createSegmenter({
        segmentLengthSeconds: context.segmentLengthSeconds,
        startAt: 0,
        startIndex: 0,
      });
      context.lastPosition = 0;
      context.relisten = null;
      context.retryWatch = null;
      context.fillWatch = null;
      context.fillInFlight = false;
      context.seekBaselineArmed = false;
      await persistContextPointer(context);
    }
    const result = await chrome.tabs.sendMessage(context.tabId, {
      action: "restartFromBeginning",
    });
    if (result?.success) return { success: true };
    return {
      success: false,
      error: result?.error || "页面上没有找到可控制的视频，请刷新课程页后重试",
    };
  } catch (_error) {
    // No bridge on the tab (closed, navigated, or an iframe-only player):
    // the honest failure tells the learner what to do next.
    return { success: false, error: "课程页桥接不可用，请刷新课程页后重试" };
  }
}

function startLiveTimer(context) {
  context.liveTimer = setInterval(() => {
    feedPosition(context, (Date.now() - context.startedAtMs) / 1000);
  }, LIVE_TICK_MS);
}

/**
 * Feeds the scheduler one position reading (video position for replay and
 * course pages, wall-clock elapsed for live) and dispatches whatever
 * Segments completed. Feeding is idempotent: the scheduler's cursor only
 * moves forward.
 */
function feedPosition(context, positionSeconds) {
  if (context.ended) return;
  context.lastPosition = Math.max(context.lastPosition, positionSeconds);
  for (const segment of context.segmenter.recordPosition(positionSeconds)) {
    void dispatchSegment(context, segment);
  }
}

/**
 * The data URL's base64 payload and MIME — the recorder already encoded the
 * Segment (D11 transports exactly that base64), so no re-encoding happens.
 */
function dataUrlParts(dataUrl, fallbackMime = "audio/webm") {
  const [header, base64] = String(dataUrl).split(",");
  const mime = /data:([^;]+)/.exec(header)?.[1] || fallbackMime;
  return { mime, base64: base64 || "" };
}

/**
 * The server-side transcript adopter (ticket 2.4): the polled §3.5 view is
 * the source of truth for what the Worker produced. session-archive.js's
 * mappers turn it into the seconds-based rows and pending Segments the
 * state machine (transcriptViewUpdated) and the panel already render. No-op
 * when nothing changed, so the poll never churns storage or the panel.
 */
async function adoptAsrTranscriptView(context, view) {
  const records = YTD_SESSION_ARCHIVE.transcriptViewToTranscriptRecords(view);
  const pendingSegments = YTD_SESSION_ARCHIVE.transcriptViewToPendingSegments(view);
  const before = context.state;
  context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
    type: "transcriptViewUpdated",
    origin: view.origin,
    records,
    pendingSegments,
  });
  if (context.state === before) return;
  await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
  broadcastSession(context.state);
}

/**
 * One Segment end to end (ticket 2.4, D10/D11): append it to the Session,
 * cut its audio from the recorder (consuming any backstop chunk first), and
 * upload it to the API as a D11 audio-segment — the Worker transcribes it
 * server-side and the transcript poll lands the result. The upload replays
 * byte-for-byte on network failures (the (sessionId, segmentIndex) key is
 * idempotent) and the terminal verdicts stop or surface honestly:
 *
 * - 409 transcript_origin_conflict: the Session locked to the captions path
 *   (D15, 2.5's scenario) — the server's message is surfaced verbatim and
 *   no further audio uploads this Session;
 * - 409 session_already_finished: closed under us — same stop;
 * - 401: the P7 credentials-invalidated handoff ends the Session;
 * - 404 (D2): not our Session — stop;
 * - validation/network: the Segment fails locally (its marker keeps the
 *   bookkeeping honest) and the reason is loud in the console.
 *
 * Every transition is persisted and broadcast so a close at any point loses
 * at most the in-flight Segment. Retry dispatches (#48) pass an explicit
 * segmentId — the FAILED Segment's own id, whose index the server never
 * stored (a failed upload left nothing behind) — so the re-watched audio
 * uploads fresh under that free index.
 *
 * @returns {Promise<boolean>} true when the Segment was accepted by the API
 *   — hole-fill callers shrink the skipped marker only on this outcome, so
 *   a failed fill never swallows the hole it was filling.
 */
async function dispatchSegment(context, segment, segmentId = `seg-${segment.index}`) {
  context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
    type: "segmentCaptured",
    segment: { id: segmentId, start: segment.start, duration: segment.duration },
  });
  await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
  broadcastSession(context.state);

  const settleFailed = async () => {
    context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
      type: "transcribeFailed",
      segmentId,
    });
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
    broadcastSession(context.state);
    return false;
  };

  // No server Session (the start could not create one) or a pipeline that
  // stopped under us: the Segment is recorded for bookkeeping only — its
  // audio is discarded without a pointless recorder cut.
  if (!context.serverSessionId || context.transcriptStopped) {
    await discardRecordedAudio(context);
    return settleFailed();
  }

  try {
    const queued = context.pendingChunks.shift();
    const cut = queued || (await sendOffscreen({ action: "captureCut" }));
    if (!cut || cut.error) throw new Error(cut?.error || "no audio chunk");
    const { base64 } = dataUrlParts(cut.dataUrl, cut.mimeType);
    // The server-side ordinal is this Segment's position in the Session
    // state (stable across worker restarts, unique per dispatch — fill and
    // retry Segments occupy their own positions like any other).
    const segmentIndex = context.state.segments.findIndex(
      (candidate) => candidate.id === segmentId,
    );
    const body = YTD_TRANSCRIPT_PIPELINE.buildAudioSegmentBody({
      segmentIndex: Math.max(0, segmentIndex),
      startSeconds: segment.start,
      durationSeconds: segment.duration,
      audioBase64: base64,
      audioMimeType:
        typeof cut.mimeType === "string" && cut.mimeType ? cut.mimeType : "audio/webm",
    });
    if (!body) throw new Error("音频段超出契约校验范围");
    const settings = await getSettings();
    const credential = await readStoredAuthCredential();
    const verdict = await YTD_TRANSCRIPT_PIPELINE.uploadAudioSegment({
      fetchImpl: fetch,
      apiBaseUrl: settings.apiBaseUrl,
      token: credential?.token || "",
      sessionId: context.serverSessionId,
      body,
    });
    if (verdict.kind === "ok") {
      // The server owns the text now: the Segment settles done locally with
      // no records — the transcript poll lands the Worker's rows.
      context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
        type: "transcribeOk",
        segmentId,
        records: [],
      });
      await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
      broadcastSession(context.state);
      return true;
    }
    if (verdict.kind === "originConflict" || verdict.kind === "finished" || verdict.kind === "notFound") {
      // 如实呈现: the server's own message, then the pipeline stands down —
      // no further audio uploads this Session. The transcript poll keeps
      // running so the tab renders whichever side owns the view now.
      context.transcriptStopped = true;
      broadcastSession(context.state, { captureNotice: verdict.message });
      return settleFailed();
    }
    if (verdict.kind === "unauthorized") {
      await settleFailed();
      // P7 handoff: the linked-logout path stops the capture and re-gates
      // the panel (the poll's own 401 rides the same hook).
      void handleCredentialsInvalidated("unauthorized");
      return false;
    }
    // invalid / network: the Segment is poison (its body broke the contract)
    // or the network budget ran out. Loud on purpose: this console.error is
    // the only place the reason surfaces; the panel sees the Segment vanish
    // from the transcript rather than a made-up state.
    console.error(
      `[Learning Digest] Segment ${segmentId} upload failed (${verdict.kind}):`,
      verdict.message,
    );
    if (verdict.kind === "network") {
      broadcastSession(context.state, {
        captureNotice: "有音频段多次上传失败，该段可能缺失于逐字稿中。",
      });
    }
    return settleFailed();
  } catch (error) {
    console.error(
      `[Learning Digest] Segment ${segmentId} upload failed:`,
      error?.message || error,
    );
    return settleFailed();
  }
}

/**
 * Persisted breadcrumb for every reason a click did not produce a running
 * capture: ignored clicks, already-active, and start failures all land in
 * ytd_last_start_failure, so one storage read reconstructs the outcome even
 * when the console and panel are attached to dead contexts. The first
 * parameter is `reason` because it carries non-error outcomes too (an
 * already-active Session is not a failure); the persisted field stays
 * `error` for the diagnostics shape.
 */
async function recordStartAttempt(reason, sessionId = null) {
  try {
    await chrome.storage.local.set({
      ytd_last_start_failure: { at: Date.now(), sessionId, error: reason },
    });
  } catch (_error) {
    // Storage unavailable (context invalidated); nothing to do.
  }
}

/**
 * The captions probe shared by the start flow and the panel's 重新获取字幕
 * recheck: the live player caption source, the direct bridge read, and (for
 * youtube) the PO-token authorized re-read when the direct answer is
 * gate-emptied or timed out. Purely a page-side observation — no Session,
 * no archive, no favorites side effects; the caller owns what the verdict
 * starts. The caller passes its own recognition so the probe never
 * re-recognizes a URL the caller already classified.
 */
async function probeCaptionsForTab(tabId, url, recognition) {
  // Ticket 2.7: the coverage check runs over the studied interval — the
  // media position the learner resumes into and the video's duration.
  // Unknown interval (live stream, unloaded player, dead bridge) → no
  // coverage block → the captions archive exactly as 2.5 shipped.
  const coverageInterval = await probeCoverageInterval(tabId);
  const videoIdentity = YTD_PLATFORM_VIDEO_ID.extractVideoIdentity(url);
  const captionSource = videoIdentity?.platformVideoId
    ? recognition.platformId === "bilibili"
      ? await readBilibiliLiveCaptionSource(tabId, videoIdentity.platformVideoId)
      : await readYouTubeLiveCaptionSource(tabId, videoIdentity.platformVideoId)
    : null;
  let captions =
    captionSource?.source === "subtitle_web_view" && recognition.platformId === "bilibili"
      ? await readBilibiliWorkerCaptions(captionSource, coverageInterval)
      : await readTabCaptions(
          tabId,
          recognition.platformId,
          coverageInterval,
          null,
          captionSource,
        );
  // Ticket 5.7 (#96): the PO-token retry — a direct read that found
  // candidates but got gate-emptied bodies, or a multi-track read that hit
  // its explicit timeout, gets one authorized re-read with the player-issued
  // request the MAIN-world capture returns. Only youtube (the PO-token
  // gate is a YouTube mechanism); any other unavailable reason keeps its
  // direct verdict.
  if (
    !captions.available &&
    recognition.platformId === "youtube" &&
    (captions.reason === YTD_YOUTUBE_CAPTIONS.GATE_EMPTIED_REASON ||
      captions.reason === CAPTIONS_READ_TIMEOUT_REASON)
  ) {
    captions = await retryYouTubeCaptionsWithPlayerAuthorization(
      { url, tabId },
      coverageInterval,
      captions,
      captionSource,
    );
    if (!captions.available && captionSource?.captionTracks?.length && videoIdentity?.platformVideoId) {
      try {
        const [panel] = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: YTD_YOUTUBE_CAPTIONS.readYouTubeTranscriptPanel,
          args: [videoIdentity.platformVideoId],
        });
        const segments = panel?.result;
        if (Array.isArray(segments) && segments.length &&
          segments.every(YTD_YOUTUBE_CAPTIONS.isValidSegment)) {
          captions = { available: true, segments };
        }
      } catch (_error) {
        // Keep the timedtext verdict when the source panel is unavailable.
      }
    }
  }
  return { captions, captionSource, coverageInterval };
}

/** The reader verdict reasons translated for the panel's tooltip (the
 * release pin keeps the panel free of the endpoint/player-internal codes,
 * so the translation lives worker-side). */
const CAPTIONS_REASON_LABEL = {
  no_subtitle_track: "页面没有可用的字幕轨道",
  timedtext_failed: "YouTube 字幕接口未返回可用内容",
  player_response_unavailable: "读取不到播放器的字幕信息",
  bridge_unreachable: "无法连接页面脚本，请刷新视频页后重试",
  bridge_malformed: "页面脚本响应异常",
  captions_read_timeout: "字幕读取超时",
  subtitle_fetch_failed: "字幕请求失败",
};

/**
 * The header 页面切换 dropdown's data source (0.2.34): every open tab that
 * is a supported learning video page, plus the ACTIVE_CAPTURE pointer's
 * tabId/pageTitle so the panel can mark the 当前挂载 entry. The peek is
 * deliberately passive — it reads the persisted pointer instead of running
 * ensureCaptureResumed, so merely opening the dropdown never rebuilds
 * capture state as a side effect.
 */
async function handleGetLearningPages() {
  const tabs = await chrome.tabs.query({});
  const pages = [];
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    const recognition = YTD_SOURCE_PLATFORMS.recognizePage(tab.url || "");
    if (
      (recognition.platformId !== "bilibili" && recognition.platformId !== "youtube") ||
      recognition.kind !== "video"
    ) {
      continue;
    }
    pages.push({
      tabId: tab.id,
      title: bridgeTitleForTab(tab) ?? tab.title ?? tab.url ?? "",
      url: tab.url,
      active: !!tab.active,
    });
  }
  const pointer = await readContextPointer();
  const session =
    pointer && typeof pointer.tabId === "number"
      ? {
          tabId: pointer.tabId,
          title: pointer.pageTitle || pointer.sourceUrl || "",
          url: pointer.sourceUrl || null,
        }
      : null;
  return { ok: true, pages, session };
}

/**
 * The header dropdown's 切换挂载 (0.2.34). Three honest outcomes:
 * - jumped: no Session is active, or the chosen tab already IS the
 *   Session's tab, or another tab holds the SAME course — the browser
 *   just activates the tab and nothing else moves;
 * - courseSwitchConfirm: a Session runs on a DIFFERENT course — the panel
 *   must surface the confirm (ending it skips the AI report, the same
 *   trade the 0.1.57 toolbar-icon course switch makes) and re-send with
 *   confirmed:true;
 * - switched: the old Session ended (course-switch, report:false) and a
 *   fresh one started on the chosen tab through handleStartLearning's
 *   full gate stack (auth, site capability, captions-first probe).
 */
async function handleSwitchLearningPage({ tabId, confirmed } = {}) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_error) {
    return { ok: false, reason: "tabNotFound", message: "所选标签页已关闭。" };
  }
  const recognition = YTD_SOURCE_PLATFORMS.recognizePage(tab.url || "");
  if (
    (recognition.platformId !== "bilibili" && recognition.platformId !== "youtube") ||
    recognition.kind !== "video"
  ) {
    return { ok: false, reason: "notVideoPage", message: "所选页面已不是学习视频页。" };
  }
  const existing = await ensureCaptureResumed();
  if (existing && existing.tabId !== tab.id) {
    if (isSameCourse(existing, tab.url, tab.id)) {
      // The same course in a second tab: the Session's bridge lives on its
      // own tab — jump there instead of pretending to move anything.
      await activateTabQuietly(existing.tabId);
      return { ok: true, action: "jumped", tabId: existing.tabId };
    }
    if (!confirmed) {
      return { ok: false, reason: "courseSwitchConfirm" };
    }
    console.log(
      "[Learning Digest] page switch: ending",
      existing.sessionId,
      "and starting fresh on",
      tab.url,
    );
    await endActiveSession(existing, { reason: "course-switch", report: false });
    await activateTabQuietly(tab.id);
    const started = await handleStartLearning({
      url: tab.url,
      tabId: tab.id,
      title: typeof tab.title === "string" ? tab.title : "",
    });
    if (!started.success) {
      return {
        ok: false,
        reason: "startFailed",
        message: started.error || "新页面开始学习失败，请手动重试。",
      };
    }
    return { ok: true, action: "switched", sessionId: started.sessionId };
  }
  await activateTabQuietly(tab.id);
  return { ok: true, action: "jumped", tabId: tab.id };
}

/** tab activation best-effort: a tab that died between list and click is
 * not an error surface — the switch itself already reported honestly. */
async function activateTabQuietly(tabId) {
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch (_error) {
    // Nothing to surface: the list refresh converges on the closed tab.
  }
}

/**
 * The panel's 重新获取字幕 recheck: re-runs the captions probe on the
 * panel's active tab and answers the honest verdict — 有字幕 (with the
 * track and segment count) or 无字幕 (with the reader's reason). No
 * Session is created and nothing is archived: the button owns the
 * feedback, this handler owns the observation. The site-capability switch
 * does not gate the probe (a manual recheck is exactly how a switch-off
 * site gets diagnosed); the switch state rides the answer for the
 * tooltip. The verdict also lands in the ytd_last_caption_recheck
 * breadcrumb so a panel-side mismatch can be traced after the fact.
 */
async function handleRecheckCaptions(message) {
  if (typeof message.tabId !== "number") {
    return { ok: false, message: "找不到要检测的标签页。" };
  }
  let tabUrl = typeof message.url === "string" ? message.url : "";
  if (!tabUrl) {
    try {
      const tab = await chrome.tabs.get(message.tabId);
      tabUrl = (tab && tab.url) || "";
    } catch (_error) {
      tabUrl = "";
    }
  }
  if (!tabUrl) {
    return { ok: false, message: "找不到要检测的标签页（可能已关闭）。" };
  }
  const recognition = YTD_SOURCE_PLATFORMS.recognizePage(tabUrl);
  if (
    (recognition.platformId !== "bilibili" && recognition.platformId !== "youtube") ||
    recognition.kind !== "video"
  ) {
    return { ok: false, message: "当前页面不是支持字幕检测的视频页。" };
  }
  const { captions } = await probeCaptionsForTab(message.tabId, tabUrl, recognition);
  recordAuthBreadcrumb("ytd_last_caption_recheck", {
    url: tabUrl,
    available: captions.available,
    reason: captions.available ? null : captions.reason || null,
  });
  return {
    ok: true,
    available: captions.available,
    reason: captions.available ? null : captions.reason || null,
    reasonLabel: captions.available
      ? null
      : CAPTIONS_REASON_LABEL[captions.reason] || null,
    track: captions.available && captions.track ? captions.track : null,
    segmentCount:
      captions.available && Array.isArray(captions.segments)
        ? captions.segments.length
        : 0,
    captionsEnabledBySite: siteCaptionsEnabled(recognition.platformId),
  };
}

async function handleStartLearning(message) {
  const recognition = YTD_SOURCE_PLATFORMS.recognizePage(message.url);
  if (recognition.kind === "none") {
    return { success: false, error: "This page is not a recognized learning page." };
  }
  const existing = await ensureCaptureResumed();
  if (existing) {
    return { success: false, error: "A learning Session is already active.", sessionId: existing.sessionId };
  }

  // P6 authorization gate (authoritative, await-based): no linked credential
  // that /v1/me accepts, no capture. The panel is told to show the guide.
  const auth = await checkAuthNow();
  if (!auth.authorized) {
    void notifyPanel({
      action: "authState",
      authorized: false,
      reason: auth.reason || "unauthorized",
    });
    return {
      success: false,
      error:
        "学习库账号未关联或授权已失效：请先在侧边栏完成账号关联，再开始学习。",
    };
  }

  // Ticket 6.3 (#88): the pre-start capability refresh (forced — the gating
  // verdict at the moment of start reads the freshest table one GET can
  // fetch; a failure falls back to the defaults without failing the start).
  // A 401 here is a definitive dead credential — the P7 re-gate has already
  // run via the store's hook; the start refuses like the gate above.
  const capabilityVerdict = await refreshSiteCapabilities({ force: true });
  if (capabilityVerdict.kind === "unauthorized") {
    return {
      success: false,
      error:
        "学习库账号未关联或授权已失效：请先在侧边栏完成账号关联，再开始学习。",
    };
  }

  // Ticket 6.3 (#88): the start gating — a site the capability table
  // disabled (enabled=false) cannot open a Session (站点未开放学习). The
  // panel disables the button with the same copy; the hard refuse here also
  // covers the toolbar-icon path. 收藏 is not consulted on this path.
  const gating = YTD_LEARNING_START.evaluateStartGating({
    url: message.url,
    recognizePage: YTD_SOURCE_PLATFORMS.recognizePage,
    capabilityFor: siteCapabilityFor,
  });
  if (!gating.allowed) {
    return { success: false, siteDisabled: true, error: "站点未开放学习" };
  }

  // Tickets 2.5/2.6 (#68/#69): a bilibili or youtube video page tries the
  // captions path first — 可用字幕优先直归档，全程零 ASR. An unavailable read
  // hands the start to the capture flow below, with the probe result landed
  // in the Session state as the honest 无字幕 record. Ticket 6.3 (#88): the
  // decision is data-driven — the effective captions capability (server
  // switch AND the adapter's reader declaration) gates the whole probe, so
  // a bilibili/youtube page with captions switched off server-side skips
  // straight to the ASR pipeline. The 5.3 track policy lives inside the
  // reader and only ever sees a switched-on site: 先站点开关，再选轨策略.
  let captionsProbe = null;
  if (
    siteCaptionsEnabled(recognition.platformId) &&
    (recognition.platformId === "bilibili" || recognition.platformId === "youtube") &&
    recognition.kind === "video"
  ) {
    // The probe itself (coverage interval, live caption source, direct read,
    // the youtube PO-token retry) lives in probeCaptionsForTab, shared with
    // the panel's 重新获取字幕 recheck — one observation path, two callers.
    const { captions } = await probeCaptionsForTab(
      message.tabId,
      message.url,
      recognition,
    );
    if (captions.available) {
      return startCaptionsSession(message, recognition, captions);
    }
    captionsProbe = { available: false, reason: captions.reason };
  } else if (
    (recognition.platformId === "bilibili" || recognition.platformId === "youtube") &&
    recognition.kind === "video"
  ) {
    // The site switch is off but the page would otherwise probe: the honest
    // durable record — the panel names the server-disabled captions rather
    // than a 无字幕 reading of the page.
    captionsProbe = { available: false, reason: "captions_disabled_by_site" };
  }

  // Ticket 2.4 (#67, D10): local Speech Providers are retired — the audio
  // path archives through the API like the captions path does. The ASR
  // pipeline needs a Source (§3.1 creates the Session on it) and the linked
  // credential, both resolved here BEFORE any capture machinery: an
  // unfavorite page gets the 先收藏 guidance, and a dead service fails the
  // start instead of recording audio no transcript will ever explain.
  return startCaptureFlowSession(message, recognition, captionsProbe);
}

/**
 * The ASR capture-flow start (tickets 2.4/2.5), extracted from
 * handleStartLearning so ticket 2.7's forced transcription can open a NEW
 * Session on the same target without re-running the captions probe (D15:
 * the forced Session goes straight to the asr path — re-probing would
 * re-take the captions path and re-archive the same interval).
 */
async function startCaptureFlowSession(message, recognition, captionsProbe) {
  if (!siteCapabilityFor(recognition.platformId).asr) {
    return { success: false, error: "站点配置已关闭语音转写。" };
  }
  const settings = await getSettings();
  const credential = await readStoredAuthCredential();
  const collectTarget = collectTargetFromTab({
    id: message.tabId,
    url: message.url,
    title: typeof message.title === "string" ? message.title : "",
  });
  let resolution = await resolveSourceForTarget(collectTarget);
  if (!resolution.ok) {
    return { success: false, error: resolution.message || "来源解析失败，请稍后重试。" };
  }
  if (needsLearningFavorite(collectTarget, resolution)) {
    // Missing favorites and legacy podcast links go through the idempotent
    // favorite endpoint before Session creation.
    resolution = await favoriteLearningTarget(collectTarget);
    if (!resolution.ok) {
      return { success: false, error: resolution.message };
    }
  }
  const created = await postSessionCreate(settings, credential, resolution.source.id);
  if (!created.ok) {
    if (created.kind === "unauthorized") {
      await handleCredentialsInvalidated("unauthorized");
    }
    return { success: false, error: created.message || "学习会话创建失败，请稍后重试。" };
  }

  const state = YTD_SESSION_PIPELINE.createSession({
    sessionId: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  });
  // Ticket 6.6: the server Session id rides the local state (the ended
  // snapshot's digest retry reads it from there).
  const resourceTitle = resolution.resource?.title || collectTarget.title || null;
  const withServerSession = { ...state, serverSessionId: created.session.id, resourceTitle };
  // Ticket 2.5: the 无字幕 probe result is durable Session state (the
  // panel's honest empty-state across resume), not a forgotten side effect.
  const seededState = captionsProbe
    ? YTD_SESSION_PIPELINE.applyEvent(withServerSession, {
        type: "captionsUnavailable",
        reason: captionsProbe.reason,
      })
    : withServerSession;
  const context = createCaptureContext({
    sessionId: seededState.sessionId,
    tabId: message.tabId,
    platformId: recognition.platformId,
    kind: recognition.kind,
    timestampKind: recognition.timestampKind,
    startedAtMs: Date.now(),
    sourceUrl: message.url,
    segmentLengthSeconds: settings.segmentLengthSeconds,
    state: seededState,
    segmenter: YTD_SEGMENTER.createSegmenter({
      segmentLengthSeconds: settings.segmentLengthSeconds,
    }),
    serverSessionId: created.session.id,
  });
  if (context.timestampKind === "video") context.videoCaptureStart = "starting";
  captureContext = context;
  await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, seededState);
  await persistContextPointer(context);
  // #48: a fresh wallclock Session probes for a bridged media position for
  // the first 10 seconds; anchoring re-aligns the whole timeline to the
  // video position (the pointer above still says wallclock — the anchor
  // persists its own pointer). Resumed wallclock Sessions never probe, so
  // their recorded wallclock timeline can never be mixed with video
  // timestamps.
  if (context.timestampKind === "wallclock") {
    context.probeDeadlineMs = Date.now() + PROBE_WINDOW_MS;
  }

  try {
    // The icon-click path supplies a streamId fetched while the click's
    // gesture was still fresh (see handleActionClicked); direct callers
    // fetch here, which outside a user gesture fails with Chrome's
    // not-invoked error and surfaces the actionable instruction below.
    const streamId =
      message.streamId ||
      (await chrome.tabCapture.getMediaStreamId({ targetTabId: context.tabId }));
    await ensureOffscreen();
    const started = await sendOffscreen(
      buildCaptureStartMessage(context, streamId),
    );
    if (!started?.success) throw new Error(started?.error || "capture start failed");
    if (context.videoCaptureStart === "starting") {
      context.videoCaptureStart = "awaitingPosition";
    }
  } catch (error) {
    captureContext = null;
    await clearContextPointer();
    const message = error?.message || String(error);
    console.error("[Learning Digest] startLearning failed:", message);
    await recordStartAttempt(message, context.sessionId);
    // The server Session already exists (§3.1 ran before capture): close it
    // so a failed capture never leaves an active orphan server-side.
    if (context.serverSessionId) {
      await finishServerSession(context);
    }
    // Chrome only allows tabCapture after the user has INVOKED the extension
    // on the target tab (a toolbar icon click); a side-panel button click
    // does not count. Turn the raw English API error into an actionable
    // instruction instead of leaving the learner stranded.
    if (/not been invoked/i.test(message)) {
      return {
        success: false,
        error:
          "Chrome 要求在采集前先调用一次扩展：请在当前课程标签页点击工具栏中的 Learning Digest 图标，然后再点「开始学习」。如果刚刷新或跳转过课程页面，请重新点击图标。",
      };
    }
    return {
      success: false,
      error: `无法开始音频采集：${message}`,
    };
  }

  if (context.timestampKind === "wallclock") {
    startLiveTimer(context);
  }
  startSummaryTimer(context);
  broadcastSession(context.state);
  // P10 (decision 4): the Session is recording — lock the learning target
  // and arm the progress writer. Awaited so the persisted lock lands
  // before the panel learns the Session started.
  await beginProgressTracking(context);
  // Ticket 2.4: the transcript poll starts on the first beat — the view
  // the Worker builds lands in the panel as soon as the first Segment's
  // task settles, without waiting a full interval first.
  await pollTranscriptNow(context);
  // The one-line "capture is live" marker: when this is absent after an
  // icon click, the Session never started and the reason is in the
  // startLearning failure log above.
  console.log(
    `[Learning Digest] 采集已开始: session=${context.sessionId} ` +
      `mode=${context.timestampKind === "wallclock" ? "直播(墙钟)" : "录播(媒体位置)"} ` +
      `segment=${context.segmentLengthSeconds}s serverSession=${context.serverSessionId}`,
  );
  chrome.storage.local.remove("ytd_last_start_failure").catch(() => {});
  return {
    success: true,
    sessionId: context.sessionId,
    kind: context.kind,
    timestampKind: context.timestampKind,
    capturePath: context.capturePath,
    state: context.state,
  };
}

async function handleMediaPosition(message, sender) {
  const context = await ensureCaptureResumed();
  if (!context || context.ended) return;
  if (sender.tab?.id !== context.tabId) {
    // One-time (per context) diagnostic: a position stream from another tab
    // is the stale-Session signature — every message below would otherwise
    // be dropped silently and the learner sees "drag does nothing".
    if (!context.warnedForeignPosition) {
      context.warnedForeignPosition = true;
      console.warn(
        `[Learning Digest] 忽略来自标签页 ${sender.tab?.id} 的播放位置：` +
          `当前会话属于标签页 ${context.tabId}（可能是未结束的旧会话）`,
      );
    }
    return;
  }
  if (context.platformId !== "xiaoyuzhou") return applyMediaPosition(context, message);
  const pending = (context.podcastPositionQueue ?? Promise.resolve()).then(() =>
    applyMediaPosition(context, message),
  );
  context.podcastPositionQueue = pending.catch(() => {});
  return pending;
}

async function applyMediaPosition(context, message) {
  if (context.ended) return;
  // P11 (decision 4): the SAME tab navigating to a different video/episode
  // (the bilibili ?p=N soft switch rides the P10b pageUrl field; hard
  // navigations surface here too once the bridge reinjects) finishes the
  // Session. Checked BEFORE any position consumption so the new source's
  // positions never land in the old Session's progress writes — the flush
  // below saves the old source's last actually-played position, and the
  // lock releases: starting the new source is the learner's explicit move.
  if (
    typeof message.pageUrl === "string" &&
    message.pageUrl !== "" &&
    YTD_LEARNING_START.didLearningSourceSwitch(
      context.sourceUrl,
      message.pageUrl,
      YTD_PLATFORM_VIDEO_ID.extractVideoIdentity,
    )
  ) {
    console.log(
      `[Learning Digest] 标签页已切换到其他视频/分集，自动结束会话: session=${context.sessionId}`,
    );
    broadcastSession(context.state, {
      captureNotice: "课程页已切换到其他视频或分集，本次学习已自动结束并保存进度。",
    });
    await endActiveSession(context, { reason: "sourceSwitched", report: false });
    return;
  }
  const podcastAsr = context.platformId === "xiaoyuzhou" && context.capturePath !== "captions";
  if (podcastAsr && context.videoCaptureStart === "starting") return;
  const discontinuity = podcastAsr && !message.seeking &&
    (context.podcastSeeking || message.seeked === true || message.mediaChanged === true);
  const paused = message.paused === true || message.ended === true;
  if (podcastAsr) {
    context.podcastSeeking = message.seeking === true;
    if (paused || context.podcastSeeking || discontinuity) {
      await setPodcastRecorderPaused(context, true);
    }
    if (context.podcastSeeking) return;
  }
  const position = Number(message.position);
  // The video position every consumer below reads; the segment-mode
  // seek/anchor logic follows the same stream as before.
  if (Number.isFinite(position) && position >= 0) {
    context.lastVideoPosition = position;
    // P10: the same stream feeds the progress writer for the recorded
    // source — bound to this Session's tab, so focus/tab switches cannot
    // reroute it (decision 4). P11: a reported pause is a key event —
    // the exact paused position writes immediately (暂停=立即写当前位置).
    feedLearningPosition(context, position, {
      paused: message.paused === true,
      duration: podcastAsr ? message.episodeDuration : message.duration,
      thumbnailUrl: message.thumbnailUrl,
    });
    // Archived source captions can follow the same validated, per-second
    // stream. This is a panel-only projection: it writes no playback command
    // and never changes the transcript archive.
    if (context.state?.transcriptOrigin === "captions") {
      try {
        chrome.runtime
          .sendMessage({
            action: "sessionPlaybackPosition",
            sessionId: context.sessionId,
            position,
          })
          .catch(() => {});
      } catch (_error) {
        // A closed side panel needs no playback projection.
      }
    }
  }
  // Ticket 2.5: the captions path rides the position stream for progress
  // and media-end only — no scheduler, no re-listen, no Segment dispatch
  // (the transcript is the polled server view; 全程零 ASR).
  if (context.capturePath === "captions") {
    if (
      message.ended &&
      (context.kind === "replay" || context.kind === "course" || context.kind === "video")
    ) {
      await endActiveSession(context, { reason: "mediaEnded" });
    }
    return;
  }
  if (context.timestampKind !== "video") {
    // 0.1.64: a live-kind Session whose probe lapsed still converts when a
    // FINITE-duration recording shows up (直播回放), before the warn path.
    if (await convertLiveRecordingIfReplay(context, message, position)) {
      // Converted: fall through to the video-timeline handling below.
    } else {
      // #48 probe window: a wallclock Session anchors to the video timeline
      // when the bridge reports a valid position in time. While it stays
      // wallclock (no probe, lapsed window, or not-yet-valid position), the
      // position stream is ignored exactly as before.
      await probeForAnchor(context, position);
      if (context.timestampKind !== "video") return;
    }
  }
  if (!Number.isFinite(position) || position < 0 || context.videoCaptureStart === "starting") return;
  if (context.videoCaptureStart === "awaitingPosition") {
    // Playback before recording began cannot be covered by audio segments.
    context.videoCaptureStart = null;
    context.segmenter.jumpTo(position);
    context.lastPosition = position;
    context.seekBaselineArmed = true;
    await persistContextPointer(context);
  } else {
    // Cut at seek and re-listen boundaries before feeding the scheduler.
    await handleSeekForward(context, position, discontinuity);
    await updateRelisten(context, position);
    feedPosition(context, position);
  }
  if (podcastAsr && !paused && !message.seeking) {
    await setPodcastRecorderPaused(context, false);
  }
  // Media end auto-ends replay/course/video Sessions ("video" = the P10b
  // stations' playback pages, #63); live ends only via the explicit end
  // action.
  if (
    message.ended &&
    (context.kind === "replay" || context.kind === "course" || context.kind === "video")
  ) {
    await endActiveSession(context, { reason: "mediaEnded" });
  }
}

async function setPodcastRecorderPaused(context, paused) {
  if (context.podcastRecorderPaused === paused) return;
  const result = await sendOffscreen({ action: "capturePlayback", paused });
  if (result?.success) context.podcastRecorderPaused = paused;
}

/**
 * The #48 probe: within the 10s window from Session start, the first valid
 * bridged position (a finite number ≥ 0 — the bridge only reports when a
 * media element exists) anchors the Session to the video timeline. A lapsed
 * window stays wallclock for the whole Session.
 *
 * @param {object} context - the active capture context
 * @param {number} position - the bridged position, unvalidated
 */
/**
 * 0.1.66 live-replay detection: a live-kind Session converts whenever the
 * bridge reports a FINITE-duration video, both inside and after the initial
 * probe window. The old lapse-only gate let the early probe flip the timeline
 * to video while leaving kind=live forever (直播 · 已对齐视频时间轴). A finite
 * duration is a recording (直播回放), so kind flips to "replay" and every
 * replay behavior follows (grid timeline, media-end auto-stop, 从头开始).
 * True broadcasts (infinite/no duration) keep the existing probe behavior.
 *
 * @returns {Promise<boolean>} true when the Session converted and anchored
 */
async function convertLiveRecordingIfReplay(context, message, position) {
  if (context.kind !== "live") return false;
  if (!Number.isFinite(position) || position < 0) return false;
  const duration = Number(message.duration);
  if (!Number.isFinite(duration) || duration <= 0) return false;
  context.kind = "replay";
  await anchorSessionToVideo(context, position);
  console.log(
    `[Learning Digest] 直播页检测到录像（时长 ${Math.round(duration)}s），已按回放转写`,
  );
  return true;
}

async function probeForAnchor(context, position) {
  if (context.probeDeadlineMs === null) {
    // One-time diagnostic: positions keep arriving but this Session can never
    // anchor (probe lapsed at start, or a resumed wallclock Session): every
    // consumer below ignores the stream, which otherwise looks like "drag
    // does nothing / nothing transcribes on the video timeline".
    if (
      !context.warnedLapsedProbe &&
      Number.isFinite(position) &&
      position >= 0
    ) {
      context.warnedLapsedProbe = true;
      console.warn(
        `[Learning Digest] 会话保持墙钟计时，播放位置流被忽略 ` +
          `(会话=${context.sessionId})；拖拽与视频时间轴转写不可用`,
      );
    }
    return; // resumed Session: no probe
  }
  if (Date.now() > context.probeDeadlineMs) {
    context.probeDeadlineMs = null;
    return;
  }
  if (!Number.isFinite(position) || position < 0) return;
  await anchorSessionToVideo(context, position);
}

/**
 * Anchors a wallclock Session to the video timeline (#48): the timestamp
 * kind flips to "video" (persisted in the pointer so a restart keeps it),
 * the wallclock live tick stops, and a fresh scheduler is seeded at the
 * bridged position — records before the anchor point produce nothing (no
 * backfill of the skipped head), and Segment indices stay continuous.
 *
 * The probe window's audio (already recorded, ≤ 10s of it) is consumed by
 * the first anchored cut rather than discarded, so no lesson audio is lost.
 */
async function anchorSessionToVideo(context, position) {
  // 0.1.60: the anchor snaps up to the next Segment-length boundary, same
  // grid rule as seek landings — records before it produce nothing either
  // way (no backfill of the skipped head).
  const anchor = snapToSegmentGrid(context, position);
  context.timestampKind = "video";
  context.probeDeadlineMs = null;
  if (context.liveTimer) {
    clearInterval(context.liveTimer);
    context.liveTimer = null;
  }
  context.segmenter = YTD_SEGMENTER.createSegmenter({
    segmentLengthSeconds: context.segmentLengthSeconds,
    startAt: anchor,
    startIndex: context.state.segments.length,
  });
  context.lastPosition = Math.max(context.lastPosition, anchor);
  // The recorder's regular wall-clock cut cadence (armed at captureStart)
  // belongs to the wallclock timeline; the anchored Session cuts following
  // the media position, like any replay Session.
  await sendOffscreen({ action: "captureCadence", mode: "video" });
  await persistContextPointer(context);
  broadcastSession(context.state, { timestampKind: context.timestampKind });
  console.log(
    `[Learning Digest] 会话已对齐视频时间轴: session=${context.sessionId} ` +
      `position=${YTD_SPEECH_TRANSCRIPTION.formatTimestamp(anchor)}`,
  );
}

/**
 * 0.1.60 grid alignment: the segmenter steps SegmentLength from 0, so grid
 * points are multiples of the configured length. Snapping a drag/fill
 * landing position UP to the next boundary keeps every transcript record
 * starting on the same grid — the audio between the landing point and the
 * boundary is deliberately not transcribed (the learner's call: a tidy
 * timeline outweighs at most one Segment of audio per landing). Positions
 * already on a boundary pass through unchanged.
 */
function snapToSegmentGrid(context, position) {
  const length = Number(context.segmentLengthSeconds) || 30;
  const grid = Math.max(5, Math.min(60, Math.floor(length)));
  return Math.ceil((Number(position) || 0) / grid) * grid;
}

/**
 * Seek-forward: a position jump larger than the forward-drag threshold
 * within one report DISCARDS the in-flight partial Segment (0.1.62: the
 * not-yet-full tail is never transcribed — the gap marker owns its range),
 * jumps the scheduler cursor emitting nothing for the skipped range, and
 * appends one visible gap marker so the Digest is honest about the hole.
 * Existing players snap to the next Segment-length boundary on large
 * forward jumps. Explicit player discontinuities use the landing point as
 * the new boundary, or enter the existing re-listen path below the cursor.
 */
async function handleSeekForward(context, position, discontinuity = false) {
  if (!context.seekBaselineArmed) {
    // The first bridged position arms the drag-detection baseline; it is
    // never itself a drag (a Session can open at any video position).
    context.seekBaselineArmed = true;
    return;
  }
  const previous = context.lastPosition;
  if (!discontinuity &&
    (!Number.isFinite(previous) || position - previous <= FORWARD_DRAG_THRESHOLD_SECONDS)) {
    return;
  }
  // A seek invalidates any in-progress re-listen pass: the buffered audio
  // no longer maps to what playback covered, so the retry watch re-arms on
  // the next position if the seek landed inside a failed range — and any
  // hole-fill pass stops (the marker keeps its shrunken remainder; the
  // seek machinery owns the new hole/jump).
  context.retryWatch = null;
  context.fillWatch = null;
  // (a) 0.1.62: the in-flight partial Segment is discarded, not transcribed.
  // The buffered audio since the last completed boundary is cut and dropped;
  // its range folds into the gap marker below, so the Transcript holds only
  // full grid cells.
  await discardRecordedAudio(context);
  const gapStart = context.segmenter.emittedUpTo;
  // (b) The cursor jumps to the snapped landing point; the skipped range
  // (the discarded partial included) emits nothing. The pointer is
  // persisted BEFORE the gap marker lands: a worker death mid-seek must
  // never resume below the jumped cursor and backfill the skipped range.
  const aligned = discontinuity ? Math.max(gapStart, position) : snapToSegmentGrid(context, position);
  context.segmenter.jumpTo(aligned);
  context.lastPosition = aligned;
  await persistContextPointer(context);
  // (c) One visible gap marker over the whole uncovered range — from the
  // last completed boundary (not the raw drag position) to the snapped
  // landing point.
  const gapDuration = aligned - gapStart;
  if (gapDuration > 0) {
    console.log(
      `[Learning Digest] 检测到向前拖拽: ` +
        `${YTD_SPEECH_TRANSCRIPTION.formatTimestamp(previous)} → ` +
        `${YTD_SPEECH_TRANSCRIPTION.formatTimestamp(position)}，` +
        `对齐到 ${YTD_SPEECH_TRANSCRIPTION.formatTimestamp(aligned)} 后开始转写，` +
        `跳过 ${YTD_SPEECH_TRANSCRIPTION.formatTimestamp(gapDuration)}`,
    );
    context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
      type: "gapSkipped",
      start: gapStart,
      duration: gapDuration,
    });
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
    broadcastSession(context.state);
  }
}

/**
 * #48 Plan A re-listen bookkeeping, run on every video position BEFORE the
 * scheduler sees it. Below the cursor nothing new is ever recorded (the
 * no-backward rule keeps one record set per position range), with on-demand
 * cuts at the range boundaries:
 *
 * - entering the re-listen (or a failed Segment's range): the buffered
 *   audio is first-pass material that must not duplicate or smear into the
 *   next record, so it is cut and discarded;
 * - playback re-covering a failed Segment's full range: the buffered
 *   re-watched audio is dispatched as that Segment's retry, replacing its
 *   [语音转录失败] marker exactly once;
 * - playback inside a gapSkipped hole (#48 hole-fill): the hole has no
 *   Segments to retry, so the re-watched audio is dispatched as fresh fill
 *   Segments at Segment-length boundaries, each shrinking the hole's
 *   marker via gapFilled;
 * - playback passing the old cursor frontier again: the re-watched buffer
 *   is discarded so the next Segment's cut holds only new audio.
 */
async function updateRelisten(context, position) {
  const cursor = context.segmenter.emittedUpTo;
  if (context.retryWatch) {
    const watch = context.retryWatch;
    if (position < watch.start) {
      // Sought away from the range mid-pass; the next entry re-arms.
      context.retryWatch = null;
      return;
    }
    if (position >= watch.end) {
      context.retryWatch = null;
      await dispatchRetrySegment(context, watch.segmentId);
      // A retry cut at (or past) the frontier already flushed the buffer:
      // the re-listen pass is over.
      if (position >= context.segmenter.emittedUpTo) context.relisten = null;
    }
    return;
  }
  // #48 hole-fill: a pending fill Segment dispatches at its window
  // boundary — which can BE the frontier (a hole may end exactly at the
  // cursor), so the fill check runs before the below-cursor gate.
  if (context.fillWatch && !context.fillInFlight) {
    const watch = context.fillWatch;
    if (position < watch.windowStart) {
      // Sought backward out of the hole mid-fill: stop filling — the
      // marker keeps its shrunken remainder, and a re-entry arms a fresh
      // pass from wherever playback landed.
      context.fillWatch = null;
    } else if (
      position - watch.windowEnd >
      FORWARD_DRAG_THRESHOLD_SECONDS
    ) {
      // Playback jumped deep past the window's boundary within one tick (a
      // drag below the cursor is invisible to the seek cut): the buffered
      // audio no longer maps to the window, so its fill is skipped and the
      // buffer discarded before the pass re-arms at the new position.
      context.fillWatch = null;
      await discardRecordedAudio(context);
      armFillWatch(context, position);
    } else if (position >= watch.windowEnd) {
      await dispatchFillSegment(context, watch);
    }
  }
  if (position < cursor) {
    if (!context.relisten) {
      context.relisten = { frontier: cursor, attempted: new Set() };
      // Entry boundary: the buffer holds first-pass audio since the last
      // real cut (including any queued backstop chunks) — discard it.
      await discardRecordedAudio(context);
    }
    const failed = findFailedSegmentAt(context, position);
    if (failed && !context.relisten.attempted.has(failed.id)) {
      context.retryWatch = {
        segmentId: failed.id,
        start: failed.start,
        end: failed.start + failed.duration,
      };
      // Range-entry boundary: drop the covered audio buffered since the
      // last cut so the retry cut holds only this range's re-watched audio.
      await discardRecordedAudio(context);
    }
    // #48 hole-fill: a position inside a gapSkipped marker's range is
    // fill-eligible — the hole has no Segments, so the failed-retry check
    // above never fires for it. Arm the first fill window at the entry
    // position; the discard keeps pre-entry audio out of the fill cut.
    if (!context.fillWatch && !context.fillInFlight && !context.retryWatch) {
      if (armFillWatch(context, position)) {
        await discardRecordedAudio(context);
      }
    }
    return;
  }
  if (context.relisten) {
    // Playback passed the old cursor frontier: new content resumes.
    context.relisten = null;
    context.retryWatch = null;
    context.fillWatch = null;
    await discardRecordedAudio(context);
  }
}

function findFailedSegmentAt(context, position) {
  return context.state.segments.find(
    (segment) =>
      segment.status === "failed" &&
      position >= segment.start &&
      position < segment.start + segment.duration,
  );
}

/**
 * Cuts and discards everything recorded since the last real Segment cut —
 * queued backstop chunks included. Used at the #48 re-listen boundaries,
 * where the buffered audio is already transcribed first-pass material
 * (Plan A: one record set per position range, no duplicates).
 */
async function discardRecordedAudio(context) {
  context.pendingChunks.length = 0;
  await sendOffscreen({ action: "captureCut" });
}

/**
 * Dispatches the re-watched audio for one failed Segment (#48 Plan A): the
 * cut is taken on demand at the range boundary and transcribed under the
 * FAILED Segment's own id, so transcribeOk replaces its marker in place.
 * The outcome (done or still failed) is whatever the transcription returns;
 * the id is marked attempted for this pass either way.
 */
async function dispatchRetrySegment(context, segmentId) {
  const segment = context.state.segments.find(
    (candidate) => candidate.id === segmentId,
  );
  if (!segment || segment.status !== "failed") return;
  if (context.relisten) context.relisten.attempted.add(segmentId);
  await dispatchSegment(
    context,
    { start: segment.start, duration: segment.duration },
    segmentId,
  );
}

/**
 * The gapSkipped marker whose skipped range contains the position, derived
 * from the transcript records at check time (#48 hole-fill) — no extra
 * state: the marker record IS the hole.
 */
function findGapSkippedMarkerAt(context, position) {
  return context.state.transcriptRecords.find(
    (record) =>
      YTD_SESSION_PIPELINE.isGapSkippedRecord(record) &&
      position >= record.start &&
      position < record.start + record.duration,
  );
}

/**
 * Arms the #48 hole-fill watch when the position sits inside a gapSkipped
 * marker's range: the pass fills [entry, entry + segmentLength] first
 * (capped at the hole's end) and that Segment dispatches when playback
 * crosses the boundary. The hole's end rides the watch because the marker
 * shrinks as fills dispatch and no longer reports the hole's extent.
 *
 * @returns {boolean} true when a fill watch was armed
 */
function armFillWatch(context, position) {
  const marker = findGapSkippedMarkerAt(context, position);
  if (!marker) return false;
  // 0.1.60: the fill starts at the next Segment-length boundary, never at
  // the raw landing point, so filled records sit on the same grid as
  // everything else. A hole whose remaining tail is shorter than one grid
  // step cannot host a grid-aligned fill — it stays a hole.
  const entry = snapToSegmentGrid(context, position);
  const holeEnd = marker.start + marker.duration;
  if (entry >= holeEnd) return false;
  context.fillWatch = {
    filledStart: entry,
    windowStart: entry,
    windowEnd: Math.min(entry + context.segmentLengthSeconds, holeEnd),
    holeEnd,
  };
  return true;
}

/**
 * Dispatches one hole-fill Segment (#48): the re-watched audio buffered
 * since the window's entry cut is transcribed as a NORMAL Segment over
 * [windowStart, windowEnd] — real hole audio, stamped at its in-hole
 * positions — and the covering gapSkipped marker shrinks via gapFilled so
 * it never coexists with the fill records. A FAILED fill shrinks nothing:
 * the hole marker keeps its full remainder and the failed Segment's marker
 * carries the retry outcome, so a later re-watch can retry the range. The next window re-arms at this
 * one's end until the hole is fully filled. fillInFlight keeps concurrent
 * bridge ticks from arming an overlapping pass while the transcription is
 * in the air; the marker lookup for the shrink tolerates the shapes every
 * shrink leaves behind (head remainder, advancing tail, removal).
 */
async function dispatchFillSegment(context, watch) {
  context.fillWatch = null;
  context.fillInFlight = true;
  try {
    const transcribed = await dispatchSegment(
      context,
      {
        start: watch.windowStart,
        duration: watch.windowEnd - watch.windowStart,
      },
      `seg-fill-${watch.windowStart}`,
    );
    // A failed fill must not shrink the skipped marker: the hole stays
    // visible (its head still uncovered) and the failed Segment's marker
    // shows the retry outcome, so a later re-watch can retry the range.
    if (!transcribed) return;
    context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
      type: "gapFilled",
      filledStart: watch.filledStart,
      filledEnd: watch.windowEnd,
    });
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(
      chrome.storage.local,
      context.state,
    );
    broadcastSession(context.state);
    if (watch.windowEnd < watch.holeEnd) {
      context.fillWatch = {
        filledStart: watch.filledStart,
        windowStart: watch.windowEnd,
        windowEnd: Math.min(
          watch.windowEnd + context.segmentLengthSeconds,
          watch.holeEnd,
        ),
        holeEnd: watch.holeEnd,
      };
    }
  } finally {
    context.fillInFlight = false;
  }
}

/**
 * Stores the lesson title the page bridge reported (#32). Unlike positions,
 * the title arrives on live pages too, and only the first message counts:
 * the startup report fixes the title for the whole Session, so the pagehide
 * re-report and SPA renames never overwrite it. The pointer is persisted
 * before the state event, so a worker dying in between still rebuilds with
 * the title (the meta then falls back from context.pageTitle to
 * state.title).
 */
async function handlePageTitle(message, sender) {
  // The bridge's real document title is also the collect path's preferred
  // title (P8): record it session-less, latest report wins, then let the
  // session-scoped logic below keep its first-report-wins rule.
  recordBridgePageTitle(sender, message);
  const context = await ensureCaptureResumed();
  if (!context || context.ended) return;
  if (sender.tab?.id !== context.tabId) return;
  const title = typeof message.title === "string" ? message.title.trim() : "";
  if (!title || context.pageTitle) return;
  context.pageTitle = title;
  await persistContextPointer(context);
  context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
    type: "titleCaptured",
    title,
  });
  await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(
    chrome.storage.local,
    context.state,
  );
}

async function handleBackstopChunk(message) {
  const context = await ensureCaptureResumed();
  if (!context || context.ended) return;
  context.pendingChunks.push({ dataUrl: message.dataUrl, durationSeconds: message.durationSeconds, mimeType: message.mimeType });
  // Keep the position stream moving even if the live tick was suspended.
  // Wallclock Sessions only (#48): an anchored Session's timeline is the
  // video position — wall-clock elapsed must never feed it.
  if (context.timestampKind === "wallclock") {
    feedPosition(context, (Date.now() - context.startedAtMs) / 1000);
  }
}

/**
 * The offscreen recorder's one-shot death notice: the capture stream went
 * inactive (course tab closed or navigated away) and no further recording
 * is possible. Auto-end the Session honestly — the digest is produced from
 * whatever Transcript exists (the noTranscript skip covers the empty case)
 * — instead of zombie-ing as "active" with a dead stream. The notice
 * broadcast goes out first so the panel learns the reason immediately;
 * the ended state and report follow in endActiveSession's own broadcast.
 * A repeated notice finds the context ended (or the pointer cleared) and
 * is a no-op.
 */
async function handleCaptureEnded(message, _sender) {
  const context = await ensureCaptureResumed();
  if (!context || context.ended) return;
  const reason =
    typeof message?.reason === "string" && message.reason
      ? message.reason
      : "unknown reason";
  console.error("[Learning Digest] capture stream ended, auto-ending session:", reason);
  broadcastSession(context.state, {
    captureNotice: "音频采集已中断（标签页已关闭或已离开课程页），会话自动结束。",
  });
  await endActiveSession(context, { reason: "captureEnded" });
}

async function endActiveSession(context, { reason, report = true } = {}) {
  if (context.ended) return { success: true, reason, state: context.state };
  context.ended = true;
  if (context.liveTimer) clearInterval(context.liveTimer);
  if (context.summaryTimer) clearInterval(context.summaryTimer);
  if (context.transcriptTimer) clearInterval(context.transcriptTimer);
  // 收尾韧性（bug a, 验收 1.3）：上方广播已承诺「已自动结束并保存进度」，
  // 因此本地收尾的每一步都是 best-effort —— 任何一步抛错都不能阻断
  // 服务端 finish，也不能让活动指针残留（否则 MV3 worker 重启后会从
  // 活动快照复活一个本地已结束的会话，服务端 Session 永久泄漏 active）。
  try {
    // P10 (decision 4): the final progress write of the latest position (the
    // flush is bounded — throttle-bypassing cycles never wait on the network),
    // the writer stops, and the course tab list unlocks.
    await releaseLearningTarget(context);
  } catch (error) {
    console.error(
      "[Learning Digest] 释放学习目标失败（继续服务端收尾）:",
      error?.message || error,
    );
  }

  const finalPosition =
    context.timestampKind === "wallclock"
      ? (Date.now() - context.startedAtMs) / 1000
      : context.lastPosition;
  // The captions path (Ticket 2.5) never runs a scheduler: its transcript
  // is the polled server view, so there is no tail. The ASR path (Ticket
  // 2.4) uploads the trailing partial Segment FIRST — a Segment arriving
  // after finish would meet 409 session_already_finished (§3.4 已结束不再
  // 接收) — and then the finish closes the Session (§3.2) with the
  // seek-skipped ranges as gaps.
  try {
    const tail =
      context.capturePath === "captions"
        ? null
        : context.segmenter.flush(finalPosition);
    if (tail) await dispatchSegment(context, tail);
  } catch (error) {
    console.error(
      "[Learning Digest] 收尾音频段处理失败（继续服务端收尾）:",
      error?.message || error,
    );
  }

  // Ticket 2.7 (#70, D15): the pending coverage decision's DEFAULT
  // resolution — the learner never chose, so the captions go out as-read
  // (2.5's 原样语义) before the finish locks the Session. The deferred
  // segments live in the Session state (durable across worker restarts);
  // a failed archive surfaces honestly and never blocks the finish.
  if (
    context.capturePath === "captions" &&
    !context.state.transcriptOrigin &&
    Array.isArray(context.state.captionsCoverage?.segments) &&
    context.state.captionsCoverage.segments.length > 0
  ) {
    try {
      await archiveCaptionsForContext(context, {
        segments: context.state.captionsCoverage.segments,
      });
    } catch (error) {
      console.error(
        "[Learning Digest] 字幕归档失败（继续服务端收尾）:",
        error?.message || error,
      );
    }
  }

  // Ticket 2.5 (#68): the captions Session finishes its server Session
  // here (§3.2) — 字幕 Session 结束（P11 触发）→finish. The 409 repeat
  // verdict is absorbed inside (already finished is not a local failure).
  if (context.serverSessionId) {
    try {
      await finishServerSession(context);
    } catch (error) {
      console.error(
        "[Learning Digest] 服务端会话收尾调用异常:",
        context.serverSessionId,
        error?.message || error,
      );
    }
  }

  // Ticket 2.4: the ASR poll keeps draining after the end so the tail
  // Segments' results land visibly; the budget bounds it (≈ 15 beats) and
  // the terminal view stops it earlier.
  if (context.capturePath === "asr") {
    context.transcriptDrainBudget = 15;
    if (context.serverSessionId) await pollTranscriptNow(context);
  }

  context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, { type: "sessionEnd" });
  // The server Session id rides the ended snapshot (ticket 6.6): the digest
  // retry (regenerateReport) needs it to POST again after a worker restart.
  if (context.serverSessionId && context.state.serverSessionId !== context.serverSessionId) {
    context.state = { ...context.state, serverSessionId: context.serverSessionId };
  }
  // 收尾韧性（bug a）：快照保存失败不再阻断指针释放 —— 指针残留是更重的
  // 故障（worker 重启后复活活动会话、重复收尾、目标锁死）。
  try {
    await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
  } catch (error) {
    console.error(
      "[Learning Digest] 已结束会话快照保存失败（指针仍释放）:",
      error?.message || error,
    );
  }
  try {
    await clearContextPointer();
  } catch (error) {
    console.error(
      "[Learning Digest] 活动指针释放失败:",
      error?.message || error,
    );
  }
  // The retry action targets "the most recent ended Session"; remember it
  // for the live-worker fast path (storage scan is the durable fallback).
  lastEndedSessionId = context.state.sessionId;

  // Both end paths (explicit action and media-end auto-stop) run the digest
  // pass from the finished server Session (D22). A failed digest never
  // blocks ending: the panel gets the retry error instead of the artifact.
  // Artifact meta (#30): the ending capture context is the only place kind,
  // platform and the wall-clock range are all known at once. The title
  // (#32) prefers the capture context's pageTitle and falls back to the
  // snapshot's, so a resumed Session still names the lesson; absent means
  // the renderers fall back to their default header title.
  //
  // report: false (the 0.1.57 course-switch auto-end) skips the digest: the
  // stale lesson's digest is not worth the tokens or the wait, the snapshot
  // is ended and durable, and the panel's 开始总结 retry can still POST the
  // digest later (resolveReportTargetSessionId scans ended snapshots).
  let reportPayload = null;
  if (report) {
    const reportMeta = {
      startedAtMs: context.startedAtMs,
      endedAtMs: Date.now(),
      kind: context.kind,
      platformId: context.platformId,
    };
    const reportTitle = context.pageTitle || context.state.title || context.state.resourceTitle;
    if (reportTitle) reportMeta.title = reportTitle;
    const [result] = await Promise.all([
      requestCourseSummary({
        serverSessionId: context.serverSessionId,
        state: context.state,
        meta: reportMeta,
      }),
      maybeRunTopicTick(context, { finish: true }),
    ]);
    reportPayload = result.report;
    broadcastSession(context.state, { report: reportPayload, overview: context.overview });

  } else {
    broadcastSession(context.state);
  }

  // The captions path never created the offscreen document or the capture
  // stream (Ticket 2.5): standing them down is the capture paths' job.
  if (context.capturePath !== "captions") {
    await sendOffscreen({ action: "captureStop" });
    if (await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.closeDocument();
    }
  }
  if (captureContext?.sessionId === context.sessionId) captureContext = null;
  return { success: true, reason, state: context.state, report: reportPayload };
}

async function handleEndLearning() {
  const context = await ensureCaptureResumed();
  if (!context) return { success: false, error: "No active learning Session." };
  return endActiveSession(context, { reason: "explicit" });
}

/**
 * Ticket 2.7 (#70): the panel's 强制转写 (D15 同区间单一路径). The switch
 * happens BEFORE any archive submission whenever the origin still allows it:
 *
 * - the origin unlocked (no captions POST ever answered ok): the SAME
 *   Session switches wholesale to the asr path — the captions are never
 *   submitted, so the server's origin lock can never conflict. The
 *   client-side timing is the first of the two single-path safeguards.
 * - the origin already locked to captions: the contract has no un-archive —
 *   the old Session keeps its captions (finished server-side, not undone)
 *   and a NEW Session starts on the asr path (跨 Session 可换路径).
 */
async function handleForceTranscribe() {
  const context = await ensureCaptureResumed();
  if (!context || context.ended) {
    return { success: false, error: "当前没有进行中的学习会话" };
  }
  if (context.capturePath !== "captions") {
    return { success: false, error: "本次学习已在语音转写路径上，无需再切换。" };
  }
  // Check before either branch so a denied switch keeps the captions Session.
  const capabilityVerdict = await refreshSiteCapabilities({ force: true });
  if (capabilityVerdict.kind === "unauthorized") {
    return { success: false, error: "授权已失效，请重新关联学习库账号。" };
  }
  if (captureContext !== context || context.ended || context.capturePath !== "captions") {
    return { success: false, error: "当前字幕学习会话已变化，请重试。" };
  }
  const capability = siteCapabilityFor(context.platformId);
  if (!capability.enabled) {
    return { success: false, error: "站点未开放学习" };
  }
  if (!capability.asr) {
    return { success: false, error: "站点配置已关闭语音转写。" };
  }
  if (context.state.transcriptOrigin === "captions") {
    // The server already holds this Session's captions (首存为准, D15):
    // switching in place would meet 409 transcript_origin_conflict. The
    // contract's answer is a new Session — the old one finishes (its
    // captions stay), the new one re-walks the flow on the asr path.
    await endActiveSession(context, { reason: "forceTranscribe", report: false });
    return startForcedAsrSession(context);
  }
  return switchCaptionsContextToAsr(context);
}

/**
 * The same-Session captions→asr switch (ticket 2.7, D15). The capture
 * bootstrap runs FIRST: a failed switch leaves the Session on the captions
 * path — the pending decision stays open, nothing is half-switched. After
 * the machinery is live, the path flips (state through the machine, the
 * pointer through persistence), the segmenter re-grids at the switch point
 * (ASR covers FROM the switch onward — the pre-switch span stays with the
 * captions decision the learner made), and the §3.5 poll re-arms on the asr
 * cadence.
 */
async function switchCaptionsContextToAsr(context) {
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: context.tabId,
    });
    await ensureOffscreen();
    const started = await sendOffscreen(buildCaptureStartMessage(context, streamId));
    if (!started?.success) throw new Error(started?.error || "capture start failed");
  } catch (error) {
    const message = error?.message || String(error);
    console.error("[Learning Digest] 强制转写切换失败:", message);
    // Chrome only allows tabCapture after the user has INVOKED the extension
    // on the target tab; the actionable mapping is the start flow's own.
    if (/not been invoked/i.test(message)) {
      return {
        success: false,
        error:
          "Chrome 要求在采集前先调用一次扩展：请在课程标签页上点击工具栏中的 Learning Digest 图标（点击即打开侧边栏并算作一次调用），然后重试强制转写。",
      };
    }
    return { success: false, error: `无法开始音频采集：${message}` };
  }

  context.capturePath = "asr";
  context.state = YTD_SESSION_PIPELINE.applyEvent(context.state, {
    type: "capturePathSwitched",
    from: "captions",
    to: "asr",
  });

  // The drag-detection baseline stays UNARMED: the captions phase never ran
  // the seek machinery, so the first post-switch position arms it (never a
  // drag), exactly like a fresh capture start.
  const startAt =
    context.timestampKind === "wallclock"
      ? Math.max(0, Math.floor((Date.now() - context.startedAtMs) / 1000))
      : (() => {
          const position = Number(context.lastVideoPosition);
          return Number.isFinite(position) && position > 0 ? Math.floor(position) : 0;
        })();
  context.segmenter = YTD_SEGMENTER.createSegmenter({
    segmentLengthSeconds: context.segmentLengthSeconds,
    startAt,
    startIndex: 0,
  });
  if (context.timestampKind === "wallclock" && !context.liveTimer) {
    // A live-kind Session switched to ASR: the wallclock timeline keeps its
    // own tick feeding the scheduler (the position stream cannot).
    startLiveTimer(context);
  }
  await YTD_SESSION_PERSISTENCE.saveSessionSnapshot(chrome.storage.local, context.state);
  await persistContextPointer(context);
  // Topic ticks are the capture path's own (the captions path runs none).
  startSummaryTimer(context);

  // The §3.5 poll re-arms on the asr cadence (first beat now): the switch
  // itself submitted nothing, so the view fills as the Worker answers.
  await pollTranscriptNow(context);

  broadcastSession(context.state, { capturePath: "asr" });
  console.log(
    `[Learning Digest] 强制转写已切换（同区间单一路径）: session=${context.sessionId} ` +
      `serverSession=${context.serverSessionId} startAt=${startAt}s`,
  );
  return {
    success: true,
    sessionId: context.sessionId,
    capturePath: "asr",
    state: context.state,
    // Ticket 6.6: the adopted server overview rides every re-render reply.
    overview: context.overview ?? null,
  };
}

/**
 * The archived branch's new Session (ticket 2.7, D15): the old Session is
 * already finished (its captions kept server-side); the new one starts on
 * the SAME tab against a FRESH server Session, skipping the captions probe.
 */
async function startForcedAsrSession(oldContext) {
  const recognition = YTD_SOURCE_PLATFORMS.recognizePage(oldContext.sourceUrl);
  if (recognition.kind === "none") {
    return { success: false, error: "This page is not a recognized learning page." };
  }
  return startCaptureFlowSession(
    { tabId: oldContext.tabId, url: oldContext.sourceUrl },
    recognition,
    null,
  );
}

/**
 * Ticket 2.7: the panel's 按原样归档字幕 — the pending decision's captions
 * branch. The deferred segments (the durable copy in the Session state) go
 * out as-read (§3.3 按原样归档) and the poll re-syncs the locked view. A
 * committed path is a calm no-op: the origin locks once (首存为准).
 */
async function handleArchiveCaptionsNow() {
  const context = await ensureCaptureResumed();
  if (!context || context.ended) {
    return { success: false, error: "当前没有进行中的学习会话" };
  }
  if (context.capturePath !== "captions") {
    return { success: false, error: "本次学习已切换为语音转写，字幕不再归档。" };
  }
  if (context.state.transcriptOrigin) {
    return {
      success: true,
      alreadyArchived: true,
      state: context.state,
      overview: context.overview ?? null,
    };
  }
  const segments = context.state.captionsCoverage?.segments;
  if (!Array.isArray(segments) || segments.length === 0) {
    return { success: false, error: "没有待归档的字幕。" };
  }
  await archiveCaptionsForContext(context, { segments });
  await pollTranscriptNow(context);
  return {
    success: true,
    state: context.state,
    overview: context.overview ?? null,
  };
}

/**
 * The start wall-clock ms encoded in a Session id (`s_<base36 start
 * ms>_<random>`), or 0 when the id carries none (test doubles, hand-made
 * ids). Both resolveReportTargetSessionId (largest start = most recent end)
 * and reconstructReportMeta (the retry's meta timestamps) read this.
 *
 * @param {string} sessionId
 * @returns {number}
 */
function parseSessionId(sessionId) {
  return (
    parseInt(String(sessionId || "").replace(/^s_/, "").split("_")[0], 36) || 0
  );
}

/**
 * Resolves which ended Session the retry action should re-run. Priority:
 * an explicit sessionId from the panel, then the last Session this worker
 * ended, then the most recent ended snapshot in storage (the durable path
 * that survives a service-worker restart between end and retry).
 *
 * @param {{sessionId?: string}} message
 * @returns {Promise<string|null>}
 */
async function resolveReportTargetSessionId(message) {
  const candidates = [];
  if (typeof message?.sessionId === "string" && message.sessionId) {
    candidates.push(message.sessionId);
  }
  if (lastEndedSessionId) candidates.push(lastEndedSessionId);
  for (const sessionId of candidates) {
    const snapshot = await YTD_SESSION_PERSISTENCE.loadSessionSnapshot(
      chrome.storage.local,
      sessionId,
    );
    if (snapshot) return sessionId;
  }
  // Scan every persisted snapshot for the ended Session that started last.
  // Session ids are `s_<base36 start ms>_<random>`, and only one capture
  // runs at a time, so the largest start timestamp is the most recent end.
  const all = await chrome.storage.local.get(null);
  let best = null;
  let bestStart = -1;
  for (const [key, value] of Object.entries(all || {})) {
    if (!key.startsWith("ytd_session_") || value?.status !== "ended") continue;
    const start = parseSessionId(value.sessionId);
    if (start > bestStart) {
      bestStart = start;
      best = value.sessionId;
    }
  }
  return best;
}

/**
 * Rebuilds artifact meta for a retry that has no prior artifact to copy it
 * from: the Session id encodes the start (s_<base36 start ms>_<random>, the
 * same encoding resolveReportTargetSessionId relies on) and the Transcript's
 * last record estimates the wall-clock end. kind/platformId are not stored
 * with the snapshot, so they stay absent and the renderers omit those parts
 * of the meta line.
 *
 * @param {string} sessionId
 * @param {object} state - Session state rebuilt from the snapshot
 * @returns {{startedAtMs: number, endedAtMs: number}}
 */
function reconstructReportMeta(sessionId, state) {
  const parsed = parseSessionId(sessionId);
  // Session ids carry a real start timestamp; anything else (test doubles,
  // hand-made ids) parses to an implausible value and falls back to now.
  const startedAtMs =
    Number.isFinite(parsed) && parsed > 0 && parsed <= Date.now()
      ? parsed
      : Date.now();
  const contentEndSeconds = (state?.transcriptRecords || []).reduce(
    (end, record) =>
      Math.max(
        end,
        (Number(record?.start) || 0) + (Number(record?.duration) || 0),
      ),
    0,
  );
  const meta = {
    startedAtMs,
    endedAtMs: startedAtMs + Math.round(contentEndSeconds * 1000),
  };
  // The snapshot kept the page title (#32) through the failed first pass.
  if (state?.title) meta.title = state.title;
  return meta;
}

/**
 * The regenerateReport message action: re-POSTs the digest for the most
 * recent ended Session (or the one the panel names), persists a successful
 * artifact and broadcasts it again. Used when the original digest failed —
 * the retry entry stays live on the 纪要 tab. The ended snapshot carries the
 * server Session id (endActiveSession stamps it), so the retry survives a
 * worker restart.
 *
 * @param {{sessionId?: string}} [message]
 * @returns {Promise<{success: boolean, sessionId?: string, report?: object, error?: string}>}
 */
async function handleRegenerateReport(message) {
  const sessionId = await resolveReportTargetSessionId(message);
  if (!sessionId) {
    return { success: false, error: "没有可重新生成的已结束会话。" };
  }
  const snapshot = await YTD_SESSION_PERSISTENCE.loadSessionSnapshot(
    chrome.storage.local,
    sessionId,
  );
  if (!snapshot) {
    return { success: false, error: "找不到该会话的逐字稿，无法重新生成。" };
  }
  const state = YTD_SESSION_PIPELINE.resumeFromSnapshot(snapshot);
  if (typeof state.serverSessionId !== "string" || !state.serverSessionId) {
    // Pre-6.6 ended snapshots have no server Session id — the digest POST
    // has no target; refuse honestly instead of guessing.
    return {
      success: false,
      error: "该会话缺少服务端会话标识，无法重新生成纪要。",
    };
  }
  // Meta (#30): a prior artifact's meta is the true one; a retry after a
  // failed pass (nothing persisted) reconstructs the best available.
  const storageKey = `${YTD_REPORT_RENDER.REPORT_STORAGE_KEY_PREFIX}${sessionId}`;
  const stored = await chrome.storage.local.get(storageKey);
  const meta =
    stored?.[storageKey]?.meta ||
    reconstructReportMeta(sessionId, state);
  const { report } = await requestCourseSummary({
    serverSessionId: state.serverSessionId,
    state,
    meta,
  });
  broadcastSession(state, { report });
  return { success: true, sessionId, report };
}

async function handleGetSessionState() {
  const context = await ensureCaptureResumed();
  if (!context) return { active: false, state: null };
  return {
    active: true,
    sessionId: context.sessionId,
    kind: context.kind,
    timestampKind: context.timestampKind,
    // The transcript path (Ticket 2.5/2.4): the panel's copy and transcript
    // states key off it (字幕 for the captions path, no 录制 wording, no
    // Segment wait; 转写中 for the ASR archive path).
    capturePath: context.capturePath,
    startedAtMs: context.startedAtMs,
    state: context.state,
    // Ticket 6.6: the adopted server overview (the mapped live Topic
    // timeline) — the panel's 5s state poll renders it on the 概览 tab.
    overview: context.overview ?? null,
  };
}

/**
 * Removes one ended Session's persisted state — snapshot plus the
 * `report_<sessionId>` artifact — so its transcript and 纪要 stop surfacing
 * (the panel's 清除记录 button). The report artifact must go with the
 * snapshot so the ended local view and its report are cleared together.
 *
 * The ACTIVE Session is refused: the learner ends that one with 结束学习
 * first, so an accidental click can never tear down a running capture.
 */
async function handleClearSessionRecord(message) {
  const sessionId =
    typeof message?.sessionId === "string" ? message.sessionId : "";
  if (!sessionId) return { success: false, error: "sessionId is required" };
  const context = await ensureCaptureResumed();
  if (context?.sessionId === sessionId) {
    return { success: false, error: "SESSION_ACTIVE" };
  }
  await YTD_SESSION_PERSISTENCE.deleteSessionSnapshot(
    chrome.storage.local,
    sessionId,
  );
  await chrome.storage.local.remove(`report_${sessionId}`);
  if (lastEndedSessionId === sessionId) lastEndedSessionId = null;
  return { success: true };
}
