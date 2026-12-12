/**
 * Command palette (Ctrl/Cmd+K): one box for commands, rooms, people and messages.
 *
 * Where a typed query goes depends on the scope shown under the box, and the palette always
 * says which is in force:
 *  - "Everywhere": room messages are searched by the server, so the text typed is sent to
 *    it; direct messages are still searched on this device.
 *  - "This device only": only the on-device index of decrypted direct messages is searched.
 *    Nothing typed leaves the browser. This is the default on the direct-messages page and
 *    the only scope when the server offers no room search.
 * Commands, rooms and people are always filtered locally from lists already loaded.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowRightOnRectangleIcon,
  ChatBubbleLeftRightIcon,
  EnvelopeIcon,
  HashtagIcon,
  HomeIcon,
  MagnifyingGlassIcon,
  MoonIcon,
  PlusIcon,
  SparklesIcon,
  SunIcon,
  UserIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import api from "../services/api";
import {
  SEARCH_MAX_CHARS,
  SEARCH_MIN_CHARS,
  aiErrorFrom,
  searchRoomMessages,
  type AiStreamError,
  type SearchHit,
  type SearchMode,
} from "../services/aiApi";
import { searchMessages } from "../search/searchClient";
import { useAiStatus } from "../hooks/useAiStatus";
import { useDialog } from "../hooks/useDialog";
import { useTheme } from "../contexts/ThemeContext";
import { aiErrorMessage } from "../utils/errorMessages";
import { formatTime } from "../utils/helpers";
import type { PaletteScope } from "../utils/appBus";
import { MatchBadge } from "./ai/RoomSearchResults";
import { describeSearchMode } from "./ai/searchLabels";

const ROOM_SEARCH_DEBOUNCE_MS = 250;
const DEVICE_SEARCH_DEBOUNCE_MS = 150;
const LIST_LIMIT = 6;

interface PaletteRoom {
  id: string;
  name: string;
  unread: number;
}

interface PalettePerson {
  conversationId: string;
  name: string;
  dp?: string;
}

interface DeviceHit {
  id: string;
  convId: string;
  text: string;
  ts: number;
  peerName: string;
  peerDp?: string;
}

interface PaletteOption {
  key: string;
  group: string;
  run: () => void;
  content: ReactNode;
}

interface CommandPaletteProps {
  /** Scope to open in; omitted, the palette picks from the current page. */
  initialScope?: PaletteScope;
  /** True when the palette was opened from the direct-messages page. */
  onDirectMessages: boolean;
  onClose: () => void;
  onLogout: () => void;
  onOpenAssistant: () => void;
}

const matches = (label: string, words: string[]) => {
  const haystack = label.toLowerCase();
  return words.every((word) => haystack.includes(word));
};

function Row({ icon, title, detail, trailing }: { icon: ReactNode; title: string; detail?: string; trailing?: ReactNode }) {
  return (
    <>
      <span
        aria-hidden="true"
        className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary-500/20 text-xs font-semibold text-primary-300"
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-medium text-white">{title}</span>
          {trailing && <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-gray-500">{trailing}</span>}
        </span>
        {detail && <span className="mt-0.5 block truncate text-xs text-gray-400">{detail}</span>}
      </span>
    </>
  );
}

const CommandPalette = ({ initialScope, onDirectMessages, onClose, onLogout, onOpenAssistant }: CommandPaletteProps) => {
  const navigate = useNavigate();
  const { isDarkMode, toggleTheme } = useTheme();
  const ai = useAiStatus();
  const serverSearch = ai.has("search");
  const { ref: dialogRef, dialogProps } = useDialog(onClose, "command-palette-title");

  const [term, setTerm] = useState("");
  // What the user picked; until then the page decides. Never "everywhere" without server search.
  const [pickedScope, setPickedScope] = useState<PaletteScope | undefined>(initialScope);
  const scope: PaletteScope = !serverSearch ? "device" : (pickedScope ?? (onDirectMessages ? "device" : "everywhere"));

  const [rooms, setRooms] = useState<PaletteRoom[]>([]);
  const [people, setPeople] = useState<PalettePerson[]>([]);
  const [deviceHits, setDeviceHits] = useState<DeviceHit[] | null>(null);
  const [deviceSearching, setDeviceSearching] = useState(false);
  const [roomHits, setRoomHits] = useState<SearchHit[] | null>(null);
  const [roomMode, setRoomMode] = useState<SearchMode | null>(null);
  const [roomSearching, setRoomSearching] = useState(false);
  const [roomError, setRoomError] = useState<AiStreamError | null>(null);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const query = term.trim();
  const searchable = query.length >= SEARCH_MIN_CHARS;

  // Rooms and conversations: the lists the app already shows elsewhere, loaded once per opening
  useEffect(() => {
    let cancelled = false;
    void api
      .get("/api/v1/chatrooms")
      .then((res) => {
        if (cancelled) return;
        const rows = res.data as Array<{ id: string; name: string; unreadCount?: number }>;
        setRooms(rows.map((r) => ({ id: r.id, name: r.name, unread: r.unreadCount ?? 0 })));
      })
      .catch(() => {});
    void api
      .get("/api/v1/conversations")
      .then((res) => {
        if (cancelled) return;
        const rows = res.data as Array<{ id: string; participant: { name: string; dp?: string } | null }>;
        setPeople(
          rows
            .filter((c) => c.participant)
            .map((c) => ({ conversationId: c.id, name: c.participant!.name, dp: c.participant!.dp }))
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Direct messages: the on-device index only. This never makes a network request.
  useEffect(() => {
    if (!searchable) {
      setDeviceHits(null);
      setDeviceSearching(false);
      return;
    }
    setDeviceSearching(true);
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchMessages(query, { limit: scope === "device" ? 40 : 8 }).then((hits) => {
        if (cancelled) return;
        const byConv = new Map(people.map((p) => [p.conversationId, p]));
        setDeviceHits(
          hits.map((h) => {
            const peer = byConv.get(h.convId);
            return { id: h.id, convId: h.convId, text: h.text, ts: h.ts, peerName: peer?.name ?? "Unknown conversation", peerDp: peer?.dp };
          })
        );
        setDeviceSearching(false);
      });
    }, DEVICE_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, searchable, people, scope]);

  // Room messages: sent to the server, and only in the "everywhere" scope
  useEffect(() => {
    setRoomError(null);
    if (scope !== "everywhere" || !searchable) {
      setRoomHits(null);
      setRoomMode(null);
      setRoomSearching(false);
      return;
    }
    setRoomSearching(true);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchRoomMessages({ q: query.slice(0, SEARCH_MAX_CHARS), mode: "hybrid", limit: 10 }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setRoomHits(result.hits);
          setRoomMode(result.mode);
          setRoomSearching(false);
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setRoomHits([]);
          setRoomMode(null);
          setRoomError(aiErrorFrom(err));
          setRoomSearching(false);
        });
    }, ROOM_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, searchable, scope]);

  const hasUnread = rooms.some((r) => r.unread > 0);
  const canCatchUp = ai.has("catch-up") && hasUnread;
  const canAssist = ai.has("assistant");

  const options = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const go = (action: () => void) => () => {
      onClose();
      action();
    };
    const iconClass = "h-4 w-4";
    const commands: Array<{ id: string; label: string; icon: ReactNode; run: () => void; show?: boolean }> = [
      { id: "dashboard", label: "Go to dashboard", icon: <HomeIcon className={iconClass} aria-hidden="true" />, run: go(() => navigate("/dashboard")) },
      { id: "messages", label: "Go to direct messages", icon: <EnvelopeIcon className={iconClass} aria-hidden="true" />, run: go(() => navigate("/messages")) },
      { id: "profile", label: "Go to profile", icon: <UserIcon className={iconClass} aria-hidden="true" />, run: go(() => navigate("/profile")) },
      {
        id: "create-room",
        label: "Create a room",
        icon: <PlusIcon className={iconClass} aria-hidden="true" />,
        run: go(() => navigate("/dashboard", { state: { createRoom: true } })),
      },
      {
        id: "catch-up",
        label: "Catch me up on unread rooms",
        icon: <SparklesIcon className={iconClass} aria-hidden="true" />,
        run: go(() => navigate("/dashboard", { state: { catchUp: true } })),
        show: canCatchUp,
      },
      {
        id: "assistant",
        label: "Open the assistant",
        icon: <ChatBubbleLeftRightIcon className={iconClass} aria-hidden="true" />,
        run: go(onOpenAssistant),
        show: canAssist,
      },
      {
        id: "theme",
        label: isDarkMode ? "Switch to light theme" : "Switch to dark theme",
        icon: isDarkMode ? <SunIcon className={iconClass} aria-hidden="true" /> : <MoonIcon className={iconClass} aria-hidden="true" />,
        run: go(toggleTheme),
      },
      { id: "sign-out", label: "Sign out", icon: <ArrowRightOnRectangleIcon className={iconClass} aria-hidden="true" />, run: go(onLogout) },
    ];

    const list: PaletteOption[] = [];
    for (const command of commands) {
      if (command.show === false || !matches(command.label, words)) continue;
      list.push({ key: `command-${command.id}`, group: "Commands", run: command.run, content: <Row icon={command.icon} title={command.label} /> });
    }
    for (const room of rooms.filter((r) => matches(r.name, words)).slice(0, LIST_LIMIT)) {
      list.push({
        key: `room-${room.id}`,
        group: "Rooms",
        run: go(() => navigate(`/chatroom/${room.id}`)),
        content: (
          <Row
            icon={<HashtagIcon className={iconClass} aria-hidden="true" />}
            title={room.name}
            trailing={room.unread > 0 ? `${room.unread} unread` : undefined}
          />
        ),
      });
    }
    for (const person of people.filter((p) => matches(p.name, words)).slice(0, LIST_LIMIT)) {
      list.push({
        key: `person-${person.conversationId}`,
        group: "People",
        run: go(() => navigate(`/messages/${person.conversationId}`)),
        content: (
          <Row
            icon={person.dp ? <img src={person.dp} alt="" className="h-full w-full object-cover" /> : person.name.slice(0, 2).toUpperCase()}
            title={person.name}
            detail="Direct message"
          />
        ),
      });
    }
    for (const hit of roomHits ?? []) {
      list.push({
        key: `room-message-${hit.messageId}`,
        group: "Room messages",
        run: go(() => navigate(`/chatroom/${hit.roomId}`, { state: { jumpToSeq: hit.sequenceNumber } })),
        content: (
          <Row
            icon={<HashtagIcon className={iconClass} aria-hidden="true" />}
            title={`${hit.sender} in ${hit.roomName}`}
            detail={hit.snippet}
            trailing={
              <>
                <MatchBadge matched={hit.matched} />
                {formatTime(hit.createdAt)}
              </>
            }
          />
        ),
      });
    }
    for (const hit of deviceHits ?? []) {
      list.push({
        key: `dm-message-${hit.id}`,
        group: "Direct messages",
        run: go(() => navigate(`/messages/${hit.convId}`)),
        content: (
          <Row
            icon={hit.peerDp ? <img src={hit.peerDp} alt="" className="h-full w-full object-cover" /> : hit.peerName.slice(0, 2).toUpperCase()}
            title={hit.peerName}
            detail={hit.text}
            trailing={formatTime(hit.ts)}
          />
        ),
      });
    }
    return list;
  }, [query, rooms, people, roomHits, deviceHits, canCatchUp, canAssist, isDarkMode, toggleTheme, navigate, onClose, onLogout, onOpenAssistant]);

  // A new query or scope starts again from the top result
  useEffect(() => setActive(0), [query, scope]);
  const activeIndex = options.length === 0 ? -1 : Math.min(active, options.length - 1);
  const activeKey = activeIndex >= 0 ? options[activeIndex]!.key : undefined;

  useEffect(() => {
    if (!activeKey) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-option-key="${activeKey}"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [activeKey]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (options.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((activeIndex + step + options.length) % options.length);
    } else if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      if (options.length > 0) setActive(e.key === "PageDown" ? options.length - 1 : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeIndex >= 0) options[activeIndex]!.run();
    }
  };

  const searching = searchable && (deviceSearching || roomSearching);
  const groups: Array<{ name: string; options: PaletteOption[] }> = [];
  for (const option of options) {
    const last = groups[groups.length - 1];
    if (last && last.name === option.group) last.options.push(option);
    else groups.push({ name: option.group, options: [option] });
  }

  let announcement = "";
  if (searching) announcement = "Searching…";
  else if (options.length === 0) announcement = "No results.";
  else announcement = `${options.length} result${options.length === 1 ? "" : "s"}. Use the up and down arrow keys to choose, Enter to open.`;

  const noDeviceMatches = searchable && !deviceSearching && (deviceHits?.length ?? 0) === 0;
  const optionId = (key: string) => `palette-option-${key}`;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-[10vh] backdrop-blur-sm"
        onClick={onClose}
      >
        <motion.div
          ref={dialogRef}
          {...dialogProps}
          initial={{ scale: 0.95, opacity: 0, y: -10 }}
          animate={{ scale: 1, opacity: 1, y: 0 }}
          exit={{ scale: 0.95, opacity: 0, y: -10 }}
          className="flex max-h-[76vh] w-full max-w-xl flex-col rounded-2xl border border-gray-700 bg-gray-800 shadow-2xl outline-none"
          onClick={(e) => e.stopPropagation()}
        >
          <h2 id="command-palette-title" className="sr-only">
            Search and commands
          </h2>
          <div className="flex shrink-0 items-center gap-2 border-b border-gray-700 p-4">
            <MagnifyingGlassIcon className="h-5 w-5 shrink-0 text-gray-500" aria-hidden="true" />
            <input
              autoFocus
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls="command-palette-list"
              aria-autocomplete="list"
              aria-activedescendant={activeKey ? optionId(activeKey) : undefined}
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              onKeyDown={onKeyDown}
              maxLength={SEARCH_MAX_CHARS}
              placeholder="Search or type a command…"
              aria-label="Search all direct messages, rooms, people and commands"
              className="flex-1 bg-transparent text-sm text-white placeholder-gray-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-gray-500 transition-colors hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
              aria-label="Close"
            >
              <XMarkIcon className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {serverSearch && (
            <fieldset className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-gray-700 px-4 py-2 text-xs text-gray-300">
              <legend className="sr-only">Where to search for messages</legend>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="palette-scope"
                  checked={scope === "everywhere"}
                  onChange={() => setPickedScope("everywhere")}
                  className="h-3.5 w-3.5 border-gray-500 bg-gray-800 text-violet-500 focus:ring-2 focus:ring-violet-400"
                />
                Everywhere
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="palette-scope"
                  checked={scope === "device"}
                  onChange={() => setPickedScope("device")}
                  className="h-3.5 w-3.5 border-gray-500 bg-gray-800 text-violet-500 focus:ring-2 focus:ring-violet-400"
                />
                This device only
              </label>
              <p className="w-full text-[11px] leading-snug text-gray-500" data-testid="palette-scope-note">
                {scope === "everywhere"
                  ? "Room messages are searched on the server, so what you type is sent to it. Direct messages are searched on this device."
                  : "Only direct messages decrypted on this device are searched. Nothing you type is sent anywhere."}
              </p>
            </fieldset>
          )}

          <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {announcement}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto" ref={listRef}>
            <div id="command-palette-list" role="listbox" aria-label="Results">
              {groups.map((group) => (
                <div key={group.name} role="group" aria-labelledby={`palette-group-${group.name.replace(/\s+/g, "-")}`}>
                  <p
                    id={`palette-group-${group.name.replace(/\s+/g, "-")}`}
                    className="px-4 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wide text-gray-500"
                  >
                    {group.name}
                    {group.name === "Room messages" && roomMode && (
                      <span className="ml-2 font-normal normal-case tracking-normal">{describeSearchMode("hybrid", roomMode)}</span>
                    )}
                    {group.name === "Direct messages" && (
                      <span className="ml-2 font-normal normal-case tracking-normal">Found on this device.</span>
                    )}
                  </p>
                  {group.options.map((option) => {
                    const selected = option.key === activeKey;
                    return (
                      <button
                        key={option.key}
                        type="button"
                        role="option"
                        id={optionId(option.key)}
                        data-option-key={option.key}
                        aria-selected={selected}
                        tabIndex={-1}
                        onClick={option.run}
                        onMouseMove={() => setActive(options.indexOf(option))}
                        className={`flex w-full items-start gap-3 border-b border-gray-700/40 px-4 py-2.5 text-left transition-colors ${
                          selected ? "bg-violet-500/20 ring-1 ring-inset ring-violet-400/60" : "hover:bg-gray-700/50"
                        }`}
                      >
                        {option.content}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            {roomError && (
              <p role="alert" className="px-4 py-3 text-xs text-red-200">
                Room messages could not be searched. {aiErrorMessage(roomError.code, roomError.message || "Please try again.")}
              </p>
            )}

            {searching && options.length === 0 && (
              <div className="flex justify-center py-8">
                <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary-400 border-t-transparent" aria-hidden="true" />
              </div>
            )}

            {!searchable ? (
              <p className="p-6 text-center text-sm text-gray-500">
                {scope === "device"
                  ? "Type at least 2 characters. This only finds messages already decrypted on this device — the server never sees what you type here, and never could."
                  : "Type at least 2 characters to search messages."}
              </p>
            ) : scope === "device" && noDeviceMatches ? (
              <p className="p-6 text-center text-sm text-gray-500">
                No matches on this device. Conversations you haven't opened here yet aren't indexed — open one to search inside it.
              </p>
            ) : (
              !searching && options.length === 0 && <p className="p-6 text-center text-sm text-gray-500">Nothing matched.</p>
            )}
          </div>

          <p className="shrink-0 border-t border-gray-700 px-4 py-2 text-[10px] text-gray-500" aria-hidden="true">
            ↑ ↓ to move · Enter to open · Esc to close
          </p>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
};

export default CommandPalette;
