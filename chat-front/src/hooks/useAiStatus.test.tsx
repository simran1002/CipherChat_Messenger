import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
}));

import api from "../services/api";
import { resetAiStatusCache } from "../services/aiApi";
import { useAiStatus } from "./useAiStatus";

const getMock = api.get as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;

const STATUS = {
  chat: true,
  embeddings: true,
  model: "local-model",
  embeddingModel: "local-embedder",
  indexed: { messages: 10, pending: 0 },
  features: ["search", "ask"],
};

describe("useAiStatus", () => {
  beforeEach(() => {
    getMock.mockReset();
    resetAiStatusCache();
  });

  it("reports nothing available until the server answers, then exactly the listed features", async () => {
    getMock.mockResolvedValue({ data: STATUS });
    const { result } = renderHook(() => useAiStatus());
    expect(result.current.loading).toBe(true);
    expect(result.current.has("ask")).toBe(false);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.known).toBe(true);
    expect(result.current.has("ask")).toBe(true);
    expect(result.current.has("search")).toBe(true);
    expect(result.current.has("compose")).toBe(false);
  });

  it("makes one request however many components use the hook", async () => {
    getMock.mockResolvedValue({ data: STATUS });
    const first = renderHook(() => useAiStatus());
    const second = renderHook(() => useAiStatus());
    await waitFor(() => expect(first.result.current.has("ask")).toBe(true));
    await waitFor(() => expect(second.result.current.has("ask")).toBe(true));
    // A late mount starts from the cached answer instead of asking again
    const third = renderHook(() => useAiStatus());
    expect(third.result.current.has("ask")).toBe(true);
    await waitFor(() => expect(third.result.current.known).toBe(true));
    await Promise.resolve();
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledWith("/api/v1/ai/status", { signal: undefined });
  });

  it("hides every feature when the lookup fails", async () => {
    getMock.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useAiStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.known).toBe(false);
    expect(result.current.has("search")).toBe(false);
  });

  it("does not ask the server at all while disabled", () => {
    const { result } = renderHook(() => useAiStatus(false));
    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
    expect(result.current.has("search")).toBe(false);
  });
});
