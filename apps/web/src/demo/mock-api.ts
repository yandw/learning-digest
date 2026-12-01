import { samples } from "./fixtures";

export const demoAccount = { id: "demo-account", email: "learner@example.com", isAdmin: true };
export const demoCredential = { token: "local-demo-session", credentialGroupId: "demo-group" };
export const demoCode = "123456";

type Resource = { id: string; title: string; kind: string; createdAt: string };
type Source = {
  id: string; resourceId: string; url: string; kind: string; platformId: string | null;
  progress: { positionMs: number; revision: number } | null; durationMs?: number; displayHostname?: string;
  demoCoverUrl?: string; lastStudiedAtMs?: number; podcastTitle?: string; showNotes?: string; platformVideoId?: string;
};
type Record = { startMs: number; endMs: number; text: string; origin: "asr" | "captions" };

const covers = import.meta.glob<string>("./covers/*.png", { eager: true, query: "?url", import: "default" });

const sampleHostnames = new Map([
  ["bilibili", "bilibili.com"], ["xiaoyuzhou", "xiaoyuzhoufm.com"], ["youtube", "youtube.com"],
]);

const json = (body: unknown, status = 200) => Response.json(body, { status });
const error = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
const missing = () => error(404, "not_found", "接口不存在或资料已删除");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function createDemoFetch() {
  const rows = new Map(samples.map(sample => {
    const resource: Resource = { id: sample.id, title: sample.title, kind: sample.kind, createdAt: sample.date };
    const source: Source = {
      id: sample.id + "-source", resourceId: sample.id, kind: sample.kind, platformId: sample.platform,
      url: new URL("/demo-source.html?sample=" + sample.id, location.origin).href,
      demoCoverUrl: covers[`./covers/${sample.id}.png`],
      displayHostname: sampleHostnames.get(sample.platform ?? "") ?? "example.com",
      durationMs: sample.duration * 1000 || undefined,
      progress: sample.position === null ? null : { positionMs: sample.position * 1000, revision: 2 },
      lastStudiedAtMs: sample.position === null ? undefined : Date.parse(sample.date),
      ...(sample.platform === "xiaoyuzhou" && { podcastTitle: "学习实验室", showNotes: sample.intro }),
    };
    return [sample.id, { resource, sources: [source] }];
  }));
  const notes = samples.flatMap(sample => sample.notes.map(([seconds, kind, text], index) => ({
    id: sample.id + "-note-" + index, resourceId: sample.id,
    sourceId: seconds === null ? null : sample.id + "-source",
    positionMs: seconds === null ? null : seconds * 1000, kind, text, createdAt: sample.date,
  })));
  const sessions = samples.flatMap(sample => {
    if (!sample.segments.length) return [];
    // The interview was revisited once. Its two captures share the same source timeline.
    const groups = sample.id === "demo-research" ? [sample.segments.slice(0, 5), sample.segments.slice(5)] : [sample.segments];
    return groups.map((segments, index) => {
      const origin = sample.kind === "audio" || index > 0 ? "asr" : "captions";
      const records: Record[] = segments.map(([seconds, duration, , text]) =>
        ({ startMs: seconds * 1000, endMs: (seconds + duration) * 1000, text, origin }));
      const gaps = sample.id === "demo-research" && index === 0 ? [{ startMs: 28000, endMs: 92000 }] : [];
      return {
        id: sample.id + "-session-" + index, sourceId: sample.id + "-source", resourceId: sample.id,
        status: "finished", origin, startedAt: new Date(Date.parse(sample.date) - (groups.length - index - 1) * 86400000).toISOString(),
        transcript: { recordCount: records.length, gapCount: gaps.length, failedCount: 0 },
        records, gaps, segments, processing: sample.processing,
      };
    });
  });
  const capabilityRows = [
    { platformId: "bilibili", captions: true, asr: true, enabled: true },
    { platformId: "youtube", captions: true, asr: true, enabled: true },
    { platformId: "xiaoe", captions: false, asr: true, enabled: true },
    { platformId: "xiaohongshu", captions: false, asr: true, enabled: true },
    { platformId: "xiaoyuzhou", captions: false, asr: true, enabled: true },
  ];
  let serial = 0;
  function buildSummary(resourceId: string, content: string, generatedAt: string) {
    const citations = sessions.filter(session => session.resourceId === resourceId).flatMap(session =>
      session.records.map(record => ({
        quote: record.text, segmentRef: { sessionId: session.id, startMs: record.startMs, endMs: record.endMs },
      }))).slice(0, 3);
    const flowchart = resourceId === "demo-research" ? {
      title: "从访谈目标到具体经历",
      nodes: [
        { id: "goal", label: "明确要核实的问题" },
        { id: "intro", label: "说明用途和记录方式" },
        { id: "example", label: "请对方回忆最近一次经历" },
      ],
      edges: [
        { from: "goal", to: "intro", citation: citations[1] },
        { from: "intro", to: "example", citation: citations[2] },
      ],
    } : undefined;
    return {
      id: resourceId + "-summary", resourceId, generatedAt, content, citations, flowchart,
      generation: {
        provider: "stub", model: "demo",
        inputChars: sessions.filter(session => session.resourceId === resourceId)
          .flatMap(session => session.records).reduce((count, record) => count + record.text.length, 0),
      },
    };
  }
  const summaries = new Map(samples.flatMap(sample =>
    sample.summary ? [[sample.id, buildSummary(sample.id, sample.summary, new Date(Date.parse(sample.date) + 45 * 60000).toISOString())] as const] : []));
  const usage = {
    audioSeconds: sessions.filter(session => session.origin === "asr").flatMap(session => session.records)
      .reduce((seconds, record) => seconds + (record.endMs - record.startMs) / 1000, 0),
    summaryCount: summaries.size,
    summaryInputChars: [...summaries.values()].reduce((count, item) => count + item.generation.inputChars, 0),
    updatedAt: [...summaries.values()].map(summary => summary.generatedAt).sort().at(-1),
  };
  const organizingUntil = new Map<string, number>();
  let requestedEmail = "";

  return async function demoFetch(path: string, init?: RequestInit): Promise<Response> {
    const url = new URL(path, location.origin);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const headers = new Headers(init?.headers);
    const [, version, entity, id, action] = url.pathname.split("/").map(decodeURIComponent);
    if (url.origin !== location.origin || version !== "v1") return missing();

    if (entity === "auth" && method === "POST") {
      if (id === "request-code") {
        requestedEmail = body.email;
        return json({ ok: true });
      }
      if (id === "verify") {
        return requestedEmail === demoAccount.email && body.email === requestedEmail && body.code === demoCode
          ? json({ account: demoAccount, credential: demoCredential })
          : error(400, "invalid_code", "验证码错误或已过期，请使用页面上标注的演示账号。");
      }
    }
    if (headers.get("Authorization") !== "Bearer " + demoCredential.token) {
      return error(401, "unauthorized", "登录状态已失效");
    }

    if (entity === "auth" && method === "POST") {
      if (id === "logout") return json({ ok: true });
      if (id === "link-requests") return json({ linkCode: "demo-link-code", expiresInSeconds: 300 }, 201);
    }
    if (entity === "me" && method === "GET") return json({ account: demoAccount });
    if (entity === "usage" && method === "GET") return json(usage);
    if (entity === "notes" && method === "GET") {
      return json({ notes: notes.filter(note => rows.has(note.resourceId)) });
    }
    if (entity === "admin" && id === "site-capabilities") {
      if (method === "GET") return json({ capabilities: capabilityRows });
      const capability = capabilityRows.find(row => row.platformId === action);
      if (method === "PUT" && capability) {
        for (const key of ["captions", "asr", "enabled"] as const) {
          if (typeof body[key] === "boolean") capability[key] = body[key];
        }
        return json({ capability });
      }
    }
    if (entity === "resources" && !id) {
      if (method === "GET") return json({ resources: [...rows.values()].sort((a, b) =>
        b.resource.createdAt.localeCompare(a.resource.createdAt)) });
      if (method === "POST") {
        let target: URL;
        try {
          target = new URL(body.url);
          if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error();
        } catch {
          return error(400, "invalid_url", "请输入有效的 HTTP 或 HTTPS 网页链接");
        }
        const existing = [...rows.values()].find(row => row.sources.some(source =>
          source.url === target.href || (body.identity?.platformVideoId &&
            source.platformId === body.identity.platformId && source.platformVideoId === body.identity.platformVideoId)));
        if (existing) return json({ ...existing, source: existing.sources[0] });
        const resourceId = "demo-collected-" + ++serial;
        const platformId = typeof body.identity?.platformId === "string" ? body.identity.platformId : null;
        const kind = platformId === "xiaoyuzhou" ? "audio" : platformId ? "video" : "webpage";
        const resource: Resource = {
          id: resourceId, title: body.title || target.hostname, kind, createdAt: new Date().toISOString(),
        };
        const source: Source = {
          id: resourceId + "-source", resourceId, url: target.href, kind, platformId, progress: null,
          platformVideoId: body.identity?.platformVideoId,
        };
        rows.set(resourceId, { resource, sources: [source] });
        return json({ resource, source }, 201);
      }
    }
    if (entity === "resources" && id) {
      const row = rows.get(id);
      if (!row) return missing();
      if (!action && method === "GET") return json({
        ...row, notes: notes.filter(note => note.resourceId === id),
        sessions: sessions.filter(session => session.resourceId === id).map(({ records, gaps, segments, processing, ...rest }) => rest),
      });
      if (!action && method === "PATCH") {
        if (typeof body.title !== "string" || !body.title.trim()) return error(400, "invalid_title", "请输入资料标题");
        row.resource.title = body.title.trim();
        return json({ resource: row.resource });
      }
      if (!action && method === "DELETE") {
        rows.delete(id);
        summaries.delete(id);
        return json({ deleted: true });
      }
      if (action === "summaries" && method === "GET") {
        const summary = summaries.get(id);
        return json({ summaries: summary ? [{
          id: summary.id, resourceId: id, generatedAt: summary.generatedAt, citationCount: summary.citations.length,
          generation: summary.generation,
        }] : [] });
      }
      if (action === "summaries" && method === "POST") {
        const sample = samples.find(item => item.id === id);
        if (!sample?.segments.length) return error(409, "no_transcript_to_summarize", "这条资料还没有可用的逐字稿");
        await delay(850);
        if (!rows.has(id)) return missing();
        const content = sample.summary ?? "## 本节要点\n\n" +
          sample.segments.map(([, , title, text]) => "- **" + title + "**：" + text).join("\n");
        const summary = buildSummary(id, content, new Date().toISOString());
        summaries.set(id, summary);
        usage.summaryCount += 1;
        usage.summaryInputChars += summary.generation.inputChars;
        usage.updatedAt = summary.generatedAt;
        return json({ summary }, 201);
      }
    }
    if (entity === "summaries" && method === "GET") {
      const summary = [...summaries.values()].find(item => item.id === id);
      return summary ? json({ summary }) : missing();
    }
    if (entity === "sessions" && method === "GET") {
      const session = sessions.find(item => item.id === id && rows.has(item.resourceId));
      if (!session) return missing();
      if (action === "transcript") {
        const until = organizingUntil.get(id) ?? Date.now() + 4000;
        organizingUntil.set(id, until);
        return json({
          sessionId: session.id, sourceId: session.sourceId, resourceId: session.resourceId,
          sessionStatus: session.status, records: session.records, gaps: session.gaps, pending: [], failed: [],
          ...(session.processing && { organized: Date.now() < until ? { status: "processing" } : {
            status: "ready", paragraphs: session.records.map(({ text, startMs, endMs }) => ({ sentences: [{ text, startMs, endMs }] })),
          } }),
        });
      }
      if (action === "overview") return json({ overview: { topics: session.segments.map(([start, duration, title, text]) => ({
        title, startMs: start * 1000, endMs: (start + duration) * 1000, bullets: [text],
      })) } });
    }
    return missing();
  };
}
