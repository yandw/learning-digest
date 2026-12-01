import { useEffect, useRef, useState } from "react";
import { formatPosition, platformLabel } from "../../public/js/library.js";
import { samples, type Sample } from "./fixtures";

const time = (seconds: number) => formatPosition(seconds * 1000) ?? "0:00";
const tabs = ["逐字稿", "概览", "纪要", "笔记"] as const;

function CourseSlide({ sample, position, segment }: { sample: Sample; position: number; segment?: Sample["segments"][number] }) {
  const platform = sample.platform ? platformLabel(sample.platform) : "阅读资料";

  return (
    <div className={`demo-slide demo-slide--${sample.id}`}>
      <p className="demo-slide-source">{platform} / {sample.kind === "audio" ? "播客片段" : "示例资料"}</p>
      <div className="demo-slide-copy">
        <h2>{segment?.[2] ?? sample.title}</h2>
        <p>{segment?.[3] ?? sample.intro}</p>
      </div>
      <div className="demo-slide-footer">
        <span>{sample.kind === "audio" ? "学习实验室" : sample.title}</span>
        {sample.duration > 0 && <span>{time(position)}</span>}
      </div>
    </div>
  );
}

function LearningPreview({ sample, start }: { sample: Sample; start: number }) {
  const [position, setPosition] = useState(start);
  const [playing, setPlaying] = useState(false);
  const [tab, setTab] = useState<(typeof tabs)[number]>("逐字稿");
  const current = sample.segments.filter(([segmentStart]) => segmentStart <= position).at(-1);
  const ended = position >= sample.duration;
  const transcript = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const panel = transcript.current;
    const active = panel?.querySelector<HTMLElement>('article[aria-current="true"]');
    if (tab === "逐字稿" && panel && active) panel.scrollTop = active.offsetTop - 12;
  }, [current, tab]);

  useEffect(() => {
    if (!playing || ended) return;
    const timer = window.setInterval(() => setPosition(seconds => Math.min(seconds + 1, sample.duration)), 1000);
    return () => window.clearInterval(timer);
  }, [ended, playing, sample.duration]);

  function goTo(seconds: number) {
    setPosition(seconds);
    if (ended || seconds >= sample.duration) setPlaying(false);
  }

  function togglePlayback() {
    if (ended) setPosition(0);
    setPlaying(ended || !playing);
  }

  return (
    <main className="demo-source">
      <a href={`/?resource=${sample.id}`}>返回学习资料</a>
      <h1>{sample.title}</h1>
      <div className="demo-study">
        <div className="demo-player">
          <CourseSlide sample={sample} position={position} segment={current} />
          {sample.duration > 0 && (
            <div className="demo-player-controls">
              <button type="button" onClick={togglePlayback}>{ended ? "重新播放" : playing ? "暂停" : "继续播放"}</button>
              <input type="range" aria-label="播放进度" aria-valuetext={time(position)}
                min={0} max={sample.duration} value={position} onChange={event => goTo(Number(event.target.value))} />
              <output aria-live="off">{time(position)} / {time(sample.duration)}</output>
            </div>
          )}
          <p>{sample.intro}</p>
        </div>
        <aside className="demo-sidepanel" aria-label="Learning Digest 插件模拟">
          <header>
            <strong>Learning Digest</strong><span>插件模拟</span>
          </header>
          <div className="demo-panel-status">
            <span>{sample.duration === 0 ? "已收藏" : ended ? "播放已结束" : playing ? "学习中" : "已暂停"}</span>
            <h2>{sample.title}</h2>
            {sample.duration > 0 && <>
              <progress aria-label="插件学习进度" value={position} max={sample.duration} />
              <p>学习位置 <output aria-live="off">{time(position)} / {time(sample.duration)}</output></p>
            </>}
          </div>
          <div className="demo-panel-tabs" role="group" aria-label="插件内容">
            {tabs.map(item => <button key={item} type="button" aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}
          </div>
          <div className="demo-panel-content" ref={transcript}>
            {tab === "逐字稿" && (sample.segments.length ? <>
              <h3>完整逐字稿</h3>
              {sample.segments.map(segment => <article key={segment[0]} aria-current={segment === current ? "true" : undefined}>
                <button type="button" onClick={() => goTo(segment[0])} aria-label={`定位到 ${time(segment[0])}`}>{time(segment[0])}</button>
                <p>{segment[3]}</p>
              </article>)}
            </> : <p>还没有逐字稿。</p>)}
            {tab === "概览" && <>
              <h3>课程话题</h3>
              {sample.segments.length ? <ul>{sample.segments.map(([start, , title]) =>
                <li key={start}><button type="button" onClick={() => goTo(start)}>{time(start)} {title}</button></li>
              )}</ul> : <p>{sample.intro}</p>}
            </>}
            {tab === "纪要" && <>
              <h3>学习纪要</h3>
              {sample.summary ? <a href={`/?resource=${sample.id}`}>在学习库打开完整纪要</a> : <p>还没有学习纪要。</p>}
            </>}
            {tab === "笔记" && <>
              <h3>已保存的笔记</h3>
              {sample.notes.length ? sample.notes.map(([start, kind, text]) => <article key={text}>
                {start !== null && <button type="button" onClick={() => goTo(start)}>{time(start)}</button>}
                <small>{kind === "excerpt" ? "逐字稿摘记" : "手写笔记"}</small>
                <p>{text}</p>
              </article>) : <p>还没有笔记。</p>}
            </>}
          </div>
        </aside>
      </div>
    </main>
  );
}

export default function SourcePreview() {
  const params = new URLSearchParams(location.search);
  const sample = samples.find(item => item.id === params.get("sample"));
  if (!sample) return <main className="demo-source"><h1>找不到示例资料</h1><a href="/">返回学习库</a></main>;

  const offset = new URLSearchParams(location.hash.slice(1)).get("ld-position-ms");
  const seconds = offset !== null ? Math.floor(Number(offset) / 1000) : Number.parseInt(params.get("t") ?? "0", 10);
  const start = Math.max(0, Math.min(Number.isFinite(seconds) ? seconds : 0, sample.duration));
  return <LearningPreview sample={sample} start={start} />;
}
