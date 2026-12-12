import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/api", () => ({ default: { get: vi.fn(), post: vi.fn() } }));

import OnDeviceSummaryDialog from "./OnDeviceSummaryDialog";
import api from "../services/api";
import { renderHook } from "@testing-library/react";
import { useOnDeviceSummarizer } from "../hooks/useOnDeviceSummarizer";

const LINES = [
  { who: "Me", text: "Are we still on for Friday?" },
  { who: "Bob", text: "Yes, 3pm works." },
];

type Summarize = (text: string, options?: { signal?: AbortSignal }) => Promise<string>;

function installSummarizer(summarize: Summarize, availability = "available") {
  let monitor: EventTarget | null = null;
  const destroy = vi.fn();
  const api = {
    availability: vi.fn(async () => availability),
    create: vi.fn(async (options: { monitor?: (m: EventTarget) => void }) => {
      monitor = new EventTarget();
      options.monitor?.(monitor);
      return { summarize, destroy };
    }),
  };
  vi.stubGlobal("Summarizer", api);
  return { api, destroy, progress: (loaded: number) => monitor?.dispatchEvent(Object.assign(new Event("downloadprogress"), { loaded })) };
}

describe("OnDeviceSummaryDialog", () => {
  const fetchSpy = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("writes the summary with the browser's model and says nothing leaves the device", async () => {
    const summarize = vi.fn<Summarize>(async () => "You agreed to meet on Friday at 3pm.");
    installSummarizer(summarize);
    render(<OnDeviceSummaryDialog lines={LINES} peerName="Bob" onClose={vi.fn()} />);

    expect(screen.getByRole("dialog", { name: "Summary of your conversation with Bob" })).toBeInTheDocument();
    expect(screen.getByText(/Your messages are not sent to this app's server\s+or to any other service/)).toBeInTheDocument();
    expect(await screen.findAllByText("You agreed to meet on Friday at 3pm.")).toHaveLength(2); // visible + announced
    expect(screen.getByText(/Based on the 2 most recent messages loaded here/)).toBeInTheDocument();
    expect(summarize).toHaveBeenCalledWith("Me: Are we still on for Friday?\nBob: Yes, 3pm works.", { signal: expect.any(AbortSignal) });

    // Nothing went to this app's server or anywhere else
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows the browser's own model download and that messages are not part of it", async () => {
    let finish!: (value: string) => void;
    const summarizer = installSummarizer(() => new Promise<string>((resolve) => (finish = resolve)), "downloadable");
    render(<OnDeviceSummaryDialog lines={LINES} peerName="Bob" onClose={vi.fn()} />);
    await waitFor(() => expect(summarizer.api.create).toHaveBeenCalled());
    await act(async () => {
      summarizer.progress(0.4);
    });
    expect(screen.getByText(/downloading its own model first \(40%\)\. Your messages are not part of that download\./)).toBeInTheDocument();
    await act(async () => finish("Done."));
    expect(await screen.findAllByText("Done.")).toHaveLength(2);
  });

  it("Stop aborts and offers to try again", async () => {
    let seen: AbortSignal | undefined;
    const summarize = vi.fn<Summarize>(
      (_text, options) =>
        new Promise<string>((_resolve, reject) => {
          seen = options?.signal;
          options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("stopped"), { name: "AbortError" })));
        })
    );
    const { destroy } = installSummarizer(summarize);
    render(<OnDeviceSummaryDialog lines={LINES} peerName="Bob" onClose={vi.fn()} />);
    await waitFor(() => expect(summarize).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(seen?.aborted).toBe(true);
    expect(screen.getByText("Stopped. No summary was written.")).toBeInTheDocument();
    await waitFor(() => expect(destroy).toHaveBeenCalled());

    summarize.mockResolvedValueOnce("Second attempt.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByText("Second attempt.")).toHaveLength(2);
  });

  it("explains a failure in plain language", async () => {
    installSummarizer(async () => {
      throw Object.assign(new Error("too long"), { name: "QuotaExceededError" });
    });
    render(<OnDeviceSummaryDialog lines={LINES} peerName="Bob" onClose={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/too long for the browser's built-in model/);
  });

  it("aborts when closed", async () => {
    let seen: AbortSignal | undefined;
    installSummarizer((_text, options) => {
      seen = options?.signal;
      return new Promise<string>(() => {});
    });
    const { unmount } = render(<OnDeviceSummaryDialog lines={LINES} peerName="Bob" onClose={vi.fn()} />);
    await waitFor(() => expect(seen).toBeDefined());
    unmount();
    expect(seen?.aborted).toBe(true);
  });
});

describe("useOnDeviceSummarizer", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is false where the browser has no built-in summarizer", async () => {
    const { result } = renderHook(() => useOnDeviceSummarizer());
    await act(async () => {});
    expect(result.current).toBe(false);
  });

  it("is true when the model is ready or can be downloaded", async () => {
    installSummarizer(async () => "", "downloadable");
    const { result } = renderHook(() => useOnDeviceSummarizer());
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("is false when the browser reports the model unavailable", async () => {
    installSummarizer(async () => "", "unavailable");
    const { result } = renderHook(() => useOnDeviceSummarizer());
    await act(async () => {});
    expect(result.current).toBe(false);
  });
});
