import { createRoot } from "react-dom/client";
import App from "../App";
import LinkApp from "../LinkApp";
import { createLearningRuntime, createLinkRuntime } from "../runtime";
import SourcePreview from "./SourcePreview";
import { createDemoFetch, demoAccount, demoCode, demoCredential } from "./mock-api";
import "../styles.css";
import "./demo.css";

const params = new URLSearchParams(location.search);
const storage = window.sessionStorage;
const options = { storage, fetchImpl: createDemoFetch() };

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
