import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../test/motionMock")).motionMock());
vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiErrorMessage: (_err: unknown, fallback: string) => fallback,
}));
vi.mock("../utils/toast", () => ({ makeToast: vi.fn() }));
vi.mock("../privacy/redactedSummary", () => ({ summarizeRedacted: vi.fn() }));
vi.mock("../services/aiApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/aiApi")>()),
  askRoom: vi.fn(),
  streamRoomSummary: vi.fn(),
}));

import AICoPilot from "./AICoPilot";
import api from "../services/api";
import { askRoom, resetAiStatusCache, streamRoomSummary, type SseHandlers } from "../services/aiApi";
import { summarizeRedacted } from "../privacy/redactedSummary";
import { AI_SUMMARY_REDACT_KEY } from "../utils/aiSummaryPreference";

type StreamFn = (roomId: string, arg: unknown, handlers: SseHandlers, signal?: AbortSignal) => Promise<void>;
const getMock = api.get as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;
const askMock = askRoom as unknown as Mock<StreamFn>;
const summaryMock = streamRoomSummary as unknown as Mock<StreamFn>;
const redactedMock = summarizeRedacted as unknown as Mock<typeof summarizeRedacted>;

function statusWith(features: string[], chat = true) {
  getMock.mockResolvedValue({
    data: { chat, embeddings: true, model: "m", embeddingModel: "e", indexed: { messages: 1, pending: 0 }, features },
  });
}

const TRANSCRIPT = [{ who: "Priya", text: "The filing moves to Friday." }];

function renderPanel(onJump = vi.fn()) {
  render(
    <AICoPilot
      chatroomId="room-1"
      transcript={TRANSCRIPT}
      knownNames={["Priya"]}
      onSelectSuggestion={vi.fn()}
      onJumpToMessage={onJump}
      isOpen
      onClose={vi.fn()}
    />
  );
  return onJump;
}

describe("AICoPilot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAiStatusCache();
    localStorage.clear();
  });

  it("offers nothing that needs a model when the server has none", async () => {
    statusWith(["search"], false);
    renderPanel();
    expect(await screen.findByText(/no model is set up on this server/i)).toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /summarize/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /suggest replies/i })).not.toBeInTheDocument();
  });

  it("hides Ask when only chat features are available", async () => {
    statusWith(["search", "summarize", "catch-up", "compose"]);
    renderPanel();
    expect(await screen.findByRole("button", { name: /summarize this conversation/i })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Ask this room" })).not.toBeInTheDocument();
  });

  it("streams an answer for a question and jumps to the cited message", async () => {
    statusWith(["search", "summarize", "ask"]);
    let handlers!: SseHandlers;
    askMock.mockImplementation((_room, _q, h) => {
      handlers = h;
      return Promise.resolve();
    });
    const onJump = renderPanel();

    const box = await screen.findByLabelText("Question about this room");
    fireEvent.change(box, { target: { value: "When is the filing due?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(askMock).toHaveBeenCalledWith("room-1", "When is the filing due?", expect.any(Object), expect.any(AbortSignal));

    act(() => {
      handlers.onSources?.({
        sources: [{ ref: 1, messageId: "8841", roomId: "room-1", roomName: "r", sequenceNumber: 412, sender: "Priya", createdAt: "2026-12-01T10:11:12Z", snippet: "Friday." }],
      });
      handlers.onToken?.({ t: "Friday [1]." });
      handlers.onDone?.({ ms: 900 });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Source 1" }));
    expect(onJump).toHaveBeenCalledWith(412);
  });

  it("streams the summary as it is written and Stop aborts the request", async () => {
    statusWith(["search", "summarize"]);
    localStorage.setItem(AI_SUMMARY_REDACT_KEY, "off");
    let handlers!: SseHandlers;
    let signal: AbortSignal | undefined;
    summaryMock.mockImplementation((_room, _limit, h, s) => {
      handlers = h;
      signal = s;
      s?.addEventListener("abort", () => h.onAbort?.());
      return Promise.resolve();
    });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /summarize this conversation/i }));
    expect(summaryMock).toHaveBeenCalledWith("room-1", 50, expect.any(Object), expect.any(AbortSignal));
    expect(redactedMock).not.toHaveBeenCalled();
    expect(screen.getByText("Reading the conversation…")).toBeInTheDocument();

    act(() => handlers.onToken?.({ t: "The team agreed" }));
    expect(await screen.findByText("The team agreed")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(signal?.aborted).toBe(true);
    expect(await screen.findByText(/stopped before the summary was finished/i)).toBeInTheDocument();
    expect(screen.getByText("The team agreed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument();
  });

  it("explains a summary failure in plain language", async () => {
    statusWith(["summarize"]);
    localStorage.setItem(AI_SUMMARY_REDACT_KEY, "off");
    summaryMock.mockImplementation((_room, _limit, h) => {
      h.onError?.({ code: "ai_busy", message: "" });
      return Promise.resolve();
    });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: /summarize this conversation/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/answering other people/i);
  });

  it("redacts on this device by default, and remembers when the reader turns that off", async () => {
    statusWith(["summarize"]);
    renderPanel();

    const box = await screen.findByRole("checkbox", { name: /hide names and contact details/i });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(localStorage.getItem(AI_SUMMARY_REDACT_KEY)).toBe("off");
    fireEvent.click(box);
    expect(localStorage.getItem(AI_SUMMARY_REDACT_KEY)).toBeNull();
  });

  it("uses the on-device redaction path, unchanged, unless the reader turned it off", async () => {
    statusWith(["summarize"]);
    redactedMock.mockResolvedValue({ summary: "Priya moved the filing.", entityCounts: { NAME: 2 } });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /summarize this conversation/i }));

    await waitFor(() => expect(redactedMock).toHaveBeenCalledWith("room", "room-1", TRANSCRIPT, ["Priya"]));
    expect(summaryMock).not.toHaveBeenCalled();
    expect(await screen.findByText("Priya moved the filing.")).toBeInTheDocument();
    expect(screen.getByText("2 identifiers redacted on this device before sending")).toBeInTheDocument();
  });
});
