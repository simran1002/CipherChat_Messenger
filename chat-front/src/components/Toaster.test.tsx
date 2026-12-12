import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Toaster from "./Toaster";

vi.mock("framer-motion", async () => {
  const React = await import("react");
  const MOTION_ONLY = new Set(["initial", "animate", "exit", "transition", "variants", "layout", "layoutId"]);
  type AnyProps = Record<string, unknown>;
  const Plain = React.forwardRef<HTMLElement, AnyProps>((props, ref) => {
    const domProps: AnyProps = { ref };
    for (const [k, v] of Object.entries(props)) if (!MOTION_ONLY.has(k)) domProps[k] = v;
    return React.createElement("div", domProps);
  });
  Plain.displayName = "motion.div";
  const AnimatePresence = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return { motion: { div: Plain }, AnimatePresence };
});

describe("Toaster", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is a polite live region so new toasts are announced", () => {
    render(<Toaster />);
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
  });

  it("renders a toast from window.makeToast with a labelled dismiss button", () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => {
      window.makeToast?.("error", "Message failed to send");
    });
    expect(screen.getByRole("status")).toHaveTextContent("Message failed to send");
    expect(screen.getByRole("button", { name: "Dismiss notification" })).toBeInTheDocument();
  });
});
