import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import MessageInput from "./MessageInput";
import api from "../services/api";
import { AI_TONE_STORAGE_KEY } from "../utils/aiTonePreference";

vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
}));
vi.mock("../utils/toast", () => ({ makeToast: vi.fn() }));
// Heavy children that are not part of the tone behaviour under test
vi.mock("./EmojiPickerWrapper", () => ({ default: () => null }));
vi.mock("./VoiceRecorder", () => ({ default: () => null }));
vi.mock("./SelfDestructPicker", () => ({ default: () => null }));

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

type PostFn = (url: string, body?: unknown, config?: { signal?: AbortSignal }) => Promise<{ data: unknown }>;
const postMock = api.post as unknown as Mock<PostFn>;

const LONG_DRAFT = "this draft is certainly longer than fifteen characters";

/** Controlled wrapper: the real page owns `value` in state. */
function Harness({ onSubmit = vi.fn() }: { onSubmit?: () => void }) {
  const [value, setValue] = useState("");
  return (
    <MessageInput
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onSubmit={onSubmit}
      onTyping={() => {}}
      onSendFile={() => {}}
      onSendVoice={() => {}}
      onSendLocation={() => {}}
      onCancelReply={() => {}}
      expiresIn={null}
      onExpiresInChange={() => {}}
    />
  );
}

function typeDraft(text: string) {
  fireEvent.change(screen.getByLabelText("Message input"), { target: { value: text } });
}

describe("MessageInput tone hints", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    postMock.mockReset();
    postMock.mockImplementation(() => new Promise(() => {})); // never resolves: we only inspect the call
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends nothing to /api/v1/ai/tone while the setting is off (the default)", () => {
    render(<Harness />);
    typeDraft(LONG_DRAFT);
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(postMock).not.toHaveBeenCalled();
  });

  it("with CC_AI_TONE on, posts the draft after the debounce with an abort signal", () => {
    localStorage.setItem(AI_TONE_STORAGE_KEY, "on");
    render(<Harness />);
    typeDraft(LONG_DRAFT);
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    expect(postMock).toHaveBeenCalledTimes(1);
    const [url, body, config] = postMock.mock.calls[0];
    expect(url).toBe("/api/v1/ai/tone");
    expect(body).toEqual({ message: LONG_DRAFT });
    expect(config?.signal).toBeInstanceOf(AbortSignal);
    expect(config?.signal?.aborted).toBe(false);
  });

  it("aborts the in-flight request when the draft changes", () => {
    localStorage.setItem(AI_TONE_STORAGE_KEY, "on");
    render(<Harness />);
    typeDraft(LONG_DRAFT);
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    const signal = postMock.mock.calls[0][2]?.signal;
    expect(signal?.aborted).toBe(false);

    typeDraft(`${LONG_DRAFT} and more`);
    expect(signal?.aborted).toBe(true);
  });

  it("aborts the in-flight request when the message is sent", () => {
    localStorage.setItem(AI_TONE_STORAGE_KEY, "on");
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    typeDraft(LONG_DRAFT);
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    const signal = postMock.mock.calls[0][2]?.signal;

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
  });

  it("toolbar buttons have accessible names", () => {
    render(<Harness />);
    for (const name of ["Insert emoji", "Attach file", "Share location", "Record voice message"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });
});
