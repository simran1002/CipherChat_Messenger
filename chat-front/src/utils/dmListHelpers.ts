/**
 * Pure helpers for the direct-messages page, kept out of the component so the
 * race and ordering rules can be unit-tested without rendering anything.
 */
import type { DmConversation } from "../types";

/**
 * Was this async result produced for the conversation that is still open?
 * Every `await` in the page (history load, decrypt, upload) is followed by
 * this check so a slow response for the previous conversation is dropped
 * instead of being rendered into the one the user switched to.
 */
export function isResultCurrent(activeConversationId: string | null | undefined, resultFor: string): boolean {
  return !!activeConversationId && activeConversationId === resultFor;
}

const timeOf = (iso: string | undefined | null): number => (iso ? Date.parse(iso) || 0 : 0);

/** Newest activity first; rows without a timestamp sink to the bottom. Stable for equal times. */
export function sortConversations(rows: DmConversation[]): DmConversation[] {
  return [...rows].sort((a, b) => timeOf(b.lastMessageAt) - timeOf(a.lastMessageAt));
}

/**
 * Apply a new message to the sidebar: update the row's preview and recency and
 * re-sort. Returns null when the conversation isn't in the list yet so the
 * caller can fetch it — the notification payload has no participant details.
 */
export function bumpConversation(
  rows: DmConversation[],
  conversationId: string,
  preview: { message: string; encrypted: boolean; createdAt: string }
): DmConversation[] | null {
  if (!rows.some((c) => c._id === conversationId)) return null;
  return sortConversations(
    rows.map((c) =>
      c._id === conversationId ? { ...c, lastMessage: { ...preview }, lastMessageAt: preview.createdAt } : c
    )
  );
}
