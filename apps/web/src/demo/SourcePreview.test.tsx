import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import SourcePreview from "./SourcePreview";

it("resumes from a saved position and keeps the mock player and plugin in sync", () => {
  history.replaceState(null, "", "/demo-source.html?sample=demo-research&t=785");
  vi.useFakeTimers();
  try {
    render(<SourcePreview />);
    const player = screen.getByRole("slider", { name: "播放进度" });
    const plugin = screen.getByRole("progressbar", { name: "插件学习进度" });
    expect(player).toHaveValue("785");
    expect(plugin).toHaveAttribute("value", "785");

    fireEvent.click(screen.getByRole("button", { name: "继续播放" }));
    act(() => vi.advanceTimersByTime(2000));
    expect(player).toHaveValue("787");
    expect(plugin).toHaveAttribute("value", "787");

    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    fireEvent.click(screen.getByRole("button", { name: "定位到 3:30" }));
    act(() => vi.advanceTimersByTime(2000));
    expect(player).toHaveValue("210");
    expect(plugin).toHaveAttribute("value", "210");
  } finally {
    history.replaceState(null, "", "/");
    vi.useRealTimers();
  }
});
