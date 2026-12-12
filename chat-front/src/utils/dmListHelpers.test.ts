import { describe, expect, it } from "vitest";
import { bumpConversation, isResultCurrent, sortConversations } from "./dmListHelpers";
import type { DmConversation } from "../types";

const conv = (id: string, lastMessageAt: string): DmConversation => ({
  _id: id,
  participant: { _id: `u-${id}`, name: id.toUpperCase() },
  lastMessage: null,
  lastMessageAt,
});

describe("isResultCurrent", () => {
  it("is true only while the conversation the work was started for is still the open one", () => {
    expect(isResultCurrent("c1", "c1")).toBe(true);
    expect(isResultCurrent("c2", "c1")).toBe(false); // user switched
    expect(isResultCurrent(null, "c1")).toBe(false); // user went back to the list
    expect(isResultCurrent(undefined, "c1")).toBe(false);
  });
});

describe("sortConversations", () => {
  it("orders newest activity first and does not mutate the input", () => {
    const input = [conv("old", "2026-01-01T00:00:00Z"), conv("new", "2026-03-01T00:00:00Z"), conv("mid", "2026-02-01T00:00:00Z")];
    const sorted = sortConversations(input);
    expect(sorted.map((c) => c._id)).toEqual(["new", "mid", "old"]);
    expect(input.map((c) => c._id)).toEqual(["old", "new", "mid"]);
  });

  it("rows without a timestamp sink to the bottom", () => {
    const sorted = sortConversations([conv("none", ""), conv("dated", "2026-01-01T00:00:00Z")]);
    expect(sorted.map((c) => c._id)).toEqual(["dated", "none"]);
  });
});

describe("bumpConversation", () => {
  const rows = [conv("a", "2026-03-01T00:00:00Z"), conv("b", "2026-02-01T00:00:00Z"), conv("c", "2026-01-01T00:00:00Z")];

  it("updates the preview, moves the row to the top and re-sorts the rest", () => {
    const next = bumpConversation(rows, "c", { message: "hi", encrypted: true, createdAt: "2026-04-01T00:00:00Z" });
    expect(next).not.toBeNull();
    expect(next!.map((r) => r._id)).toEqual(["c", "a", "b"]);
    expect(next![0]).toMatchObject({ lastMessageAt: "2026-04-01T00:00:00Z", lastMessage: { message: "hi", encrypted: true } });
  });

  it("returns null for a conversation not in the list so the caller can fetch it", () => {
    expect(bumpConversation(rows, "zzz", { message: "?", encrypted: false, createdAt: "2026-04-01T00:00:00Z" })).toBeNull();
  });
});
