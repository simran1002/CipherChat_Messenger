/**
 * Summaries written by the model some browsers ship with, through the built-in
 * `Summarizer` API. The text handed to it is processed on this device by the browser
 * itself: this module makes no network request and never calls this app's server, which
 * is what makes it usable for end-to-end encrypted direct messages.
 *
 * The API is not in TypeScript's DOM types and is missing from most browsers, so it is
 * typed locally and feature-detected; where it is absent the entry point is not shown.
 * A browser that has the API but not yet its model downloads that model itself the first
 * time (from the browser's own source, not from this app); the download carries none of
 * the user's text.
 */

export type OnDeviceAvailability = "unavailable" | "downloadable" | "downloading" | "available";

interface SummarizerOptions {
  type?: "tldr" | "key-points" | "teaser" | "headline";
  format?: "plain-text" | "markdown";
  length?: "short" | "medium" | "long";
  sharedContext?: string;
  outputLanguage?: string;
}

interface SummarizerCreateOptions extends SummarizerOptions {
  signal?: AbortSignal;
  /** Called once with an event target that reports `downloadprogress` (loaded: 0..1). */
  monitor?: (monitor: EventTarget) => void;
}

interface SummarizerSession {
  summarize(input: string, options?: { context?: string; signal?: AbortSignal }): Promise<string>;
  destroy?: () => void;
  /** How much input the model accepts, in its own units. Optional in the API. */
  inputQuota?: number;
  measureInputUsage?: (input: string) => Promise<number>;
}

interface SummarizerFactory {
  availability(options?: SummarizerOptions): Promise<string>;
  create(options?: SummarizerCreateOptions): Promise<SummarizerSession>;
}

export interface TranscriptLine {
  who: string;
  text: string;
}

/** Roughly what a small on-device model reads comfortably; the newest lines are kept. */
export const ON_DEVICE_MAX_CHARS = 12_000;
const MIN_CHARS = 500;
/** Languages the built-in summarizer is specified to write in. */
const OUTPUT_LANGUAGES = ["en", "es", "ja"];

const OPTIONS: SummarizerOptions = { type: "tldr", format: "plain-text", length: "medium" };

function factory(): SummarizerFactory | null {
  const candidate = (globalThis as { Summarizer?: Partial<SummarizerFactory> }).Summarizer;
  if (!candidate || typeof candidate.availability !== "function" || typeof candidate.create !== "function") return null;
  return candidate as SummarizerFactory;
}

function outputLanguage(): string {
  const preferred = (typeof navigator !== "undefined" ? navigator.language : "en").slice(0, 2).toLowerCase();
  return OUTPUT_LANGUAGES.includes(preferred) ? preferred : "en";
}

export function isOnDeviceSummarizerSupported(): boolean {
  return factory() !== null;
}

/** Whether the browser can summarise on this device now, after a model download, or not at all. */
export async function onDeviceSummarizerAvailability(): Promise<OnDeviceAvailability> {
  const api = factory();
  if (!api) return "unavailable";
  try {
    const state = await api.availability({ ...OPTIONS, outputLanguage: outputLanguage() });
    return state === "available" || state === "downloadable" || state === "downloading" ? state : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * "Name: text" lines, oldest first, keeping as many of the most recent lines as fit in
 * `maxChars`. A single line longer than the budget is cut rather than dropped.
 */
export function buildTranscript(lines: TranscriptLine[], maxChars = ON_DEVICE_MAX_CHARS): { text: string; used: number } {
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i]!.text.trim();
    if (!text) continue;
    const line = `${lines[i]!.who}: ${text}`;
    const cost = line.length + 1;
    if (size + cost > maxChars) {
      if (kept.length === 0) kept.unshift(line.slice(0, maxChars));
      break;
    }
    kept.unshift(line);
    size += cost;
  }
  return { text: kept.join("\n"), used: kept.length };
}

export interface OnDeviceSummary {
  summary: string;
  /** How many of the given lines the summary is based on (the most recent ones). */
  used: number;
}

export interface OnDeviceSummaryOptions {
  signal?: AbortSignal;
  /** Fraction (0..1) of the browser's own model download, when one is needed first. */
  onDownloadProgress?: (fraction: number) => void;
}

/** Why a summary could not be written, in words a user can act on. */
export function onDeviceErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotSupportedError") return "This browser's built-in model can't summarise this text. Its language may not be supported.";
  if (name === "QuotaExceededError") return "This conversation is too long for the browser's built-in model.";
  if (name === "NotAllowedError") return "The browser didn't allow its built-in model to run on this page.";
  if (name === "EmptyTranscriptError") return "There is no readable text in this conversation to summarise yet.";
  return "The browser's built-in model couldn't write a summary. Nothing was sent anywhere.";
}

/**
 * Summarise a conversation with the browser's built-in model. Rejects with an AbortError
 * when `signal` fires, and with a named error (see onDeviceErrorMessage) otherwise.
 */
export async function summarizeOnDevice(lines: TranscriptLine[], options: OnDeviceSummaryOptions = {}): Promise<OnDeviceSummary> {
  const api = factory();
  if (!api) throw Object.assign(new Error("Summarizer API not available"), { name: "NotSupportedError" });

  let budget = ON_DEVICE_MAX_CHARS;
  let transcript = buildTranscript(lines, budget);
  if (!transcript.text) throw Object.assign(new Error("Nothing to summarise"), { name: "EmptyTranscriptError" });

  const session = await api.create({
    ...OPTIONS,
    outputLanguage: outputLanguage(),
    sharedContext: "A private conversation between two people. Each line is one message, prefixed with who wrote it.",
    signal: options.signal,
    monitor: (monitor) => {
      monitor.addEventListener("downloadprogress", (event) => {
        const loaded = (event as Event & { loaded?: number }).loaded;
        if (typeof loaded === "number") options.onDownloadProgress?.(Math.max(0, Math.min(1, loaded)));
      });
    },
  });

  try {
    // Where the model says how much it can read, shrink to the newest part that fits
    if (typeof session.inputQuota === "number" && typeof session.measureInputUsage === "function") {
      while (budget > MIN_CHARS && (await session.measureInputUsage(transcript.text)) > session.inputQuota) {
        budget = Math.floor(budget / 2);
        transcript = buildTranscript(lines, budget);
      }
    }
    const summary = await session.summarize(transcript.text, { signal: options.signal });
    return { summary: summary.trim(), used: transcript.used };
  } finally {
    session.destroy?.();
  }
}
