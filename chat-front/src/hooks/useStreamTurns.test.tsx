import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SseHandlers, ToolEvent } from "../services/aiApi";
import { mergeToolEvent, useStreamTurns, type StreamStarter } from "./useStreamTurns";

/** A starter whose stream the test drives by hand. */
function manualStream() {
  let handlers!: SseHandlers;
  let signal!: AbortSignal;
  const starter: StreamStarter = (h, s) => {
    handlers = h;
    signal = s;
    s.addEventListener("abort", () => h.onAbort?.());
    return Promise.resolve();
  };
  return { starter, get handlers() { return handlers; }, get signal() { return signal; } };
}

describe("useStreamTurns", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("collects tokens in batches and finishes with the done event", () => {
    const stream = manualStream();
    const { result } = renderHook(() => useStreamTurns<string>(3));
    act(() => void result.current.start("q1", stream.starter));
    expect(result.current.busy).toBe(true);
    expect(result.current.turns[0]).toMatchObject({ meta: "q1", run: { phase: "streaming", text: "" } });

    act(() => {
      stream.handlers.onToken?.({ t: "Hel" });
      stream.handlers.onToken?.({ t: "lo" });
    });
    expect(result.current.turns[0]!.run.text).toBe(""); // not yet flushed
    act(() => void vi.advanceTimersByTime(50));
    expect(result.current.turns[0]!.run.text).toBe("Hello");

    act(() => {
      stream.handlers.onToken?.({ t: " there" });
      stream.handlers.onDone?.({ ms: 12 });
    });
    expect(result.current.turns[0]!.run).toMatchObject({ phase: "done", text: "Hello there", done: { ms: 12 } });
    expect(result.current.busy).toBe(false);
  });

  it("keeps the text received before an error and records the error", () => {
    const stream = manualStream();
    const { result } = renderHook(() => useStreamTurns<null>(1));
    act(() => void result.current.start(null, stream.starter));
    act(() => {
      stream.handlers.onToken?.({ t: "partial" });
      stream.handlers.onError?.({ code: "ai_unavailable", message: "" });
    });
    expect(result.current.turns[0]!.run).toMatchObject({ phase: "error", text: "partial", error: { code: "ai_unavailable" } });
  });

  it("stop aborts the request and marks the turn stopped", () => {
    const stream = manualStream();
    const { result } = renderHook(() => useStreamTurns<null>(1));
    act(() => void result.current.start(null, stream.starter));
    act(() => result.current.stop());
    expect(stream.signal.aborted).toBe(true);
    expect(result.current.turns[0]!.run.phase).toBe("stopped");
  });

  it("keeps only the newest turns and aborts a running one when another starts", () => {
    const first = manualStream();
    const second = manualStream();
    const third = manualStream();
    const { result } = renderHook(() => useStreamTurns<string>(2));
    act(() => void result.current.start("one", first.starter));
    act(() => void result.current.start("two", second.starter));
    expect(first.signal.aborted).toBe(true);
    act(() => second.handlers.onDone?.({}));
    act(() => void result.current.start("three", third.starter));
    expect(result.current.turns.map((t) => t.meta)).toEqual(["two", "three"]);
    // A late event from the replaced stream cannot touch the turns that remain
    act(() => first.handlers.onToken?.({ t: "stale" }));
    act(() => void vi.advanceTimersByTime(50));
    expect(result.current.turns.map((t) => t.run.text)).toEqual(["", ""]);
  });

  it("aborts the request when the component goes away", () => {
    const stream = manualStream();
    const { result, unmount } = renderHook(() => useStreamTurns<null>(1));
    act(() => void result.current.start(null, stream.starter));
    unmount();
    expect(stream.signal.aborted).toBe(true);
  });

  it("clear drops every turn", () => {
    const stream = manualStream();
    const { result } = renderHook(() => useStreamTurns<null>(2));
    act(() => void result.current.start(null, stream.starter));
    act(() => result.current.clear());
    expect(result.current.turns).toEqual([]);
    expect(stream.signal.aborted).toBe(true);
  });
});

describe("mergeToolEvent", () => {
  const running: ToolEvent = { name: "search_messages", arguments: { query: "x" }, status: "running" };
  const done: ToolEvent = { name: "search_messages", arguments: { query: "x" }, status: "done", summary: "3 results" };

  it("replaces a tool's running line with its result", () => {
    expect(mergeToolEvent([running], done)).toEqual([done]);
  });

  it("adds a line when there is no running call to complete", () => {
    expect(mergeToolEvent([], done)).toEqual([done]);
    expect(mergeToolEvent([done], running)).toEqual([done, running]);
    const other: ToolEvent = { name: "list_rooms", arguments: {}, status: "running" };
    expect(mergeToolEvent([other], done)).toEqual([other, done]);
  });
});
