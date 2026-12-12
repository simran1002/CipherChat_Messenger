import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../test/motionMock")).motionMock());
vi.mock("../services/api", () => ({ default: { get: vi.fn(), post: vi.fn() } }));

import TranslateButton from "./TranslateButton";
import api from "../services/api";

type PostFn = (url: string, body?: unknown, config?: { signal?: AbortSignal }) => Promise<{ data: unknown }>;
const postMock = api.post as unknown as Mock<PostFn>;

describe("TranslateButton", () => {
  const fetchSpy = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("translates through the app's own compose endpoint and nothing else", async () => {
    postMock.mockResolvedValue({ data: { text: "Bonjour tout le monde" } });
    render(<TranslateButton text="Hello everyone" />);

    fireEvent.click(screen.getByRole("button", { name: "Translate message" }));
    const menu = screen.getByRole("menu", { name: "Translate into" });
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(12);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "French" }));

    expect(postMock).toHaveBeenCalledWith(
      "/api/v1/ai/compose",
      { text: "Hello everyone", action: "translate", targetLanguage: "French" },
      { signal: expect.any(AbortSignal) }
    );
    expect(await screen.findByText("Bonjour tout le monde")).toBeInTheDocument();
    // No direct network call of its own: the old third-party lookup is gone
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Hide translation" }));
    expect(screen.queryByText("Bonjour tout le monde")).not.toBeInTheDocument();
  });

  it("says where the text goes", () => {
    render(<TranslateButton text="Hello" />);
    expect(screen.getByRole("button", { name: "Translate message" })).toHaveAttribute(
      "title",
      "Translate (the text is sent to your organisation's model server)"
    );
  });

  it("explains a failure in plain language", async () => {
    postMock.mockRejectedValue({ response: { status: 503, data: { code: "ai_unavailable" } } });
    render(<TranslateButton text="Hello" />);
    fireEvent.click(screen.getByRole("button", { name: "Translate message" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "German" }));
    await waitFor(() => expect(screen.getByText(/isn't responding/i)).toBeInTheDocument());
  });

  it("closes the language list on Escape", () => {
    render(<TranslateButton text="Hello" />);
    fireEvent.click(screen.getByRole("button", { name: "Translate message" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
