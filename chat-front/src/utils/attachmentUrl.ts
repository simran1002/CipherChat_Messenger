/**
 * Decides how a chatroom attachment URL may be rendered. Only files served by
 * our own API (a relative /uploads path, or an absolute URL on the API's
 * origin) are embedded as <img>/<audio>; anything else becomes a plain link so
 * a crafted message can't make every reader's browser fetch a third-party URL.
 */
export interface ResolvedAttachment {
  /** Absolute (or API-relative) URL to load / link to. */
  href: string;
  /** True when the file lives on our API origin and may be embedded inline. */
  trusted: boolean;
}

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

export function resolveAttachmentUrl(
  fileUrl: string | undefined,
  apiBase: string,
  pageOrigin: string = typeof window !== "undefined" ? window.location.origin : ""
): ResolvedAttachment {
  const raw = (fileUrl ?? "").trim();
  if (!raw) return { href: "", trusted: false };

  // Relative path → served by the API (same origin when apiBase is "")
  if (!ABSOLUTE_URL.test(raw)) {
    const path = raw.startsWith("/") ? raw : `/${raw}`;
    return { href: `${apiBase}${path}`, trusted: true };
  }

  // Absolute: trusted only when its origin is the API's (or the page's own)
  const ownOrigin = originOf(apiBase) || pageOrigin;
  const trusted = !!ownOrigin && originOf(raw) === ownOrigin;
  return { href: raw, trusted };
}

function originOf(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}
