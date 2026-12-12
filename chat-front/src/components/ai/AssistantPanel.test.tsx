import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../../test/motionMock")).motionMock());
vi.mock("../../services/api", () => ({ default: { get: vi.fn(), post: vi.fn() }, getApiUrl: () => "" }));
vi.mock("../../search/searchClient", () => ({ searchMessages: vi.fn(async () => []) }));
vi.mock("../../contexts/ThemeContext", () => ({ useTheme: () => ({ isDarkMode: true, toggleTheme: vi.fn() }) }));
vi.mock("../../services/aiApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/aiApi")>()),
  streamAssistant: vi.fn(),
}));

import AssistantPanel from "./AssistantPanel";
import AppOverlays from "../AppOverlays";
import api from "../../services/api";
import { resetAiStatusCache, streamAssistant, type AssistantMessage, type SseHandlers, type Source } from "../../services/aiApi";
import { openAssistant } from "../../utils/appBus";
import { describeTool } from "./streamFormat";

type StreamFn = (messages: AssistantMessage[], handlers: SseHandlers, signal?: AbortSignal) => Promise<void>;
const streamMock = streamAssistant as unknown as Mock<StreamFn>;
const getMock = api.get as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;

const SOURCE: Source = {
  ref: 1, messageId: "8841", roomId: "room-1", roomName: "case-review", sequenceNumber: 412,
  sender: "Priya Sharma", createdAt: "2026-12-01T10:11:12Z", snippet: "Filing moves to Friday.",
};
const OTHER: Source = { ...SOURCE, ref: 2, messageId: "9001", roomId: "room-2", roomName: "ops", sequenceNumber: 77, sender: "Marcus", snippet: "Deploy is done." };

/** Each call to the stream is captured so the test can play the server's part. */
function captureStreams() {
  const calls: Array<{ messages: AssistantMessage[]; handlers: SseHandlers; signal?: AbortSignal }> = [];
  streamMock.mockImplementation((messages, handlers, signal) => {
    calls.push({ messages, handlers, signal });
    signal?.addEventListener("abort", () => handlers.onAbort?.());
    return Promise.resolve();
  });
  return calls;
}

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}|${JSON.stringify(location.state)}`}</p>;
}

function Shell() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button onClick={() => setOpen(true)}>open assistant</button>
      <AssistantPanel open={open} onClose={() => setOpen(false)} />
      <Where />
    </>
  );
}

function renderPanel() {
  render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Shell />
    </MemoryRouter>
  );
}

const box = () => screen.getByLabelText("Message to the assistant");
const send = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: "Enter" });
};

describe("AssistantPanel", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is a labelled dialog that says what it can read and where the text goes", () => {
    captureStreams();
    renderPanel();
    const dialog = screen.getByRole("dialog", { name: "Assistant" });
    expect(box()).toHaveFocus();
    expect(within(dialog).getByText(/only sees rooms you can read, and it cannot send or change anything/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/sent to your organisation's model server/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/direct\s+messages are never included/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "New conversation" })).toBeDisabled();
  });

  it("shows tool activity, the streamed answer, the cited sources and the footer", async () => {
    const calls = captureStreams();
    renderPanel();
    send("What happened with the filing?");
    expect(calls[0]!.messages).toEqual([{ role: "user", content: "What happened with the filing?" }]);
    expect(box()).toHaveValue("");
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("The assistant is working…");

    act(() => calls[0]!.handlers.onTool?.({ name: "search_messages", arguments: {}, status: "running" }));
    const activity = screen.getByRole("list", { name: "What the assistant looked up" });
    expect(within(activity).getByText("Searching messages…")).toBeInTheDocument();

    act(() => {
      calls[0]!.handlers.onTool?.({ name: "search_messages", arguments: {}, status: "done", summary: "3 results" });
      calls[0]!.handlers.onSources?.({ sources: [SOURCE] });
      // Cumulative: the second event replaces the first list
      calls[0]!.handlers.onSources?.({ sources: [SOURCE, OTHER] });
      calls[0]!.handlers.onToken?.({ t: "The filing moved to **Friday** [1]." });
      calls[0]!.handlers.onDone?.({ ms: 2500, promptTokens: 300, completionTokens: 20, model: "local-model", citations: [1] });
    });

    expect(within(activity).getAllByRole("listitem")).toHaveLength(1);
    expect(within(activity).getByText("Searched messages: 3 results")).toBeInTheDocument();
    expect(await screen.findByText("Friday")).toBeInTheDocument();
    // Only the source the answer cited is listed, with its room
    expect(screen.getByRole("button", { name: /Priya Sharma in case-review/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Marcus/ })).not.toBeInTheDocument();
    expect(screen.getByText("2.5 s · 320 tokens (300 read, 20 written) · local-model")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("The filing moved to Friday .");
  });

  it("jumps to a source in its room and closes", async () => {
    const calls = captureStreams();
    renderPanel();
    send("What happened with the filing?");
    act(() => {
      calls[0]!.handlers.onSources?.({ sources: [SOURCE] });
      calls[0]!.handlers.onToken?.({ t: "Friday [1]." });
      calls[0]!.handlers.onDone?.({ citations: [1] });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Source 1" }));
    expect(screen.getByTestId("where")).toHaveTextContent('/chatroom/room-1|{"jumpToSeq":412}');
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sends the earlier exchanges with each new question, and keeps them when closed and reopened", () => {
    const calls = captureStreams();
    renderPanel();
    send("first question");
    act(() => {
      calls[0]!.handlers.onToken?.({ t: "first answer" });
      calls[0]!.handlers.onDone?.({});
    });
    fireEvent.click(screen.getByRole("button", { name: "Close assistant" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "open assistant" }));
    expect(within(screen.getByRole("article", { name: "You asked: first question" })).getByText("first answer")).toBeInTheDocument();

    send("second question");
    expect(calls[1]!.messages).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
    ]);
  });

  it("leaves a failed exchange out of what is sent next, explains the failure and can retry", () => {
    const calls = captureStreams();
    renderPanel();
    send("first question");
    act(() => calls[0]!.handlers.onError?.({ code: "ai_busy", message: "" }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/answering other people/i);

    fireEvent.click(within(alert).getByRole("button", { name: /try again/i }));
    expect(calls[1]!.messages).toEqual([{ role: "user", content: "first question" }]);
  });

  it("never sends more than 20 turns, and always ends on the user's question", () => {
    const calls = captureStreams();
    renderPanel();
    for (let i = 0; i < 12; i++) {
      send(`question ${i}`);
      act(() => {
        calls[i]!.handlers.onToken?.({ t: `answer ${i}` });
        calls[i]!.handlers.onDone?.({});
      });
    }
    for (const call of calls) {
      expect(call.messages.length).toBeLessThanOrEqual(20);
      expect(call.messages[call.messages.length - 1]!.role).toBe("user");
      expect(call.messages[0]!.role).toBe("user");
    }
    expect(calls[11]!.messages).toHaveLength(19);
    expect(calls[11]!.messages[18]).toEqual({ role: "user", content: "question 11" });
    expect(screen.getByText(/only its most recent 20 messages are sent/i)).toBeInTheDocument();
  });

  it("Stop aborts the request and keeps what was written", async () => {
    const calls = captureStreams();
    renderPanel();
    send("a long question");
    act(() => calls[0]!.handlers.onToken?.({ t: "Partial answer" }));
    expect(await screen.findByText("Partial answer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    expect(screen.getByText(/stopped before the answer was finished/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("New conversation clears the transcript and what is sent", () => {
    const calls = captureStreams();
    renderPanel();
    send("first question");
    act(() => {
      calls[0]!.handlers.onToken?.({ t: "first answer" });
      calls[0]!.handlers.onDone?.({});
    });
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
    expect(box()).toHaveFocus();
    send("fresh question");
    expect(calls[1]!.messages).toEqual([{ role: "user", content: "fresh question" }]);
  });

  it("starts from an example question", () => {
    const calls = captureStreams();
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Which rooms have unread messages?" }));
    expect(calls[0]!.messages).toEqual([{ role: "user", content: "Which rooms have unread messages?" }]);
  });
});

describe("describeTool", () => {
  it("names the known tools and falls back to the tool's own name", () => {
    expect(describeTool({ name: "list_rooms", arguments: {}, status: "running" })).toBe("Listing your rooms…");
    expect(describeTool({ name: "unread_overview", arguments: {}, status: "done", summary: "2 rooms" })).toBe("Checked unread counts: 2 rooms");
    expect(describeTool({ name: "recent_messages", arguments: {}, status: "done" })).toBe("Read recent messages");
    expect(describeTool({ name: "something_new", arguments: {}, status: "running" })).toBe("Running something_new…");
  });
});

describe("assistant in the app shell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAiStatusCache();
    getMock.mockResolvedValue({ data: [] });
  });

  it("opens on request, and keeps its conversation while closed", async () => {
    const calls = captureStreams();
    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Routes>
          <Route path="*" element={<AppOverlays onLogout={vi.fn()} />} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => openAssistant());
    expect(await screen.findByRole("dialog", { name: "Assistant" })).toBeInTheDocument();
    send("hello");
    act(() => {
      calls[0]!.handlers.onToken?.({ t: "hi there" });
      calls[0]!.handlers.onDone?.({});
    });

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    act(() => openAssistant());
    expect(within(await screen.findByRole("article", { name: "You asked: hello" })).getByText("hi there")).toBeInTheDocument();
  });
});
