import { createRoot } from "react-dom/client";
import App from "../App";
import LinkApp from "../LinkApp";
import { createLearningRuntime, createLinkRuntime } from "../runtime";
import { samples } from "./fixtures";
import { createDemoFetch, demoAccount, demoCode, demoCredential } from "./mock-api";
import "../styles.css";
import "./demo.css";

const params = new URLSearchParams(location.search);
const storage = window.sessionStorage;
const options = { storage, fetchImpl: createDemoFetch() };

function SourcePreview() {
  const sample = samples.find(item => item.id === params.get("sample"));
  if (!sample) return <main className="demo-source"><h1>找不到示例资料</h1><a href="/">返回学习库</a></main>;

  const offset = new URLSearchParams(location.hash.slice(1)).get("ld-position-ms");
  const position = offset !== null ? Math.floor(Number(offset) / 1000) : Number.parseInt(params.get("t") ?? "0", 10);
  const timestamp = (seconds: number) => Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");

  return (
    <main className="demo-source">
      <a href={"/?resource=" + sample.id}>返回学习资料</a>
      <h1>{sample.title}</h1>
      <p>{sample.intro}</p>
      {position > 0 && <p>定位到 {timestamp(position)}</p>}
      {sample.segments.map(([start, duration, title, text]) => {
        const current = position >= start && position < start + duration;
        return (
          <section key={start} aria-current={current ? "true" : undefined}
            ref={current && position > 0 ? element => { element?.scrollIntoView({ block: "center" }); } : undefined}>
            <h2>{timestamp(start)} {title}</h2>
            <p>{text}</p>
          </section>
        );
      })}
    </main>
  );
}

function demoPage() {
  if (location.pathname === "/demo-source.html") return <SourcePreview />;
  if (location.pathname === "/link.html") return <LinkApp runtime={createLinkRuntime(options)} />;

  const runtime = createLearningRuntime(options);
  if (params.has("login")) {
    runtime.credentials.clear();
    history.replaceState(null, "", "/");
  } else if (!storage.getItem("ld-demo-visited")) {
    runtime.credentials.set({ ...demoCredential, email: demoAccount.email, accountId: demoAccount.id });
  }
  storage.setItem("ld-demo-visited", "1");
  return <App runtime={runtime} />;
}

createRoot(document.getElementById("root")!).render(
  <>
    <div className="demo-notice">
      <strong>模拟数据</strong> · 页面内改动在刷新后重置。演示登录 {demoAccount.email} / {demoCode}
      <span><a href="/link.html">体验插件关联</a> · <a href="/">学习库</a></span>
    </div>
    {demoPage()}
  </>,
);
