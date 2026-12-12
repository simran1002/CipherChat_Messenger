import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import DashboardPage from "./DashboardPage";
import api from "../services/api";

vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiErrorMessage: (err: unknown, fallback: string) =>
    (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail || fallback,
}));
vi.mock("../utils/toast", () => ({ makeToast: vi.fn() }));
vi.mock("../contexts/SocketContext", () => ({
  useSocket: () => ({ socket: null, setupSocket: vi.fn(), logout: vi.fn() }),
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

const getMock = api.get as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;

const ROOM = {
  id: "room-1",
  name: "General",
  isPrivate: false,
  createdBy: "u1",
  createdByName: "Olivia",
  memberCount: 3,
  myRole: "member",
  unreadCount: 0,
  createdAt: "2026-01-01T00:00:00Z",
};

describe("DashboardPage load failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("shows an error state with Retry instead of 'No chatrooms yet', and Retry refetches", async () => {
    getMock.mockRejectedValueOnce({ response: { data: { detail: "Backend is restarting" } } });
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/couldn't load chatrooms/i);
    expect(alert).toHaveTextContent("Backend is restarting");
    expect(screen.queryByText("No chatrooms yet")).not.toBeInTheDocument();

    getMock.mockResolvedValueOnce({ data: [ROOM] });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("General")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("an empty successful load still shows the normal empty state", async () => {
    getMock.mockResolvedValueOnce({ data: [] });
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>
    );
    expect(await screen.findByText("No chatrooms yet")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
