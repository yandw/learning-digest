/**
 * SIDE PANEL LOGIC
 *
 * Handles the UI for Learning Digest: rendering transcripts, the Session
 * Digest surfaces (概览/纪要), and notes. Source Platform capture that feeds
 * new Sessions lands with the platform ticket; until then the panel shows
 * its welcome state and can render previously cached transcripts.
 */

const DEBUG = false;
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

// The pure report renderers (#30): the 纪要 tab and the downloads share one
// data source. In the browser the global arrives via
// <script src="report-render.js">; Node tests that inject the sandbox get it
// from YTD_REPORT_RENDER, and a Node require() is only used when both are
// absent (plain Node) so minimal test sandboxes never crash on load.
const reportRender =
  typeof YTD_REPORT_RENDER !== "undefined"
    ? YTD_REPORT_RENDER
    : typeof require === "function"
      ? require("./report-render.js")
      : null;

// ============================================================
// STATE
// ============================================================

let currentVideoId = null;
// The Segment length drives user-facing wait copy (pending row, start
// toast); cached from settings at startup instead of hardcoding minutes.
// Options-page changes are picked up on the next panel load.
let segmentLengthForCopy = 30;
function segmentLengthLabel() {
  const seconds = Math.max(5, Math.floor(Number(segmentLengthForCopy) || 30));
  return seconds < 60 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}
async function refreshSegmentLengthForCopy() {
  try {
    const stored = await chrome.storage.local.get(YTD_SETTINGS.STORAGE_KEY);
    const normalized = YTD_SETTINGS.normalize(stored[YTD_SETTINGS.STORAGE_KEY] || {});
    if (Number.isFinite(normalized.segmentLengthSeconds)) {
      segmentLengthForCopy = normalized.segmentLengthSeconds;
    }
  } catch (_error) {
    // Keep the default on any storage hiccup; copy is cosmetic.
  }
}
let currentVideoUrl = null;
let currentTranscript = null;
let currentTranscriptText = null; // Plain text (for display/export)
let currentTranscriptLanguage = null;
let currentVideoTitle = "";
let currentChannelName = "";
let errorAction = null;

let currentNotes = [];
let currentNotesFilterVideoId = null;

// --- Transcript search state ---
// Search navigation only scrolls the panel. It does not seek the video.
let transcriptSearchMatches = [];
let transcriptSearchIndex = -1;

// --- Transcript reading position state ---
// Session storage survives a side panel close but clears when Chrome closes.
const TRANSCRIPT_VIEW_STATE_KEY = "ytd_transcript_view_state";
let pendingTranscriptViewState = null;
let transcriptViewStateSaveTimer = null;
let isRestoringTranscriptView = false;
let selectionActionsController = null;
let lastTranscriptScrollTop = 0;

// ============================================================
// TRANSCRIPT GROUPING
// ============================================================

const TRANSCRIPT_SEGMENT_LIMITS = Object.freeze({
  minChars: 60,
  idealChars: 180,
  maxChars: 320,
  maxSeconds: 20,
});

function normalizeCaptionText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, "$1$2")
    .replace(/([，。；：！？])\s+(?=[\u3400-\u9fff])/g, "$1")
    .replace(/\s+([,.;:!?，。；：！？])/g, "$1")
    .trim();
}

/**
 * Splits a single oversized thought at the strongest nearby punctuation.
 * Word boundaries are the final safety valve for captions with no punctuation.
 */
function splitOversizedThought(text, maxChars) {
  const parts = [];
  let rest = normalizeCaptionText(text);

  while (rest.length > maxChars) {
    const windowText = rest.slice(0, maxChars + 1);
    const lowerBound = Math.floor(maxChars * 0.55);
    let cut = -1;

    for (const pattern of [/[;:；：]\s*/g, /[,，]\s*/g, /\s/g]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(windowText))) {
        if (match.index >= lowerBound) cut = match.index + match[0].length;
      }
      if (cut > 0) break;
    }

    if (cut <= 0) cut = maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest) parts.push(rest);
  return parts;
}

/**
 * Reconstructs complete sentences across raw caption boundaries. Each segment
 * keeps the timestamp of the first caption that contributed text. Character
 * and time limits prevent a malformed entry from becoming one giant
 * row while punctuation remains the preferred boundary.
 */
function groupTranscriptEntries(entries, limits = TRANSCRIPT_SEGMENT_LIMITS) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const pieces = [];
  entries.forEach((entry, entryIndex) => {
    const text = normalizeCaptionText(entry?.text);
    if (!text) return;
    const start = Number.isFinite(Number(entry.start)) ? Number(entry.start) : 0;
    const duration = Math.max(0, Number(entry.duration) || 0);
    const sentenceParts =
      text.match(/[^.!?;:,。！？；：，]+(?:[.!?;:,。！？；：，]+["')\]”’）】」』]*|$)/g) ||
      [text];
    let consumedChars = 0;

    sentenceParts.forEach((sentencePart) => {
      const cleanPart = normalizeCaptionText(sentencePart);
      if (!cleanPart) return;
      const oversizedParts = splitOversizedThought(cleanPart, limits.maxChars);
      oversizedParts.forEach((part, partIndex) => {
        const ratio = text.length ? Math.min(1, consumedChars / text.length) : 0;
        pieces.push({
          text: part,
          start: start + duration * ratio,
          semanticEnd:
            /[.!?。！？]["')\]”’）】」』]*$/.test(part) ||
            oversizedParts.length > 1,
          clauseEnd: /[;:,；：，]["')\]”’）】」』]*$/.test(part),
          sourceOrder: `${entryIndex}:${partIndex}`,
        });
        consumedChars += part.length + 1;
      });
    });
  });

  const grouped = [];
  let current = null;

  const flush = () => {
    if (!current || !current.text.trim()) return;
    const index = grouped.length;
    const text = normalizeCaptionText(current.text);
    grouped.push({
      id: `segment-${index}-${Math.round(current.start * 1000)}`,
      start: current.start,
      text,
      texts: [text],
    });
    current = null;
  };

  pieces.forEach((piece) => {
    if (!current) current = { start: piece.start, text: "" };
    current.text = normalizeCaptionText(`${current.text} ${piece.text}`);
    const elapsed = Math.max(0, piece.start - current.start);
    const comfortablySized = current.text.length >= limits.minChars;
    const reachedIdeal = current.text.length >= limits.idealChars;
    const atNaturalBoundary =
      piece.semanticEnd ||
      (piece.clauseEnd &&
        (reachedIdeal ||
          current.text.length >= limits.maxChars ||
          elapsed >= limits.maxSeconds));
    const reachedGuardrail =
      atNaturalBoundary &&
      (current.text.length >= limits.maxChars || elapsed >= limits.maxSeconds);
    const reachedHardGuardrail =
      current.text.length >= Math.round(limits.maxChars * 1.2) ||
      elapsed >= limits.maxSeconds + 5;

    if (
      (atNaturalBoundary && (comfortablySized || elapsed >= 8)) ||
      (atNaturalBoundary && reachedIdeal) ||
      reachedGuardrail ||
      reachedHardGuardrail
    ) {
      flush();
    }
  });
  flush();

  return grouped;
}

// ============================================================
// INITIALIZATION
// ============================================================

document.addEventListener("DOMContentLoaded", async () => {
  setupEventListeners();
  // The first Session paint must wait for this value: Chrome storage can
  // resolve after refreshSessionUI(), leaving the pending row at the 30s
  // default even when the learner configured a shorter Segment.
  await refreshSegmentLengthForCopy();
  await evictOldCacheEntries(20);

  // P6 authorization gate: a valid linked credential unlocks everything;
  // anything else shows only the guide below.
  if (await runStartupGate()) {
    await startAuthorizedSession();
  }
});

/**
 * The post-gate startup: the welcome-state sequence the panel has always
 * run. (Ticket 6.6: the old AI-key config gate is gone with the local AI
 * config — the P6 authorization gate above is the only precondition.)
 */
async function startAuthorizedSession() {
  unlockAfterAuth();
}

/**
 * The startup authorization probe (P6): asks the background to present the
 * stored credential to GET /v1/me. Returns true when authorized (the caller
 * continues into the normal startup sequence); otherwise shows the guide
 * and returns false.
 */
async function runStartupGate() {
  let authStatus = null;
  try {
    authStatus = await chrome.runtime.sendMessage({ action: "checkAuth" });
  } catch (_error) {
    authStatus = { authorized: false, reason: "unreachable" };
  }
  if (authStatus && authStatus.authorized === true) {
    return true;
  }
  showAuthGate(authStatus || { authorized: false, reason: "unconfigured" });
  return false;
}

/**
 * The post-authorization startup sequence: restore the surfaces the gate
 * hid, then run the welcome-state startup the panel has always run.
 */
function unlockAfterAuth() {
  setSettingsButtonVisible(true);
  showState("welcome");
  setupSessionUI();
  renderReportTab();
  // The 概览 first-topic hint names the configured tick interval.
  void refreshSummaryIntervalMinutes();
  // P8 (#58): when the active tab is a recognized video page, one read-only
  // resolve probe (inside the background) can announce "已在你的学习库"
  // before the learner clicks 收藏当前页. Pages without a confirmable
  // identity never reach the API, so panel opens stay quiet.
  void refreshCollectEntry();
  // P10 (#59): the course tab list — pick a target, 开始学习 records it.
  void refreshCourseTabs();
}

// Listen for messages from the background script.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "noteSaved") {
    // Refresh notes list when a new note is saved
    const filterAll = document
      .getElementById("notesFilterAll")
      ?.classList.contains("active");
    loadNotes(filterAll ? null : currentNotesScopeId());
    sendResponse({ success: true });
  }
  if (message.action === "authAuthorized") {
    // The link flow finished in the background: re-run the gate and, when
    // it passes, continue into the full startup sequence.
    void (async () => {
      if (await runStartupGate()) {
        await startAuthorizedSession();
      }
    })();
    sendResponse({ success: true });
  }
  if (message.action === "authState" && message.authorized === false) {
    // Authorization died (a failed exchange, or a blocked capture attempt):
    // back to the guide.
    showAuthGate(message);
    sendResponse({ success: true });
  }
  if (message.action === "learningTargetChanged") {
    // P10 (#59): the recorded target changed — locked (the Session started)
    // or released (it ended; the list becomes selectable again).
    renderLearningTargetLabel(message.target ? message.target.target : null);
    if (!message.target) {
      void refreshCourseTabs();
    } else {
      updateCourseTabsVisibility();
    }
    sendResponse({ success: true });
  }
  if (message.action === "panelNotice" && message.kind === "unrecognizedPage") {
    // Ticket 5.4 (#93): the worker opened the panel from a page outside the
    // learning scope — the neutral banner names what still works (collect)
    // and what needs a course page. Registered on the top-level listener so
    // it works in every view, the gate included.
    showPageScopeNotice();
    sendResponse({ success: true });
  }
  return false;
});

/**
 * The unrecognized-page banner (ticket 5.4, #93): one-time per open (the
 * worker sends it on each unrecognized-page click), dismissible in place —
 * nothing is persisted, so nothing can go stale.
 */
function showPageScopeNotice() {
  const banner = document.getElementById("pageScopeNotice");
  if (banner) {
    banner.style.display = "flex";
  }
}

// ============================================================
// EVENT LISTENERS
// ============================================================

function setupEventListeners() {
  // Tab switching
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  // Error retry
  document.getElementById("errorBtn").addEventListener("click", () => {
    if (errorAction) {
      errorAction();
      return;
    }
    if (currentVideoId) {
      startDigest(currentVideoId, currentVideoUrl);
    }
  });

  document.getElementById("settingsBtn")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "openOptions" });
  });

  // P7 linked logout: revoke the whole credential group server-side (the
  // Web session dies with it), clear the stored credential and return to
  // the guide, whose 授权页 entry doubles as the re-login path.
  document.getElementById("logoutBtn")?.addEventListener("click", () => {
    void (async () => {
      try {
        await chrome.runtime.sendMessage({ action: "logout" });
      } catch (_error) {
        // The worker may be gone (a restart during the click): the guide
        // below still reflects the logged-out state this panel requested.
      }
      showAuthGate({ authorized: false, reason: "unconfigured" });
    })();
  });

  // 重新获取字幕: re-runs the captions probe on the panel's active tab
  // regardless of the current captions state; the button itself carries the
  // verdict (检测中… → 有字幕 / 无字幕 / 无法检测), with the detail in the
  // title tooltip. The verdict belongs to the page that was checked.
  document.getElementById("recheckCaptionsBtn")?.addEventListener("click", () => {
    void recheckCaptions();
  });

  // Authorization gate (P6): open the Web confirmation page, or re-run the
  // probe after the learner believes the link is done.
  document.getElementById("openAuthPageBtn")?.addEventListener("click", () => {
    showAuthGateWaiting();
    chrome.runtime.sendMessage({ action: "openAuthPage" });
  });
  // Ticket 5.4 (#93): the guide's settings entry — the learning-service
  // address lives in the options page, and the gate hides the header's
  // 设置 button. Direct openOptionsPage call from the panel (no round-trip).
  // r5-7 review fix: a refused open must not become an unhandled rejection
  // — the failure lands in the storage breadcrumb channel (the same
  // `{ at, ... }` shape the worker's breadcrumbs use) beside the console
  // line.
  document.getElementById("authGateSettingsBtn")?.addEventListener("click", () => {
    void (async () => {
      try {
        await chrome.runtime.openOptionsPage();
      } catch (error) {
        console.error("[Learning Digest] 打开设置页失败:", error?.message || error);
        chrome.storage.local
          .set({
            ytd_last_options_open: {
              at: Date.now(),
              outcome: "failed",
              detail: error?.message || "open-failed",
            },
          })
          .catch(() => {});
      }
    })();
  });
  document.getElementById("authRecheckBtn")?.addEventListener("click", () => {
    void (async () => {
      if (await runStartupGate()) {
        await startAuthorizedSession();
      }
    })();
  });

  // Collect current page (P8, #58): the active tab becomes a favorite.
  document
    .getElementById("collectPageBtn")
    ?.addEventListener("click", () => {
      void collectCurrentPage();
    });
  document
    .getElementById("openCollectedResourceBtn")
    ?.addEventListener("click", () => {
      if (!collectedResourceId) return;
      void chrome.runtime.sendMessage({
        action: "openResourceDetail",
        resourceId: collectedResourceId,
      });
    });

  // Unrecognized-page scope notice (ticket 5.4, #93): the × dismisses the
  // banner in place; the next unrecognized-page click shows it again.
  document
    .getElementById("pageScopeNoticeClose")
    ?.addEventListener("click", () => {
      const banner = document.getElementById("pageScopeNotice");
      if (banner) {
        banner.style.display = "none";
      }
    });

  // Course tab list (P10, #59): 开始学习 opens the Session on the chosen
  // course tab — and for an unresolved target it favorites INLINE first
  // (ticket 5.6, #95: 收藏+开始一体化; the old secondary collect button is
  // gone). P11 (#60): 继续学习/从头开始 position the player for a chosen
  // target with progress — only 开始学习 records.
  document
    .getElementById("startLearningForTargetBtn")
    ?.addEventListener("click", () => {
      void startLearningForTarget();
    });
  document
    .getElementById("seekResumeTargetBtn")
    ?.addEventListener("click", () => {
      void seekChosenTarget(courseTargetUi.resumePositionMs);
    });
  document
    .getElementById("seekFromStartTargetBtn")
    ?.addEventListener("click", () => {
      void seekChosenTarget(0);
    });

  // Library note entry (P12, #61): the note text goes to the background,
  // which resolves the current page and posts the note (a recognized video
  // page carries the current media position). A network failure keeps a
  // local draft; the same button then retries it.
  document
    .getElementById("saveNoteBtn")
    ?.addEventListener("click", () => {
      void saveLibraryNote();
    });
  document
    .getElementById("discardNoteDraftBtn")
    ?.addEventListener("click", () => {
      void discardNoteDraft();
    });

  // Transcript actions
  document
    .getElementById("copyTranscriptBtn")
    ?.addEventListener("click", copyTranscript);
  document
    .getElementById("exportTranscriptBtn")
    ?.addEventListener("click", exportTranscript);
  setupTranscriptSearch();
  setupReportTab();

  // pagehide also covers closing the side panel without a tab change.
  window.addEventListener("pagehide", () => {
    void saveCurrentTranscriptViewState();
  });

  // Remember the transcript reading position as the user scrolls.
  document.getElementById("contentArea")?.addEventListener(
    "scroll",
    scheduleTranscriptViewStateSave,
  );

  document.getElementById("notesFilterThis")?.addEventListener("click", () => {
    applyNotesFilter(false);
  });
  document.getElementById("notesFilterAll")?.addEventListener("click", () => {
    applyNotesFilter(true);
  });

  // Session notes carry a jumpable stamp; one delegated listener covers
  // every row render.
  document
    .getElementById("notesList")
    ?.addEventListener("click", handleNotesListClick);

  // Ticket 2.7: the captions decision buttons (强制转写 / 按原样归档字幕)
  // ride the transcript rows, which re-render per broadcast — one delegated
  // listener covers every re-render.
  document
    .getElementById("sessionTranscript")
    ?.addEventListener("click", handleCaptionsActionClick);

  // The selection toolbar serves both transcript surfaces (legacy rows and
  // session records), so it is wired once at startup.
  setupExplainFeature();
}

/**
 * Applies a notes filter button press: updates the pressed state and loads
 * the matching scope (本会话 = the current Session or video, 全部笔记 = all).
 */
function applyNotesFilter(showAll) {
  setNotesFilter(showAll);
  loadNotes(showAll ? null : currentNotesScopeId());
}

function setNotesFilter(showAll) {
  const thisVideoButton = document.getElementById("notesFilterThis");
  const allNotesButton = document.getElementById("notesFilterAll");
  thisVideoButton?.classList.toggle("active", !showAll);
  thisVideoButton?.setAttribute("aria-pressed", String(!showAll));
  allNotesButton?.classList.toggle("active", showAll);
  allNotesButton?.setAttribute("aria-pressed", String(showAll));
}

// ============================================================
// DIGEST PIPELINE
// ============================================================

/**
 * Loads a previously cached digest for a session. Source Platform capture
 * that produces new transcripts lands with the platform ticket; until then
 * a session with no cached digest has nothing to show.
 */
async function startDigest(videoId, videoUrl) {
  // Check if we already have this video loaded in memory
  if (videoId === currentVideoId && currentTranscript) {
    showState("results");
    return;
  }

  const videoChanged = videoId !== currentVideoId;

  if (videoChanged) {
    resetTranscriptSearch();
    lastTranscriptScrollTop = 0;
    pendingTranscriptViewState = await loadTranscriptViewState(videoId);
    document
      .getElementById("contentArea")
      ?.classList.toggle(
        "restoring-transcript-view",
        Boolean(pendingTranscriptViewState),
      );
  }

  // Check cache for this video
  const cached = await loadFromCache(videoId);
  if (cached) {
    debugLog("Loading from cache:", videoId);
    currentVideoId = videoId;
    currentVideoUrl = videoUrl;
    currentTranscript = cached.transcript;
    currentTranscriptText = cached.transcriptText;
    currentTranscriptLanguage = cached.transcriptLanguage || null;

    if (currentVideoTitle || currentChannelName) {
      const videoInfo = document.getElementById("videoInfo");
      document.getElementById("videoTitle").textContent = currentVideoTitle;
      document.getElementById("videoChannel").textContent = currentChannelName;
      videoInfo.style.display = "block";
    }

    // Always render transcript first
    renderTranscript();

    showState("results");
    document.getElementById("tabsNav").style.display = "flex";
    restorePendingTranscriptViewState(videoId);

    // Load notes for this video
    loadNotes(videoId);
    return;
  }

  currentVideoId = videoId;
  currentVideoUrl = videoUrl;
  currentTranscript = null;
  currentTranscriptText = null;
  currentTranscriptLanguage = null;

  // No transcript source is wired up yet (Source Platform capture lands
  // with the platform ticket), so a session without a cached digest has
  // nothing to show.
  showState("welcome");
}

// ============================================================
// RENDERING
// ============================================================

function renderTranscript() {
  if (!currentTranscript) return;

  const transcriptList = document.getElementById("transcriptList");
  transcriptList.innerHTML = "";

  const existingBadge = document.getElementById("transcriptSourceBadge");
  if (existingBadge) existingBadge.remove();

  // Group entries using smart sentence-boundary + time-guardrail logic
  const grouped = groupTranscriptEntries(currentTranscript);

  grouped.forEach((group) => {
    const div = document.createElement("div");
    div.className = "transcript-entry";
    div.dataset.seconds = group.start;

    const minutes = Math.floor(group.start / 60);
    const seconds = Math.floor(group.start % 60);
    const timestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;

    div.innerHTML = `
      <span class="transcript-time">${timestamp}</span>
      <span class="transcript-text">${renderSubtitleInlineMarkup(group.text)}</span>
    `;

    transcriptList.appendChild(div);
  });

  // Reapply an active query after a language mode rerenders the transcript.
  refreshTranscriptSearch({ preserveIndex: false, scroll: false });
}

// ============================================================
// TRANSCRIPT SEARCH
// ============================================================

/**
 * Finds separate, case-insensitive literal matches. A literal search is
 * important here because punctuation such as "." must be treated as transcript
 * text, not as a regular expression command.
 */
function findLiteralTranscriptMatches(text, query) {
  const source = String(text || "");
  const needle = String(query || "").trim();
  if (!needle) return [];

  const escapedNeedle = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(escapedNeedle, "giu");
  const matches = [];
  for (const match of source.matchAll(matcher)) {
    matches.push({ start: match.index, end: match.index + match[0].length });
  }

  return matches;
}

/**
 * Removes old marks before a new search. Restoring plain text first prevents
 * nested marks when the user types one more letter into the search field.
 */
function clearTranscriptSearchHighlights() {
  document
    .querySelectorAll("#transcriptList mark.transcript-search-highlight")
    .forEach((mark) => {
      const parent = mark.parentNode;
      mark.replaceWith(document.createTextNode(mark.textContent || ""));
      parent?.normalize();
    });

  document
    .querySelectorAll("#transcriptList .transcript-entry.search-current")
    .forEach((row) => row.classList.remove("search-current"));
}

/**
 * Replaces matching parts of one text node with mark elements. We collect all
 * text nodes before changing the DOM, so each replacement is safe and stable.
 */
function markTranscriptTextNode(textNode, query) {
  const ranges = findLiteralTranscriptMatches(textNode.nodeValue, query);
  if (!ranges.length) return [];

  const fragment = document.createDocumentFragment();
  const marks = [];
  let cursor = 0;

  ranges.forEach(({ start, end }) => {
    if (start > cursor) {
      fragment.appendChild(
        document.createTextNode(textNode.nodeValue.slice(cursor, start)),
      );
    }

    const mark = document.createElement("mark");
    mark.className = "transcript-search-highlight";
    mark.textContent = textNode.nodeValue.slice(start, end);
    fragment.appendChild(mark);
    marks.push(mark);
    cursor = end;
  });

  if (cursor < textNode.nodeValue.length) {
    fragment.appendChild(
      document.createTextNode(textNode.nodeValue.slice(cursor)),
    );
  }

  textNode.parentNode.replaceChild(fragment, textNode);
  return marks;
}

/**
 * Updates the result count and navigation buttons from the current search
 * state. The live output gives the same information to screen reader users.
 */
function updateTranscriptSearchControls(query) {
  const count = document.getElementById("transcriptSearchCount");
  const previous = document.getElementById("transcriptSearchPrevBtn");
  const next = document.getElementById("transcriptSearchNextBtn");
  const hasMatches = transcriptSearchMatches.length > 0;

  if (count) {
    count.textContent = !query
      ? ""
      : hasMatches
        ? `${transcriptSearchIndex + 1} / ${transcriptSearchMatches.length}`
        : "无匹配结果";
  }
  if (previous) previous.disabled = !hasMatches;
  if (next) next.disabled = !hasMatches;
}

/**
 * Shows which match is current.
 */
function revealCurrentTranscriptSearchMatch({ scroll = true } = {}) {
  transcriptSearchMatches.forEach((mark) => mark.classList.remove("current"));
  document
    .querySelectorAll("#transcriptList .transcript-entry.search-current")
    .forEach((row) => row.classList.remove("search-current"));

  const mark = transcriptSearchMatches[transcriptSearchIndex];
  if (!mark) return;

  mark.classList.add("current");
  mark.closest(".transcript-entry")?.classList.add("search-current");

  if (!scroll) return;
  mark.scrollIntoView({ behavior: "smooth", block: "center" });
}

/**
 * Searches the transcript that is visible now. This means Original searches
 * source subtitles, Chinese searches translated text, and Bilingual searches
 * both columns. Translated rows call this again as their text arrives.
 */
function refreshTranscriptSearch({ preserveIndex = false, scroll = true } = {}) {
  const input = document.getElementById("transcriptSearchInput");
  const clearButton = document.getElementById("transcriptSearchClearBtn");
  const query = String(input?.value || "").trim();
  const previousIndex = transcriptSearchIndex;

  clearTranscriptSearchHighlights();
  transcriptSearchMatches = [];
  transcriptSearchIndex = -1;
  if (clearButton) clearButton.hidden = !input?.value;

  if (!query) {
    updateTranscriptSearchControls(query);
    return;
  }

  document
    .querySelectorAll("#transcriptList .transcript-entry")
    .forEach((row) => {
      const content = row.querySelector(".transcript-text, .transcript-copy");
      if (!content) return;

      const textNodes = [];
      const walker = document.createTreeWalker(
        content,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            const parent = node.parentElement;
            if (!node.nodeValue || parent?.closest("button")) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          },
        },
      );
      while (walker.nextNode()) textNodes.push(walker.currentNode);
      textNodes.forEach((node) => {
        transcriptSearchMatches.push(...markTranscriptTextNode(node, query));
      });
    });

  if (transcriptSearchMatches.length) {
    transcriptSearchIndex = preserveIndex
      ? Math.min(Math.max(previousIndex, 0), transcriptSearchMatches.length - 1)
      : 0;
    revealCurrentTranscriptSearchMatch({ scroll });
  }
  updateTranscriptSearchControls(query);
}

/**
 * Moves through results in a loop, like the browser's built-in Find control.
 */
function moveTranscriptSearch(direction) {
  if (!transcriptSearchMatches.length) return;
  transcriptSearchIndex =
    (transcriptSearchIndex + direction + transcriptSearchMatches.length) %
    transcriptSearchMatches.length;
  revealCurrentTranscriptSearchMatch();
  updateTranscriptSearchControls(
    document.getElementById("transcriptSearchInput")?.value.trim(),
  );
}/**
 * Clears search when the user opens a different video. A query for the old
 * video is unlikely to help and can make the next transcript look empty.
 */
function resetTranscriptSearch({ focus = false } = {}) {
  const input = document.getElementById("transcriptSearchInput");
  if (input) input.value = "";
  refreshTranscriptSearch({ scroll: false });
  if (focus) input?.focus();
}

/**
 * Wires mouse and keyboard controls once when the side panel starts.
 */
function setupTranscriptSearch() {
  const input = document.getElementById("transcriptSearchInput");
  const clearButton = document.getElementById("transcriptSearchClearBtn");
  const previous = document.getElementById("transcriptSearchPrevBtn");
  const next = document.getElementById("transcriptSearchNextBtn");
  if (!input) return;

  input.addEventListener("input", () => refreshTranscriptSearch());
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      moveTranscriptSearch(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && input.value) {
      event.preventDefault();
      resetTranscriptSearch({ focus: true });
    }
  });

  clearButton?.addEventListener("click", () => {
    resetTranscriptSearch({ focus: true });
  });
  previous?.addEventListener("click", () => moveTranscriptSearch(-1));
  next?.addEventListener("click", () => moveTranscriptSearch(1));
}

function getDisplayedTranscriptText() {
  return currentTranscriptText || "";
}

function copyTranscript() {
  copyToClipboardWithFeedback(getDisplayedTranscriptText(), "copyTranscriptBtn");
}

function exportTranscript() {
  const transcriptContent = getDisplayedTranscriptText();

  let exportText = "";
  exportText += `逐字稿\n`;
  exportText += `${"=".repeat(60)}\n\n`;
  exportText += `标题：${currentVideoTitle || "未知"}\n`;
  exportText += `课程：${currentChannelName || "未知"}\n`;
  exportText += `\n${"=".repeat(60)}\n\n`;

  exportText += `逐字稿：\n\n${transcriptContent}\n`;
  exportText += `\n${"=".repeat(60)}\n`;
  exportText += `由 Learning Digest 导出\n`;

  const filename = `${sanitizeFilename(currentVideoTitle)}-transcript.txt`;
  downloadTextFile(exportText, filename);
}

// ============================================================
// UI STATE MANAGEMENT
// ============================================================

function showState(state) {
  document.getElementById("welcomeState").style.display =
    state === "welcome" ? "grid" : "none";
  document.getElementById("loadingState").style.display =
    state === "loading" ? "block" : "none";
  document.getElementById("errorState").style.display =
    state === "error" ? "block" : "none";
  const uploadEl = document.getElementById("uploadState");
  if (uploadEl) uploadEl.style.display = "none"; // Upload state removed — always hidden
  const authGateEl = document.getElementById("authGateState");
  if (authGateEl) {
    authGateEl.style.display = state === "authGate" ? "grid" : "none";
  }
  if (state === "authGate") {
    retireSourceHistory();
    courseNoteEdits.clear();
    setCourseNoteSession(null);
    const card = document.getElementById("sessionCourseCard");
    if (card) card.hidden = true;
  }
  document.getElementById("resultsState").style.display =
    state === "results" ? "block" : "none";

  // The tab bar only belongs on the results view. We toggle it HERE, in one
  // place, so it tracks the view automatically. Previously each caller had to
  // remember to re-show it after showState("results"), and one path forgot —
  // which is why the tabs could vanish when re-opening an already-analyzed video.
  document.getElementById("tabsNav").style.display =
    state === "results" ? "flex" : "none";
}

function updateLoading(title, subtitle) {
  document.getElementById("loadingText").textContent = title;
  document.getElementById("loadingSubtext").textContent = subtitle;
}

function showError(title, message) {
  errorAction = null;
  showState("error");
  document.getElementById("errorTitle").textContent = title;
  document.getElementById("errorMessage").textContent = message;
  document.getElementById("errorBtn").textContent = "重试";
}

// ============================================================
// AUTHORIZATION GATE VIEW (P6)
// ============================================================

const AUTH_GATE_COPY = {
  unconfigured:
    "先把 Learning Digest 插件关联到你的学习库账号：点击下方按钮，在打开的网页中登录并确认关联，完成后这里会自动解锁。",
  unauthorized:
    "授权已失效，请重新关联学习库账号：点击下方按钮，在打开的网页中重新确认，完成后这里会自动解锁。",
  unreachable:
    "暂时连不上学习服务。请检查设置中的学习服务 API 地址，或稍后点击下方按钮重试。",
  linkFailed: null, // the exchange failure message arrives with the event
};

function setSettingsButtonVisible(visible) {
  const controls = document.getElementById("panelControls");
  if (controls) {
    controls.hidden = !visible;
    if (!visible) controls.open = false;
  }
  const settingsBtn = document.getElementById("settingsBtn");
  if (settingsBtn) {
    settingsBtn.style.display = visible ? "" : "none";
  }
  // P7 linked logout: the 退出登录 entry belongs to the authorized shell
  // only; the gate view's 授权页按钮 is the re-login entry that replaces it.
  const logoutBtn = document.getElementById("logoutBtn");
  if (logoutBtn) {
    logoutBtn.style.display = visible ? "" : "none";
  }
  // The 重新获取字幕 probe talks to the worker, which needs no credential
  // for a pure page read; it still rides the same authorized shell so the
  // gate view keeps a single re-login entry.
  const recheckBtn = document.getElementById("recheckCaptionsBtn");
  if (recheckBtn) {
    recheckBtn.style.display = visible ? "" : "none";
  }
  // The 挂载页面 switcher is shell chrome too: hidden on the gate view
  // alongside the buttons, shown once the panel is authorized.
  const mountSelect = document.getElementById("mountPageSelect");
  if (mountSelect) {
    mountSelect.style.display = visible ? "" : "none";
  }
}

let captionsRecheck = null;

function resetCaptionsRecheck() {
  captionsRecheck = null;
  const button = document.getElementById("recheckCaptionsBtn");
  if (!button) return;
  button.className = "settings-btn";
  button.textContent = "重新获取字幕";
  button.title = "重新检测当前页面是否有字幕";
  button.disabled = false;
}

/**
 * The 重新获取字幕 click: probe the panel's active tab through the worker
 * and put the verdict on the button (label + state class + tooltip). The
 * worker's probe is side-effect-free — no Session, no archive — so a
 * recheck never disturbs an ongoing learning Session.
 */
async function recheckCaptions() {
  const btn = document.getElementById("recheckCaptionsBtn");
  if (!btn || btn.disabled) return;
  const check = { tab: null };
  captionsRecheck = check;
  const setState = (className, label, tooltip) => {
    btn.className = `settings-btn ${className}`;
    btn.textContent = label;
    btn.title = tooltip;
  };
  setState("recheck-busy", "检测中…", "正在检测当前页面的字幕…");
  btn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (captionsRecheck !== check) return;
    if (!tab || typeof tab.id !== "number" || !tab.url) {
      setState("recheck-error", "无法检测", "找不到当前标签页。");
      return;
    }
    check.tab = tab;
    const result = await chrome.runtime.sendMessage({
      action: "recheckCaptions",
      tabId: tab.id,
      url: tab.url,
    });
    if (captionsRecheck !== check) return;
    if (!result || result.ok !== true) {
      setState(
        "recheck-error",
        "无法检测",
        (result && result.message) || "当前页面不支持字幕检测。",
      );
      return;
    }
    if (result.available) {
      const language = (result.track && result.track.language) || "?";
      const kind = result.track?.asr ? "自动字幕" : "字幕";
      setState(
        "recheck-ok",
        "有字幕",
        `检测到 ${language} ${kind} · ${result.segmentCount} 段`,
      );
      return;
    }
    // reasonLabel is the worker-side translation (the panel stays free of
    // the reader's internal codes); the raw reason is the last-resort
    // fallback so an unmapped code still reads honestly.
    const reason = result.reasonLabel || result.reason || "未找到字幕";
    const siteNote =
      result.captionsEnabledBySite === false ? "（学习服务已关闭该站点字幕功能）" : "";
    setState("recheck-no", "无字幕", `${reason}${siteNote}`);
  } catch (_error) {
    if (captionsRecheck === check) {
      setState("recheck-error", "检测失败", "插件连接失败，请刷新后重试。");
    }
  } finally {
    if (captionsRecheck === check) btn.disabled = false;
  }
}

// ============================================================
// HEADER PAGE SWITCHER (0.2.34): 挂载页面下拉
// ============================================================
//
// The header dropdown lists every open supported video page; the selected
// entry is the page the extension is currently mounted on (the running
// Session's tab). Choosing another page jumps the browser there; when a
// Session runs on a DIFFERENT course, the worker asks for a confirm first
// (the switch ends the current Session without the AI report — the same
// trade the toolbar-icon course switch makes) and only then re-mounts.

const mountPagesUi = {
  sessionTabId: null,
  busy: false,
};

/** The dropdown's label for one page: the session's mount carries a mark. */
function mountPageOptionText(page, isSessionTab) {
  const title = page.title || page.url || "未命名页面";
  return isSessionTab ? `● ${title}` : title;
}

function renderMountPageOptions(select, result) {
  const pages = Array.isArray(result.pages) ? result.pages : [];
  const session = result.session || null;
  select.textContent = "";
  if (pages.length === 0 && !session) {
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "无学习页面";
    empty.disabled = true;
    select.append(empty);
    return;
  }
  const sessionTabId = session ? session.tabId : null;
  mountPagesUi.sessionTabId = sessionTabId;

  const appendOption = (page, isSessionTab) => {
    const option = document.createElement("option");
    option.value = String(page.tabId);
    option.textContent = mountPageOptionText(page, isSessionTab);
    option.title = page.title || page.url || "";
    select.append(option);
    return option;
  };

  if (sessionTabId !== null) {
    const group = document.createElement("optgroup");
    group.label = "当前挂载";
    select.append(group);
    const inPages = pages.find((page) => page.tabId === sessionTabId);
    // The session's tab can be momentarily absent from the pages list (its
    // title still resolving); the pointer's own copy keeps the entry alive.
    const entry = appendOption(inPages || session, true);
    group.append(entry);
    const rest = pages.filter((page) => page.tabId !== sessionTabId);
    if (rest.length > 0) {
      const others = document.createElement("optgroup");
      others.label = "其他页面";
      select.append(others);
      for (const page of rest) others.append(appendOption(page, false));
    }
    select.value = String(sessionTabId);
    return;
  }
  for (const page of pages) appendOption(page, false);
  const active = pages.find((page) => page.active) || pages[0];
  if (active) select.value = String(active.tabId);
}

async function refreshMountPages() {
  const select = document.getElementById("mountPageSelect");
  if (!select) return;
  // Re-rendering while the dropdown is open would close it mid-choice.
  if (document.activeElement === select) return;
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ action: "getLearningPages" });
  } catch (_error) {
    return;
  }
  if (!result || !result.ok) return;
  renderMountPageOptions(select, result);
}

/**
 * The dropdown's change: jump, or — when a Session runs on a different
 * course — confirm then switch. The confirm copy only appears when the
 * worker says the choice is a real course switch (same-course picks jump
 * straight away).
 */
async function switchMountPage(tabId) {
  if (mountPagesUi.busy) {
    await refreshMountPages();
    return;
  }
  mountPagesUi.busy = true;
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ action: "switchLearningPage", tabId });
  } catch (_error) {
    result = null;
  }
  if (result && result.ok === false && result.reason === "courseSwitchConfirm") {
    const confirmed = window.confirm(
      "切换挂载将结束当前学习（进度已保存，但本次不生成 AI 报告），并在所选页面开始新的学习。\n\n确认切换？",
    );
    if (confirmed) {
      try {
        result = await chrome.runtime.sendMessage({
          action: "switchLearningPage",
          tabId,
          confirmed: true,
        });
      } catch (_error) {
        result = null;
      }
    } else {
      result = { ok: true, action: "cancelled" };
    }
  }
  mountPagesUi.busy = false;
  if (!result || !result.ok) {
    window.alert((result && result.message) || "页面切换失败，请重试。");
  }
  await refreshMountPages();
}

/**
 * The gate view: every functional surface (tabs, session bar, settings
 * entry) is replaced by the authorization guide. All the learner can do
 * here is open the authorization page or re-check.
 */
function showAuthGate(status) {
  setSettingsButtonVisible(false);
  showState("authGate");
  // The course tab list is an unlocked-panel surface: the gate hides it.
  courseTargetUi.available = false;
  const courseBox = document.getElementById("courseTabsBox");
  if (courseBox) courseBox.style.display = "none";

  const message =
    status && status.reason === "linkFailed" && status.message
      ? status.message
      : AUTH_GATE_COPY[status && status.reason] || AUTH_GATE_COPY.unconfigured;
  const statusEl = document.getElementById("authGateStatus");
  if (statusEl) {
    statusEl.textContent = message || "";
  }
  const waitingEl = document.getElementById("authGateWaiting");
  if (waitingEl) {
    waitingEl.style.display = "none";
  }
}

/** The waiting copy while the authorization page tab is open. */
function showAuthGateWaiting() {
  const waitingEl = document.getElementById("authGateWaiting");
  if (waitingEl) {
    waitingEl.style.display = "block";
  }
}

// ============================================================
// COLLECT CURRENT PAGE (P8, #58)
// ============================================================
//
// The welcome-state 收藏当前页 entry: the background turns the learner's
// active tab into a favorite (POST /v1/resources, contract §3.1) and can
// pre-probe whether the source is already in the library (POST
// /v1/sources/resolve, contract §3.4, read-only). This side is only copy
// and messaging; the URL/identity work and the Bearer token stay in the
// service worker, and a 401 pushes the panel back through showAuthGate.

const COLLECT_STATUS_COPY = {
  collecting: "正在收藏…",
  created: "已收藏",
  existing: "已在库中，返回同一条资料",
  inLibrary: "该来源已在你的学习库",
  failed: "收藏没有完成，请稍后重试。",
};

function setCollectStatus(text) {
  const statusEl = document.getElementById("collectStatus");
  if (!statusEl) return;
  statusEl.textContent = text || "";
  statusEl.style.display = text ? "block" : "none";
}

/** The 已在你的学习库 announcement, with the resource's title when known. */
function describeResolvedSource(resolution) {
  const title =
    resolution.resource && typeof resolution.resource.title === "string"
      ? resolution.resource.title.trim()
      : "";
  return title
    ? `${COLLECT_STATUS_COPY.inLibrary}：${title}`
    : COLLECT_STATUS_COPY.inLibrary;
}

let collectedResourceId = null;
let currentPageIsCourse = null;

/** Keeps the Web detail entry in lockstep with the current collect verdict. */
function setCollectedResource(resource) {
  collectedResourceId =
    resource && typeof resource.id === "string" && resource.id.trim()
      ? resource.id
      : null;
  const detailButton = document.getElementById("openCollectedResourceBtn");
  if (detailButton) {
    detailButton.style.display = collectedResourceId ? "" : "none";
    detailButton.disabled = !collectedResourceId;
  }
  const collectButton = document.getElementById("collectPageBtn");
  if (collectButton) collectButton.hidden = Boolean(collectedResourceId);
  const hint = document.getElementById("pageLearningHint");
  if (hint) hint.hidden = Boolean(collectedResourceId) || currentPageIsCourse === true;
}

let collectEntryRequest = 0;

async function refreshCollectEntry() {
  if (document.getElementById("panelControls")?.hidden === true) return;
  const request = ++collectEntryRequest;
  const currentPage = document.getElementById("currentPage");
  if (currentPage) currentPage.hidden = true;
  setCollectStatus("");
  setCollectedResource(null);
  let resolution = null;
  try {
    resolution = await chrome.runtime.sendMessage({
      action: "resolveCurrentSource",
    });
  } catch (_error) {
    return;
  }
  if (request !== collectEntryRequest) return;
  currentPageIsCourse = resolution?.page?.isCourse ?? null;
  updateCourseTabsVisibility();
  if (currentPage && resolution?.page) {
    document.getElementById("currentPageTitle").textContent = resolution.page.title;
    document.getElementById("currentPageDomain").textContent = resolution.page.domain;
    currentPage.hidden = false;
  }
  if (resolution && resolution.ok && resolution.matched) {
    setCollectStatus(currentPageIsCourse === false ? "已收藏到学习库。" : describeResolvedSource(resolution));
    setCollectedResource(resolution.resource);
  } else {
    setCollectedResource(null);
  }
}

/**
 * The 收藏当前页 click: the authoritative gate, URL/identity extraction
 * and the POST happen in the background; this maps the verdict to the
 * status line. A 401 arrives as an authState broadcast, which re-shows
 * the authorization guide on its own.
 */
async function collectCurrentPage() {
  const request = ++collectEntryRequest;
  const button = document.getElementById("collectPageBtn");
  if (button) button.disabled = true;
  setCollectedResource(null);
  setCollectStatus(COLLECT_STATUS_COPY.collecting);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      action: "collectCurrentPage",
    });
  } catch (_error) {
    result = null;
  }
  if (button) button.disabled = false;
  if (request !== collectEntryRequest) return;
  if (result && result.ok && COLLECT_STATUS_COPY[result.outcome]) {
    setCollectStatus(currentPageIsCourse === false ? "已收藏到学习库。" : COLLECT_STATUS_COPY[result.outcome]);
    setCollectedResource(result.resource);
    if (currentPageIsCourse !== false && typeof result.tabId === "number") {
      await chooseCourseTarget(result.tabId);
    }
    return;
  }
  setCollectStatus((result && result.message) || COLLECT_STATUS_COPY.failed);
}

// ============================================================
// ============================================================
// COURSE TAB LIST + START LEARNING (P10, #59)
// ============================================================
//
// The panel lists the open http(s) tabs (video pages first — pages with a
// confirmable platform identity, which are the ones with a media player),
// the learner picks one as the target and the background resolves it
// against the library (contract §3.4: matched with the resume position, or
// unmatched → 开始学习 will favorite it first). Only the 开始学习 click
// opens the Session — ticket 5.6 (#95): an unmatched target favorites
// INLINE in the same action (收藏+开始一体化), so the main CTA's label
// names the whole action and there is no separate collect button. While a
// Session records, the list is locked: the box yields to the session view
// and the bar names the recorded target (decision 4 of #49 — focus and tab
// switches cannot change it); when the Session ends the list comes back
// selectable. Copy and messaging only — URL/identity work, the Bearer
// token and the progress writes stay in the service worker.

const COURSE_TAB_COPY = {
  matched: "已在你的学习库：",
  resume: "上次学到",
  fromStart: "从头开始",
  // Ticket 5.6 (#95): the old unmatched line blocked the learner (先收藏才能
  // 记录学习进度). Now the status line says what the ONE click will do.
  unmatched: "开始学习将同时收藏该页。",
  notStartable: "该平台暂不支持开始学习采集，可先收藏。",
  // Ticket 6.3 (#88): the chosen site's capability row says enabled=false —
  // the 开始学习 button is disabled and this line names why (the site is
  // closed to learning, not the platform being unsupported; 收藏 stays up).
  siteDisabled: "站点未开放学习",
  locked: "已有进行中的学习会话，先结束本次学习。",
  starting: "正在开始学习…",
  failed: "操作没有完成，请稍后重试。",
  // P11 (#60): the 继续学习/从头开始 options position the player only —
  // the status line reminds the learner that recording starts with
  // 开始学习 (试看不落账).
  locatedResume: (position) =>
    `已定位到上次位置 ${position}，点「开始学习」开始记录。`,
  locatedFromStart: "已定位到开头，点「开始学习」开始记录。",
  seekFailed: "定位没有完成，请稍后重试。",
};

// The chosen-target UI state, reconciled from the background's answers.
const courseTargetUi = {
  available: false, // the panel is authorized and the list has loaded once
  chosenTabId: null,
  startable: false,
  matched: false,
  // P11 (#60): the chosen source's resume position (resolve §3.4), or null
  // when it has no progress — the 继续学习/从头开始 options exist only then.
  resumePositionMs: null,
  busy: false,
};

function setCourseTabStatus(text) {
  const statusEl = document.getElementById("courseTabStatus");
  if (!statusEl) return;
  statusEl.textContent = text || "";
  statusEl.style.display = text ? "block" : "none";
}

/** "4:10" from a positionMs; "0:00" at 0 (0 IS progress, round-1 review
 *  fix); empty when the value is unusable. */
function formatResumePosition(positionMs) {
  if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0) {
    return "";
  }
  const totalSeconds = Math.floor(positionMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, "0") : String(minutes);
  return `${hours > 0 ? hours + ":" : ""}${mm}:${String(seconds).padStart(2, "0")}`;
}

/**
 * The "has progress" judgment (round-1 review fix): progress exists AND its
 * revision is real (≥1) — a revision-backed positionMs of 0 IS progress, so
 * 继续学习 stays available and the copy shows 上次学到 0:00. A progress
 * blob without a positive revision (or with an unusable position) is no
 * progress at all.
 */
function hasResumableProgress(progress) {
  return !!(
    progress &&
    Number.isInteger(progress.revision) &&
    progress.revision >= 1 &&
    typeof progress.positionMs === "number" &&
    Number.isFinite(progress.positionMs) &&
    progress.positionMs >= 0
  );
}

/**
 * 面板是否已有「加载完成」的内容：已采用的报告／在屏报告产物／逐字稿行／
 * 概览话题或金句。选课列表是空状态引导——内容在屏时不再占用空间；
 * 清除记录或内容自然清空后恢复显示。
 */
function panelHasLoadedContent() {
  if (sessionUi.reportShown) return true;
  if (reportTabUi.artifact) return true;
  const transcript = document.getElementById("sessionTranscript");
  if (transcript && transcript.childElementCount > 0) return true;
  const els = overviewElements();
  if (els.topics && els.topics.childElementCount > 0) return true;
  if (els.quotes && els.quotes.childElementCount > 0) return true;
  return false;
}

/**
 * The list shows only in the panel's empty state: unlocked, nothing records,
 * and no loaded content (report / overview / transcript) on screen.
 */
function updateCourseTabsVisibility() {
  const box = document.getElementById("courseTabsBox");
  if (!box) return;
  const show =
    currentPageIsCourse !== false &&
    courseTargetUi.available && !sessionUi.active && !panelHasLoadedContent();
  box.style.display = show ? "" : "none";
}

function setCourseTabBusy(busy) {
  courseTargetUi.busy = busy;
  updateStartButtons();
}

function updateStartButtons() {
  const startBtn = document.getElementById("startLearningForTargetBtn");
  const resumeBtn = document.getElementById("seekResumeTargetBtn");
  const fromStartBtn = document.getElementById("seekFromStartTargetBtn");
  if (startBtn) {
    // Ticket 5.6 (#95): the main CTA is 一体化 — a chosen, still-unfavorited
    // target names the WHOLE action (收藏并开始学习); a matched one stays
    // the plain 开始学习. One click either way; no separate collect button.
    startBtn.textContent =
      courseTargetUi.chosenTabId && !courseTargetUi.matched
        ? "收藏并开始学习"
        : "开始学习";
    startBtn.disabled =
      courseTargetUi.busy ||
      !courseTargetUi.chosenTabId ||
      !courseTargetUi.startable;
  }
  // P11 (#60): the 定位选项 appear only for a chosen, startable, matched
  // target that HAS progress; without progress 开始学习 alone is the flow.
  // Round-1 review fix: resumePositionMs is null exactly when there is no
  // revision-backed progress — a stored 0 still counts.
  const resumable = !!(
    courseTargetUi.chosenTabId &&
    courseTargetUi.startable &&
    courseTargetUi.matched &&
    courseTargetUi.resumePositionMs !== null
  );
  if (resumeBtn) {
    resumeBtn.style.display = resumable ? "" : "none";
    resumeBtn.disabled = courseTargetUi.busy;
  }
  if (fromStartBtn) {
    fromStartBtn.style.display = resumable ? "" : "none";
    fromStartBtn.disabled = courseTargetUi.busy;
  }
}

/**
 * Reloads the list from the background and reconciles the target state.
 * While a Session records the list is locked (the rows come back marked),
 * so the box stays hidden and the bar's 学习目标 line speaks instead.
 */
async function refreshCourseTabs({ restoreTarget = true } = {}) {
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ action: "getCourseTabs" });
  } catch (_error) {
    return;
  }
  if (!result || !result.ok) return;
  const previousTabId = courseTargetUi.chosenTabId;
  const nextTabId = result.chosenTabId || null;
  const targetChanged = previousTabId !== nextTabId;
  courseTargetUi.available = true;
  courseTargetUi.chosenTabId = nextTabId;
  if (targetChanged) {
    courseTargetUi.matched = false;
    courseTargetUi.startable = false;
    courseTargetUi.resumePositionMs = null;
  }
  renderCourseTabList((result.tabs || []).filter((row) => row.video));
  if (targetChanged) setCourseTabStatus("");
  updateStartButtons();
  updateCourseTabsVisibility();
  // A service-worker restore can return a chosen tab without the panel's
  // previous resolve verdict. Re-resolve it once; chooseCourseTarget itself
  // suppresses this branch while refreshing, so there is no recursion.
  if (restoreTarget && targetChanged && nextTabId) {
    await chooseCourseTarget(nextTabId);
  }
}

function renderCourseTabList(rows) {
  const list = document.getElementById("courseTabList");
  if (!list) return;
  list.textContent = "";
  for (const row of rows) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "course-tab-row";
    if (row.isTarget) {
      item.classList.add("course-tab-row-target");
    } else if (row.locked) {
      // 学习进行中：其他标签页锁定（决策 4）。
      item.classList.add("course-tab-row-locked");
      item.disabled = true;
    } else {
      item.addEventListener("click", () => {
        void chooseCourseTarget(row.tabId);
      });
    }
    if (row.tabId === courseTargetUi.chosenTabId) {
      item.classList.add("course-tab-row-chosen");
    }
    const badge = document.createElement("span");
    badge.className = `course-tab-badge${row.video ? " course-tab-badge-video" : ""}`;
    badge.textContent = row.video ? "视频" : "网页";
    const title = document.createElement("span");
    title.className = "course-tab-title";
    title.textContent = row.title;
    title.title = row.title;
    item.append(badge, title);
    list.append(item);
  }
}

/** The resolve verdict → status copy: 续播位置, or what 开始学习 will do. */
function describeCourseTargetResolution(result) {
  // Ticket 6.3 (#88): the site-capability gate outranks every other verdict
  // — the learner must learn WHY the button is dead (站点未开放学习), even
  // when the resolve below would have said 先收藏 or not-startable.
  if (result.siteDisabled) return COURSE_TAB_COPY.siteDisabled;
  const source = result.resolve && result.resolve.source;
  if (result.resolve && result.resolve.matched && source) {
    const title =
      (result.resolve.resource &&
        typeof result.resolve.resource.title === "string" &&
        result.resolve.resource.title.trim()) ||
      source.url;
    const position = hasResumableProgress(source.progress)
      ? `${COURSE_TAB_COPY.resume} ${formatResumePosition(source.progress.positionMs)}`
      : COURSE_TAB_COPY.fromStart;
    return `${COURSE_TAB_COPY.matched}${title} · ${position}`;
  }
  if (!result.startable) return COURSE_TAB_COPY.notStartable;
  return COURSE_TAB_COPY.unmatched;
}

async function chooseCourseTarget(tabId) {
  setCourseTabBusy(true);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      action: "chooseLearningTarget",
      tabId,
    });
  } catch (_error) {
    result = null;
  }
  setCourseTabBusy(false);
  if (!result) {
    setCourseTabStatus(COURSE_TAB_COPY.failed);
    return;
  }
  if (!result.ok) {
    setCourseTabStatus(result.reason === "locked" ? COURSE_TAB_COPY.locked : COURSE_TAB_COPY.failed);
    return;
  }
  // The list refresh re-renders the chosen row; the resolve verdict is
  // applied AFTER it (refreshCourseTabs reconciles from getCourseTabs,
  // which carries no resolve data — applying first let the refresh clobber
  // startable/matched and leave 开始学习 disabled).
  await refreshCourseTabs({ restoreTarget: false });
  courseTargetUi.chosenTabId = tabId;
  courseTargetUi.startable = !!result.startable;
  courseTargetUi.matched = !!(result.resolve && result.resolve.matched);
  const progress =
    result.resolve && result.resolve.source && result.resolve.source.progress;
  // Round-1 review fix: a revision-backed positionMs of 0 IS progress —
  // the 继续学习 option stays available (it seeks to 0:00, same place as
  // 从头开始, but the 上次学到 0:00 line proves the Source has history).
  courseTargetUi.resumePositionMs = hasResumableProgress(progress)
    ? progress.positionMs
    : null;
  setCourseTabStatus(describeCourseTargetResolution(result));
  updateStartButtons();
}

/**
 * P11 (#60): the 继续学习/从头开始 click. Positioning only — the
 * background forwards seekMedia to the page bridge; no progress is written
 * and no Session starts (试看不落账: recording begins with 开始学习).
 */
async function seekChosenTarget(positionMs) {
  if (!courseTargetUi.chosenTabId) return;
  setCourseTabBusy(true);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      action: "seekLearningTarget",
      tabId: courseTargetUi.chosenTabId,
      positionMs,
    });
  } catch (_error) {
    result = null;
  }
  setCourseTabBusy(false);
  if (result && result.success) {
    // The seek COPY keeps the position>0 split: a seek to 0 lands the
    // player at the start whether it came from 从头开始 or a stored
    // 0-position 继续学习, so "已定位到开头" stays the honest copy there.
    setCourseTabStatus(
      result.pending
        ? "已准备定位，播放单集后会跳到指定位置。"
        : positionMs > 0
        ? COURSE_TAB_COPY.locatedResume(formatResumePosition(positionMs))
        : COURSE_TAB_COPY.locatedFromStart,
    );
    return;
  }
  setCourseTabStatus((result && result.error) || COURSE_TAB_COPY.seekFailed);
}

/**
 * The 开始学习 click: resolve-before-start (and the inline favorite for an
 * unmatched target — ticket 5.6 #95) happens in the background; on success
 * the sessionUpdate broadcast takes over and the list yields.
 */
async function startLearningForTarget() {
  if (!courseTargetUi.chosenTabId) return;
  setCourseTabBusy(true);
  setCourseTabStatus(COURSE_TAB_COPY.starting);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      action: "startLearningForTarget",
      tabId: courseTargetUi.chosenTabId,
    });
  } catch (_error) {
    result = null;
  }
  setCourseTabBusy(false);
  if (result && result.success) {
    courseTargetUi.matched = true;
    setCourseTabStatus("");
    updateStartButtons();
    updateCourseTabsVisibility();
    return;
  }
  setCourseTabStatus((result && result.error) || COURSE_TAB_COPY.failed);
}

let learningTarget = null;

function renderLearningTargetLabel(target) {
  learningTarget = target;
  renderSessionCourseCard();
}

function renderSessionCourseCard() {
  const card = document.getElementById("sessionCourseCard");
  const label = document.getElementById("learningTargetLabel");
  const status = document.getElementById("sessionCourseState");
  if (!card || !label || !status) return;
  const title = sessionUi.title || learningTarget?.title || "当前课程";
  card.hidden = document.getElementById("panelControls")?.hidden === true ||
    (!sessionUi.active && !sessionUi.lastSessionId);
  status.textContent = sessionUi.active ? "当前课程 · 学习中" : "本次学习 · 已结束";
  label.textContent = title;
}


// ============================================================
// LIBRARY NOTE ENTRY (P12, #61)
// ============================================================
//
// The welcome-state note entry, shaped like the collect entry above: the
// background resolves the current page and posts the note (contract §3.6)
// with the tab's media position when it is a recognized video page. This
// side is only copy and messaging; a 401 arrives as an authState broadcast
// which re-shows the authorization guide on its own. The draft policy
// (network failure keeps the note, retry resends the SAME clientRequestId)
// lives in notes.js and the background; the panel only pre-fills the input
// from the stored draft so the retry is one click.

const NOTE_STATUS_COPY = {
  saving: "正在保存…",
  created: "笔记已保存到学习库",
  idempotent: "笔记已在学习库中（未重复保存）",
  draftKept: "网络没有通：笔记已保留为草稿，稍后点「保存笔记」重试。",
};
let courseNoteSessionId = null;
const courseNoteEdits = new Map();

function setCourseNoteSession(sessionId) {
  if (sessionId === courseNoteSessionId) return;
  const input = document.getElementById("libraryNoteInput");
  if (input) {
    if (sessionId && courseNoteSessionId) courseNoteEdits.set(courseNoteSessionId, input.value);
    input.value = courseNoteEdits.get(sessionId) ?? "";
    input.disabled = false;
  }
  courseNoteSessionId = sessionId;
  const entry = document.getElementById("courseNoteEntry");
  if (entry) entry.style.display = "none";
  const button = document.getElementById("saveNoteBtn");
  if (button) button.disabled = false;
  setNoteStatus("");
  setDiscardDraftButtonVisible(false);
}

function setNoteStatus(text, saved = false) {
  const statusEl = document.getElementById("noteStatus");
  if (!statusEl) return;
  statusEl.textContent = text || "";
  statusEl.style.display = text ? "block" : "none";
  statusEl.classList.toggle("note-status-saved", saved);
}

function setDiscardDraftButtonVisible(visible) {
  const discardBtn = document.getElementById("discardNoteDraftBtn");
  if (discardBtn) {
    discardBtn.style.display = visible ? "" : "none";
  }
}

/**
 * Only a Session verified by the library can expose the composer.
 */
async function refreshNoteDraftEntry() {
  const sessionId = currentSessionContextId();
  setCourseNoteSession(sessionId);
  if (!sessionId) return;
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ action: "getNoteDraft", sessionId });
  } catch (_error) {
    return;
  }
  if (sessionId !== courseNoteSessionId || sessionId !== currentSessionContextId() || !result?.ok) {
    return;
  }
  const entry = document.getElementById("courseNoteEntry");
  if (entry) entry.style.display = "";
  if (result.draft) {
    const input = document.getElementById("libraryNoteInput");
    if (input && !input.value.trim()) {
      input.value = result.draft.text;
    }
    setNoteStatus("有一条未发送的笔记草稿，点击「保存笔记」重试。");
    setDiscardDraftButtonVisible(true);
  }
}

/**
 * The 保存笔记 click. The background's verdict maps to the status line; a
 * kept draft (network failure, 401) leaves the draft affordances visible,
 * a clean save or a discarded draft clears them.
 */
async function saveLibraryNote() {
  const input = document.getElementById("libraryNoteInput");
  const button = document.getElementById("saveNoteBtn");
  const sessionId = courseNoteSessionId;
  if (!sessionId || sessionId !== currentSessionContextId() || button?.disabled) return;
  const text = input ? input.value : "";
  if (button) button.disabled = true;
  if (input) input.disabled = true;
  setNoteStatus(NOTE_STATUS_COPY.saving);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      action: "saveNoteToLibrary",
      sessionId,
      text,
    });
  } catch (_error) {
    result = { ok: false, draftKept: true, message: NOTE_STATUS_COPY.draftKept };
  }
  if (result?.ok) courseNoteEdits.delete(sessionId);
  if (sessionId !== courseNoteSessionId || sessionId !== currentSessionContextId()) return;
  if (button) button.disabled = false;
  if (input) input.disabled = false;
  if (result && result.ok) {
    if (input) input.value = "";
    setDiscardDraftButtonVisible(false);
    setNoteStatus(result.title ? `已保存到《${result.title}》` : NOTE_STATUS_COPY[result.outcome] || NOTE_STATUS_COPY.created, true);
    void loadNotes(currentNotesScopeId());
    return;
  }
  const draftKept = Boolean(result && result.draftKept);
  setDiscardDraftButtonVisible(draftKept);
  setNoteStatus(
    (result && result.message) || (draftKept ? NOTE_STATUS_COPY.draftKept : "笔记没有保存，请稍后重试。"),
  );
}

/** The explicit 放弃草稿 click: the draft is gone; the input clears too. */
async function discardNoteDraft() {
  const sessionId = courseNoteSessionId;
  if (!sessionId || sessionId !== currentSessionContextId()) return;
  try {
    const result = await chrome.runtime.sendMessage({ action: "discardNoteDraft", sessionId });
    if (!result?.ok) {
      if (sessionId === courseNoteSessionId) setNoteStatus(result?.message || "暂时无法放弃草稿，请重试。");
      return;
    }
  } catch (_error) {
    if (sessionId === courseNoteSessionId) setNoteStatus("暂时无法放弃草稿，请重试。");
    return;
  }
  courseNoteEdits.delete(sessionId);
  if (sessionId !== courseNoteSessionId || sessionId !== currentSessionContextId()) return;
  const input = document.getElementById("libraryNoteInput");
  if (input) input.value = "";
  setDiscardDraftButtonVisible(false);
  setNoteStatus("已放弃未发送的笔记草稿。");
}

// ============================================================
// TAB SWITCHING
// ============================================================

function switchTab(tabName) {
  const sessionBar = document.getElementById("sessionBar");
  const actionMenu = document.getElementById("sessionActionMenu");
  const sessionView = document.getElementById("sessionView");
  if (sessionBar?.parentNode && actionMenu && sessionView?.parentNode) {
    if (tabName === "notes") {
      actionMenu.appendChild(sessionBar);
    } else {
      sessionView.parentNode.insertBefore(sessionBar, sessionView);
    }
  }
  // Capture the transcript position before another tab reuses the same scroll
  // area. Scrolling Overview or Notes must not replace this value.
  if (tabName !== "transcript" && transcriptTabIsActive()) {
    captureCurrentTranscriptScrollTop();
    dismissSelectionActions(true);
  }

  document.querySelectorAll(".tab").forEach((tab) => {
    const active = tab.dataset.tab === tabName;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-pressed", String(active));
  });

  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.panel === tabName);
  });

  // The Session view (the live transcript) belongs to the 逐字稿 tab only:
  // 概览/纪要/笔记 must not have it stacked underneath their own content.
  updateSessionViewVisibility();

  // Restore the independent transcript reading position when the user
  // returns here (Notes always opens at the top instead).
  if (tabName === "transcript") {
    requestAnimationFrame(() => {
      const contentArea = document.getElementById("contentArea");
      if (!contentArea || !transcriptTabIsActive()) return;
      contentArea.scrollTop = lastTranscriptScrollTop;
    });
  }

  // Saved notes are stored newest first. Open Notes at the top so the note the
  // user just created is the first item they see.
  if (tabName === "notes") {
    void refreshNoteDraftEntry();
    const showAll = document.getElementById("notesFilterAll")?.classList.contains("active");
    void loadNotes(showAll ? null : currentNotesScopeId());
    requestAnimationFrame(() => {
      const contentArea = document.getElementById("contentArea");
      const notesPanelIsActive = document.querySelector(
        '.tab-panel[data-panel="notes"].active',
      );
      if (contentArea && notesPanelIsActive) contentArea.scrollTop = 0;
    });
  }
}

// ============================================================
// UTILITY
// ============================================================

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text || "";
  return div.innerHTML;
}

/**
 * Renders the small subset of inline formatting commonly present in subtitle
 * tracks and model translations. Everything is escaped first; only exact,
 * attribute-free allowlisted tags are restored as markup afterwards.
 */
function renderSubtitleInlineMarkup(text) {
  return escapeHtml(text).replace(
    /&lt;(\/?)(i|em|b|strong|u)&gt;|&lt;br(?:\s*\/)?&gt;/gi,
    (_match, closing, tagName) =>
      tagName ? `<${closing}${tagName.toLowerCase()}>` : "<br>",
  );
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    console.error("Copy failed:", error);
    return false;
  }
}

async function copyToClipboardWithFeedback(text, buttonId) {
  const btn = document.getElementById(buttonId);
  const original = btn.textContent;

  const success = await copyToClipboard(text);
  if (success) {
    btn.textContent = "已复制";
    setTimeout(() => {
      btn.textContent = original;
    }, 2000);
  }
}

function downloadTextFile(text, filename) {
  const blob = new Blob([text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function sanitizeFilename(str) {
  return (str || "untitled")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .substring(0, 50)
    .toLowerCase();
}

// ============================================================
// TEXT SELECTION ACTIONS
// ============================================================

/**
 * Hides actions that belong only to a live transcript selection. Clearing the
 * browser range also prevents the toolbar from returning on another tab.
 */
function dismissSelectionActions(clearSelection = false) {
  const tooltip = document.getElementById("explainTooltip");
  if (tooltip) tooltip.style.display = "none";
  if (clearSelection) window.getSelection()?.removeAllRanges();
}

/**
 * Sets up text selection handling for both transcript surfaces (the legacy
 * digest rows and the Session transcript records). When the user selects
 * text in either, shows Explain and Note actions.
 */
function setupExplainFeature() {
  const transcriptList = document.getElementById("transcriptList");
  const sessionTranscript = document.getElementById("sessionTranscript");
  if (!transcriptList && !sessionTranscript) return;

  // This setup can run again (it aborts old document listeners so one
  // selection creates only one action toolbar).
  selectionActionsController?.abort();
  selectionActionsController = new AbortController();
  const selectionSignal = selectionActionsController.signal;

  // Remove existing tooltip if any
  const existingTooltip = document.getElementById("explainTooltip");
  if (existingTooltip) existingTooltip.remove();

  // Create one small toolbar for actions on the selected transcript text.
  const tooltip = document.createElement("div");
  tooltip.id = "explainTooltip";
  tooltip.className = "explain-tooltip";
  tooltip.setAttribute("role", "toolbar");
  tooltip.setAttribute("aria-label", "选中文字操作");
  const explainButton = document.createElement("button");
  explainButton.type = "button";
  explainButton.className = "explain-btn";
  explainButton.textContent = "解释";
  const noteButton = document.createElement("button");
  noteButton.type = "button";
  noteButton.className = "selection-note-btn";
  noteButton.textContent = "笔记";
  tooltip.append(explainButton, noteButton);
  tooltip.style.display = "none";
  document.body.appendChild(tooltip);

  const selectionContainers = [transcriptList, sessionTranscript].filter(
    Boolean,
  );

  let selectedText = "";
  let selectedNote = null;

  // Interacting with either action must preserve the transcript selection and
  // stay isolated from document and row click behavior.
  tooltip.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  tooltip.addEventListener("mouseup", (event) => {
    event.stopPropagation();
  });
  tooltip.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  // Listen for text selection
  document.addEventListener(
    "mouseup",
    () => {
      const selection = window.getSelection();
      const text = selection?.toString().trim() || "";
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;

      // Both ends must be inside one of the transcript surfaces. The first
      // selected row supplies the timestamp when the selection spans more
      // than one row; session rows carry their start second too.
      const isInTranscript = Boolean(
        range &&
          selectionContainers.some(
            (container) =>
              container.contains(range.startContainer) &&
              container.contains(range.endContainer),
          ),
      );

      // Allow any selection length.
      if (text.length > 0 && isInTranscript) {
        selectedText = text;
        const startElement =
          range.startContainer.nodeType === 1
            ? range.startContainer
            : range.startContainer.parentElement;
        const selectedRow = startElement?.closest(
          ".transcript-entry, .session-record",
        );
        const timestamp = Number(selectedRow?.dataset.seconds);
        const target = noteSaveTarget(sessionTranscript?.contains(range.startContainer));
        selectedNote = target && Number.isFinite(timestamp)
          ? { ...target, timestamp, selectedText: text }
          : null;
        noteButton.hidden = selectedNote === null;
        if (!noteButton.disabled) {
          noteButton.textContent = "笔记";
          noteButton.title = "";
        }

        // Set the final coordinates while the toolbar is still hidden. If it
        // becomes visible first, Chrome paints it at its default left edge for
        // one frame before moving it to the selection center.
        const rect = range.getBoundingClientRect();
        tooltip.style.top = `${rect.bottom + window.scrollY + 8}px`;
        tooltip.style.left = `${rect.left + rect.width / 2}px`;
        tooltip.style.display = "flex";
      } else {
        tooltip.style.display = "none";
      }
    },
    { signal: selectionSignal },
  );

  // Hide tooltip when clicking elsewhere
  document.addEventListener(
    "mousedown",
    (event) => {
      if (!tooltip.contains(event.target)) {
        tooltip.style.display = "none";
      }
    },
    { signal: selectionSignal },
  );

  // Handle explain button click
  explainButton.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!selectedText) return;

    tooltip.style.display = "none";
    await showExplanation(selectedText);
  });

  // Save the exact selected words at the first selected transcript row. This
  // action does not move playback and does not ask the AI to rewrite the text.
  noteButton.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const button = event.currentTarget;
    if (!selectedNote || button.disabled) return;
    selectedNote.clientRequestId ||= crypto.randomUUID();
    button.textContent = "保存中…";
    button.title = "";
    button.disabled = true;

    try {
      const result = await chrome.runtime.sendMessage({
        action: "saveNote",
        ...selectedNote,
      });

      if (!result?.success) {
        throw new Error(result?.error || "无法确认学习库已保存，请重试。");
      }

      button.textContent = result.note?.videoTitle ? `已保存到《${result.note.videoTitle}》` : "已存入学习库";
      loadNotes(currentNotesScopeId());
      setTimeout(() => {
        tooltip.style.display = "none";
        button.textContent = "笔记";
        button.disabled = false;
      }, 900);
    } catch (error) {
      console.error("[Learning Digest] Save selected note error:", error);
      button.textContent = "未保存 · 重试";
      button.title = error.message;
      button.disabled = false;
    }
  });
}

/**
 * Where a note saved from the selection toolbar belongs: a loaded legacy
 * digest stores it under the video id with the video's title; a Session
 * stores it under the Session id with the course title the page bridge
 * reported (falling back to the id). With no target there is nothing to
 * attach the note to.
 */
function noteSaveTarget(fromSessionTranscript) {
  if (!fromSessionTranscript) {
    if (!currentVideoId || !currentVideoUrl) return null;
    return {
      videoId: currentVideoId,
      videoUrl: currentVideoUrl,
      videoTitle: currentVideoTitle,
      channelName: currentChannelName,
    };
  }
  const sessionId = currentSessionContextId();
  if (!sessionId) return null;
  return {
    sessionId,
    videoId: sessionId,
    videoTitle: sessionUi.title || sessionId,
    channelName: "",
  };
}

/**
 * Shows the explanation modal and fetches it from the configured AI provider.
 */
async function showExplanation(selectedText) {
  // Create modal
  const modal = document.createElement("div");
  modal.id = "explainModal";
  modal.className = "explain-modal-overlay";
  modal.innerHTML = `
    <div class="explain-modal">
      <div class="explain-modal-header">
        <div class="explain-modal-title">解释</div>
        <button class="explain-modal-close" id="closeExplain">关闭</button>
      </div>
      <div class="explain-selected-text">"${escapeHtml(selectedText.substring(0, 200))}${selectedText.length > 200 ? "..." : ""}"</div>
      <div class="explain-modal-content" id="explanationContent">
        <div class="explain-loading">
          <div class="loading-bar"></div>
          <span>正在分析…</span>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  // Close handlers
  document
    .getElementById("closeExplain")
    .addEventListener("click", () => modal.remove());
  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.remove();
  });

  // Get some context around the selection from the transcript
  const transcriptContext = getTranscriptContext(selectedText);

  // Fetch the explanation from the learning service (ticket 6.6): the
  // stateless POST /v1/ai/explain carries {text, context} — the server
  // assembles its own prompt, so no video title and no AI key ride along.
  try {
    const result = await chrome.runtime.sendMessage({
      action: "explainSelection",
      selectedText: selectedText,
      transcriptContext: transcriptContext,
    });

    const contentDiv = document.getElementById("explanationContent");
    if (result.success) {
      contentDiv.innerHTML = `<div class="explain-text">${escapeHtml(result.explanation).replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</div>`;
    } else {
      contentDiv.innerHTML = `<div class="explain-error">获取解释失败：${escapeHtml(result.error)}</div>`;
    }
  } catch (error) {
    const contentDiv = document.getElementById("explanationContent");
    contentDiv.innerHTML = `<div class="explain-error">错误：${escapeHtml(error.message)}</div>`;
  }
}

/**
 * Gets surrounding context from the transcript for the selected text.
 */
function getTranscriptContext(selectedText) {
  const fullText = currentTranscriptText || "";
  const index = fullText.indexOf(selectedText);

  if (index === -1) return "";

  // Get 200 chars before and after
  const start = Math.max(0, index - 200);
  const end = Math.min(fullText.length, index + selectedText.length + 200);

  return fullText.substring(start, end);
}

// ============================================================
// CACHING
// ============================================================
// The digest_<videoId> cache is read-only legacy data now: the analysis pass
// that wrote it was removed with the legacy Overview (#31), so pre-0.1.31
// cached transcripts still render but nothing writes new entries. Eviction
// and the 30-day expiry keep old entries from piling up.

/**
 * Keeps the cache from growing unbounded.
 * Removes the oldest entries when we exceed maxEntries videos.
 *
 * @param {number} maxEntries - Maximum number of cached videos to keep
 */
async function evictOldCacheEntries(maxEntries) {
  try {
    const allData = await chrome.storage.local.get(null);
    let digestKeys = Object.keys(allData).filter((k) =>
      k.startsWith("digest_"),
    );
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
    const expired = digestKeys.filter((key) => {
      const timestamp = Number(allData[key]?.timestamp) || 0;
      return Date.now() - timestamp > THIRTY_DAYS;
    });
    if (expired.length) {
      await chrome.storage.local.remove(expired);
      const expiredSet = new Set(expired);
      digestKeys = digestKeys.filter((key) => !expiredSet.has(key));
    }

    if (digestKeys.length <= maxEntries) return;

    // Sort by timestamp (oldest first) and remove excess
    const sorted = digestKeys
      .map((k) => ({ key: k, ts: allData[k]?.timestamp || 0 }))
      .sort((a, b) => a.ts - b.ts);

    const toRemove = sorted
      .slice(0, sorted.length - maxEntries)
      .map((e) => e.key);
    if (toRemove.length > 0) {
      await chrome.storage.local.remove(toRemove);
      debugLog(`[Learning Digest] Evicted ${toRemove.length} old cache entries`);
    }
  } catch (error) {
    console.error("Cache eviction error:", error);
  }
}

/**
 * Loads digest results from persistent local storage.
 * Returns null if not cached or expired (30-day expiry).
 */
async function loadFromCache(videoId) {
  if (!videoId) return null;

  try {
    const result = await chrome.storage.local.get(`digest_${videoId}`);
    const cached = result[`digest_${videoId}`];

    if (!cached) return null;

    // Cache expires after 30 days
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
    if (Date.now() - cached.timestamp > THIRTY_DAYS) {
      await chrome.storage.local.remove(`digest_${videoId}`);
      return null;
    }

    return cached;
  } catch (error) {
    console.error("Cache load error:", error);
    return null;
  }
}

// ============================================================
// NOTES
// ============================================================

/**
 * The Session id the panel's session-mode surfaces currently belong to: the
 * active one, else the last observed one (kept after the Session ends so
 * notes and jumps keep working while its transcript is still on screen),
 * else the Session whose report is on screen.
 */
function currentSessionContextId() {
  return (
    sessionUi.sessionId || sessionUi.lastSessionId || reportTabUi.sessionId || null
  );
}

/**
 * The 本会话 notes scope: a loaded legacy digest's video, else the current
 * Session context. Null means all notes.
 */
function currentNotesScopeId() {
  return currentVideoId || currentSessionContextId();
}

/**
 * True when the note belongs to the current Session context: its stamp then
 * jumps into the Session transcript. Legacy video notes keep their plain,
 * non-jumping stamp.
 */
function noteStampJumps(note) {
  const sessionId = currentSessionContextId();
  return Boolean(sessionId) && note.videoId === sessionId;
}

/**
 * One delegated listener for the notes list: session notes render a
 * clickable [m:ss] stamp that jumps to the transcript position (the same
 * affordance the Overview timestamps use).
 */
function handleNotesListClick(event) {
  const stamp = event.target?.closest?.(".note-timestamp-jump");
  if (!stamp) return;
  jumpToTranscriptTimestamp(Number(stamp.dataset.seconds));
}

/**
 * Loads and renders notes from storage.
 * @param {string|null} videoId - Filter by video ID, or null for all notes
 */
async function loadNotes(videoId) {
  const history = sourceHistory;
  if (history && videoId === history.state.sessionId) {
    const result = await chrome.runtime.sendMessage({ action: "getNotes", videoId,
      history: { resourceId: history.resourceId, sourceId: history.source.id } }).catch(() => null);
    if (sourceHistory !== history || document.getElementById("notesFilterAll")?.classList.contains("active")) return;
    currentNotes = result?.success ? result.notes : history.notes;
    currentNotesFilterVideoId = videoId;
    renderNotes(currentNotes, videoId);
    return;
  }
  try {
    const result = await chrome.runtime.sendMessage({
      action: "getNotes",
      videoId: videoId,
    });

    if (result.success) {
      currentNotes = result.notes || [];
      currentNotesFilterVideoId = videoId;
      renderNotes(result.notes, videoId);
    }
  } catch (error) {
    console.error("[Learning Digest Panel] Load notes error:", error);
  }
}

/**
 * Renders the notes list in the Notes tab.
 */
function renderNotes(notes, filteredVideoId) {
  const notesList = document.getElementById("notesList");
  const notesIntro = document.getElementById("notesIntro");

  if (!notesList) return;

  notesList.innerHTML = "";

  if (!notes || notes.length === 0) {
    notesIntro.style.display = "block";
    notesIntro.textContent =
      "在逐字稿中选中文字，点击浮条上的「笔记」即可保存。";
    return;
  }

  notesIntro.style.display = "none";

  notes.forEach((note, index) => {
    const stampClasses = noteStampJumps(note)
      ? "note-timestamp note-timestamp-jump"
      : "note-timestamp";
    const noteEl = document.createElement("div");
    noteEl.className = "note-item";
    noteEl.innerHTML = `
      <div class="note-header">
        ${note.timestamp ? `<span class="${stampClasses}" data-seconds="${Number(note.timestampSeconds) || 0}">${escapeHtml(note.timestamp)}</span>` : ""}
        ${!filteredVideoId ? `<span class="note-video-title">${escapeHtml(note.videoTitle)}</span>` : ""}
      </div>
      <div class="note-text">${escapeHtml(note.text)}</div>
      <div class="note-actions">
        <button class="note-action-btn note-copy-text">复制文字</button>
        <button class="note-delete" data-id="${escapeHtml(note.id)}" type="button" aria-label="删除笔记" title="删除笔记">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 6h18"></path>
            <path d="M8 6V4h8v2"></path>
            <path d="m19 6-1 14H6L5 6"></path>
            <path d="M10 11v5"></path>
            <path d="M14 11v5"></path>
          </svg>
        </button>
      </div>
    `;

    // Delete button
    const deleteButton = noteEl.querySelector(".note-delete");
    if (note.libraryAccount) {
      deleteButton.remove();
    } else {
      deleteButton.addEventListener("click", async (e) => {
        e.stopPropagation();
        await deleteNote(note.id);
        loadNotes(filteredVideoId);
      });
    }

    // Copy text button — copies just the note's text
    noteEl
      .querySelector(".note-copy-text")
      .addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(note.text);
          const btn = noteEl.querySelector(".note-copy-text");
          btn.textContent = "已复制";
          setTimeout(() => {
            btn.textContent = "复制文字";
          }, 2000);
        } catch (err) {
          console.error("Copy failed:", err);
        }
      });

    notesList.appendChild(noteEl);
  });

}

/**
 * Deletes a note by ID.
 */
async function deleteNote(noteId) {
  try {
    await chrome.runtime.sendMessage({
      action: "deleteNote",
      noteId: noteId,
    });
  } catch (error) {
    console.error("[Learning Digest Panel] Delete note error:", error);
  }
}

// ============================================================
// TRANSCRIPT READING POSITION
// ============================================================
// The panel remembers each session's last visible transcript position so a
// reopen lands where the user stopped reading.

/**
 * Uses session storage when it is available. Local storage is a safe fallback
 * for older test or browser environments that do not expose session storage.
 */
function getTranscriptViewStateStorage() {
  return chrome.storage.session || chrome.storage.local;
}

/**
 * Reads one session's last visible transcript position.
 */
async function loadTranscriptViewState(videoId) {
  if (!videoId) return null;
  try {
    const result = await getTranscriptViewStateStorage().get(
      TRANSCRIPT_VIEW_STATE_KEY,
    );
    const state = result?.[TRANSCRIPT_VIEW_STATE_KEY]?.[videoId];
    const scrollTop = Number(state?.scrollTop);
    if (!Number.isFinite(scrollTop) || scrollTop < 0) return null;
    return { videoId, scrollTop };
  } catch (error) {
    console.error("[Learning Digest] Reading position load error:", error);
    return null;
  }
}

/**
 * Stores positions for a small recent set of sessions. This prevents one value
 * from growing without a limit during a long Chrome session.
 */
async function saveTranscriptViewState(videoId, scrollTop) {
  if (!videoId || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  try {
    const storage = getTranscriptViewStateStorage();
    const result = await storage.get(TRANSCRIPT_VIEW_STATE_KEY);
    const states = result?.[TRANSCRIPT_VIEW_STATE_KEY] || {};
    states[videoId] = { scrollTop, updatedAt: Date.now() };

    const recentStates = Object.fromEntries(
      Object.entries(states)
        .sort(([, a], [, b]) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, 20),
    );
    await storage.set({ [TRANSCRIPT_VIEW_STATE_KEY]: recentStates });
  } catch (error) {
    console.error("[Learning Digest] Reading position save error:", error);
  }
}

/**
 * Saves the visible position after scrolling stops. Capturing the session ID
 * and position now prevents a later session change from writing the wrong state.
 */
function scheduleTranscriptViewStateSave() {
  if (
    isRestoringTranscriptView ||
    !currentVideoId ||
    !transcriptTabIsActive()
  ) {
    return;
  }
  const contentArea = document.getElementById("contentArea");
  if (!contentArea) return;

  const videoId = currentVideoId;
  const scrollTop = contentArea.scrollTop;
  lastTranscriptScrollTop = scrollTop;
  clearTimeout(transcriptViewStateSaveTimer);
  transcriptViewStateSaveTimer = setTimeout(() => {
    void saveTranscriptViewState(videoId, scrollTop);
  }, 150);
}

/**
 * Saves immediately before the panel closes.
 */
function saveCurrentTranscriptViewState() {
  clearTimeout(transcriptViewStateSaveTimer);
  const contentArea = document.getElementById("contentArea");
  if (!currentVideoId || !contentArea) return Promise.resolve();
  if (transcriptTabIsActive()) captureCurrentTranscriptScrollTop();
  return saveTranscriptViewState(currentVideoId, lastTranscriptScrollTop);
}

/**
 * Returns true only while the Transcript tab is the visible results panel.
 */
function transcriptTabIsActive() {
  return resultTabIsActive("transcript");
}

function resultTabIsActive(tabName) {
  return Boolean(
    document.querySelector(
      `.tab-panel[data-panel="${CSS.escape(tabName)}"].active`,
    ),
  );
}

/**
 * Copies the shared scroll area's current value into transcript-only state.
 */
function captureCurrentTranscriptScrollTop() {
  const contentArea = document.getElementById("contentArea");
  if (contentArea) lastTranscriptScrollTop = contentArea.scrollTop;
}

/**
 * Restores the saved position after the transcript becomes visible.
 */
function restorePendingTranscriptViewState(videoId) {
  const state = pendingTranscriptViewState;
  pendingTranscriptViewState = null;
  const contentArea = document.getElementById("contentArea");
  if (!state || state.videoId !== videoId) {
    contentArea?.classList.remove("restoring-transcript-view");
    return;
  }

  requestAnimationFrame(() => {
    if (currentVideoId !== videoId || !contentArea) {
      contentArea?.classList.remove("restoring-transcript-view");
      return;
    }

    isRestoringTranscriptView = true;
    contentArea.scrollTop = state.scrollTop;
    lastTranscriptScrollTop = state.scrollTop;
    contentArea.classList.remove("restoring-transcript-view");
    requestAnimationFrame(() => {
      isRestoringTranscriptView = false;
    });
  });
}


// Pure helpers are exposed for the repository's Node tests. The extension does
// not read this object at runtime.
globalThis.__YTD_TRANSCRIPT_TESTING__ = {
  groupTranscriptEntries,
  splitOversizedThought,
  findLiteralTranscriptMatches,
  loadTranscriptViewState,
  saveTranscriptViewState,
  renderSubtitleInlineMarkup,
  switchTab,
};

// Authorization gate view helpers for the repository's Node tests (P6). The
// extension does not read this object at runtime.
globalThis.__YTD_AUTH_TESTING__ = {
  runStartupGate,
  showAuthGate,
  showAuthGateWaiting,
  unlockAfterAuth,
  setSettingsButtonVisible,
};

// Report tab helpers for the repository's Node tests (#30). The extension
// does not read this object at runtime.
globalThis.__YTD_REPORT_TESTING__ = {
  renderReportTab,
  applyReportPayloadToTab,
  showSourceHistory,
  retireSourceHistory,
  reportTabSetActiveSession,
  showSessionMode,
  retryReportFromTab,
  openReportInTab,
  openReportForPrint,
  downloadReportFile,
  resetReportTabForTesting,
};

// Overview tab helpers for the repository's Node tests (#31). The extension
// does not read this object at runtime.
globalThis.__YTD_OVERVIEW_TESTING__ = {
  renderOverviewTab,
  jumpToTranscriptTimestamp,
  findSessionRecordForSeconds,
};

// Course-target resume helpers for the repository's Node tests (P11 +
// round-1 review fix; ticket 5.6 #95 adds the CTA label seam). The
// extension does not read this object at runtime.
globalThis.__YTD_COURSE_TESTING__ = {
  formatResumePosition,
  hasResumableProgress,
  describeCourseTargetResolution,
  updateStartButtons,
  courseTargetUi,
  // 0.2.38: the empty-state visibility rule (panelHasLoadedContent +
  // updateCourseTabsVisibility). sessionUi rides a getter — it is declared
  // below this object, so an eager reference would hit the TDZ.
  updateCourseTabsVisibility,
  panelHasLoadedContent,
  get sessionUi() {
    return sessionUi;
  },
};

// Session-mode IA helpers for the repository's Node tests (0.1.37). The
// extension does not read this object at runtime.
globalThis.__YTD_SESSION_TESTING__ = {
  setupExplainFeature,
  startDigest,
  applyNotesFilter,
  handleNotesListClick,
  renderNotes,
  loadNotes,
  refreshSummaryIntervalMinutes,
  segmentLengthLabel,
  setSegmentLengthForCopy(value) {
    segmentLengthForCopy = value;
  },
  showSessionMode,
  endLearning,
  renderEndButton,
  renderStartHint,
  renderClearButton,
  clearSessionRecord,
  formatSessionClock,
  adoptSessionReport,
  // The sessionUpdate envelope's branches (#47 live box, notices), driven
  // directly by the mock-DOM tests since the real listener only registers
  // on DOMContentLoaded.
  handleSessionUpdateMessage,
  // Ticket 2.7 (#70): the captions decision surface's click dispatch, driven
  // directly by the mock-DOM tests (the delegated listener registers on
  // DOMContentLoaded).
  handleCaptionsActionClick,
};

// ============================================================
// SESSION CAPTURE UX (xiaoe-tech Source Platform)
// ============================================================
//
// The panel reflects the Session started by the toolbar icon click
// (Chrome's tabCapture invocation rule makes a panel-side start button
// unusable, so there isn't one) and offers「结束学习」during an active
// Session. Transcript records render incrementally as the background
// pipeline broadcasts sessionUpdate; reopening the panel re-syncs from the
// persisted Session (resume), so finished Segments are never re-transcribed.

const sessionUi = {
  sessionId: null,
  // The most recently observed Session, kept after it ends so the notes
  // tab's 本会话 scope and the note stamps keep working while the ended
  // Session's transcript is still on screen.
  lastSessionId: null,
  // The course title the page bridge reported for the Session (#32); used
  // as the title of session-mode notes.
  title: null,
  titleSessionId: null,
  kind: null,
  timestampKind: null,
  // The transcript path (Ticket 2.4/2.5): "captions" (the archived 字幕
  // full text) or "asr" (the D11 segment upload pipeline); drives the
  // start toast and the transcript empty-state copy.
  capturePath: null,
  // When the live Session started (context.startedAtMs from the worker):
  // the status line names the clock time so the learner can tell when
  // transcription actually began.
  startedAtMs: null,
  renderedRecords: 0,
  // Timeline-ordered row reconciliation: one DOM row per transcriptRecords
  // index (the key), kept in video-time order so a late re-watched fill
  // inserts before records that arrived earlier instead of appending.
  recordRows: new Map(),
  recordRowsSessionId: null,
  active: false,
  // True once an end-time report has been adopted: the Session view (the
  // transcript the report's timestamps jump into) stays visible after the
  // Session ends instead of being wiped by the 5s poll.
  reportShown: false,
  // Ticket 2.5 (#68): the transcript path's display state, read from the
  // sessionUpdate state — transcriptOrigin "captions" means the archived
  // captions full text, captionsProbe the honest 无字幕 record.
  transcriptOrigin: null,
  captionsProbe: null,
  // Ticket 2.7 (#70): the partial-coverage decision state — the covered
  // range and the open 强制转写 / 按原样归档字幕 choice (the archive is
  // deferred until the learner picks or the Session finishes).
  captionsCoverage: null,
  transcriptStateSessionId: null,
  // Latest validated source-video position for the archived-captions
  // playback highlight. It is panel state only, never a seek command.
  playbackPosition: null,
  playbackPositionSessionId: null,
  // End-button state machine (0.1.40): 结束学习 click or a report retry sets
  // reportGenerating until any end-time payload arrives; a failed pass keeps
  // reportError so the 开始总结 button doubles as the retry affordance.
  reportGenerating: false,
  reportError: null,
};

/**
 * Remembers the current Session's course title (the page bridge reports it
 * once per Session, #32). A new Session id starts with a fresh title.
 */
function observeSessionTitle(state) {
  if (!state?.sessionId) return;
  if (state.sessionId !== sessionUi.titleSessionId) {
    sessionUi.titleSessionId = state.sessionId;
    sessionUi.title = null;
  }
  const title = state.resourceTitle || state.title;
  if (typeof title === "string" && title) {
    sessionUi.title = title;
  }
}

/**
 * Ticket 2.5 (#68): remembers the transcript path's display state the same
 * way the title is remembered — a new Session id starts clean, so a stale
 * 字幕 badge can never bleed into the next Session. Tracks its own session
 * id: observeSessionTitle updates the shared titleSessionId before this
 * runs, so comparing against it would never see the switch.
 */
function observeTranscriptState(state) {
  if (!state?.sessionId) return;
  if (state.sessionId !== sessionUi.transcriptStateSessionId) {
    sessionUi.transcriptStateSessionId = state.sessionId;
    sessionUi.transcriptOrigin = null;
    sessionUi.captionsProbe = null;
    sessionUi.captionsCoverage = null;
    sessionUi.playbackPosition = null;
    sessionUi.playbackPositionSessionId = state.sessionId;
  }
  if (state.transcriptOrigin === "captions" || state.transcriptOrigin === "asr") {
    sessionUi.transcriptOrigin = state.transcriptOrigin;
  }
  if (
    state.captionsProbe &&
    typeof state.captionsProbe === "object" &&
    state.captionsProbe.available === false
  ) {
    sessionUi.captionsProbe = state.captionsProbe;
  }
  if (
    state.captionsCoverage &&
    typeof state.captionsCoverage === "object" &&
    state.captionsCoverage.covered === false
  ) {
    sessionUi.captionsCoverage = state.captionsCoverage;
  }
}

const SESSION_KIND_LABELS = {
  live: "直播",
  replay: "回放",
  course: "课程",
};

function sessionTimestampLabel(startSeconds) {
  const total = Math.floor(Number(startSeconds) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, "0") : String(minutes);
  return `${hours > 0 ? hours + ":" : ""}${mm}:${String(seconds).padStart(2, "0")}`;
}

/** A record's start second, clamped to a plain non-negative integer. */
function recordStartSeconds(startSeconds) {
  return Math.max(0, Math.floor(Number(startSeconds) || 0));
}

function renderSessionStatus() {
  renderSessionCourseCard();
  const status = document.getElementById("sessionStatus");
  if (!status) return;
  const kindLabel = SESSION_KIND_LABELS[sessionUi.kind] || sessionUi.kind || "";
  // The timeline mode (#48): an anchored Session counts video positions,
  // a wallclock one counts elapsed time — the learner should know which
  // timeline the transcript stamps follow.
  const modeLabel =
    sessionUi.timestampKind === "video" ? "已对齐视频时间轴" : "直播计时（墙钟）";
  if (sessionUi.active) {
    const startedAt = formatSessionClock(sessionUi.startedAtMs);
    // Ticket 2.5 (#68): the captions path has nothing to wait for — the
    // transcript is the archived captions full text (字幕), not 转写中.
    // Ticket 2.7 (#70): a partial-coverage Session whose archive is deferred
    // shows the open decision instead of either settled wording.
    let transcriptLabel;
    if (sessionUi.transcriptOrigin === "captions") {
      transcriptLabel = "字幕";
    } else if (
      sessionUi.capturePath === "captions" &&
      sessionUi.captionsCoverage &&
      !sessionUi.transcriptOrigin
    ) {
      transcriptLabel = "字幕待选择";
    } else {
      transcriptLabel = "转写中";
    }
    status.textContent = `${kindLabel} · ${modeLabel} · ${transcriptLabel} · 开始于 ${startedAt}`;
    return;
  }
  status.textContent = kindLabel ? `${kindLabel} · 未开始转写` : kindLabel;
}

/**
 * "14:03" for a wall-clock ms timestamp; "—" when unknown (a Session state
 * broadcast predating the startedAtMs field, or a test double without one).
 */
function formatSessionClock(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "—";
  const date = new Date(value);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * The idle-state entry point. A panel-side button cannot start the capture
 * (Chrome's tabCapture invocation rule), so instead of a dead button the bar
 * shows this pointer at the toolbar icon whenever a recognized learning page
 * has no Session yet. Hidden while a Session runs and while an ended Session's
 * report is generating/retrying (the 开始总结 button owns the bar then).
 */
function renderStartHint() {
  const hint = document.getElementById("startLearningHint");
  if (!hint) return;
  const show =
    !sessionUi.active &&
    !sessionUi.reportGenerating &&
    !sessionUi.reportError &&
    Boolean(sessionUi.kind) &&
    sessionUi.kind !== "none";
  hint.style.display = show ? "" : "none";
}

function buildSessionRecordRow(record) {
  const row = document.createElement("div");
  // The Overview's timestamp jumps target rows by start second (#31).
  row.dataset.seconds = String(recordStartSeconds(record.start));
  const stamp = document.createElement("span");
  stamp.className = "session-record-stamp";
  const text = document.createElement("span");
  text.className = "session-record-text";
  row.append(stamp, text);
  updateSessionRecordRow(row, record);
  return row;
}

function updateSessionRecordRow(row, record) {
  row.className = record.failed
    ? "session-record session-record-failed"
    : "session-record";
  row.dataset.seconds = String(recordStartSeconds(record.start));
  const start = Math.max(0, Number(record.start) || 0);
  const duration = Number(record.duration);
  row.dataset.playbackStart = String(start);
  row.dataset.playbackEnd =
    Number.isFinite(duration) && duration > 0 ? String(start + duration) : "";
  const stamp = row.children[0];
  const text = row.children[1];
  if (stamp) stamp.textContent = `[${sessionTimestampLabel(record.start)}]`;
  if (text) text.textContent = record.text;
}

/**
 * Projects a validated media position onto the archived source-caption rows.
 * The row owns no click listener: this is playback → transcript only. Records
 * with a duration highlight only inside their own range, so gaps stay honest;
 * duration-less records fall back to the next record's start boundary.
 */
function syncCaptionPlaybackPosition(position, { scroll = true } = {}) {
  const current = Number(position);
  if (!Number.isFinite(current) || current < 0) return false;
  sessionUi.playbackPosition = current;
  sessionUi.playbackPositionSessionId = sessionUi.sessionId;

  const rows = Array.from(sessionUi.recordRows.values())
    .filter((row) => Number.isFinite(Number(row.dataset.playbackStart)))
    .sort((a, b) => Number(a.dataset.playbackStart) - Number(b.dataset.playbackStart));
  const previous = rows.find((row) => row.classList.contains("session-record-playing")) || null;
  let active = null;

  if (sessionUi.transcriptOrigin === "captions") {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const start = Number(row.dataset.playbackStart);
      const explicitEnd = Number(row.dataset.playbackEnd);
      const nextStart = rows[index + 1]
        ? Number(rows[index + 1].dataset.playbackStart)
        : Number.POSITIVE_INFINITY;
      const end = explicitEnd > start ? explicitEnd : nextStart;
      if (current >= start && current < end) {
        active = row;
        break;
      }
    }
  }

  if (previous === active) return true;
  for (const row of rows) row.classList.toggle("session-record-playing", row === active);
  if (active && scroll) {
    active.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  return true;
}

function renderSessionTranscript(state) {
  const container = document.getElementById("sessionTranscript");
  if (!container || !state) return;
  const records = state.transcriptRecords || [];

  // A new Session starts from a clean row map; stale rows from the previous
  // Session (whose container may still be on screen behind the report) go.
  if (sessionUi.recordRowsSessionId !== state.sessionId) {
    for (const row of sessionUi.recordRows.values()) row.remove();
    sessionUi.recordRows.clear();
    sessionUi.recordRowsSessionId = state.sessionId;
  }

  // Reconcile against the video-timeline order: create/update one row per
  // record, then place the rows in that order, so a fill recorded after a
  // later segment still lands at its own timestamp.
  const entries = YTD_SESSION_TIMELINE.orderedTranscriptEntries(state);
  const liveKeys = new Set();
  const rows = [];
  for (const { record, index } of entries) {
    liveKeys.add(index);
    let row = sessionUi.recordRows.get(index);
    if (!row) {
      row = buildSessionRecordRow(record);
      sessionUi.recordRows.set(index, row);
      container.appendChild(row);
    } else {
      updateSessionRecordRow(row, record);
    }
    rows.push(row);
  }
  for (const [index, row] of sessionUi.recordRows) {
    if (!liveKeys.has(index)) {
      row.remove();
      sessionUi.recordRows.delete(index);
    }
  }
  // Reorder pass, back to front: each row goes right before the node that
  // should follow it. Non-record children (pending spinner rows) are
  // untouched — renderPendingSegments re-appends them after this.
  const rowSet = new Set(rows);
  let before = null;
  for (const child of Array.from(container.children)) {
    if (!rowSet.has(child)) {
      before = child;
      break;
    }
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    container.insertBefore(rows[i], before);
    before = rows[i];
  }

  sessionUi.renderedRecords = records.length;
  renderPendingSegments(container, state);
  renderCaptionsStateNotice(container, state);
  if (
    state.transcriptOrigin === "captions" &&
    sessionUi.playbackPositionSessionId === state.sessionId &&
    Number.isFinite(sessionUi.playbackPosition)
  ) {
    // Re-rendering rows must not reset the learner to the bottom or replay a
    // smooth scroll; restore the current projection without scrolling.
    syncCaptionPlaybackPosition(sessionUi.playbackPosition, { scroll: false });
  } else {
    container.scrollTop = container.scrollHeight;
  }
}

/**
 * Ticket 2.5 (#68) + 2.7 (#70): the transcript area's captions states,
 * distinguished under the rows. With archived captions the rows ARE the 字幕
 * full text; a partial-coverage Session (the archive deferred, nothing
 * submitted) shows the covered range with the two decision entries; with a
 * recorded 无字幕 probe and nothing else to show, the honest empty state
 * names it and says the ASR pipeline already took over (2.4's fallback).
 * An archived captions Session keeps a new-learning-interval 强制转写
 * entry while it runs — the contract has no un-archive, so that entry
 * finishes this Session and opens a new one on the asr path.
 */
/**
 * The 无字幕 empty-state copy per probe reason (Ticket 5.3, issue #85):
 * only_auto_generated_captions names what the page actually offers — an
 * auto-generated-only track list the PO-token gate keeps unreadable — plus
 * the ASR takeover; every other reason keeps the generic honest text.
 */
function captionsUnavailableNoticeText(reason) {
  if (reason === "only_auto_generated_captions") {
    return "本页仅有自动生成字幕，本次学习已改用语音转写取得整个学习区间的逐字稿。";
  }
  // Ticket 6.3 (#88): the site switch is off server-side — the probe never
  // even ran, so the honest copy names the site config, not a failed read.
  if (reason === "captions_disabled_by_site") {
    return "站点配置已关闭字幕采集，本次学习已改用语音转写取得整个学习区间的逐字稿。";
  }
  return "本页未读取到可用字幕，本次学习已改用语音转写取得整个学习区间的逐字稿。";
}

function renderCaptionsStateNotice(container, state) {
  container.querySelectorAll(".session-captions-empty").forEach((row) => row.remove());
  const records = state.transcriptRecords || [];
  if (records.length === 0) {
    if (renderCoverageDecisionNotice(container, state)) return;
    const appendNotice = (text) => {
      const row = document.createElement("div");
      row.className = "session-record session-captions-empty";
      const label = document.createElement("span");
      label.className = "session-record-text";
      label.textContent = text;
      row.append(label);
      container.appendChild(row);
    };
    if (state.transcriptOrigin === "captions") {
      // Archived on the server but no usable rows on screen yet: the archive
      // round trip is in flight — activity, never an invented empty state.
      appendNotice("正在归档字幕全文…");
      return;
    }
    if (
      state.captionsProbe &&
      state.captionsProbe.available === false &&
      !(state.segments || []).some((segment) => segment.status === "pending")
    ) {
      appendNotice(captionsUnavailableNoticeText(state.captionsProbe.reason));
    }
    return;
  }
  renderArchivedForceEntry(container, state);
}

/** The pending-coverage decision, active captions-path Sessions only. */
function isPendingCoverageDecision(state) {
  return Boolean(
    state.status !== "ended" &&
      sessionUi.active &&
      sessionUi.capturePath === "captions" &&
      !state.transcriptOrigin &&
      state.captionsCoverage &&
      state.captionsCoverage.covered === false &&
      state.captionsCoverage.coveredRange,
  );
}

/**
 * The decision surface (Ticket 2.7): 「字幕覆盖 x–y，缺口将不转写，或选择
 * 强制转写整个区间」 with both entries. Nothing has been submitted yet, so
 * the switch keeps the SAME Session single-path (D15); archiving captions
 * as-read commits the captions path instead. Returns true when rendered.
 */
function renderCoverageDecisionNotice(container, state) {
  if (!isPendingCoverageDecision(state)) return false;
  const coverage = state.captionsCoverage;
  const notice = document.createElement("div");
  notice.className = "session-record session-captions-empty";
  const label = document.createElement("span");
  label.className = "session-record-text";
  label.textContent =
    `字幕覆盖 ${sessionTimestampLabel(coverage.coveredRange.startMs / 1000)}` +
    `–${sessionTimestampLabel(coverage.coveredRange.endMs / 1000)}` +
    "，缺口将不转写，或选择强制转写整个区间。";
  notice.append(label);
  container.appendChild(notice);

  const actions = document.createElement("div");
  actions.className = "session-record session-captions-empty session-captions-decision";
  const force = document.createElement("button");
  force.className = "session-force-transcribe";
  force.dataset.forceKind = "switch";
  force.textContent = "强制转写整个区间";
  const archive = document.createElement("button");
  archive.className = "session-archive-captions";
  archive.textContent = "按原样归档字幕";
  actions.append(force, archive);
  container.appendChild(actions);
  return true;
}

/**
 * The archived-captions Session's standing entry (Ticket 2.7): the captions
 * are already on the server (首存为准), so forcing transcription here means
 * finishing this Session and starting a NEW one on the asr path (D15 跨
 * Session 可换路径). Nothing is undone — the copy says so.
 */
function renderArchivedForceEntry(container, state) {
  if (state.status === "ended") return;
  if (!sessionUi.active || sessionUi.capturePath !== "captions") return;
  if (state.transcriptOrigin !== "captions") return;
  const row = document.createElement("div");
  row.className = "session-record session-captions-empty session-captions-decision";
  const label = document.createElement("span");
  label.className = "session-record-text";
  label.textContent =
    "字幕已按原样归档。要对整个学习区间改用语音转写，将结束本次学习并开启新的学习区间重新转写。";
  const force = document.createElement("button");
  force.className = "session-force-transcribe";
  force.dataset.forceKind = "new";
  force.textContent = "强制转写（新的学习区间）";
  row.append(label, force);
  container.appendChild(row);
}

// The D15 decision buttons' copy: the first click only arms the confirm
// (an irreversible path decision must not ride a mis-click); the second
// click sends. 弹窗 does not exist here — the button itself carries the
// 确认文案.
const CAPTIONS_FORCE_CONFIRM_COPY = {
  switch: "再次点击确认：本次学习改用语音转写（字幕不再归档，已播放部分不补字幕）",
  new: "再次点击确认：结束本次学习，并开启新的学习区间重新转写",
};
const CAPTIONS_FORCE_LABEL_COPY = { switch: "强制转写整个区间", new: "强制转写（新的学习区间）" };

/** One click dispatch for the captions decision buttons (delegated). */
function handleCaptionsActionClick(event) {
  const button = event.target?.closest?.(".session-force-transcribe");
  if (button) {
    const kind = button.dataset.forceKind === "new" ? "new" : "switch";
    if (!button.dataset.armed) {
      // First click: arm the 确认文案 — the irreversible path decision must
      // not ride a mis-click.
      button.dataset.armed = "1";
      button.textContent = CAPTIONS_FORCE_CONFIRM_COPY[kind];
      return null;
    }
    button.dataset.armed = "";
    button.textContent = CAPTIONS_FORCE_LABEL_COPY[kind];
    return runCaptionsAction({ action: "forceTranscribe" });
  }
  if (event.target?.closest?.(".session-archive-captions")) {
    return runCaptionsAction({ action: "archiveCaptions" });
  }
  return null;
}

/**
 * Sends one captions-decision request and adopts the reply. A same-Session
 * reply (the pre-archive switch) re-renders the view off the reply's state;
 * a NEW Session reply (the archived branch's forced start) rides the full
 * refresh funnel — the same path a missed start broadcast converges on.
 */
async function runCaptionsAction(message) {
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.success) {
      if (result?.error) window.alert(result.error);
      return result || null;
    }
    if (result.sessionId && sessionUi.sessionId && result.sessionId !== sessionUi.sessionId) {
      void refreshSessionUI();
      return result;
    }
    if (result.state) {
      if (result.capturePath) sessionUi.capturePath = result.capturePath;
      observeTranscriptState(result.state);
      renderSessionStatus();
      renderSessionTranscript(result.state);
      renderLiveTopics(result.overview ?? null);
    }
    return result;
  } catch (error) {
    window.alert(error?.message || String(error));
    return null;
  }
}

/**
 * The captions path's display state keeps the caption full text; the
 * realtime draft box (#47) retired with the local transcription path
 * (ticket 2.4, D10) — there is no live partial anymore, only the poll.
 */

// Pending Segments (and the wait before the very first one) render as
// spinner rows — the same loading affordance the original digest
// transcript had: the learner sees activity at 0:00 instead of an empty
// pane while the first Segment is still being recorded and uploaded.
//
// The ASR path has two pending sources: the LOCAL segments (recording and
// uploading, until the D11 POST answers) and the SERVER view's
// pendingSegments (transcribing, from the §3.5 poll). They never overlap
// for long — the local spinner hands over to the server's at upload
// acceptance — and a same-start dedupe keeps a retry's brief overlap from
// double-spinning one range.
function renderPendingSegments(container, state) {
  container.querySelectorAll(".session-pending").forEach((row) => row.remove());
  // The captions path (Ticket 2.5) records no audio: the capture bootstrap
  // copy ("第一段逐字稿约 X 后出现…") would be a lie there — the pending
  // coverage decision (Ticket 2.7) included, whose archive is deferred.
  if (
    sessionUi.transcriptOrigin === "captions" ||
    (sessionUi.capturePath === "captions" && !sessionUi.transcriptOrigin)
  ) {
    return;
  }
  const segments = state.segments || [];
  // The 无字幕 notice (Ticket 2.5) owns the empty state when the probe
  // found nothing: promising a first transcript row next to it would
  // contradict the honest observation. Pending ASR segments still spin.
  const bootstrap =
    segments.length === 0 &&
    (state.transcriptRecords || []).length === 0 &&
    !sessionUi.captionsProbe;
  if (bootstrap) {
    appendPendingRow(
      container,
      0,
      `录制中，第一段逐字稿约 ${segmentLengthLabel()} 后出现…`,
    );
  }
  const localPendingStarts = new Set(
    segments
      .filter((segment) => segment.status === "pending")
      .map((segment) => recordStartSeconds(segment.start)),
  );
  for (const segment of segments) {
    if (segment.status === "pending") {
      appendPendingRow(container, segment.start, "转写中…");
    }
  }
  for (const segment of state.pendingSegments || []) {
    if (localPendingStarts.has(recordStartSeconds(segment.start))) continue;
    appendPendingRow(container, segment.start, "转写中…");
  }
}

function appendPendingRow(container, startSeconds, text) {
  const row = document.createElement("div");
  row.className = "session-record session-pending";
  row.dataset.seconds = String(recordStartSeconds(startSeconds));
  const stamp = document.createElement("span");
  stamp.className = "session-record-stamp";
  stamp.textContent = `[${sessionTimestampLabel(startSeconds)}]`;
  const spinner = document.createElement("span");
  spinner.className = "session-pending-spinner";
  const label = document.createElement("span");
  label.className = "session-record-text";
  label.textContent = text;
  row.append(stamp, spinner, label);
  container.appendChild(row);
}

// True when a report payload carries anything renderable at all (error,
// skipped marker, or at least one Topic/quote/todo). Shared by the report
// adoption path and the 纪要 tab funnel.
function reportHasContent(report) {
  return Boolean(
    report &&
      typeof report === "object" &&
      (typeof report.content === "string" || report.error ||
        report.skipped ||
        (Array.isArray(report.topics) && report.topics.length > 0) ||
        (Array.isArray(report.quotes) && report.quotes.length > 0) ||
        (Array.isArray(report.todos) && report.todos.length > 0)),
  );
}

/**
 * The end-time Session Digest arrives here from every path (broadcast,
 * endLearning, retry): the 纪要 tab funnel adopts it and the 概览 tab
 * re-renders from the same artifact, so the final report Topics replace the
 * live timeline. Keeping the Session view open afterwards preserves the
 * transcript those timestamps jump into.
 */
function adoptSessionReport(report, sessionId) {
  // Any end-time payload (content, error, skipped) settles the generating
  // state, keeps the Session view alive for the button's state machine, and
  // funnels into the tabs — applyReportPayloadToTab renders error/skipped.
  sessionUi.reportGenerating = false;
  sessionUi.reportError = report?.error || null;
  sessionUi.reportShown = true;
  renderEndButton();
  void applyReportPayloadToTab(report, sessionId);
  // The adopted report owns the panel now — the course tab list yields
  // (empty-state guidance only) until the content is cleared.
  updateCourseTabsVisibility();
}

// ============================================================
// REPORT TAB (#30): the 纪要 tab's report surface
// ============================================================
//
// One tab state at a time, derived from what the panel knows: a failed pass
// (report.error) shows the retry affordance; a persisted artifact renders
// compactly; an active Session shows the generating hint; anything else is
// the idle line. The current Source’s saved report is fetched on reopen. This tab is the
// deliverable's full surface; every report arrival funnels here (and the
// 概览 tab re-renders from the same artifact).

const reportTabUi = {
  // The Session the tab is about; a new active Session retires the artifact.
  sessionId: null,
  // The latest report artifact {sessionId, report, meta, generatedAtMs}.
  artifact: null,
  // A retryable failure from the end-time pass: { message, sessionId }.
  error: null,
  // The end-time pass found no Transcript: informational, not retryable.
  skipped: false,
  // True while a regenerateReport request is in flight.
  regenerating: false,
};

function reportTabElements() {
  return {
    hint: document.getElementById("reportTabHint"),
    actions: document.getElementById("reportTabActions"),
    errorBox: document.getElementById("reportTabError"),
    errorText: document.getElementById("reportTabErrorText"),
    body: document.getElementById("reportTabBody"),
  };
}

/**
 * The 纪要 tab button. renderReportTab owns its enabled/disabled state:
 * while the Session is still generating the deliverable there is nothing to
 * open, so the tab is disabled with a tooltip; the report arriving (ready
 * or failed-with-retry) re-enables it.
 */
function reportTabButton() {
  return (
    Array.from(document.querySelectorAll(".tab")).find(
      (tab) => tab.dataset.tab === "report",
    ) || null
  );
}

/**
 * Renders the current report-tab state. Idempotent: every state change
 * re-renders the whole tab from reportTabUi. The 概览 tab renders from the
 * same artifact, so this is also its refresh point (#31).
 */
function renderReportTab() {
  renderOverviewTab();
  const els = reportTabElements();
  if (!els.hint || !els.actions || !els.errorBox || !els.errorText || !els.body) {
    return;
  }
  const tabButton = reportTabButton();
  if (tabButton) {
    // Default: openable. The generating branch below disables it again.
    tabButton.disabled = false;
    tabButton.title = "";
  }
  els.errorBox.style.display = "none";
  els.actions.style.display = "none";
  els.body.style.display = "none";
  // The body is a pure function of the current state: stale compact markup
  // never survives a state change.
  els.body.innerHTML = "";
  els.hint.style.display = "none";

  const artifact = reportTabUi.artifact;
  const report = artifact?.report;
  const generate = document.getElementById("generateCourseSummaryBtn");
  if (generate) {
    generate.hidden = sessionUi.active || !currentSummaryResourceId();
    generate.disabled = reportTabUi.regenerating || sessionUi.reportGenerating;
    generate.textContent = generate.disabled ? "生成中…" : report?.content ? "重新生成学习纪要" : "生成学习纪要";
  }
  if (report && !report.error && !report.skipped) {
    els.body.innerHTML = reportRender.renderReportCompact(
      report,
      artifact.meta || null,
    );
    els.body.style.display = "block";
    els.actions.style.display = "flex";
    return;
  }
  if (reportTabUi.error) {
    els.errorText.textContent = reportTabUi.error.message;
    els.errorBox.style.display = "flex";
    return;
  }
  if (reportTabUi.skipped) {
    els.hint.textContent = "未捕获到逐字稿，未生成学习纪要。";
    els.hint.style.display = "flex";
    return;
  }
  if (reportTabUi.regenerating) {
    els.hint.textContent = "正在重新生成学习纪要…";
    els.hint.style.display = "flex";
    return;
  }
  if (sessionUi.active) {
    els.hint.textContent = "报告生成中…";
    els.hint.style.display = "flex";
    if (tabButton) {
      tabButton.disabled = true;
      tabButton.title = "报告生成中…";
    }
    return;
  }
  els.hint.textContent = "结束学习后，学习纪要会显示在这里。";
  els.hint.style.display = "flex";
}

/**
 * A new active Session (or the same one re-observed after resume): only an
 * id change retires the previous state, so the 5s poll cannot wipe a report
 * that just arrived.
 */
function reportTabSetActiveSession(sessionId) {
  if (reportTabUi.sessionId === sessionId) return;
  reportTabUi.sessionId = sessionId;
  reportTabUi.artifact = null;
  reportTabUi.error = null;
  reportTabUi.skipped = false;
  reportTabUi.regenerating = false;
  renderReportTab();
  if (resultTabIsActive("notes")) void refreshNoteDraftEntry();
}

/**
 * The one funnel for report arrivals (broadcast, endLearning, retry
 * response): failed passes show the error, skipped passes show the hint,
 * and successful ones prefer the persisted artifact — it carries meta and
 * generatedAtMs that the broadcast payload lacks. A stale arrival for an
 * older Session never supersedes the current one.
 *
 * @param {object} report - the report payload
 * @param {string|null} sessionId - the Session it belongs to
 */
async function applyReportPayloadToTab(report, sessionId) {
  sessionUi.reportGenerating = false;
  sessionUi.reportError = report?.error || null;
  renderEndButton();
  if (!report || typeof report !== "object" || !reportHasContent(report)) return;
  if (
    sessionId &&
    reportTabUi.sessionId &&
    sessionId !== reportTabUi.sessionId
  ) {
    return;
  }
  if (sessionId) reportTabUi.sessionId = sessionId;
  reportTabUi.regenerating = false;
  if (report.error) {
    reportTabUi.error = { message: report.error, sessionId: sessionId || null };
    reportTabUi.artifact = null;
    reportTabUi.skipped = false;
    renderReportTab();
    updateCourseTabsVisibility();
    return;
  }
  if (report.skipped) {
    reportTabUi.skipped = true;
    reportTabUi.error = null;
    reportTabUi.artifact = null;
    renderReportTab();
    updateCourseTabsVisibility();
    return;
  }
  reportTabUi.error = null;
  reportTabUi.skipped = false;
  let artifact = null;
  if (sessionId && typeof report.content !== "string") {
    try {
      const storageKey = `${reportRender.REPORT_STORAGE_KEY_PREFIX}${sessionId}`;
      const stored = await chrome.storage.local.get(storageKey);
      artifact = stored?.[storageKey] || null;
    } catch (_error) {
      // Storage unreachable; the payload itself is the fallback below.
    }
  }
  if (Array.isArray(artifact?.report?.topics) && !artifact.report.error && !artifact.report.skipped) {
    reportTabUi.artifact = artifact;
  } else {
    reportTabUi.artifact = { sessionId: sessionId || null, report, meta: report.viewMeta ?? null };
  }
  renderReportTab();
  // The artifact now owns the panel — the course tab list yields.
  updateCourseTabsVisibility();
}

/**
 * The 重试 action: re-runs the end-of-session global pass for the failed
 * Session. While it runs the tab shows the regenerating hint; the direct
 * response re-lands the result (the background also broadcasts).
 */
async function retryReportFromTab() {
  const sessionId = reportTabUi.error?.sessionId || reportTabUi.sessionId;
  reportTabUi.regenerating = true;
  renderReportTab();
  try {
    const result = await chrome.runtime.sendMessage({
      action: "regenerateReport",
      sessionId: sessionId || undefined,
    });
    if (result?.report) {
      await applyReportPayloadToTab(result.report, result.sessionId || sessionId);
      return;
    }
  } catch (_error) {
    // Background unreachable; restore the failed state below.
  }
  reportTabUi.regenerating = false;
  renderReportTab();
}

/**
 * The Session id the report actions act on: the shown artifact wins, then
 * the failed report's Session, then the tab's active Session.
 */
function reportTargetSessionId() {
  return (
    reportTabUi.artifact?.sessionId ||
    reportTabUi.error?.sessionId ||
    reportTabUi.sessionId ||
    null
  );
}

/** Opens the shown session's report page in a browser tab. */
function openReportInTab() {
  return openReportPage(false);
}

/** 打印 / 存为 PDF: opens the report page with ?print=1 so it auto-prints. */
function openReportForPrint() {
  return openReportPage(true);
}

function openReportPage(print) {
  const sessionId = reportTargetSessionId();
  if (!sessionId) return;
  const artifact = reportTabUi.artifact;
  const history = artifact?.sessionId === sessionId && (sourceHistory || typeof artifact.report?.content === "string") ? artifact : null;
  const open = () => chrome.tabs.create({
    url: `${chrome.runtime.getURL("report.html")}?session=${encodeURIComponent(sessionId)}${history ? "&history=1" : ""}${print ? "&print=1" : ""}`,
  });
  if (!history) return open();
  return chrome.storage.session.set({ [`${reportRender.REPORT_STORAGE_KEY_PREFIX}${sessionId}`]: history }).then(open);
}

/** Downloads the shown report as .html or .md, named after the Session. */
function downloadReportFile(format) {
  const artifact = reportTabUi.artifact;
  const report = artifact?.report;
  if (!report) return;
  const sessionId = artifact.sessionId || "session";
  if (format === "markdown") {
    downloadTextFile(
      reportRender.renderReportMarkdown(report, artifact.meta || null),
      `learning-digest-report-${sessionId}.md`,
    );
    return;
  }
  downloadTextFile(
    reportRender.renderReportHtml(report, artifact.meta || null),
    `learning-digest-report-${sessionId}.html`,
  );
}

function currentSummaryResourceId() {
  return sourceHistory?.resourceId || reportTabUi.artifact?.report?.resourceId || null;
}

async function generateCourseSummary() {
  const resourceId = currentSummaryResourceId();
  if (!resourceId || reportTabUi.regenerating) return;
  const sessionId = reportTabUi.sessionId;
  const history = sourceHistory;
  reportTabUi.regenerating = true;
  renderReportTab();
  const result = await chrome.runtime.sendMessage({ action: "generateCourseSummary", resourceId }).catch(() => null);
  if (sessionId !== reportTabUi.sessionId || history !== sourceHistory) return;
  reportTabUi.regenerating = false;
  const report = result?.report;
  if (typeof report?.content === "string") {
    reportTabUi.artifact = { sessionId, report, meta: { title: sessionUi.title, generatedAtMs: Date.parse(report.generatedAt) } };
    reportTabUi.error = null;
  } else {
    renderReportTab();
    const hint = reportTabElements().hint;
    hint.textContent = report?.error || "没有可用于生成纪要的逐字稿。";
    hint.style.display = "flex";
    return;
  }
  renderReportTab();
  updateCourseTabsVisibility();
}

function setupReportTab() {
  document.getElementById("generateCourseSummaryBtn")?.addEventListener("click", generateCourseSummary);
  document
    .getElementById("reportOpenBtn")
    ?.addEventListener("click", openReportInTab);
  document
    .getElementById("reportPrintBtn")
    ?.addEventListener("click", openReportForPrint);
  document
    .getElementById("reportDownloadHtmlBtn")
    ?.addEventListener("click", () => downloadReportFile("html"));
  document
    .getElementById("reportDownloadMdBtn")
    ?.addEventListener("click", () => downloadReportFile("markdown"));
  document
    .getElementById("reportRetryBtn")
    ?.addEventListener("click", retryReportFromTab);
}

function resetReportTabForTesting() {
  reportTabUi.sessionId = null;
  reportTabUi.artifact = null;
  reportTabUi.error = null;
  reportTabUi.skipped = false;
  reportTabUi.regenerating = false;
}

// ============================================================
// OVERVIEW TAB (#31): the Topic timeline and quotes
// ============================================================
//
// The 概览 tab has two blocks: the Topic timeline first, quotes second.
// During a Session the timeline shows the live Rolling Summary's Topics
// (append-only, #28); once the end-time report is adopted it shows the
// report's merged Topics from the same artifact the 纪要 funnel holds — no
// second AI pass, no lazy self-analysis. Quotes only exist after the report.
// Every timestamp is a jump control: clicking it opens the 逐字稿 tab at the
// matching Session transcript record. Until there is anything to show, the
// tab shows guidance instead.

const OVERVIEW_EMPTY_TEXT = "结束一次学习会话后，这里会显示话题与金句。";

// The Rolling Summary tick interval (settings.summaryIntervalMinutes): the
// pre-first-tick hint names it. Refreshed from storage when a Session starts.
let summaryIntervalMinutes = 15;

function overviewElements() {
  return {
    empty: document.getElementById("overviewEmpty"),
    topicsSection: document.getElementById("overviewTopicsSection"),
    topics: document.getElementById("overviewTopics"),
    quotesSection: document.getElementById("overviewQuotesSection"),
    quotes: document.getElementById("overviewQuotes"),
  };
}

/**
 * Reads the configured summary interval so the first-topic hint is truthful.
 * When the value changes while a Session is running, refreshes the hint —
 * it is only on screen before the first Topic tick renders.
 */
async function refreshSummaryIntervalMinutes() {
  let minutes = 15;
  try {
    if (typeof YTD_SETTINGS !== "undefined" && YTD_SETTINGS?.normalize) {
      const result = await chrome.storage.local.get(YTD_SETTINGS.STORAGE_KEY);
      minutes =
        YTD_SETTINGS.normalize(result?.[YTD_SETTINGS.STORAGE_KEY] || {})
          .summaryIntervalMinutes || 15;
    }
  } catch (_error) {
    // Storage unreachable; the default hint stays.
  }
  if (minutes === summaryIntervalMinutes) return;
  summaryIntervalMinutes = minutes;
  if (!sessionUi.active) return;
  if (document.getElementById("overviewTopics")?.children.length) return;
  renderOverviewLive([], { live: true });
}

/**
 * Renders the Overview tab from the report artifact the 纪要 funnel adopts.
 * Idempotent: every render rebuilds both lists; a state without renderable
 * report content (no report, failed or skipped pass) shows the guidance line.
 */
function renderOverviewTab() {
  const els = overviewElements();
  if (!els.empty || !els.topics || !els.quotes) return;
  const artifact = reportTabUi.artifact;
  const report =
    artifact && !artifact.report.error && !artifact.report.skipped
      ? artifact.report
      : null;
  const topics = sourceHistory?.overview ?? report?.topics ?? currentOverviewTopics;
  const quotes = sourceHistory?.overviewQuotes ?? report?.quotes ?? [];
  renderOverviewContent(els, topics, quotes, { live: false });
}

/**
 * The live side of the Overview: the Rolling Summary's Topics while a
 * Session runs, or the guidance line once it goes idle. An adopted report
 * owns the tab, so both paths step aside when one is on screen — the final
 * report Topics replace the live ones and live ticks never clobber them.
 */
let currentOverviewTopics = [];

function renderOverviewLive(topics, { live }) {
  currentOverviewTopics = Array.isArray(topics) ? topics : [];
  const els = overviewElements();
  if (!els.empty || !els.topics || !els.quotes) return;
  const artifact = reportTabUi.artifact;
  if (artifact?.report && !artifact.report.error && !artifact.report.skipped) {
    return;
  }
  renderOverviewContent(els, Array.isArray(topics) ? topics : [], [], { live });
}

/**
 * Renders the server Rolling Summary's Topics into the timeline (ticket 6.6:
 * the topics arrive mapped from the server overview — append-only, ADR
 * 0002 — so re-renders just redraw the list). A null overview renders the
 * live empty state (the first-topic hint).
 */
function renderLiveTopics(topics) {
  renderOverviewLive(topics, { live: true });
}

/**
 * One Overview render, shared by the live timeline and the report funnel:
 * Topics always, quotes only once a report carried them. With nothing to
 * show, the guidance line is the live-session first-topic hint before the
 * first tick and the general line otherwise.
 */
function renderOverviewContent(els, topics, quotes, { live = false } = {}) {
  const hasContent = topics.length > 0 || quotes.length > 0;

  els.empty.textContent =
    live && topics.length === 0
      ? `第一个话题段将在约 ${summaryIntervalMinutes} 分钟后出现。`
      : OVERVIEW_EMPTY_TEXT;
  els.empty.style.display = hasContent ? "none" : "block";
  els.topicsSection.style.display = topics.length ? "block" : "none";
  els.quotesSection.style.display = quotes.length ? "block" : "none";

  els.topics.textContent = "";
  topics.forEach((topic, index) => {
    els.topics.appendChild(buildOverviewTopic(topic, index));
  });

  els.quotes.textContent = "";
  for (const quote of quotes) {
    els.quotes.appendChild(buildOverviewQuote(quote));
  }
}

/** One stop on the Overview timeline: numbered dot, time range, title, summary. */
function buildOverviewTopic(topic, index) {
  const row = document.createElement("div");
  row.classList.add("overview-topic");
  const step = document.createElement("div");
  step.classList.add("overview-topic-step");
  const dot = document.createElement("span");
  dot.classList.add("overview-topic-dot");
  dot.textContent = String(index + 1);
  step.appendChild(dot);
  const content = document.createElement("div");
  content.classList.add("overview-topic-content");
  const title = document.createElement("div");
  title.classList.add("overview-topic-title");
  title.appendChild(
    overviewJumpButton(
      `[${sessionTimestampLabel(topic?.start)}–${sessionTimestampLabel(topic?.end)}]`,
      recordStartSeconds(topic?.start),
    ),
  );
  const name = document.createElement("span");
  name.classList.add("overview-topic-name");
  // A live Topic continuing the previous tick's last one keeps the 续
  // marker; the merged report Topics never carry it.
  name.textContent = topic?.continuation ? `续 ${topic?.title ?? ""}` : topic?.title ?? "";
  title.appendChild(name);
  const summary = document.createElement("div");
  summary.classList.add("overview-topic-summary");
  // Live Topic ticks carry `text`; report Topics carry `summary`.
  summary.textContent = topic?.summary ?? topic?.text ?? "";
  content.append(title, summary);
  row.append(step, content);
  return row;
}

/** One timestamped key quote on the Overview. */
function buildOverviewQuote(quote) {
  const row = document.createElement("div");
  row.classList.add("overview-quote");
  const text = document.createElement("div");
  text.classList.add("overview-quote-text");
  text.appendChild(
    overviewJumpButton(
      `[${sessionTimestampLabel(quote?.start)}]`,
      recordStartSeconds(quote?.start),
    ),
  );
  const body = document.createElement("span");
  body.classList.add("overview-quote-body");
  body.textContent = quote?.text ?? "";
  text.appendChild(body);
  row.appendChild(text);
  return row;
}

/** The clickable [m:ss] control that opens the 逐字稿 at that position. */
function overviewJumpButton(label, seconds) {
  const button = document.createElement("button");
  button.type = "button";
  button.classList.add("overview-time");
  button.textContent = label;
  button.addEventListener("click", () => jumpToTranscriptTimestamp(seconds));
  return button;
}

/**
 * Jumps to a transcript position from an Overview timestamp: switches to the
 * 逐字稿 tab, then scrolls the Session transcript to the record at or before
 * that second and highlights it briefly — the same affordance the transcript
 * search uses for its current match.
 */
function jumpToTranscriptTimestamp(seconds) {
  switchTab("transcript");
  // Queue behind switchTab's reading-position restore so the jump scroll is
  // not overwritten by it (requestAnimationFrame callbacks run in order).
  requestAnimationFrame(() => {
    revealSessionRecordAt(seconds);
  });
}

/**
 * Scrolls the Session transcript to the nearest record at or before
 * `seconds` and flashes the jump highlight on it. With no matching record
 * (nothing transcribed that early) only the tab switch happened.
 */
function revealSessionRecordAt(seconds) {
  const container = document.getElementById("sessionTranscript");
  if (!container) return;
  const row = findSessionRecordForSeconds(container, seconds);
  if (!row) return;
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  row.classList.add("session-record-jump");
  setTimeout(() => row.classList.remove("session-record-jump"), 1600);
}

/**
 * The nearest transcript record at or before `seconds`: rows carry their
 * start second in dataset.seconds, and records render in session order, so
 * the last matching row is the nearest one.
 */
function findSessionRecordForSeconds(container, seconds) {
  const target = Number(seconds);
  if (!Number.isFinite(target)) return null;
  let match = null;
  for (const row of container.children || []) {
    const start = Number(row.dataset?.seconds);
    if (!Number.isFinite(start) || start > target) continue;
    if (!match || start >= Number(match.dataset.seconds)) match = row;
  }
  return match;
}

/**
 * Resets the Overview's live rendering when a Session goes idle with no
 * report on screen. An adopted report keeps the tab (the guard inside
 * renderOverviewLive), and the report's own funnel re-renders it anyway.
 */
function clearLiveOverview() {
  sessionUi.reportShown = false;
  renderOverviewLive([], { live: false });
}

// One-shot-per-Session toast: every path that surfaces an active Session
// (icon auto-start, panel button, panel reopen) funnels through
// showSessionMode, so it is the single place to confirm "recording started".
const toastedSessions = new Set();

function showRecordingToast() {
  let toast = document.getElementById("recordingToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "recordingToast";
    toast.className = "recording-toast";
    document.body.appendChild(toast);
  }
  // The captions path (Ticket 2.5) records no audio at all — its copy must
  // not say 录制; the ASR path (Ticket 2.4) is the segment-recording one.
  toast.textContent =
    sessionUi.capturePath === "captions"
      ? "已开始学习 · 字幕全文归档中"
      : `已开始录制 · 逐字稿将在约 ${segmentLengthLabel()}后出现`;
  toast.classList.add("recording-toast-visible");
  clearTimeout(showRecordingToast.timer);
  showRecordingToast.timer = setTimeout(
    () => toast.classList.remove("recording-toast-visible"),
    4000,
  );
}

function showSessionMode({
  active,
  kind,
  state,
  capturePath,
  timestampKind,
  startedAtMs,
  // Ticket 6.6: the adopted server overview (the mapped live Topic timeline
  // the background fetched/adopted from the learning service) — the 概览 tab
  // renders from it instead of any local Topic computation.
  overview = null,
}) {
  const bar = document.getElementById("sessionBar");
  const view = document.getElementById("sessionView");
  const welcome = document.getElementById("welcomeState");
  if (!bar) return;

  if (active) {
    retireSourceHistory();
    sessionUi.active = true;
    if (capturePath) sessionUi.capturePath = capturePath;
    // The timeline mode (#48): wallclock at start, "video" once the probe
    // anchored the Session — the status line names which one is live.
    if (timestampKind) sessionUi.timestampKind = timestampKind;
    if (kind) sessionUi.kind = kind;
    if (Number.isFinite(Number(startedAtMs)) && Number(startedAtMs) > 0) {
      sessionUi.startedAtMs = Number(startedAtMs);
    }
    const activeSessionId = state?.sessionId ?? sessionUi.sessionId ?? null;
    if (activeSessionId) {
      sessionUi.sessionId = activeSessionId;
      sessionUi.lastSessionId = activeSessionId;
    }
    observeSessionTitle(state);
    observeTranscriptState(state);
    // A new Session retires any previous Session's report state.
    sessionUi.reportShown = false;
    // ...and the 纪要 tab shows the generating hint until the new report
    // lands (#30); only an id change retires it, so the poll is safe.
    const reportSessionBefore = reportTabUi.sessionId;
    reportTabSetActiveSession(activeSessionId);
    // The 0.1.57 default keeps the learner on their current tab when a
    // Session starts: watching the transcript grow is the primary in-Session
    // job, so surfacing the 纪要 tab up front (story 7) yanked the learner
    // away from it. The tab BAR still becomes visible here — without it the
    // 笔记/概览/纪要 tabs would be unreachable mid-Session (tabsNav starts
    // hidden and only showState reveals it). The first-topic hint stays
    // truthful about the configured tick interval from Session start on.
    if (reportTabUi.sessionId && reportTabUi.sessionId !== reportSessionBefore) {
      showState("results");
      void refreshSummaryIntervalMinutes();
    }
    bar.style.display = "flex";
    renderEndButton();
    renderStartHint();
    updateSessionViewVisibility();
    if (welcome) welcome.style.display = "none";
    if (state?.sessionId && !toastedSessions.has(state.sessionId)) {
      toastedSessions.add(state.sessionId);
      showRecordingToast();
    }
    renderSessionStatus();
    renderLiveTopics(overview);
    renderSessionTranscript(state);
    // P10: a recording Session locks the course tab list — the box yields
    // to the session view and the bar's 学习目标 line speaks instead.
    updateCourseTabsVisibility();
    return;
  }

  sessionUi.active = false;
  sessionUi.sessionId = null;
  sessionUi.renderedRecords = 0;
  // The transcript path's display state retires with the Session (the ended
  // broadcast re-derives it from its own state when it re-renders).
  sessionUi.transcriptOrigin = null;
  sessionUi.captionsProbe = null;
  sessionUi.transcriptStateSessionId = null;
  // The ended (or idle) Session takes its rows with it; a new Session
  // reconciles from an empty row map.
  for (const row of sessionUi.recordRows.values()) row.remove();
  sessionUi.recordRows.clear();
  sessionUi.recordRowsSessionId = null;
  // Set kind before the renders below: the start hint's visibility and the
  // status line both read it.
  sessionUi.kind = kind && kind !== "none" ? kind : null;
  renderEndButton();
  if (!sessionUi.reportShown) {
    clearLiveOverview();
    const transcript = document.getElementById("sessionTranscript");
    if (transcript) transcript.textContent = "";
  }
  updateSessionViewVisibility();

  if (kind && kind !== "none") {
    // The toolbar icon is the only start entry point: a click inside the
    // panel can never satisfy Chrome's tabCapture invocation rule, so the
    // panel deliberately offers no start control at all.
    bar.style.display = "flex";
    renderSessionStatus();
    if (welcome && state === null) welcome.style.display = "none";
    // The ended Session's rows were cleared above — re-evaluate the course
    // tab list against the empty-state rule (this branch used to skip it).
    updateCourseTabsVisibility();
  } else {
    bar.style.display = "none";
    // D7 (#30): a surfaced report owns the panel — the welcome state must
    // not stack on top of it when this idle render runs.
    if (welcome) {
      welcome.style.display =
        reportTabUi.artifact && !currentVideoId ? "none" : "grid";
    }
    // P10: the Session ended (or the panel idled) — the course tab list is
    // re-evaluated. It returns only when the panel is empty again; loaded
    // content (报告/概览/逐字稿) keeps it hidden (空状态引导).
    updateCourseTabsVisibility();
  }
  renderSessionCourseCard();
}

async function refreshSessionUI() {
  const request = ++sessionRefreshRequest;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const recognition = window.YTD_SOURCE_PLATFORMS.recognizePage(tab?.url);
    const session = await chrome.runtime.sendMessage({ action: "getSessionState" });
    if (request !== sessionRefreshRequest || document.getElementById("panelControls")?.hidden === true) return;
    if (session?.active) {
      sessionUi.sessionId = session.sessionId;
      sessionUi.lastSessionId = session.sessionId;
      sessionUi.kind = session.kind;
      sessionUi.timestampKind = session.timestampKind;
      showSessionMode({
        active: true,
        kind: session.kind,
        state: session.state,
        capturePath: session.capturePath,
        timestampKind: session.timestampKind,
        startedAtMs: session.startedAtMs,
        overview: session.overview ?? null,
      });
    } else {
      if (sessionUi.active) showSessionMode({ active: false, kind: recognition.kind, state: null });
      const hadHistory = Boolean(sourceHistory);
      if (typeof tab?.id === "number" && recognition.kind && recognition.kind !== "none") {
        const key = JSON.stringify([tab.id, tab.url]);
        if (key === historyPageKey) return;
        retireSourceHistory();
        if (hadHistory) showState("welcome");
        const result = await chrome.runtime.sendMessage({ action: "getSourceHistory", tabId: tab.id, url: tab.url }).catch(() => null);
        if (request !== sessionRefreshRequest || sessionUi.active || document.getElementById("panelControls")?.hidden === true) return;
        if (!result?.ok) {
          showError("无法读取学习记录", result?.message || "请确认学习服务可连接后重试。");
          errorAction = refreshSessionUI;
          return;
        }
        historyPageKey = key;
        if (result?.history) {
          showSourceHistory(result.history);
          return;
        }
        if (errorAction === refreshSessionUI) {
          errorAction = null;
          showState("welcome");
        }
      } else {
        retireSourceHistory();
        if (hadHistory) showState("welcome");
      }
      showSessionMode({ active: false, kind: recognition.kind, state: null });
    }
  } catch (_error) {
    // Panel opened on a non-extension page (e.g. chrome://): no session UI.
    showSessionMode({ active: false, kind: "none", state: null });
  }
}

let sourceHistory = null;
let historyPageKey = null;
let sessionRefreshRequest = 0;

function retireSourceHistory() {
  historyPageKey = null;
  if (!sourceHistory) return;
  sourceHistory = null;
  sessionUi.lastSessionId = null;
  sessionUi.title = null;
  sessionUi.reportShown = false;
  reportTabSetActiveSession(null);
  const resume = document.getElementById("resumeHistoryBtn");
  if (resume) resume.hidden = true;
  const select = document.getElementById("historySessionSelect");
  if (select) select.hidden = true;
  const notesFilter = document.getElementById("notesFilterThis");
  if (notesFilter) notesFilter.textContent = "本会话";
  const transcript = document.getElementById("sessionTranscript");
  if (transcript) transcript.textContent = "";
  sessionUi.recordRows.clear();
  sessionUi.recordRowsSessionId = null;
}

function showSourceHistory(history) {
  sourceHistory = history;
  sessionUi.lastSessionId = history.state.sessionId;
  sessionUi.reportShown = true;
  observeSessionTitle(history.state);
  observeTranscriptState(history.state);
  reportTabSetActiveSession(history.state.sessionId);
  reportTabUi.artifact = history.artifact;
  showState("results");
  renderReportTab();
  renderSessionTranscript(history.state);
  renderSessionCourseCard();
  renderEndButton();
  updateSessionViewVisibility();
  updateCourseTabsVisibility();
  const bar = document.getElementById("sessionBar");
  if (bar) bar.style.display = "flex";
  const status = document.getElementById("sessionStatus");
  if (status) status.textContent = "已从学习库恢复记录";
  const resume = document.getElementById("resumeHistoryBtn");
  if (resume) resume.hidden = false;
  const notesFilter = document.getElementById("notesFilterThis");
  if (notesFilter) notesFilter.textContent = "本课程";
  const select = document.getElementById("historySessionSelect");
  if (select) {
    select.textContent = "";
    select.hidden = history.sessions.length < 2;
    for (const session of history.sessions) {
      const option = document.createElement("option");
      option.value = session.id;
      option.textContent = new Date(session.startedAt).toLocaleString("zh-CN", { hour12: false });
      select.appendChild(option);
    }
    select.value = history.state.sessionId;
  }
  if (resultTabIsActive("notes")) void loadNotes(history.state.sessionId);
}

async function selectHistorySession(event) {
  const history = sourceHistory;
  if (!history) return;
  const select = event.currentTarget;
  const sessionId = select.value;
  select.disabled = true;
  const result = await chrome.runtime.sendMessage({ action: "getSourceHistory", tabId: history.tabId, url: history.url, sessionId }).catch(() => null);
  select.disabled = false;
  if (sourceHistory !== history) return;
  if (result?.history) {
    showSourceHistory(result.history);
  } else {
    select.value = history.state.sessionId;
    document.getElementById("sessionStatus").textContent = result?.message || "无法读取该次学习记录，请重试。";
  }
}

async function resumeHistoryPlayback() {
  const history = sourceHistory;
  if (!history) return;
  const result = await chrome.runtime.sendMessage({ action: "seekLearningTarget", tabId: history.tabId,
    url: history.url, positionMs: history.source.progress?.positionMs ?? 0 }).catch(() => null);
  if (sourceHistory !== history) return;
  const status = document.getElementById("sessionStatus");
  if (status) status.textContent = result?.success
    ? result.pending ? "播放后会跳到上次位置。" : "已定位到上次学习位置。"
    : result?.error || "暂时无法恢复播放位置。";
}

async function endLearning() {
  const endBtn = document.getElementById("endLearningBtn");
  if (!sessionUi.active) {
    // The 开始总结 button doubles as the retry affordance after a failed
    // summary pass: clicking it regenerates the last ended Session's report.
    if (sessionUi.reportError && sessionUi.lastSessionId) {
      sessionUi.reportGenerating = true;
      renderEndButton();
      try {
        const result = await chrome.runtime.sendMessage({
          action: "regenerateReport",
          sessionId: sessionUi.lastSessionId,
        });
        if (result?.report) {
          adoptSessionReport(result.report, sessionUi.lastSessionId);
        } else {
          sessionUi.reportGenerating = false;
          renderEndButton();
        }
      } catch (error) {
        sessionUi.reportGenerating = false;
        sessionUi.reportError = error?.message || String(error);
        renderEndButton();
      }
    }
    return;
  }
  sessionUi.reportGenerating = true;
  endBtn.disabled = true;
  renderEndButton();
  try {
    const result = await chrome.runtime.sendMessage({ action: "endLearning" });
    if (result?.state) {
      // The end response's status settles the Session locally; the follow-up
      // broadcast/poll only brings the report from here on.
      if (result.state.status === "ended") sessionUi.active = false;
      renderSessionTranscript(result.state);
      observeSessionTitle(result.state);
      renderLiveTopics(result.overview ?? null);
      const status = document.getElementById("sessionStatus");
      if (status) {
        status.textContent = sessionUi.reportGenerating
          ? "会话已结束 · 正在生成学习纪要…"
          : "会话已结束";
      }
      if (result.report) {
        // Keep the Session view open so the transcript stays readable and
        // the report's timestamps keep somewhere to jump into.
        adoptSessionReport(result.report, result.state.sessionId);
        return;
      }
      // No report in the end response: a follow-up broadcast carries it;
      // until then the button shows the disabled 开始总结 state.
      renderEndButton();
      return;
    }
    showSessionMode({ active: false, kind: sessionUi.kind, state: null });
    renderEndButton();
  } catch (error) {
    // The end action itself failed: the Session is still active, so restore
    // the button to 结束学习 instead of leaving a disabled 开始总结 behind.
    sessionUi.reportGenerating = false;
    console.error("[Learning Digest] endLearning failed:", error?.message || error);
    renderEndButton();
  }
}

/**
 * The 结束学习/开始总结 button is a small state machine over the Session
 * lifecycle: active → 结束学习 (enabled); ended with the report generating →
 * 开始总结 (disabled); ended with a failed pass → 开始总结 (enabled, acts as
 * retry); otherwise (report ready/skipped, or nothing to show) hidden.
 */
/**
 * The 清除记录 button. Visible only for an ENDED Session that is still on
 * screen: it deletes the persisted snapshot and report artifact (via the
 * worker) and wipes the panel rows. Hidden while a Session runs — ending is
 * the 结束学习 button's job — and while its report is still generating.
 */
function renderClearButton() {
  const clearBtn = document.getElementById("clearSessionBtn");
  if (!clearBtn) return;
  const show =
    !sessionUi.active && !sourceHistory &&
    !sessionUi.reportGenerating &&
    Boolean(sessionUi.lastSessionId || reportTabUi.sessionId);
  clearBtn.style.display = show ? "" : "none";
}

/**
 * Confirms, then asks the worker to delete the ended Session's snapshot and
 * report artifact, and locally retires its rows, ids and adopted report so
 * the panel converges on empty without waiting for the next poll.
 */
async function clearSessionRecord() {
  if (sessionUi.active) return;
  const sessionId = sessionUi.lastSessionId || reportTabUi.sessionId;
  if (!sessionId) return;
  const ok =
    typeof window.confirm === "function"
      ? window.confirm(
          "清除当前课程的转录记录和学习纪要？此操作不可恢复。",
        )
      : true;
  if (!ok) return;
  try {
    const result = await chrome.runtime.sendMessage({
      action: "clearSessionRecord",
      sessionId,
    });
    if (!result?.success) return;
  } catch (_error) {
    return;
  }
  for (const row of sessionUi.recordRows.values()) row.remove();
  sessionUi.recordRows.clear();
  sessionUi.recordRowsSessionId = null;
  sessionUi.renderedRecords = 0;
  sessionUi.sessionId = null;
  sessionUi.lastSessionId = null;
  sessionUi.title = null;
  renderSessionCourseCard();
  sessionUi.reportShown = false;
  sessionUi.reportGenerating = false;
  sessionUi.reportError = null;
  const transcript = document.getElementById("sessionTranscript");
  if (transcript) transcript.textContent = "";
  // Retire the adopted report (resets the 纪要/概览 tabs too).
  reportTabSetActiveSession(null);
  renderEndButton();
  updateSessionViewVisibility();
  // The panel is empty again — the course tab list returns as the
  // empty-state guidance.
  updateCourseTabsVisibility();
  void refreshSessionUI();
}

/**
 * The 从头开始 button (0.1.63): visible only while a replay/course Session
 * runs — live streams have no timeline to rewind. It rewinds the lesson to
 * 0:00 so autoplay-started courses transcribe from the true beginning.
 */
function renderRestartFromStartButton() {
  const btn = document.getElementById("restartFromStartBtn");
  if (!btn) return;
  const show = sessionUi.active && sessionUi.kind !== "live";
  btn.style.display = show ? "" : "none";
  if (!show) btn.disabled = false;
}

function renderEndButton() {
  const endBtn = document.getElementById("endLearningBtn");
  // The hint/clear buttons and the end button share the same state machine
  // (active / reportGenerating / lastSessionId), so every end-button render
  // refreshes them too — no call site can leave them out of step.
  renderStartHint();
  renderClearButton();
  renderRestartFromStartButton();
  if (!endBtn) return;
  if (sessionUi.active) {
    endBtn.style.display = "";
    endBtn.disabled = false;
    endBtn.textContent = "结束学习";
    return;
  }
  if (sessionUi.reportGenerating) {
    endBtn.style.display = "";
    endBtn.disabled = true;
    endBtn.textContent = "开始总结";
    return;
  }
  if (sessionUi.reportError) {
    endBtn.style.display = "";
    endBtn.disabled = false;
    endBtn.textContent = "开始总结";
    return;
  }
  endBtn.style.display = "none";
  endBtn.disabled = false;
  endBtn.textContent = "结束学习";
}

/**
 * The Session view (the live transcript) belongs to the 逐字稿 tab alone:
 * it shows there whenever a Session view has content to show, and every
 * other tab renders only its own panel. Kept in sync from switchTab and
 * showSessionMode so the 5s poll can never fight the active tab.
 */
function updateSessionViewVisibility() {
  const view = document.getElementById("sessionView");
  if (!view) return;
  const hasSessionContent =
    sessionUi.active ||
    sessionUi.reportShown ||
    Boolean(sessionUi.sessionId || sessionUi.lastSessionId) ||
    view.childElementCount > 0;
  view.style.display = transcriptTabIsActive() && hasSessionContent ? "" : "none";
}

async function restartFromBeginning() {
  const btn = document.getElementById("restartFromStartBtn");
  if (!btn || !sessionUi.active || btn.disabled) return;
  btn.disabled = true;
  const settle = (text) => {
    btn.textContent = text;
    setTimeout(() => {
      btn.textContent = "从头开始";
      btn.disabled = false;
    }, 2500);
  };
  try {
    const result = await chrome.runtime.sendMessage({
      action: "restartFromBeginning",
    });
    settle(result?.success ? "已回到 0:00" : result?.error || "控制失败，请刷新课程页");
  } catch (_error) {
    settle("控制失败，请刷新课程页");
  }
}

function setupSessionUI() {
  document.getElementById("resumeHistoryBtn")?.addEventListener("click", resumeHistoryPlayback);
  document.getElementById("historySessionSelect")?.addEventListener("change", selectHistorySession);
  document.getElementById("endLearningBtn")?.addEventListener("click", endLearning);
  document
    .getElementById("restartFromStartBtn")
    ?.addEventListener("click", restartFromBeginning);
  document
    .getElementById("clearSessionBtn")
    ?.addEventListener("click", clearSessionRecord);
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    const checkedTab = captionsRecheck?.tab;
    if (captionsRecheck && (!checkedTab || (
      checkedTab.windowId === windowId && checkedTab.id !== tabId
    ))) {
      resetCaptionsRecheck();
    }
    if (!sessionUi.active) {
      void refreshSessionUI();
      void refreshCollectEntry();
    }
    void refreshMountPages();
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const checkedTab = captionsRecheck?.tab;
    if (captionsRecheck && changeInfo.url && (
      checkedTab ? checkedTab.id === tabId && checkedTab.url !== changeInfo.url : tab?.active
    )) {
      resetCaptionsRecheck();
    }
    if (changeInfo.status === "complete" && !sessionUi.active) {
      void refreshSessionUI();
      if (tab?.active) void refreshCollectEntry();
    }
    if (changeInfo.status === "complete") void refreshMountPages();
  });
  // The panel can miss sessionUpdate broadcasts (it may still be loading
  // when the Session starts after an icon click), which used to leave a
  // freshly started Session looking idle. Poll cheaply to converge on the
  // true state; rendering is idempotent.
  setInterval(() => {
    void refreshSessionUI();
    void refreshMountPages();
  }, 5000);
  // The 挂载页面 switcher dispatches on choice; the list itself stays fresh
  // through the 5s poll, the tabs events and every sessionUpdate broadcast (a
  // focus-triggered re-render would close the just-opened popup mid-choice).
  const mountSelect = document.getElementById("mountPageSelect");
  if (mountSelect) {
    mountSelect.addEventListener("change", () => {
      const tabId = Number(mountSelect.value);
      if (Number.isInteger(tabId)) void switchMountPage(tabId);
    });
  }
  void refreshMountPages();
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === "sessionUpdate") {
      void refreshMountPages();
      return handleSessionUpdateMessage(message, sendResponse);
    }
    if (message.action === "sessionPlaybackPosition") {
      if (message.sessionId !== sessionUi.sessionId) return false;
      syncCaptionPlaybackPosition(message.position);
      sendResponse({ success: true });
      return false;
    }
    return false;
  });
  void refreshSessionUI();
}

/**
 * The sessionUpdate envelope's branches, extracted from the message
 * listener so the repository's tests can drive them directly (the listener
 * itself only registers on DOMContentLoaded). Every branch answers with
 * {success: true} and returns false (no async response held open).
 *
 * @param {object} message - a sessionUpdate broadcast from the worker
 * @param {(response: object) => void} sendResponse
 * @returns {boolean}
 */
function handleSessionUpdateMessage(message, sendResponse) {
  if (message.startError) {
    // Auto-start from the toolbar icon failed (e.g. missing API key);
    // surface the reason in the panel that click just opened.
    window.alert(message.startError);
    sendResponse({ success: true });
    return false;
  }
  if (message.captureNotice) {
    // One surface for every mid-Session trouble notice: a dead capture
    // stream (course tab closed or navigated away), or the archive
    // pipeline's terminal verdicts (the D15 origin conflict's server
    // message rides this field verbatim). Alerts plus the status line —
    // the same surface the startError precedent uses — and any auto-end
    // arrives in the follow-up sessionUpdate broadcast with the ended
    // state and its digest.
    const notice = message.captureNotice;
    window.alert(notice);
    const status = document.getElementById("sessionStatus");
    if (status) status.textContent = notice;
    sendResponse({ success: true });
    return false;
  }
  if (message.state) {
    if (sourceHistory && message.state.status === "ended") return false;
    if (message.state.status !== "ended") retireSourceHistory();
    if (sessionUi.sessionId && message.sessionId !== sessionUi.sessionId) return false;
    sessionUi.sessionId = message.sessionId;
    sessionUi.lastSessionId = message.sessionId;
    if (message.capturePath) sessionUi.capturePath = message.capturePath;
    if (message.timestampKind) {
      // The probe anchored the Session to the video timeline (#48); the
      // status line flips immediately instead of waiting for the poll.
      sessionUi.timestampKind = message.timestampKind;
      renderSessionStatus();
    }
    observeSessionTitle(message.state);
    observeTranscriptState(message.state);
    renderSessionStatus();
    renderSessionTranscript(message.state);
    renderLiveTopics(message.overview ?? null);
    if (message.report) adoptSessionReport(message.report, message.sessionId);
    if (message.state.status === "ended") {
      sessionUi.active = false;
      const status = document.getElementById("sessionStatus");
      if (status) status.textContent = "会话已结束";
    }
    sendResponse({ success: true });
    return false;
  }
  return false;
}
