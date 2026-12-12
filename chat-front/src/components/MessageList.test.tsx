import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import MessageList from "./MessageList";
import type { ChatMessage } from "../types";

const API = "https://api.example.com";

vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  getApiUrl: () => API,
}));

// TranslateButton makes a network request on click; it is not under test here.
vi.mock("./TranslateButton", () => ({ default: () => null }));
// Whether translation is offered depends on the server's capabilities; not under test here.
vi.mock("../hooks/useAiStatus", () => ({
  useAiStatus: () => ({ status: null, known: false, loading: false, has: () => false }),
}));

// jsdom has no layout, so the real virtualizer measures a 0px viewport and renders
// no rows. Row rendering is what these tests cover, so render every row.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (opts: { count: number; estimateSize: (i: number) => number; getItemKey?: (i: number) => string | number }) => ({
    getTotalSize: () => opts.count * 72,
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index,
        key: opts.getItemKey?.(index) ?? index,
        start: index * 72,
        size: opts.estimateSize(index),
      })),
    measureElement: () => {},
  }),
}));

// framer-motion applies `opacity: 0` inline on mount (animated away via rAF),
// which breaks `toBeVisible` in jsdom — render plain elements instead.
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

const ME = "user-me";

const message = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  _id: "m1",
  type: "text",
  message: "hello there",
  name: "Alice",
  userId: "user-alice",
  dp: "",
  createdAt: "2026-01-01T10:00:00Z",
  reactions: [],
  ...over,
});

function renderList(messages: ChatMessage[], extra: Partial<React.ComponentProps<typeof MessageList>> = {}) {
  const handlers = {
    onStartEdit: vi.fn(),
    onSaveEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onDeleteRequest: vi.fn(),
    onReply: vi.fn(),
    onPin: vi.fn(),
    onReact: vi.fn(),
    onRetry: vi.fn(),
  };
  render(
    <MessageList
      messages={messages}
      isLoading={false}
      currentUserId={ME}
      editingId={null}
      typingUsers={[]}
      deliveryStatus={{}}
      className="h-full"
      {...handlers}
      {...extra}
    />
  );
  return handlers;
}

describe("MessageList", () => {
  // The virtualizer measures the scroll element; jsdom reports 0×0, so give it a viewport.
  const realRect = Element.prototype.getBoundingClientRect;
  beforeAll(() => {
    Element.prototype.getBoundingClientRect = function () {
      return { x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 800, width: 800, height: 600, toJSON: () => ({}) } as DOMRect;
    };
  });
  afterAll(() => {
    Element.prototype.getBoundingClientRect = realRect;
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("message actions are real buttons with accessible names, present without hovering", () => {
    const handlers = renderList([message()]);

    expect(screen.getByRole("toolbar", { name: /actions for message from alice/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^reply to alice/i }));
    expect(handlers.onReply).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /^react to alice/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^pin alice/i }));
    expect(handlers.onPin).toHaveBeenCalledWith("m1");
    // Not the sender: no edit / delete
    expect(screen.queryByRole("button", { name: /^edit/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^delete/i })).not.toBeInTheDocument();
  });

  it("own text messages also expose Edit and Delete", () => {
    const handlers = renderList([message({ userId: ME, name: "Me" })]);
    fireEvent.click(screen.getByRole("button", { name: /^edit me/i }));
    expect(handlers.onStartEdit).toHaveBeenCalledWith("m1");
    fireEvent.click(screen.getByRole("button", { name: /^delete me/i }));
    expect(handlers.onDeleteRequest).toHaveBeenCalledTimes(1);
  });

  it("renders an image only for a same-origin (API) file URL, lazily and inside a fixed-ratio box", () => {
    renderList([message({ type: "image", fileUrl: "/uploads/cat.png", fileName: "cat.png" })]);
    const img = screen.getByRole("img", { name: "cat.png" });
    expect(img).toHaveAttribute("src", `${API}/uploads/cat.png`);
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("width");
    expect(img).toHaveAttribute("height");
  });

  it("a foreign image URL is a plain noopener link, never an <img>", () => {
    renderList([message({ type: "image", fileUrl: "https://evil.example.net/pixel.png", fileName: "pixel.png" })]);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    const link = screen.getByRole("link", { name: /pixel\.png/ });
    expect(link).toHaveAttribute("href", "https://evil.example.net/pixel.png");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("target", "_blank");
    expect(screen.getByText("External link")).toBeInTheDocument();
  });

  it("a failed own message shows tap-to-retry and hands the same message back", () => {
    const own = message({ userId: ME, name: "Me", clientMessageId: "cmid-1" });
    const handlers = renderList([own], { deliveryStatus: { "cmid-1": "failed" } });
    fireEvent.click(screen.getByRole("button", { name: /failed to send.*retry/i }));
    expect(handlers.onRetry).toHaveBeenCalledWith(expect.objectContaining({ clientMessageId: "cmid-1" }));
  });
});
