import { useSocket } from "../contexts/SocketContext";
import { useState, useEffect, useRef, useCallback, type FormEvent } from "react";
import { useParams, Link, useLocation, useNavigate } from "react-router-dom";
import {
  ArrowLeftIcon,
  UsersIcon,
  UserGroupIcon,
  MagnifyingGlassIcon,
  SparklesIcon,
  SignalIcon,
  SignalSlashIcon,
} from "@heroicons/react/24/outline";
import { makeToast } from "../utils/toast";
import { isRetryableSendError, sendErrorMessage } from "../utils/errorMessages";
import api, { apiErrorMessage } from "../services/api";
import notificationService from "../services/NotificationService";
import { drain as drainOfflineQueue } from "../services/OfflineQueue";
import { useMessageDelivery, type SendInput } from "../hooks/useMessageDelivery";
import { getCurrentUserId } from "../hooks/useCurrentUser";
import MessageList, { type MessageListHandle, type ScrollMeta } from "../components/MessageList";
import MessageInput from "../components/MessageInput";
import MessageDelete from "../components/MessageDelete";
import OnlineUsersSidebar from "../components/OnlineUsersSidebar";
import PinnedMessages from "../components/PinnedMessages";
import MessageSearchBar from "../components/MessageSearchBar";
import ScrollToBottomFAB from "../components/ScrollToBottomFAB";
import AICoPilot from "../components/AICoPilot";
import RoomMembersPanel from "../components/RoomMembersPanel";
import RoomSearchResults, { type RoomSearchState } from "../components/ai/RoomSearchResults";
import { availableSearchModes } from "../components/ai/searchLabels";
import { catchUpRoom } from "../services/deltaSync";
import { aiErrorFrom, searchRoomMessages, type SearchMode } from "../services/aiApi";
import { useAiStatus } from "../hooks/useAiStatus";
import type {
  AuthUser,
  ChatMessage,
  ChatroomFileMessagePayload,
  DeliveryState,
  NewMessagePayload,
  OnlineUserPublic,
  ReactionEntry,
  ReplyToRef,
} from "../types";

const MESSAGES_PER_PAGE = 50;
/** A jump to an older message loads the page around it: this many newer messages come with it. */
const JUMP_CONTEXT_AFTER = 25;
const HIGHLIGHT_MS = 2500;

/** Router state that asks the room to open on a particular message. */
function readJumpTarget(state: unknown): number | null {
  const seq = (state as { jumpToSeq?: unknown } | null)?.jumpToSeq;
  return typeof seq === "number" && Number.isFinite(seq) && seq > 0 ? seq : null;
}

interface ChatroomPageProps {
  user: AuthUser | null;
}

interface TypingUser {
  userId: string;
  name: string;
}

/** Raw REST row from GET /api/v1/chatrooms/:id/messages — flat sender fields (ChatroomDtos.MessageView). */
interface RawChatroomMessage {
  id: string;
  type?: string;
  message?: string;
  userId: string;
  name: string;
  dp: string;
  fileUrl?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  lat?: number | null;
  lng?: number | null;
  edited?: boolean;
  reactions?: ReactionEntry[];
  replyTo?: ReplyToRef | null;
  pinned?: boolean;
  sequenceNumber?: number;
  /** ReceiptView is {user, at} on the wire — mapped to the UI's {user, readAt}. */
  readBy?: Array<{ user: string; at?: string }>;
  deliveredTo?: string[];
  createdAt: string;
}

/** Cursor block returned by GET /api/v1/chatrooms/:id/messages. */
interface MessagesCursor {
  nextCursor: string | null;
  hasMore: boolean;
}

const mapRawMessage = (m: RawChatroomMessage): ChatMessage => ({
  _id: m.id,
  type: m.type || "text",
  message: m.message || "",
  fileUrl: m.fileUrl || "",
  fileName: m.fileName || "",
  mimeType: m.mimeType || "",
  fileSize: m.fileSize || 0,
  lat: m.lat,
  lng: m.lng,
  edited: m.edited || false,
  reactions: m.reactions || [],
  replyTo: m.replyTo || null,
  pinned: m.pinned || false,
  sequenceNumber: m.sequenceNumber || 0,
  readBy: (m.readBy || []).map((r) => ({ user: r.user, readAt: r.at })),
  deliveredTo: m.deliveredTo || [],
  name: m.name || "Unknown",
  userId: m.userId,
  dp: m.dp || "",
  createdAt: m.createdAt,
});

const ChatroomPage = ({ user }: ChatroomPageProps) => {
  const { socket } = useSocket();
  // Route guarantees the param (/chatroom/:chatroomId)
  const chatroomId = useParams().chatroomId as string;
  const navigate = useNavigate();
  const location = useLocation();
  const aiStatus = useAiStatus();
  // Room search goes through the hybrid endpoint when the server offers it; the older
  // per-room endpoint is only the fallback for a server that does not.
  const useAiSearch = aiStatus.has("search");
  const searchModes = useAiSearch ? availableSearchModes(aiStatus.status?.embeddings === true) : undefined;

  // Core state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [newMessage, setNewMessage] = useState("");
  const [userId, setUserId] = useState("");
  const [chatroomName, setChatroomName] = useState("Loading…");
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const [onlineUsers, setOnlineUsers] = useState<OnlineUserPublic[]>([]);
  // Real headcount — the users list is capped server-side (bounded roster)
  const [onlineTotal, setOnlineTotal] = useState(0);
  const [isLoadingMessages, setIsLoadingMessages] = useState(true);
  const [isConnected, setIsConnected] = useState(true);

  // UI state
  const [showSidebar, setShowSidebar] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ChatMessage | null>(null);
  const [replyTo, setReplyTo] = useState<ReplyToRef | null>(null);
  const [mentions, setMentions] = useState<string[]>([]);
  const [pinnedMessages, setPinnedMessages] = useState<ChatMessage[]>([]);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ChatMessage[] | null>(null);
  const [showFAB, setShowFAB] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [expiresIn, setExpiresIn] = useState<number | null>(null);
  const [showAI, setShowAI] = useState(false);
  const [roomSearch, setRoomSearch] = useState<RoomSearchState | null>(null);
  const roomSearchAbortRef = useRef<AbortController | null>(null);

  // Jump to a message by sequence number (citations, search hits, mentions)
  const [jumpTarget, setJumpTarget] = useState<number | null>(null);
  const [isJumping, setIsJumping] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [jumpAnnouncement, setJumpAnnouncement] = useState("");
  // Detached: the list shows an older page that is not connected to the newest messages
  const [isDetached, setIsDetached] = useState(false);
  const detachedRef = useRef(false);
  const jumpLoadingRef = useRef(false);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  // A jump requested by the navigation that opened this room; handled once history has loaded
  const initialJumpRef = useRef<number | null>(readJumpTarget(location.state));

  // Cursor pagination (infinite scroll up): no params = newest 50, ascending.
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  // Delivery tracking: clientMessageId → 'sending' | 'sent' | 'delivered' | 'read'
  const [deliveryStatus, setDeliveryStatus] = useState<Record<string, DeliveryState>>({});

  const listRef = useRef<MessageListHandle>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFirstLoad = useRef(true);
  const isAtBottomRef = useRef(true);
  const latestSeqRef = useRef(0); // tracks highest sequenceNumber seen
  const loadingMoreRef = useRef(false); // sync guard — state updates are async
  const cursorRef = useRef<{ nextCursor: string | null; hasMore: boolean }>({ nextCursor: null, hasMore: false });

  // Delivery hook — ACK + retry + offline queue fallback
  const { send: sendWithGuarantee, pendingCount } = useMessageDelivery(socket, chatroomId);

  // Decode userId from JWT
  // Desktop-notification permission is requested from the bell in the header
  // (a user gesture), never on mount.
  useEffect(() => {
    const id = getCurrentUserId();
    if (id) setUserId(id);
  }, []);

  // Latest catch-up function, reachable from the long-lived socket handlers without re-subscribing them.
  const catchUpRef = useRef<() => Promise<void>>(async () => {});

  // Connection state + offline-queue drain (the presence heartbeat lives at
  // the App level for the socket's whole lifetime — see App.tsx)
  useEffect(() => {
    if (!socket) return;

    const handleConnect = async () => {
      setIsConnected(true);
      await drainOfflineQueue(socket);
      await catchUpRef.current();
    };
    const handleDisconnect = () => setIsConnected(false);

    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);
    setIsConnected(socket.connected);

    // Drain any queued messages from previous offline session
    if (socket.connected) drainOfflineQueue(socket);

    return () => {
      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
    };
  }, [socket]);

  /**
   * Reconnect catch-up: ask only for what came after the highest sequence this tab holds (one CBOR
   * round trip) instead of re-downloading the page. Live frames that raced the sync are de-duplicated
   * by message id, and ordering is by sequence, never by arrival.
   */
  const catchUpAfterReconnect = async () => {
    if (!chatroomId || latestSeqRef.current <= 0) return; // nothing loaded yet: the initial load covers it
    if (detachedRef.current) return; // an older page is on screen: returning to the latest reloads it
    try {
      const delta = await catchUpRoom(chatroomId, latestSeqRef.current);
      if (delta.denied || delta.messages.length === 0) return;
      setMessages((prev) => {
        const known = new Set(prev.map((m) => m._id));
        const fresh = delta.messages
          .filter((m) => !known.has(m.id))
          .map((m) =>
            mapRawMessage({
              id: m.id, type: m.type, message: m.message, name: m.name, userId: m.userId, dp: "",
              createdAt: m.createdAt, edited: m.edited, sequenceNumber: m.sequenceNumber,
            } as RawChatroomMessage)
          );
        if (fresh.length === 0) return prev;
        return [...prev, ...fresh].sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0));
      });
      latestSeqRef.current = Math.max(latestSeqRef.current, delta.watermark);
    } catch {
      // best effort: the next reconnect or a manual reload still converges by sequence
    }
  };

  catchUpRef.current = catchUpAfterReconnect;

  const scrollToBottom = useCallback((smooth = true) => {
    listRef.current?.scrollToBottom(smooth);
    setUnreadCount(0);
  }, []);

  const applyCursor = (cursor?: MessagesCursor | null) => {
    const next = cursor?.nextCursor ?? null;
    const more = Boolean(cursor?.hasMore && next);
    // Ref (not state): read synchronously inside scroll callbacks so a burst
    // of scroll events can't race a stale-closure hasMore/nextCursor.
    cursorRef.current = { nextCursor: next, hasMore: more };
  };

  /** Initial load: newest MESSAGES_PER_PAGE messages, ascending. Returns them, or null on failure. */
  const loadInitial = useCallback(async (): Promise<ChatMessage[] | null> => {
    try {
      setIsLoadingMessages(true);
      const response = await api.get(`/api/v1/chatrooms/${chatroomId}/messages`, {
        params: { limit: MESSAGES_PER_PAGE },
      });
      const { messages: msgs, chatroom, cursor } = response.data as {
        messages: RawChatroomMessage[];
        chatroom: { name: string };
        cursor: MessagesCursor;
      };
      setChatroomName(chatroom.name);
      applyCursor(cursor);

      const mapped = msgs.map(mapRawMessage);
      setMessages(mapped);

      // Track latest sequence for read receipt emission
      if (mapped.length > 0) {
        const maxSeq = Math.max(...mapped.map((m) => m.sequenceNumber || 0));
        if (maxSeq > latestSeqRef.current) latestSeqRef.current = maxSeq;
      }
      return mapped;
    } catch {
      makeToast("error", "Failed to load messages");
      return null;
    } finally {
      setIsLoadingMessages(false);
    }
  }, [chatroomId]);

  /**
   * Infinite scroll up: fetch the page before the stored cursor and PREPEND it.
   *
   * Scroll-position preservation lives inside MessageList (which owns the
   * virtualizer): on a prepend it shifts scrollTop by the growth in
   * virtualizer.getTotalSize() (item keys are stable, so only rows inserted
   * above the old first message account for the difference), and
   * shouldAdjustScrollPositionOnItemSizeChange compensates for later
   * estimate→real measurement corrections above the viewport. Net effect:
   * the message the user was looking at never moves.
   */
  const loadOlder = useCallback(async () => {
    const { nextCursor: cur, hasMore: more } = cursorRef.current;
    if (!more || !cur || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setIsLoadingMore(true);
    try {
      const response = await api.get(`/api/v1/chatrooms/${chatroomId}/messages`, {
        params: { before: cur, limit: MESSAGES_PER_PAGE },
      });
      const { messages: msgs, cursor } = response.data as {
        messages: RawChatroomMessage[];
        cursor: MessagesCursor;
      };
      applyCursor(cursor);
      const mapped = msgs.map(mapRawMessage);
      if (mapped.length > 0) {
        setMessages((prev) => [...mapped, ...prev]);
      }
    } catch {
      makeToast("error", "Failed to load older messages");
    } finally {
      loadingMoreRef.current = false;
      setIsLoadingMore(false);
    }
  }, [chatroomId]);

  const loadPinned = useCallback(async () => {
    try {
      const res = await api.get(`/api/v1/chatrooms/${chatroomId}/pinned`);
      setPinnedMessages((res.data as RawChatroomMessage[]).map(mapRawMessage));
    } catch (err) {
      makeToast("error", apiErrorMessage(err, "Couldn't load pinned messages"));
    }
  }, [chatroomId]);

  useEffect(() => {
    void loadInitial();
    loadPinned();
  }, [loadInitial, loadPinned]);

  useEffect(() => {
    if (isFirstLoad.current && !isLoadingMessages && messages.length > 0) {
      isFirstLoad.current = false;
      // Opened on a specific message: the jump effect positions the list instead, and
      // nothing is marked read because the newest messages are not on screen.
      if (initialJumpRef.current !== null) return;
      scrollToBottom(false);
      // Mark all as read on first load (we're at the bottom)
      if (socket?.connected && latestSeqRef.current > 0) {
        socket.emit("markRead", { chatroomId, upToSequence: latestSeqRef.current });
      }
    }
  }, [isLoadingMessages, messages.length, scrollToBottom, socket, chatroomId]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      roomSearchAbortRef.current?.abort();
    },
    []
  );

  /** Leave an older page and show the newest messages again. */
  const returnToLatest = useCallback(
    async (scroll: boolean): Promise<ChatMessage[] | null> => {
      detachedRef.current = false;
      setIsDetached(false);
      const latest = await loadInitial();
      if (scroll && latest) {
        scrollToBottom(false);
        if (socket?.connected && latestSeqRef.current > 0) {
          socket.emit("markRead", { chatroomId, upToSequence: latestSeqRef.current });
        }
      }
      return latest;
    },
    [loadInitial, scrollToBottom, socket, chatroomId]
  );

  /**
   * Bring the message with this sequence number into view and mark it for a moment.
   * In memory: just scroll. Older than what is loaded: fetch the page around it — joined
   * onto the loaded history when the two touch, otherwise shown on its own ("detached")
   * with a way back to the newest messages, so the list never has a silent gap in it.
   */
  const jumpToSequence = useCallback(
    async (seq: number) => {
      if (!Number.isFinite(seq) || seq <= 0 || jumpLoadingRef.current) return;
      // Search results replace the list; a jump always lands in the real history
      setSearchResults(null);
      setSearchQuery("");

      let loaded = messagesRef.current;
      if (loaded.some((m) => m.sequenceNumber === seq)) {
        setJumpTarget(seq);
        return;
      }

      jumpLoadingRef.current = true;
      setIsJumping(true);
      try {
        if (detachedRef.current) {
          // Start again from the newest page so the "does it touch?" test below is about live history
          const latest = await returnToLatest(false);
          if (!latest) return;
          loaded = latest;
          if (loaded.some((m) => m.sequenceNumber === seq)) {
            setJumpTarget(seq);
            return;
          }
        }
        const sequences = loaded.map((m) => m.sequenceNumber || 0).filter((n) => n > 0);
        const oldest = sequences.length > 0 ? Math.min(...sequences) : 0;
        const touches = oldest > 0 && seq < oldest && seq + JUMP_CONTEXT_AFTER + 1 >= oldest;
        const before = touches ? oldest : seq + JUMP_CONTEXT_AFTER + 1;
        const response = await api.get(`/api/v1/chatrooms/${chatroomId}/messages`, {
          params: { before, limit: MESSAGES_PER_PAGE },
        });
        const { messages: msgs, cursor } = response.data as { messages: RawChatroomMessage[]; cursor: MessagesCursor };
        const page = msgs.map(mapRawMessage);
        if (!page.some((m) => m.sequenceNumber === seq)) {
          makeToast("info", "That message is no longer in this room.");
          return;
        }
        applyCursor(cursor);
        if (touches) {
          setMessages((prev) => {
            const known = new Set(prev.map((m) => m._id));
            return [...page.filter((m) => !known.has(m._id)), ...prev];
          });
        } else {
          detachedRef.current = true;
          setIsDetached(true);
          setShowFAB(true);
          setMessages(page);
        }
        setJumpTarget(seq);
      } catch (err) {
        makeToast("error", apiErrorMessage(err, "Couldn't load that message"));
      } finally {
        jumpLoadingRef.current = false;
        setIsJumping(false);
      }
    },
    [chatroomId, returnToLatest]
  );

  // Once the target is in the list (and the list is the history, not search results): scroll and mark it
  useEffect(() => {
    if (jumpTarget === null || isLoadingMessages || searchResults !== null) return;
    const target = messages.find((m) => m.sequenceNumber === jumpTarget);
    if (!target) return;
    setJumpTarget(null);
    listRef.current?.scrollToMessage(target._id);
    setHighlightId(target._id);
    setJumpAnnouncement(`Showing the message from ${target.name}.`);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightId(null);
      setJumpAnnouncement("");
    }, HIGHLIGHT_MS);
  }, [jumpTarget, messages, isLoadingMessages, searchResults]);

  // A jump asked for by navigation (command palette, catch-up, assistant): run it once
  // history is on screen, then drop it from the history entry so Back/Reload do not repeat it.
  useEffect(() => {
    const seq = readJumpTarget(location.state);
    if (seq === null || isLoadingMessages) return;
    initialJumpRef.current = null;
    navigate(location.pathname, { replace: true, state: null });
    void jumpToSequence(seq);
  }, [location.state, location.pathname, isLoadingMessages, navigate, jumpToSequence]);

  // Scroll meta from MessageList (which owns the scrollable element now):
  // atBottom drives markRead + FAB exactly as the old onScroll handler did;
  // nearTop triggers infinite-scroll-up pagination.
  const handleScrollMeta = useCallback(({ atBottom, nearTop }: ScrollMeta) => {
    // The bottom of a detached page is not the newest message: nothing is read, and the
    // button that leads back to the latest stays up.
    const atLatest = atBottom && !detachedRef.current;
    isAtBottomRef.current = atLatest;
    setShowFAB(!atLatest);
    if (atLatest) {
      setUnreadCount(0);
      // Emit read receipt for all visible messages when scrolled to bottom
      if (socket?.connected && latestSeqRef.current > 0) {
        socket.emit("markRead", { chatroomId, upToSequence: latestSeqRef.current });
      }
    }
    if (nearTop && searchResults === null && !isLoadingMessages) {
      loadOlder();
    }
  }, [socket, chatroomId, searchResults, isLoadingMessages, loadOlder]);

  const closeRoomSearch = () => {
    roomSearchAbortRef.current?.abort();
    roomSearchAbortRef.current = null;
    setRoomSearch(null);
  };

  const handleSearch = async (q: string, mode: SearchMode) => {
    if (useAiSearch) {
      roomSearchAbortRef.current?.abort();
      if (!q) { setRoomSearch(null); return; }
      const controller = new AbortController();
      roomSearchAbortRef.current = controller;
      setRoomSearch({ query: q, requestedMode: mode, loading: true, mode: null, hits: [], error: null });
      try {
        const result = await searchRoomMessages({ q, roomId: chatroomId, mode, limit: 30 }, controller.signal);
        if (controller.signal.aborted) return;
        setRoomSearch({ query: q, requestedMode: mode, loading: false, mode: result.mode, hits: result.hits, error: null });
      } catch (err) {
        if (controller.signal.aborted) return;
        setRoomSearch({ query: q, requestedMode: mode, loading: false, mode: null, hits: [], error: aiErrorFrom(err) });
      }
      return;
    }
    setSearchQuery(q);
    if (!q) { setSearchResults(null); return; }
    try {
      const res = await api.get(`/api/v1/chatrooms/${chatroomId}/messages/search`, { params: { q } });
      const rows = res.data.messages as RawChatroomMessage[];
      const mapped: ChatMessage[] = rows.map(mapRawMessage);
      setSearchResults(mapped);
    } catch { makeToast("error", "Search failed"); }
  };

  // Socket events
  useEffect(() => {
    if (!socket) return;

    const handleNewMessage = (msg: NewMessagePayload) => {
      const mapped: ChatMessage = {
        _id: msg.id,
        type: msg.type || "text",
        message: msg.message || "",
        fileUrl: msg.fileUrl || "",
        fileName: msg.fileName || "",
        mimeType: msg.mimeType || "",
        fileSize: msg.fileSize || 0,
        lat: msg.lat,
        lng: msg.lng,
        reactions: msg.reactions || [],
        replyTo: msg.replyTo || null,
        name: msg.name,
        userId: msg.userId,
        dp: msg.dp || "",
        edited: false,
        sequenceNumber: msg.sequenceNumber || 0,
        readBy: [],
        deliveredTo: msg.deliveredTo || [],
        clientMessageId: msg.clientMessageId || null,
        createdAt: msg.createdAt,
      };

      // Update latest sequence
      if (msg.sequenceNumber > latestSeqRef.current) {
        latestSeqRef.current = msg.sequenceNumber;
      }

      const cmid = msg.clientMessageId;
      if (detachedRef.current) {
        // An older page is on screen: appending here would put this message straight after
        // old ones as if nothing lay between. Count it; "Back to latest" loads it.
        if (msg.userId !== userId) {
          setUnreadCount((c) => c + 1);
          if (msg.id) socket.emit("messageDelivered", { messageId: msg.id, chatroomId });
        }
        return;
      }
      setMessages((prev) => {
        // Idempotency: the ack path or a re-registered handler may deliver the
        // same echo twice — never append a message _id we already hold.
        if (prev.some((m) => m._id === mapped._id && !m._pending)) return prev;
        // If a pending optimistic message exists with same clientMessageId
        // (or the ack already stamped the real _id), replace it in place.
        const idx = prev.findIndex(
          (m) => (cmid && m.clientMessageId === cmid) || m._id === mapped._id
        );
        if (idx !== -1) {
          const next = [...prev];
          next[idx] = mapped;
          return next;
        }
        return [...prev, mapped];
      });

      // Update delivery status
      if (cmid) {
        setDeliveryStatus((prev) => ({ ...prev, [cmid]: "sent" }));
      }

      if (isAtBottomRef.current) {
        setTimeout(() => scrollToBottom(), 50);
        // Auto read receipt when at bottom
        if (socket?.connected && msg.sequenceNumber) {
          socket.emit("markRead", { chatroomId, upToSequence: msg.sequenceNumber });
        }
      } else {
        setUnreadCount((c) => c + 1);
      }

      // Emit delivery receipt for others' messages
      if (msg.userId !== userId && msg.id) {
        socket.emit("messageDelivered", { messageId: msg.id, chatroomId });
      }

      if (document.hidden && msg.userId !== userId) {
        notificationService.showMessageNotification(msg.name, msg.message || "Sent a file", chatroomName);
      }
    };

    const handleDeliveryUpdate = ({ messageId, deliveredTo }: { messageId: string; deliveredTo: string[] }) => {
      setMessages((prev) =>
        prev.map((m) => m._id === messageId ? { ...m, deliveredTo } : m)
      );
    };

    const handleMessagesRead = ({ userId: readerId, upToSequence }: {
      userId: string;
      chatroomId: string;
      upToSequence: number | null;
      readAt: string;
    }) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (
            upToSequence == null || (m.sequenceNumber != null && m.sequenceNumber <= upToSequence)
          ) {
            const alreadyRead = m.readBy?.some((r) => r.user === readerId);
            if (!alreadyRead) {
              return { ...m, readBy: [...(m.readBy || []), { user: readerId, readAt: new Date().toISOString() }] };
            }
          }
          return m;
        })
      );
    };

    const handleUserTyping = (data: { userId: string; name: string; chatroomId: string }) => {
      if (data.chatroomId !== chatroomId || data.userId === userId) return;
      setTypingUsers((prev) => {
        if (prev.find((u) => u.userId === data.userId)) return prev;
        return [...prev, { userId: data.userId, name: data.name }];
      });
    };

    const handleStopTyping = (data: { userId: string; chatroomId: string }) => {
      if (data.chatroomId === chatroomId) {
        setTypingUsers((prev) => prev.filter((u) => u.userId !== data.userId));
      }
    };

    const handleEdited = ({ messageId, newText }: { messageId: string; newText: string }) => {
      setMessages((prev) => prev.map((m) => m._id === messageId ? { ...m, message: newText, edited: true } : m));
    };

    const handleDeleted = ({ messageId }: { messageId: string }) => {
      setMessages((prev) => prev.filter((m) => m._id !== messageId));
    };

    const handleReactionUpdated = ({ messageId, reactions }: { messageId: string; reactions: ReactionEntry[] }) => {
      setMessages((prev) => prev.map((m) => m._id === messageId ? { ...m, reactions } : m));
    };

    const handlePinned = ({ messageId, pinned }: { messageId: string; pinned: boolean }) => {
      setMessages((prev) => prev.map((m) => m._id === messageId ? { ...m, pinned } : m));
      loadPinned();
    };

    const handleRoster = ({ total, users }: { total: number; users: OnlineUserPublic[] }) => {
      setOnlineUsers(users);
      setOnlineTotal(total);
    };

    socket.on("newMessage", handleNewMessage);
    socket.on("messageDeliveryUpdate", handleDeliveryUpdate);
    socket.on("messagesRead", handleMessagesRead);
    socket.on("userTyping", handleUserTyping);
    socket.on("userStopTyping", handleStopTyping);
    socket.on("onlineUsers", handleRoster);
    socket.on("messageEdited", handleEdited);
    socket.on("messageDeleted", handleDeleted);
    socket.on("reactionUpdated", handleReactionUpdated);
    socket.on("messagePinned", handlePinned);

    return () => {
      socket.off("newMessage", handleNewMessage);
      socket.off("messageDeliveryUpdate", handleDeliveryUpdate);
      socket.off("messagesRead", handleMessagesRead);
      socket.off("userTyping", handleUserTyping);
      socket.off("userStopTyping", handleStopTyping);
      socket.off("onlineUsers", handleRoster);
      socket.off("messageEdited", handleEdited);
      socket.off("messageDeleted", handleDeleted);
      socket.off("reactionUpdated", handleReactionUpdated);
      socket.off("messagePinned", handlePinned);
    };
  }, [socket, chatroomId, userId, chatroomName, scrollToBottom, loadPinned]);

  useEffect(() => {
    if (!socket) return;
    socket.emit("joinRoom", { chatroomId });
    return () => { socket.emit("leaveRoom", { chatroomId }); };
  }, [socket, chatroomId]);

  // What each in-flight/failed bubble was sent with, so a retry resends the exact same payload.
  const retryInputsRef = useRef(new Map<string, SendInput>());

  /**
   * Hand a message to the delivery hook and reconcile the optimistic bubble
   * with whatever comes back. Every terminal error gets a readable toast; a
   * refusal that a retry can't fix (kicked from the room, invalid content)
   * removes the bubble, anything else leaves it marked failed with tap-to-retry.
   */
  const deliver = useCallback(
    async (clientMessageId: string, input: SendInput) => {
      const dropStatus = () =>
        setDeliveryStatus((prev) => { const n = { ...prev }; delete n[clientMessageId]; return n; });
      try {
        const result = await sendWithGuarantee(input);
        if ("queued" in result && result.queued) {
          // Offline — keep optimistic bubble, show queued status
          setDeliveryStatus((prev) => ({ ...prev, [clientMessageId]: "queued" }));
          return;
        }
        if (result.ok) {
          retryInputsRef.current.delete(clientMessageId);
          return;
        }
        if ("error" in result) {
          makeToast("error", sendErrorMessage(result.error));
          if (isRetryableSendError(result.error)) {
            setDeliveryStatus((prev) => ({ ...prev, [clientMessageId]: "failed" }));
          } else {
            setMessages((prev) => prev.filter((m) => m.clientMessageId !== clientMessageId));
            dropStatus();
            retryInputsRef.current.delete(clientMessageId);
          }
        }
      } catch {
        // enqueue/IndexedDB failure or a thrown transport error: keep the text, offer a retry
        makeToast("error", sendErrorMessage(undefined));
        setDeliveryStatus((prev) => ({ ...prev, [clientMessageId]: "failed" }));
      }
    },
    [sendWithGuarantee]
  );

  // Send text message — uses delivery hook (ACK + retry + offline queue)
  const sendMessage = useCallback(async (e?: FormEvent) => {
    e?.preventDefault();
    const text = newMessage.trim();
    if (!text) return;

    // Sending from an older page: go back to the newest messages first, so the bubble
    // lands where the message will really be.
    if (detachedRef.current) await returnToLatest(false);

    const clientMessageId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    const msgMentions = mentions;

    // Optimistic UI — add a pending bubble immediately
    const optimistic: ChatMessage = {
      _id: clientMessageId,
      _pending: true,
      type: "text",
      message: text,
      name: user?.name || "You",
      userId,
      dp: user?.dp || "",
      reactions: [],
      replyTo: replyTo ? { ...replyTo } : null,
      sequenceNumber: 0,
      clientMessageId,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setDeliveryStatus((prev) => ({ ...prev, [clientMessageId]: "sending" }));

    setNewMessage("");
    setReplyTo(null);
    setExpiresIn(null);
    setMentions([]); // reset composer mentions after send
    if (typingTimeoutRef.current) { clearTimeout(typingTimeoutRef.current); }
    socket?.emit("stopTyping", { chatroomId });
    setTimeout(() => scrollToBottom(), 50);
    inputRef.current?.focus();

    const input = {
      message: text,
      replyTo: replyTo ? { messageId: replyTo.messageId, preview: replyTo.preview, senderName: replyTo.senderName } : undefined,
      expiresIn: expiresIn || undefined,
      clientMessageId,
      ...(msgMentions.length > 0 ? { mentions: msgMentions } : {}),
    };
    retryInputsRef.current.set(clientMessageId, input);
    await deliver(clientMessageId, input);
  }, [newMessage, socket, chatroomId, replyTo, expiresIn, mentions, userId, user, deliver, scrollToBottom, returnToLatest]);

  /** Tap-to-retry on a failed bubble: same clientMessageId, so the server dedupes any double delivery. */
  const retrySend = useCallback(
    (msg: ChatMessage) => {
      const cmid = msg.clientMessageId;
      if (!cmid) return;
      const input = retryInputsRef.current.get(cmid) ?? { message: msg.message, replyTo: msg.replyTo ?? undefined, clientMessageId: cmid };
      setDeliveryStatus((prev) => ({ ...prev, [cmid]: "sending" }));
      void deliver(cmid, input);
    },
    [deliver]
  );

  const sendFile = (fileData: Omit<ChatroomFileMessagePayload, "chatroomId" | "replyTo">) => {
    if (!socket) return;
    socket.emit("chatroomFileMessage", { chatroomId, ...fileData, replyTo: replyTo ?? undefined });
    setReplyTo(null);
  };

  const sendLocation = ({ lat, lng }: { lat: number; lng: number }) => {
    if (!socket) return;
    // NOTE: `message` is not part of ChatroomFileMessagePayload but the server accepts it — cast keeps runtime behavior.
    socket.emit("chatroomFileMessage", {
      chatroomId,
      type: "location",
      lat,
      lng,
      message: "📍 Location",
      replyTo: replyTo ?? undefined,
    } as ChatroomFileMessagePayload);
    setReplyTo(null);
  };

  const handleTyping = () => {
    if (!socket) return;
    socket.emit("typing", { chatroomId });
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => socket.emit("stopTyping", { chatroomId }), 2000);
  };

  const handleSaveEdit = async (messageId: string, newText: string) => {
    try {
      await api.put(`/api/v1/chatrooms/messages/${messageId}`, { message: newText });
      setMessages((prev) => prev.map((m) => m._id === messageId ? { ...m, message: newText, edited: true } : m));
      socket?.emit("messageEdited", { chatroomId, messageId, newText });
      setEditingId(null);
      makeToast("success", "Message updated");
    } catch (err) {
      makeToast("error", apiErrorMessage(err, "Failed to edit"));
    }
  };

  const handleConfirmDelete = async (messageId: string) => {
    try {
      await api.delete(`/api/v1/chatrooms/messages/${messageId}`);
      setMessages((prev) => prev.filter((m) => m._id !== messageId));
      socket?.emit("messageDeleted", { chatroomId, messageId });
      setDeleteTarget(null);
      makeToast("success", "Message deleted");
    } catch (err) {
      makeToast("error", apiErrorMessage(err, "Failed to delete"));
    }
  };

  const handleReact = async (messageId: string, emoji: string) => {
    try {
      const res = await api.post(`/api/v1/chatrooms/messages/${messageId}/react`, { emoji });
      const reactions = res.data.reactions as ReactionEntry[];
      setMessages((prev) => prev.map((m) => m._id === messageId ? { ...m, reactions } : m));
      socket?.emit("reactionToggled", { chatroomId, messageId, reactions });
    } catch (err) {
      makeToast("error", apiErrorMessage(err, "Couldn't update reaction"));
    }
  };

  const handlePin = async (messageId: string) => {
    try {
      const res = await api.post(`/api/v1/chatrooms/messages/${messageId}/pin`);
      const pinned = res.data.pinned as boolean;
      setMessages((prev) => prev.map((m) => m._id === messageId ? { ...m, pinned } : m));
      socket?.emit("messagePinned", { chatroomId, messageId, pinned });
      loadPinned();
      makeToast("success", pinned ? "Message pinned" : "Message unpinned");
    } catch (err) {
      makeToast("error", apiErrorMessage(err, "Couldn't pin the message"));
    }
  };

  const displayedMessages = searchResults !== null ? searchResults : messages;

  return (
    <div className="flex h-[calc(100dvh-72px)]" style={{ background: "linear-gradient(135deg, #0f0f1a 0%, #1a1030 40%, #0d1a2e 100%)" }}>
      {/* Online users sidebar */}
      <aside
        className={`${showSidebar ? "translate-x-0" : "-translate-x-full md:translate-x-0"} fixed md:relative z-30 w-64 h-full border-r border-gray-700/50 flex flex-col transition-transform duration-300 bg-gray-900/80 backdrop-blur-sm`}
      >
        <OnlineUsersSidebar onlineUsers={onlineUsers} onlineTotal={onlineTotal} currentUserId={userId} />
      </aside>

      {showSidebar && (
        <div className="fixed inset-0 bg-black/50 z-20 md:hidden" onClick={() => setShowSidebar(false)} />
      )}

      {/* Main chat */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Header */}
        <div className="bg-gray-900/90 backdrop-blur-sm border-b border-gray-700/50 px-4 py-3 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <Link to="/dashboard" className="p-2 hover:bg-gray-700 rounded-xl transition-colors" aria-label="Back">
              <ArrowLeftIcon className="w-5 h-5 text-gray-400" />
            </Link>
            <div>
              {/* Rooms are deliberately server-readable (AI features, search —
                  see ADR-0004); only DMs are E2EE. Never claim otherwise here. */}
              <h1 className="text-base font-semibold text-white flex items-center gap-1.5">
                {chatroomName}
              </h1>
              <p className="text-xs text-gray-500">
                {onlineTotal} online · exactly-once delivery
                {pendingCount > 0 && (
                  <span className="text-yellow-400 ml-2">· {pendingCount} sending…</span>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1">
            {showSearch ? (
              <MessageSearchBar
                modes={searchModes}
                onSearch={handleSearch}
                onClose={() => { setShowSearch(false); setSearchResults(null); setSearchQuery(""); closeRoomSearch(); }}
              />
            ) : (
              <button
                onClick={() => setShowSearch(true)}
                className="p-2 hover:bg-gray-700 rounded-xl text-gray-400 hover:text-white transition-colors"
                title="Search messages"
                aria-label="Search messages"
              >
                <MagnifyingGlassIcon className="w-5 h-5" />
              </button>
            )}
            <button
              onClick={() => setShowMembers(true)}
              className="p-2 hover:bg-gray-700 rounded-xl text-gray-400 hover:text-white transition-colors"
              title="Room members"
              aria-label="Room members"
            >
              <UserGroupIcon className="w-5 h-5" />
            </button>
            <button
              onClick={() => setShowAI((v) => !v)}
              className={`p-2 hover:bg-gray-700 rounded-xl transition-colors ${showAI ? "text-violet-400 bg-violet-500/10" : "text-gray-400"}`}
              title="AI Co-Pilot"
              aria-label="AI Co-Pilot"
              aria-pressed={showAI}
            >
              <SparklesIcon className="w-5 h-5" />
            </button>
            <button
              className="md:hidden p-2 hover:bg-gray-700 rounded-xl"
              onClick={() => setShowSidebar(!showSidebar)}
              aria-label="Online users"
              aria-expanded={showSidebar}
            >
              <UsersIcon className="w-5 h-5 text-gray-400" />
            </button>
            <div className="hidden sm:flex items-center gap-1.5 px-2">
              {isConnected ? (
                <>
                  <SignalIcon className="w-4 h-4 text-green-400" />
                  <span className="text-xs text-gray-400">Connected</span>
                </>
              ) : (
                <>
                  <SignalSlashIcon className="w-4 h-4 text-red-400 animate-pulse" />
                  <span className="text-xs text-red-400">Offline — messages queued</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Pinned messages banner */}
        <PinnedMessages messages={pinnedMessages} onUnpin={handlePin} />

        {/* Messages area — MessageList owns the scrollable element (virtualized) */}
        <div
          className="flex-1 relative min-h-0"
          style={{
            backgroundImage: `radial-gradient(ellipse at 20% 50%, rgba(120,60,200,0.04) 0%, transparent 60%),
              radial-gradient(ellipse at 80% 20%, rgba(60,100,200,0.04) 0%, transparent 60%)`,
          }}
        >
          {/* Overlay (not in scroll flow, so it never shifts virtual rows) */}
          {isLoadingMore && (
            <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10">
              <span className="text-xs text-gray-400 bg-gray-800/80 border border-gray-700/50 px-3 py-1 rounded-full">
                Loading older messages…
              </span>
            </div>
          )}

          {isJumping && (
            <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10">
              <span className="text-xs text-gray-400 bg-gray-800/80 border border-gray-700/50 px-3 py-1 rounded-full">
                Finding that message…
              </span>
            </div>
          )}

          {isDetached && !isJumping && searchResults === null && (
            <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10">
              <span className="flex items-center gap-2 text-xs text-gray-300 bg-gray-800/90 border border-amber-400/40 pl-3 pr-1 py-1 rounded-full shadow-lg">
                Viewing older messages
                <button
                  type="button"
                  onClick={() => void returnToLatest(true)}
                  className="rounded-full bg-violet-600 px-2.5 py-0.5 font-medium text-white hover:bg-violet-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300"
                >
                  Back to latest
                </button>
              </span>
            </div>
          )}

          {roomSearch && (
            <RoomSearchResults
              state={roomSearch}
              onClose={closeRoomSearch}
              onJump={(hit) => {
                closeRoomSearch();
                void jumpToSequence(hit.sequenceNumber);
              }}
            />
          )}

          <div className="sr-only" role="status" aria-live="polite">
            {jumpAnnouncement}
          </div>

          {searchResults !== null && (
            <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10">
              <span className="text-xs text-gray-500 bg-gray-800/80 px-3 py-1 rounded-full border border-gray-700/50">
                {searchResults.length} result{searchResults.length !== 1 ? "s" : ""} for "{searchQuery}"
              </span>
            </div>
          )}

          <MessageList
            ref={listRef}
            className="h-full overflow-y-auto px-4 sm:px-6 py-4"
            messages={displayedMessages}
            isLoading={isLoadingMessages}
            currentUserId={userId}
            editingId={editingId}
            onStartEdit={(id: string) => setEditingId(id)}
            onSaveEdit={handleSaveEdit}
            onCancelEdit={() => setEditingId(null)}
            onDeleteRequest={(msg: ChatMessage) => setDeleteTarget(msg)}
            onReply={(msg: ChatMessage) => setReplyTo({ messageId: msg._id, preview: msg.message?.slice(0, 80) || "File", senderName: msg.name })}
            onPin={handlePin}
            onReact={handleReact}
            onRetry={retrySend}
            typingUsers={typingUsers}
            searchQuery={searchQuery}
            deliveryStatus={deliveryStatus}
            onScrollMeta={handleScrollMeta}
            highlightedId={highlightId}
          />

          <ScrollToBottomFAB
            visible={showFAB}
            unread={unreadCount}
            onClick={() => (detachedRef.current ? void returnToLatest(true) : scrollToBottom())}
          />
        </div>

        {/* Message input */}
        <MessageInput
          value={newMessage}
          onChange={(e: { target: { value: string } }) => setNewMessage(e.target.value)}
          onSubmit={sendMessage}
          onTyping={handleTyping}
          onSendFile={sendFile}
          onSendVoice={sendFile}
          onSendLocation={sendLocation}
          disabled={false}
          inputRef={inputRef}
          replyTo={replyTo}
          onCancelReply={() => setReplyTo(null)}
          expiresIn={expiresIn}
          onExpiresInChange={setExpiresIn}
          onOpenAI={() => setShowAI((v) => !v)}
          chatroomId={chatroomId}
          onMentionsChange={setMentions}
        />
      </div>

      <AICoPilot
        chatroomId={chatroomId}
        transcript={messages
          .filter((m) => m.type === "text" && typeof m.message === "string" && m.message.trim().length > 0)
          .map((m) => ({ who: m.name ?? "?", text: m.message }))}
        knownNames={onlineUsers.map((u) => u.name).filter((n): n is string => typeof n === "string")}
        isOpen={showAI}
        onClose={() => setShowAI(false)}
        onSelectSuggestion={(text: string) => setNewMessage(text)}
        onJumpToMessage={(sequenceNumber) => void jumpToSequence(sequenceNumber)}
      />

      <RoomMembersPanel
        chatroomId={chatroomId}
        isOpen={showMembers}
        onClose={() => setShowMembers(false)}
        onLeft={() => navigate("/dashboard")}
      />

      {deleteTarget && (
        <MessageDelete
          messageId={deleteTarget._id}
          messagePreview={deleteTarget.message?.slice(0, 80)}
          onDelete={handleConfirmDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
};

export default ChatroomPage;
