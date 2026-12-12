import { describe, expect, it } from "vitest";
import { resolveAttachmentUrl } from "./attachmentUrl";

const API = "https://api.example.com";
const PAGE = "https://app.example.com";

describe("resolveAttachmentUrl", () => {
  it("treats a relative /uploads path as our own file and prefixes the API base", () => {
    expect(resolveAttachmentUrl("/uploads/a.png", API, PAGE)).toEqual({ href: `${API}/uploads/a.png`, trusted: true });
    expect(resolveAttachmentUrl("uploads/a.png", API, PAGE)).toEqual({ href: `${API}/uploads/a.png`, trusted: true });
  });

  it("same-origin (dev proxy, apiBase '') keeps the path relative and trusted", () => {
    expect(resolveAttachmentUrl("/uploads/a.png", "", PAGE)).toEqual({ href: "/uploads/a.png", trusted: true });
  });

  it("an absolute URL on the API origin is trusted", () => {
    expect(resolveAttachmentUrl(`${API}/uploads/a.png`, API, PAGE).trusted).toBe(true);
  });

  it("an absolute URL on any other origin is a plain link, never embedded", () => {
    const r = resolveAttachmentUrl("https://evil.example.net/tracker.png", API, PAGE);
    expect(r.trusted).toBe(false);
    expect(r.href).toBe("https://evil.example.net/tracker.png");
    // Look-alike host with the API origin as a prefix
    expect(resolveAttachmentUrl("https://api.example.com.evil.net/x.png", API, PAGE).trusted).toBe(false);
    // Same host, different scheme is a different origin
    expect(resolveAttachmentUrl("http://api.example.com/x.png", API, PAGE).trusted).toBe(false);
  });

  it("with no API base, the page's own origin is the trusted one", () => {
    expect(resolveAttachmentUrl(`${PAGE}/uploads/a.png`, "", PAGE).trusted).toBe(true);
    expect(resolveAttachmentUrl("https://elsewhere.example/a.png", "", PAGE).trusted).toBe(false);
  });

  it("empty input yields an empty, untrusted result", () => {
    expect(resolveAttachmentUrl(undefined, API, PAGE)).toEqual({ href: "", trusted: false });
    expect(resolveAttachmentUrl("   ", API, PAGE)).toEqual({ href: "", trusted: false });
  });
});
