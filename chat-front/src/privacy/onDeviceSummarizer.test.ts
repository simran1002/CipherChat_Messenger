import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ON_DEVICE_MAX_CHARS,
  buildTranscript,
  isOnDeviceSummarizerSupported,
  onDeviceErrorMessage,
  onDeviceSummarizerAvailability,
  summarizeOnDevice,
} from "./onDeviceSummarizer";

type Session = {
  summarize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  inputQuota?: number;
  measureInputUsage?: (input: string) => Promise<number>;
};

/** Installs a stand-in for the browser's built-in API and returns its spies. */
function installSummarizer(overrides: { availability?: () => Promise<string>; session?: Partial<Session> } = {}) {
  const session: Session = {
    summarize: vi.fn(async () => "  They agreed to meet on Friday.  "),
    destroy: vi.fn(),
    ...overrides.session,
  };
  let monitor: EventTarget | null = null;
  const api = {
    availability: vi.fn(overrides.availability ?? (async () => "available")),
    create: vi.fn(async (options: { monitor?: (m: EventTarget) => void }) => {
      monitor = new EventTarget();
      options.monitor?.(monitor);
      return session;
    }),
  };
  vi.stubGlobal("Summarizer", api);
  return { api, session, progress: (loaded: number) => monitor?.dispatchEvent(Object.assign(new Event("downloadprogress"), { loaded })) };
}

const LINES = [
  { who: "Me", text: "Are we still on for Friday?" },
  { who: "Bob", text: "Yes, 3pm works." },
];

describe("on-device summarizer", () => {
  const fetchSpy = vi.fn();
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchSpy.mockClear();
  });

  describe("feature detection", () => {
    it("is unsupported where the browser has no built-in summarizer", async () => {
      expect(isOnDeviceSummarizerSupported()).toBe(false);
      expect(await onDeviceSummarizerAvailability()).toBe("unavailable");
      await expect(summarizeOnDevice(LINES)).rejects.toMatchObject({ name: "NotSupportedError" });
    });

    it("ignores something else that happens to be called Summarizer", () => {
      vi.stubGlobal("Summarizer", { create: "not a function" });
      expect(isOnDeviceSummarizerSupported()).toBe(false);
    });

    it.each(["available", "downloadable", "downloading"])("reports %s", async (state) => {
      installSummarizer({ availability: async () => state });
      expect(isOnDeviceSummarizerSupported()).toBe(true);
      expect(await onDeviceSummarizerAvailability()).toBe(state);
    });

    it("treats an unknown answer or a failure as unavailable", async () => {
      installSummarizer({ availability: async () => "no" });
      expect(await onDeviceSummarizerAvailability()).toBe("unavailable");
      installSummarizer({
        availability: async () => {
          throw new Error("blocked");
        },
      });
      expect(await onDeviceSummarizerAvailability()).toBe("unavailable");
    });
  });

  describe("buildTranscript", () => {
    it("writes one line per message, oldest first, skipping empty ones", () => {
      expect(buildTranscript([...LINES, { who: "Bob", text: "   " }])).toEqual({
        text: "Me: Are we still on for Friday?\nBob: Yes, 3pm works.",
        used: 2,
      });
    });

    it("keeps the most recent lines that fit", () => {
      const lines = Array.from({ length: 50 }, (_, i) => ({ who: "A", text: `message number ${i}` }));
      const { text, used } = buildTranscript(lines, 200);
      expect(text.length).toBeLessThanOrEqual(200);
      expect(text.endsWith("message number 49")).toBe(true);
      expect(text).not.toContain("message number 0\n");
      expect(used).toBeGreaterThan(1);
      expect(used).toBeLessThan(50);
    });

    it("cuts a single over-long line instead of returning nothing", () => {
      const { text, used } = buildTranscript([{ who: "A", text: "x".repeat(1000) }], 100);
      expect(text).toHaveLength(100);
      expect(used).toBe(1);
    });
  });

  describe("summarizeOnDevice", () => {
    it("summarises with the browser's model, makes no network request, and frees the session", async () => {
      vi.stubGlobal("fetch", fetchSpy);
      const { api, session } = installSummarizer();
      const result = await summarizeOnDevice(LINES);

      expect(result).toEqual({ summary: "They agreed to meet on Friday.", used: 2 });
      expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ type: "tldr", format: "plain-text", length: "medium" }));
      expect(session.summarize).toHaveBeenCalledWith("Me: Are we still on for Friday?\nBob: Yes, 3pm works.", { signal: undefined });
      expect(session.destroy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("reports the browser's model download as a fraction", async () => {
      const { session, progress } = installSummarizer();
      const seen: number[] = [];
      let finish!: (value: string) => void;
      session.summarize.mockImplementation(() => new Promise<string>((resolve) => (finish = resolve)));

      const pending = summarizeOnDevice(LINES, { onDownloadProgress: (f) => seen.push(f) });
      await vi.waitFor(() => expect(session.summarize).toHaveBeenCalled());
      progress(0.25);
      progress(3);
      finish("done");
      await pending;
      expect(seen).toEqual([0.25, 1]);
    });

    it("passes the abort signal through and still frees the session when stopped", async () => {
      const { api, session } = installSummarizer();
      const controller = new AbortController();
      session.summarize.mockImplementation(
        (_text: string, options: { signal?: AbortSignal }) =>
          new Promise<string>((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(Object.assign(new Error("stopped"), { name: "AbortError" })));
          })
      );
      const pending = summarizeOnDevice(LINES, { signal: controller.signal });
      await vi.waitFor(() => expect(session.summarize).toHaveBeenCalled());
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
      expect(session.destroy).toHaveBeenCalledTimes(1);
    });

    it("shrinks to the newest part of the conversation when the model says the text is too long", async () => {
      const lines = Array.from({ length: 400 }, (_, i) => ({ who: "A", text: `message number ${i} with some padding text` }));
      const { session } = installSummarizer({
        session: { inputQuota: 1000, measureInputUsage: async (input: string) => input.length / 4 },
      });
      const result = await summarizeOnDevice(lines);
      const sent = session.summarize.mock.calls[0]![0] as string;
      expect(sent.length / 4).toBeLessThanOrEqual(1000);
      expect(sent.length).toBeLessThan(ON_DEVICE_MAX_CHARS);
      expect(sent.endsWith("message number 399 with some padding text")).toBe(true);
      expect(result.used).toBeLessThan(400);
    });

    it("refuses an empty conversation without creating a session", async () => {
      const { api } = installSummarizer();
      await expect(summarizeOnDevice([{ who: "Me", text: " " }])).rejects.toMatchObject({ name: "EmptyTranscriptError" });
      expect(api.create).not.toHaveBeenCalled();
    });
  });

  it("explains failures in plain language", () => {
    expect(onDeviceErrorMessage({ name: "QuotaExceededError" })).toMatch(/too long/);
    expect(onDeviceErrorMessage({ name: "NotSupportedError" })).toMatch(/language may not be supported/);
    expect(onDeviceErrorMessage({ name: "EmptyTranscriptError" })).toMatch(/no readable text/);
    expect(onDeviceErrorMessage(new Error("x"))).toMatch(/Nothing was sent anywhere/);
  });
});
