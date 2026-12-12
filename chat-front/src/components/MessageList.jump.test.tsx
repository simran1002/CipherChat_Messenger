import { act, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import MessageList, { type MessageListHandle } from "./MessageList";
import type { ChatMessage } from "../types";

vi.mock("framer-motion", async () => (await import("../test/motionMock")).motionMock());
vi.mock("../services/api", () => ({ default: { get: vi.fn(), post: vi.fn() }, getApiUrl: () => "" }));
vi.mock("./TranslateButton", () => ({ default: ({ text }: { text: string }) => <span data-testid="translate">{text.length}</span> }));

const features = new Set<string>();
vi.mock("../hooks/useAiStatus", () => ({
  useAiStatus: () => ({ status: null, known: true, loading: false, has: (feature: string) => features.has(feature) }),
}));

const scrollToIndex = vi.fn();
// jsdom has no layout: render every row and record where the list is asked to scroll.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (opts: { count: number; estimateSize: (i: number) => number; getItemKey?: (i: number) => string | number }) => ({
    getTotalSize: () => opts.count * 72,
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({ index, key: opts.getItemKey?.(index) ?? index, start: index * 72, size: opts.estimateSize(index) })),
    measureElement: () => {},
    scrollToIndex,
  }),
}));

const message = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  _id: id,
  type: "text",
  message: `text of ${id}`,
  name: "Alice",
  userId: "user-alice",
  dp: "",
  createdAt: "2026-01-01T10:00:00Z",
  reactions: [],
  ...over,
});

function renderList(messages: ChatMessage[], highlightedId: string | null = null) {
  const ref = createRef<MessageListHandle>();
  const noop = vi.fn();
  render(
    <MessageList
      ref={ref}
      messages={messages}
      isLoading={false}
      currentUserId="me"
      editingId={null}
      typingUsers={[]}
      deliveryStatus={{}}
      onStartEdit={noop}
      onSaveEdit={noop}
      onCancelEdit={noop}
      onDeleteRequest={noop}
      onReply={noop}
      onPin={noop}
      onReact={noop}
      highlightedId={highlightedId}
    />
  );
  return ref;
}

describe("MessageList jump target", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    features.clear();
  });

  it("scrolls a loaded message to the middle of the view and reports whether it was found", () => {
    const ref = renderList([message("m1"), message("m2"), message("m3")]);
    let found = false;
    act(() => {
      found = ref.current!.scrollToMessage("m3");
    });
    expect(found).toBe(true);
    expect(scrollToIndex).toHaveBeenCalledWith(expect.any(Number), { align: "center" });

    scrollToIndex.mockClear();
    act(() => {
      found = ref.current!.scrollToMessage("not-loaded");
    });
    expect(found).toBe(false);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it("marks only the highlighted message", () => {
    renderList([message("m1"), message("m2")], "m2");
    const marked = document.querySelectorAll('[data-highlighted="true"]');
    expect(marked).toHaveLength(1);
    expect(marked[0]).toHaveTextContent("text of m2");
  });

  it("marks nothing when no message is highlighted", () => {
    renderList([message("m1")]);
    expect(document.querySelector('[data-highlighted="true"]')).toBeNull();
  });
});

describe("MessageList translation entry point", () => {
  beforeEach(() => features.clear());

  it("is hidden when the server has no compose feature", () => {
    renderList([message("m1")]);
    expect(screen.queryByTestId("translate")).not.toBeInTheDocument();
  });

  it("is offered on text messages the endpoint can accept", () => {
    features.add("compose");
    renderList([
      message("m1"),
      message("m2", { message: "x".repeat(2001) }),
      message("m3", { type: "image", message: "", fileUrl: "/uploads/a.png" }),
    ]);
    expect(screen.getAllByTestId("translate")).toHaveLength(1);
  });
});
