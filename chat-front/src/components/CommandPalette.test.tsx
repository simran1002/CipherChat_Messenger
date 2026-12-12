import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../test/motionMock")).motionMock());
vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiErrorMessage: (_err: unknown, fallback: string) => fallback,
  getApiUrl: () => "",
}));
vi.mock("../search/searchClient", () => ({ searchMessages: vi.fn() }));
vi.mock("../contexts/ThemeContext", () => ({ useTheme: () => ({ isDarkMode: true, toggleTheme: themeToggle }) }));

import CommandPalette from "./CommandPalette";
import AppOverlays from "./AppOverlays";
import api from "../services/api";
import { resetAiStatusCache } from "../services/aiApi";
import { searchMessages } from "../search/searchClient";
import { onAssistantRequest, openCommandPalette, type PaletteScope } from "../utils/appBus";

const themeToggle = vi.fn();
type GetConfig = { params?: Record<string, unknown>; signal?: AbortSignal };
const getMock = api.get as unknown as Mock<(url: string, config?: GetConfig) => Promise<{ data: unknown }>>;
const deviceSearch = searchMessages as unknown as Mock<typeof searchMessages>;

const ROOM_HIT = {
  messageId: "8841", roomId: "room-1", roomName: "case-review", sequenceNumber: 412, sender: "Priya Sharma",
  createdAt: "2026-12-01T10:11:12Z", snippet: "the filing deadline moved to Friday", score: 0.03, matched: "both",
};

function installServer({ features = ["search", "catch-up", "assistant"] as string[] | null, mode = "hybrid", hits = [ROOM_HIT] as unknown[] } = {}) {
  getMock.mockImplementation(async (url, config) => {
    if (url === "/api/v1/ai/status") {
      if (!features) throw new Error("status unavailable");
      return { data: { chat: true, embeddings: true, model: "m", embeddingModel: "e", indexed: { messages: 0, pending: 0 }, features } };
    }
    if (url === "/api/v1/chatrooms") {
      return { data: [{ id: "room-1", name: "case-review", unreadCount: 3 }, { id: "room-2", name: "ops", unreadCount: 0 }] };
    }
    if (url === "/api/v1/conversations") {
      return { data: [{ id: "conv-1", participant: { id: "u2", name: "Bob Stone" } }] };
    }
    if (url === "/api/v1/ai/search") return { data: { mode, query: config?.params?.q, hits } };
    throw new Error(`unexpected GET ${url}`);
  });
}

const serverSearches = () => getMock.mock.calls.filter(([url]) => url === "/api/v1/ai/search");

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}|${JSON.stringify(location.state)}`}</p>;
}

function renderPalette(props: { scope?: PaletteScope; onDirectMessages?: boolean } = {}) {
  const handlers = { onClose: vi.fn(), onLogout: vi.fn(), onOpenAssistant: vi.fn() };
  render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <CommandPalette initialScope={props.scope} onDirectMessages={props.onDirectMessages ?? false} {...handlers} />
      <Where />
    </MemoryRouter>
  );
  return handlers;
}

const box = () => screen.getByRole("combobox");
const activeOption = () => document.getElementById(box().getAttribute("aria-activedescendant") ?? "");
/** Lets the status lookup and the room/people lists settle. */
const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};
const type = async (text: string, waitMs = 300) => {
  fireEvent.change(box(), { target: { value: text } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(waitMs);
  });
};

describe("CommandPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetAiStatusCache();
    installServer();
    deviceSearch.mockResolvedValue([]);
  });
  afterEach(() => vi.useRealTimers());

  it("is a labelled dialog with a combobox that lists commands, rooms and people", async () => {
    renderPalette();
    await settle();
    expect(screen.getByRole("dialog", { name: "Search and commands" })).toBeInTheDocument();
    // The existing end-to-end check finds the box by this phrase
    expect(screen.getByLabelText(/Search all direct messages/)).toBe(box());
    expect(box()).toHaveFocus();

    const list = screen.getByRole("listbox");
    expect(box()).toHaveAttribute("aria-controls", list.id);
    const labels = within(list).getAllByRole("option").map((o) => o.textContent);
    expect(labels).toEqual([
      "Go to dashboard", "Go to direct messages", "Go to profile", "Create a room", "Catch me up on unread rooms",
      "Open the assistant", "Switch to light theme", "Sign out", "case-review3 unread", "ops", "BOBob StoneDirect message",
    ]);
    expect(within(list).getByRole("group", { name: "Commands" })).toBeInTheDocument();
    expect(within(list).getByRole("group", { name: "Rooms" })).toBeInTheDocument();
    expect(within(list).getByRole("group", { name: "People" })).toBeInTheDocument();
  });

  it("moves through the options with the arrow keys, wrapping, and announces the count", async () => {
    renderPalette();
    await settle();
    expect(activeOption()).toHaveTextContent("Go to dashboard");
    expect(activeOption()).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(activeOption()).toHaveTextContent("Go to direct messages");
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(activeOption()).toHaveTextContent("Bob Stone");
    fireEvent.keyDown(box(), { key: "PageUp" });
    expect(activeOption()).toHaveTextContent("Go to dashboard");
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent(/^11 results\./);
  });

  it("filters commands as you type and runs the chosen one on Enter", async () => {
    const handlers = renderPalette({ scope: "device" });
    await settle();
    await type("sign");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Sign out"]);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(handlers.onLogout).toHaveBeenCalledTimes(1);
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
  });

  it("opens a room, a person's conversation, and the dashboard requests", async () => {
    const handlers = renderPalette({ scope: "device" });
    await settle();
    fireEvent.click(screen.getByRole("option", { name: /^ops/ }));
    expect(screen.getByTestId("where")).toHaveTextContent("/chatroom/room-2|null");
    fireEvent.click(screen.getByRole("option", { name: /Bob Stone/ }));
    expect(screen.getByTestId("where")).toHaveTextContent("/messages/conv-1|null");
    fireEvent.click(screen.getByRole("option", { name: "Catch me up on unread rooms" }));
    expect(screen.getByTestId("where")).toHaveTextContent('/dashboard|{"catchUp":true}');
    fireEvent.click(screen.getByRole("option", { name: "Create a room" }));
    expect(screen.getByTestId("where")).toHaveTextContent('/dashboard|{"createRoom":true}');
    fireEvent.click(screen.getByRole("option", { name: "Switch to light theme" }));
    expect(themeToggle).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("option", { name: "Open the assistant" }));
    expect(handlers.onOpenAssistant).toHaveBeenCalledTimes(1);
  });

  it("hides commands whose feature the server does not offer", async () => {
    installServer({ features: ["search"] });
    renderPalette();
    await settle();
    expect(screen.queryByRole("option", { name: "Catch me up on unread rooms" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Open the assistant" })).not.toBeInTheDocument();
  });

  describe("searching everywhere", () => {
    it("says the text is sent to the server, and searches rooms after a pause with only the final query", async () => {
      renderPalette();
      await settle();
      expect(screen.getByRole("radio", { name: "Everywhere" })).toBeChecked();
      expect(screen.getByTestId("palette-scope-note")).toHaveTextContent(/what you type is sent to it/i);

      await type("fil", 100);
      await type("filing", 100);
      expect(serverSearches()).toHaveLength(0); // still inside the pause
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(serverSearches()).toHaveLength(1);
      expect(serverSearches()[0]![1]).toMatchObject({ params: { q: "filing", mode: "hybrid", limit: 10 } });
      expect(serverSearches()[0]![1]?.params).not.toHaveProperty("roomId");

      const hit = screen.getByRole("option", { name: /Priya Sharma in case-review/ });
      expect(hit).toHaveTextContent("the filing deadline moved to Friday");
      expect(within(hit).getByText("Words + meaning")).toBeInTheDocument();
      expect(screen.getByText(/Searched by best match/)).toBeInTheDocument();
    });

    it("cancels the request in flight when the query changes", async () => {
      renderPalette();
      await settle();
      await type("filing");
      const first = serverSearches()[0]![1]!.signal!;
      expect(first.aborted).toBe(false);
      await type("filing deadline");
      expect(first.aborted).toBe(true);
      expect(serverSearches()).toHaveLength(2);
    });

    it("says which search ran when the server fell back to exact words", async () => {
      installServer({ mode: "keyword", hits: [{ ...ROOM_HIT, matched: "keyword" }] });
      renderPalette();
      await settle();
      await type("filing");
      expect(screen.getByText(/Searched by exact words — search by meaning isn't set up/)).toBeInTheDocument();
    });

    it("jumps to the message in its room on Enter", async () => {
      const handlers = renderPalette();
      await settle();
      await type("filing deadline");
      expect(activeOption()).toHaveTextContent("Priya Sharma in case-review");
      fireEvent.keyDown(box(), { key: "Enter" });
      expect(screen.getByTestId("where")).toHaveTextContent('/chatroom/room-1|{"jumpToSeq":412}');
      expect(handlers.onClose).toHaveBeenCalled();
    });

    it("still shows direct-message matches from this device", async () => {
      deviceSearch.mockResolvedValue([{ id: "d1", convId: "conv-1", score: 1, ts: 1_700_000_000_000, text: "filing is on my desk", sender: "u2" }]);
      renderPalette();
      await settle();
      await type("filing");
      expect(screen.getByRole("group", { name: /Direct messages/ })).toHaveTextContent("Found on this device.");
      expect(screen.getByRole("option", { name: /filing is on my desk/ })).toHaveTextContent("Bob Stone");
    });

    it("reports a failed room search without hiding everything else", async () => {
      getMock.mockImplementation(async (url) => {
        if (url === "/api/v1/ai/status") return { data: { chat: true, embeddings: true, model: "m", embeddingModel: "e", indexed: { messages: 0, pending: 0 }, features: ["search"] } };
        if (url === "/api/v1/ai/search") throw { response: { status: 429, data: { code: "rate_limited" } } };
        return { data: [] };
      });
      renderPalette();
      await settle();
      await type("sign out");
      expect(screen.getByRole("alert")).toHaveTextContent(/room messages could not be searched/i);
      expect(screen.getByRole("option", { name: "Sign out" })).toBeInTheDocument();
    });
  });

  describe("searching this device only", () => {
    it("never sends what is typed to the server", async () => {
      deviceSearch.mockResolvedValue([{ id: "d1", convId: "conv-1", score: 1, ts: 1_700_000_000_000, text: "the secret marker", sender: "u2" }]);
      const handlers = renderPalette({ onDirectMessages: true });
      await settle();
      expect(screen.getByRole("radio", { name: "This device only" })).toBeChecked();
      expect(screen.getByTestId("palette-scope-note")).toHaveTextContent("Nothing you type is sent anywhere.");
      expect(
        screen.getByText(
          "Type at least 2 characters. This only finds messages already decrypted on this device — the server never sees what you type here, and never could."
        )
      ).toBeInTheDocument();

      await type("secret marker", 1000);
      expect(deviceSearch).toHaveBeenCalledWith("secret marker", { limit: 40 });
      expect(serverSearches()).toHaveLength(0);
      expect(getMock.mock.calls.every(([, config]) => !JSON.stringify(config ?? {}).includes("secret"))).toBe(true);

      // The row is a real button carrying the peer's name and the message, as the end-to-end check expects
      const hit = screen.getByRole("option", { name: /the secret marker/ });
      expect(hit.tagName).toBe("BUTTON");
      expect(hit).toHaveTextContent("Bob Stone");
      fireEvent.click(hit);
      expect(screen.getByTestId("where")).toHaveTextContent("/messages/conv-1|null");
      expect(handlers.onClose).toHaveBeenCalled();
    });

    it("explains an empty result honestly", async () => {
      renderPalette({ scope: "device" });
      await settle();
      await type("zzzz");
      expect(
        screen.getByText(
          "No matches on this device. Conversations you haven't opened here yet aren't indexed — open one to search inside it."
        )
      ).toBeInTheDocument();
    });

    it("starts sending only after the user switches to Everywhere", async () => {
      renderPalette({ scope: "device" });
      await settle();
      await type("filing");
      expect(serverSearches()).toHaveLength(0);
      fireEvent.click(screen.getByRole("radio", { name: "Everywhere" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(serverSearches()).toHaveLength(1);
    });

    it("is the only scope, with no switch, when the server offers no room search", async () => {
      installServer({ features: null });
      renderPalette();
      await settle();
      expect(screen.queryByRole("radio")).not.toBeInTheDocument();
      await type("filing", 1000);
      expect(serverSearches()).toHaveLength(0);
      expect(deviceSearch).toHaveBeenCalledWith("filing", { limit: 40 });
    });
  });
});

describe("AppOverlays", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAiStatusCache();
    installServer();
    deviceSearch.mockResolvedValue([]);
    localStorage.setItem("CC_Token", "t");
    localStorage.setItem("CC_User", "{}");
  });

  function renderShell(path: string, onLogout = vi.fn()) {
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<><AppOverlays onLogout={onLogout} /><Where /></>} />
        </Routes>
      </MemoryRouter>
    );
    return onLogout;
  }

  it("opens on Ctrl+K and Cmd+K from any page and closes on Escape", async () => {
    renderShell("/dashboard");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "Search and commands" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("radio", { name: "Everywhere" })).toBeChecked());

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.keyDown(window, { key: "K", metaKey: true });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("starts in the on-device scope on the direct-messages page", async () => {
    renderShell("/messages/conv-1");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.getByRole("radio", { name: "This device only" })).toBeChecked());
  });

  it("opens in a requested scope from a page's own search button", async () => {
    renderShell("/dashboard");
    act(() => openCommandPalette("device"));
    await waitFor(() => expect(screen.getByRole("radio", { name: "This device only" })).toBeChecked());
  });

  it("signs out through the same steps as the account menu", async () => {
    const onLogout = renderShell("/dashboard");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.click(await screen.findByRole("option", { name: "Sign out" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("CC_Token")).toBeNull();
    expect(screen.getByTestId("where")).toHaveTextContent("/|null");
  });

  it("asks the shell to open the assistant", async () => {
    const asked = vi.fn();
    const off = onAssistantRequest(asked);
    renderShell("/dashboard");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.click(await screen.findByRole("option", { name: "Open the assistant" }));
    off();
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
