import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../test/motionMock")).motionMock());
vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  apiErrorMessage: (_err: unknown, fallback: string) => fallback,
  getApiUrl: () => "",
}));
vi.mock("../utils/toast", () => ({ makeToast: vi.fn() }));
vi.mock("../contexts/SocketContext", () => ({ useSocket: () => ({ socket: null, setupSocket: vi.fn(), logout: vi.fn() }) }));
vi.mock("../services/NotificationService", () => ({ default: { showMessageNotification: vi.fn() } }));
vi.mock("../services/OfflineQueue", () => ({ drain: vi.fn(async () => {}) }));
vi.mock("../services/deltaSync", () => ({ catchUpRoom: vi.fn() }));
vi.mock("../hooks/useMessageDelivery", () => ({ useMessageDelivery: () => ({ send: vi.fn(), pendingCount: 0 }) }));
vi.mock("../hooks/useCurrentUser", () => ({ getCurrentUserId: () => "me" }));
vi.mock("../components/MessageInput", () => ({ default: () => null }));
vi.mock("../components/OnlineUsersSidebar", () => ({ default: () => null }));
vi.mock("../components/PinnedMessages", () => ({ default: () => null }));
vi.mock("../components/RoomMembersPanel", () => ({ default: () => null }));
vi.mock("../components/AICoPilot", () => ({
  default: ({ onJumpToMessage }: { onJumpToMessage?: (seq: number) => void }) => (
    <div>
      <button onClick={() => onJumpToMessage?.(495)}>cite 495</button>
      <button onClick={() => onJumpToMessage?.(440)}>cite 440</button>
      <button onClick={() => onJumpToMessage?.(120)}>cite 120</button>
    </div>
  ),
}));

const scrollToMessage = vi.fn<(messageId: string) => boolean>(() => true);
vi.mock("../components/MessageList", () => ({
  default: forwardRef(function FakeList(
    props: { messages: Array<{ _id: string; sequenceNumber?: number }>; highlightedId?: string | null; isLoading: boolean },
    ref
  ) {
    useImperativeHandle(ref, () => ({ scrollToBottom: () => {}, scrollToMessage }));
    return (
      <div data-testid="list" data-highlighted={props.highlightedId ?? ""}>
        {props.isLoading ? "loading" : props.messages.map((m) => m.sequenceNumber).join(",")}
      </div>
    );
  }),
}));

import ChatroomPage from "./ChatroomPage";
import api from "../services/api";
import { resetAiStatusCache } from "../services/aiApi";
import { makeToast } from "../utils/toast";

type Params = { before?: number; limit?: number; q?: string; roomId?: string; mode?: string };
const getMock = api.get as unknown as Mock<(url: string, config?: { params?: Params }) => Promise<{ data: unknown }>>;

const row = (seq: number) => ({
  id: `m${seq}`,
  type: "text",
  message: `message ${seq}`,
  userId: "u2",
  name: "Priya",
  dp: "",
  sequenceNumber: seq,
  createdAt: "2026-12-01T10:00:00Z",
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));

/** A room holding sequences 1..500; pages are served exactly like the history endpoint. */
function installRoom(features: string[] | null, searchHits: unknown[] = []) {
  getMock.mockImplementation(async (url, config) => {
    if (url === "/api/v1/ai/status") {
      if (!features) throw new Error("no status endpoint");
      return { data: { chat: true, embeddings: true, model: "m", embeddingModel: "e", indexed: { messages: 0, pending: 0 }, features } };
    }
    if (url === "/api/v1/ai/search") return { data: { mode: config?.params?.mode ?? "hybrid", query: config?.params?.q, hits: searchHits } };
    if (url.endsWith("/pinned")) return { data: [] };
    if (url.endsWith("/messages/search")) return { data: { messages: [row(7)] } };
    if (url.endsWith("/messages")) {
      const to = Math.min((config?.params?.before ?? 501) - 1, 500);
      const from = Math.max(1, to - 49);
      return { data: { messages: range(from, to), chatroom: { name: "case-review" }, cursor: { nextCursor: from > 1 ? String(from) : null, hasMore: from > 1 } } };
    }
    throw new Error(`unexpected GET ${url}`);
  });
}

function renderRoom(state?: unknown) {
  render(
    <MemoryRouter initialEntries={[{ pathname: "/chatroom/room-1", state }]}>
      <Routes>
        <Route path="/chatroom/:chatroomId" element={<ChatroomPage user={null} />} />
      </Routes>
    </MemoryRouter>
  );
}

const listText = () => screen.getByTestId("list").textContent ?? "";
const historyCalls = () => getMock.mock.calls.filter(([url]) => url === "/api/v1/chatrooms/room-1/messages").map(([, config]) => config?.params);
const loaded = async () => waitFor(() => expect(listText()).toMatch(/^451,/));

describe("ChatroomPage jump to message", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAiStatusCache();
    installRoom(["search", "ask"]);
  });

  it("scrolls to and marks a message that is already loaded, without another request", async () => {
    renderRoom();
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "cite 495" }));
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("m495"));
    expect(screen.getByTestId("list")).toHaveAttribute("data-highlighted", "m495");
    expect(historyCalls()).toHaveLength(1);
    expect(screen.queryByText("Viewing older messages")).not.toBeInTheDocument();
    expect(screen.getByText("Showing the message from Priya.")).toBeInTheDocument();
  });

  it("joins the page onto the loaded history when the message is just above it", async () => {
    renderRoom();
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "cite 440" }));
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("m440"));
    expect(historyCalls()[1]).toEqual({ before: 451, limit: 50 });
    expect(listText().startsWith("401,")).toBe(true);
    expect(listText().endsWith(",500")).toBe(true);
    expect(screen.queryByText("Viewing older messages")).not.toBeInTheDocument();
  });

  it("loads the surrounding page for a far older message and offers the way back to the latest", async () => {
    renderRoom();
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "cite 120" }));
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("m120"));
    expect(historyCalls()[1]).toEqual({ before: 146, limit: 50 });
    // Only the surrounding page is shown: no silent gap between it and the newest messages
    expect(listText()).toBe(range(96, 145).map((m) => m.sequenceNumber).join(","));
    expect(screen.getByTestId("list")).toHaveAttribute("data-highlighted", "m120");

    fireEvent.click(screen.getByRole("button", { name: "Back to latest" }));
    await loaded();
    expect(screen.queryByText("Viewing older messages")).not.toBeInTheDocument();
  });

  it("says so when the message no longer exists, and leaves the list alone", async () => {
    renderRoom({ jumpToSeq: 9000 });
    await loaded();
    await waitFor(() => expect(makeToast).toHaveBeenCalledWith("info", "That message is no longer in this room."));
    expect(listText()).toMatch(/^451,/);
    expect(scrollToMessage).not.toHaveBeenCalled();
  });

  it("opens on the message named by the navigation that led here", async () => {
    renderRoom({ jumpToSeq: 120 });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("m120"));
    expect(screen.getByText("Viewing older messages")).toBeInTheDocument();
  });
});

describe("ChatroomPage search", () => {
  const HIT = {
    messageId: "m120", roomId: "room-1", roomName: "case-review", sequenceNumber: 120, sender: "Priya",
    createdAt: "2026-12-01T10:00:00Z", snippet: "the filing deadline moved", score: 0.03, matched: "both",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetAiStatusCache();
  });

  it("searches this room through the hybrid endpoint in the chosen mode and jumps to a hit", async () => {
    installRoom(["search"], [HIT]);
    renderRoom();
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    const box = screen.getByLabelText("Search this room's messages");
    const mode = screen.getByLabelText("Search mode");
    expect([...mode.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Best match", "Exact words", "Meaning"]);

    fireEvent.change(mode, { target: { value: "semantic" } });
    fireEvent.change(box, { target: { value: "filing deadline" } });
    fireEvent.submit(box.closest("form")!);

    await waitFor(() =>
      expect(getMock).toHaveBeenCalledWith("/api/v1/ai/search", {
        params: { q: "filing deadline", roomId: "room-1", mode: "semantic", limit: 30 },
        signal: expect.any(AbortSignal),
      })
    );
    expect(await screen.findByText(/1 result for "filing deadline"\. Searched by meaning/)).toBeInTheDocument();
    expect(screen.getByText("Words + meaning")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /the filing deadline moved/ }));
    });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("m120"));
    expect(screen.queryByRole("region", { name: "Search results" })).not.toBeInTheDocument();
  });

  it("falls back to the room's own search endpoint only when the server does not offer search", async () => {
    installRoom(null);
    renderRoom();
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    expect(screen.queryByLabelText("Search mode")).not.toBeInTheDocument();
    const box = screen.getByLabelText("Search this room's messages");
    fireEvent.change(box, { target: { value: "seven" } });
    fireEvent.submit(box.closest("form")!);

    await waitFor(() => expect(listText()).toBe("7"));
    expect(getMock).toHaveBeenCalledWith("/api/v1/chatrooms/room-1/messages/search", { params: { q: "seven" } });
    expect(getMock.mock.calls.some(([url]) => url === "/api/v1/ai/search")).toBe(false);
  });
});
