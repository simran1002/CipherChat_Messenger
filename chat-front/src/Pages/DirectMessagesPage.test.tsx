import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AxiosError, type AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import DirectMessagesPage from "./DirectMessagesPage";
import api from "../services/api";
import e2eeService from "../services/E2EEService";
import { drainDms, enqueue } from "../services/OfflineQueue";
import { makeToast } from "../utils/toast";
import type { AppSocket } from "../types";

vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  getApiUrl: () => "",
  apiErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

vi.mock("../services/E2EEService", () => ({
  default: {
    encrypt: vi.fn(),
    decrypt: vi.fn(),
    cachePreview: vi.fn(async () => {}),
    getPreview: vi.fn(async () => null),
    usesDoubleRatchet: vi.fn(async () => false),
    doubleRatchetEnabled: vi.fn(() => false),
    setDoubleRatchetEnabled: vi.fn(),
    shredConversation: vi.fn(),
    refresh: vi.fn(),
  },
}));

// Keep the real isNoKeysError(); only the identity state machine is stubbed.
vi.mock("../hooks/useE2EE", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/useE2EE")>()),
  useE2EE: () => ({ status: { state: "ready" as const }, refresh: vi.fn() }),
}));

vi.mock("../search/searchClient", () => ({
  indexMessages: vi.fn(async () => {}),
  searchMessages: vi.fn(async () => []),
}));

vi.mock("../services/OfflineQueue", () => ({
  enqueue: vi.fn(async () => 1),
  drainDms: vi.fn(async () => {}),
}));

vi.mock("../utils/toast", () => ({ makeToast: vi.fn() }));

// The page reads the singleton socket from context; each test installs its own fake.
let fakeSocket: FakeSocket;
vi.mock("../contexts/SocketContext", () => ({
  useSocket: () => ({ socket: fakeSocket.socket, setupSocket: vi.fn(), logout: vi.fn() }),
}));

vi.mock("framer-motion", async () => {
  const React = await import("react");
  const MOTION_ONLY = new Set([
    "initial", "animate", "exit", "transition", "variants", "layout", "layoutId",
    "whileHover", "whileTap", "whileFocus", "whileDrag", "whileInView", "viewport",
    "drag", "dragConstraints", "onAnimationStart", "onAnimationComplete",
  ]);
  type AnyProps = Record<string, unknown>;
  const cache = new Map<string, React.ComponentType<AnyProps>>();
  const motion = new Proxy({} as Record<string, React.ComponentType<AnyProps>>, {
    get(_target, prop: string | symbol) {
      const tag = String(prop);
      let component = cache.get(tag);
      if (!component) {
        const Plain = React.forwardRef<HTMLElement, AnyProps>((props, ref) => {
          const domProps: AnyProps = { ref };
          for (const [k, v] of Object.entries(props)) if (!MOTION_ONLY.has(k)) domProps[k] = v;
          return React.createElement(tag, domProps);
        });
        Plain.displayName = `motion.${tag}`;
        component = Plain as unknown as React.ComponentType<AnyProps>;
        cache.set(tag, component);
      }
      return component;
    },
  });
  const AnimatePresence = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return { motion, AnimatePresence };
});

type GetFn = (url: string, config?: { params?: Record<string, unknown> }) => Promise<{ data: unknown }>;
const getMock = api.get as unknown as Mock<GetFn>;
const postMock = api.post as unknown as Mock<(url: string, body?: unknown) => Promise<{ data: unknown }>>;
const service = vi.mocked(e2eeService);
const toastMock = vi.mocked(makeToast);
const enqueueMock = vi.mocked(enqueue);
const drainDmsMock = vi.mocked(drainDms);

interface FakeSocket {
  socket: AppSocket;
  handlers: Record<string, (...args: never[]) => void>;
  emit: Mock;
  timeoutEmit: Mock;
  setConnected: (on: boolean) => void;
}

function makeSocket(connected = true): FakeSocket {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const emit = vi.fn();
  const timeoutEmit = vi.fn();
  let isConnected = connected;
  const socket = {
    get connected() {
      return isConnected;
    },
    id: "sock",
    on: vi.fn((event: string, h: (...args: never[]) => void) => {
      handlers[event] = h;
    }),
    off: vi.fn(),
    once: vi.fn(),
    emit,
    timeout: vi.fn(() => ({ emit: timeoutEmit })),
  } as unknown as AppSocket;
  return { socket, handlers, emit, timeoutEmit, setConnected: (on) => { isConnected = on; } };
}

const ME = "user-me";
const BOB = { id: "user-bob", name: "Bob" };
const CAROL = { id: "user-carol", name: "Carol" };

const conversationRows = [
  { id: "c-bob", participant: BOB, lastMessage: null, lastMessageAt: "2026-02-01T00:00:00Z" },
  { id: "c-carol", participant: CAROL, lastMessage: null, lastMessageAt: "2026-01-01T00:00:00Z" },
];

const legacyRow = (id: string, text: string, userId = BOB.id) => ({
  id,
  type: "plaintext-legacy" as const,
  message: text,
  userId,
  user: { id: userId, name: userId === ME ? "Me" : "Peer" },
  createdAt: `2026-03-01T00:00:${id.slice(-2).padStart(2, "0")}Z`,
});

const emptyPage = { messages: [], participant: BOB, cursor: { nextCursor: null, hasMore: false, limit: 50 } };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** The real isNoKeysError() requires an AxiosError 404 whose body carries code "no_keys". */
function noKeysError(): AxiosError {
  const response = { status: 404, statusText: "Not Found", data: { code: "no_keys" } } as AxiosResponse;
  return new AxiosError("Request failed with status code 404", "ERR_BAD_REQUEST", undefined, undefined, response);
}

function renderPage(initialPath = "/messages") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/messages/:conversationId?" element={<DirectMessagesPage user={null} />} />
      </Routes>
    </MemoryRouter>
  );
}

/** Default API: the two conversations, and an empty first page for any conversation. */
function installDefaultApi(pages: Record<string, GetFn> = {}) {
  getMock.mockImplementation(async (url, config) => {
    if (url === "/api/v1/conversations") return { data: conversationRows };
    const m = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(url);
    if (m) {
      const custom = pages[m[1]!];
      if (custom) return custom(url, config);
      return { data: emptyPage };
    }
    if (url === "/api/v1/users") return { data: [] };
    throw new Error(`unexpected GET ${url}`);
  });
}

async function openConversation(name: string) {
  const sidebar = screen.getByRole("complementary");
  // The list is fetched on mount — wait for the row before clicking it
  fireEvent.click(await within(sidebar).findByRole("button", { name: new RegExp(name) }));
  return screen.findByPlaceholderText(new RegExp(`^Message ${name}`));
}

function sendText(composer: HTMLElement, text: string) {
  fireEvent.change(composer, { target: { value: text } });
  fireEvent.submit(composer.closest("form")!);
}

describe("DirectMessagesPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakeSocket = makeSocket(true);
    // getCurrentUserId() reads the `sub` claim of the stored access token
    localStorage.setItem("CC_Token", `h.${btoa(JSON.stringify({ sub: ME }))}.s`);
    installDefaultApi();
    service.decrypt.mockImplementation(async (_c, _u, env) => ({ ok: true, text: (env as { ct: string }).ct }));
  });

  it("peer without keys: no plaintext is sent, the user is told, and the draft stays in the composer", async () => {
    renderPage();
    const composer = await openConversation("Bob");
    service.encrypt.mockRejectedValueOnce(noKeysError());

    sendText(composer, "secret plans");

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith("warning", "Bob hasn't enabled encryption yet — they need to open Messages once")
    );
    // Nothing left the device: no socket send, no REST send, no offline queue
    expect(fakeSocket.timeoutEmit).not.toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
    // Draft restored, optimistic bubble gone, inline explanation shown
    expect(composer).toHaveValue("secret plans");
    expect(screen.queryByText("secret plans", { selector: "p" })).not.toBeInTheDocument();
    expect(screen.getByText(/Bob hasn't enabled encryption yet/)).toBeInTheDocument();
  });

  it("a successful send goes out as an envelope only, with an optimistic bubble", async () => {
    renderPage();
    const composer = await openConversation("Bob");
    service.encrypt.mockResolvedValueOnce({ v: 1, sessionId: "s", ctr: 0, ct: "sealed" });

    sendText(composer, "hi bob");

    await waitFor(() => expect(fakeSocket.timeoutEmit).toHaveBeenCalledTimes(1));
    const [event, payload] = fakeSocket.timeoutEmit.mock.calls[0];
    expect(event).toBe("directMessage");
    expect(payload).toMatchObject({ conversationId: "c-bob", envelope: { ct: "sealed" } });
    expect(payload).not.toHaveProperty("message");
    expect(composer).toHaveValue("");
    // Once in the optimistic bubble, once as the sidebar row's preview
    expect(screen.getAllByText("hi bob")).toHaveLength(2);
  });

  it("switching conversations drops a late-arriving history page and leaves the old topic", async () => {
    const bobPage = deferred<{ data: unknown }>();
    installDefaultApi({
      "c-bob": () => bobPage.promise,
      "c-carol": async () => ({
        data: { messages: [legacyRow("m01", "from carol", CAROL.id)], participant: CAROL, cursor: { nextCursor: null, hasMore: false } },
      }),
    });
    renderPage();
    await screen.findByText("Bob");

    fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: /Bob/ }));
    expect(fakeSocket.emit).toHaveBeenCalledWith("joinDM", { conversationId: "c-bob" });

    await openConversation("Carol");
    expect(fakeSocket.emit).toHaveBeenCalledWith("leaveDM", { conversationId: "c-bob" });
    expect(await screen.findByText("from carol")).toBeInTheDocument();

    // Bob's page arrives after the switch — it must not land in Carol's view
    await act(async () => {
      bobPage.resolve({
        data: { messages: [legacyRow("m02", "late from bob")], participant: BOB, cursor: { nextCursor: null, hasMore: false } },
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("late from bob")).not.toBeInTheDocument();
    expect(screen.getByText("from carol")).toBeInTheDocument();
  });

  it("'Load earlier messages' fetches the page before the oldest id and hides once hasMore is false", async () => {
    let calls = 0;
    installDefaultApi({
      "c-bob": async (_url, config) => {
        calls++;
        if (calls === 1) {
          expect(config?.params).toEqual({ limit: 50 });
          return { data: { messages: [legacyRow("m50", "newest")], participant: BOB, cursor: { nextCursor: "m50", hasMore: true } } };
        }
        expect(config?.params).toEqual({ before: "m50", limit: 50 });
        return { data: { messages: [legacyRow("m49", "older one")], participant: BOB, cursor: { nextCursor: "m49", hasMore: false } } };
      },
    });
    renderPage();
    await openConversation("Bob");
    expect(await screen.findByText("newest")).toBeInTheDocument();

    const loadMore = await screen.findByRole("button", { name: "Load earlier messages" });
    fireEvent.click(loadMore);

    expect(await screen.findByText("older one")).toBeInTheDocument();
    expect(screen.getByText("newest")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: /load earlier messages/i })).not.toBeInTheDocument());
    expect(calls).toBe(2);
  });

  it("offline: the sealed envelope is queued, and reconnect drains the DM queue", async () => {
    fakeSocket = makeSocket(false);
    renderPage();
    const composer = await openConversation("Bob");
    service.encrypt.mockResolvedValueOnce({ v: 1, sessionId: "s", ctr: 3, ct: "sealed-offline" });

    sendText(composer, "send me later");

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
    expect(enqueueMock.mock.calls[0][0]).toMatchObject({
      kind: "dm",
      targetId: "c-bob",
      payload: { envelope: { ct: "sealed-offline" } },
    });
    expect(fakeSocket.timeoutEmit).not.toHaveBeenCalled();
    // Bubble stays (queued) and the sidebar preview is updated
    expect(screen.getAllByText("send me later").length).toBeGreaterThanOrEqual(1);

    fakeSocket.setConnected(true);
    await act(async () => {
      fakeSocket.handlers.connect?.();
    });
    expect(drainDmsMock).toHaveBeenCalledWith(fakeSocket.socket, expect.any(Function));
  });

  it("a dmNotification re-sorts the sidebar and an unknown conversation triggers a list refresh", async () => {
    renderPage();
    await screen.findByText("Bob");
    const rowNames = () =>
      within(screen.getByRole("complementary"))
        .getAllByRole("button")
        .map((b) => b.textContent ?? "")
        .filter((t) => /Bob|Carol/.test(t))
        .map((t) => (t.includes("Carol") ? "Carol" : "Bob"));
    expect(rowNames()).toEqual(["Bob", "Carol"]);

    await act(async () => {
      fakeSocket.handlers.dmNotification?.({
        conversationId: "c-carol",
        messageId: "x",
        from: "Carol",
        fromId: CAROL.id,
        encrypted: true,
        message: "🔒 Encrypted message",
      } as never);
    });
    expect(rowNames()).toEqual(["Carol", "Bob"]);

    const listCallsBefore = getMock.mock.calls.filter(([u]) => u === "/api/v1/conversations").length;
    await act(async () => {
      fakeSocket.handlers.dmNotification?.({
        conversationId: "c-new",
        messageId: "y",
        from: "Dave",
        fromId: "user-dave",
        encrypted: true,
        message: "🔒 Encrypted message",
      } as never);
    });
    await waitFor(() =>
      expect(getMock.mock.calls.filter(([u]) => u === "/api/v1/conversations").length).toBe(listCallsBefore + 1)
    );
  });

  it("/messages/:conversationId opens that conversation directly", async () => {
    renderPage("/messages/c-carol");
    expect(await screen.findByPlaceholderText(/^Message Carol/)).toBeInTheDocument();
    expect(fakeSocket.emit).toHaveBeenCalledWith("joinDM", { conversationId: "c-carol" });
  });

  it("the New Message picker is a labelled dialog that closes on Escape", async () => {
    renderPage();
    await screen.findByText("Bob");
    fireEvent.click(screen.getByRole("button", { name: "New direct message" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("New Message");
    expect(dialog).toHaveAttribute("aria-modal", "true");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
