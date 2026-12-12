/**
 * "Catch me up": one digest per room with unread messages, shown as each one arrives.
 *
 * The unread room messages are read by this app's server and summarised by the model
 * server the operator runs. Direct messages are end-to-end encrypted and are never part
 * of this. Mentions come from the database, not from the model.
 */
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowRightIcon,
  AtSymbolIcon,
  CheckIcon,
  ExclamationTriangleIcon,
  SparklesIcon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useDialog } from "../../hooks/useDialog";
import { useStreamTurns } from "../../hooks/useStreamTurns";
import { aiErrorFrom, markRoomRead, streamCatchUp, type RoomDigest } from "../../services/aiApi";
import { aiErrorMessage } from "../../utils/errorMessages";
import { makeToast } from "../../utils/toast";
import { StreamError } from "./StreamParts";
import { formatDone } from "./streamFormat";

/** The server digests at most this many rooms per request. */
export const CATCH_UP_MAX_ROOMS = 8;

export interface CatchUpRoom {
  id: string;
  name: string;
  unread: number;
}

interface CatchUpDialogProps {
  /** Rooms to digest, most unread first (at most 8 are sent). */
  rooms: CatchUpRoom[];
  onClose: () => void;
  /** A room was marked read from here, so unread counts elsewhere are stale. */
  onRead?: (roomId: string) => void;
}

type ReadState = "saving" | "done";

const CatchUpDialog = ({ rooms, onClose, onRead }: CatchUpDialogProps) => {
  const navigate = useNavigate();
  const { ref: dialogRef, dialogProps } = useDialog(onClose, "catch-up-title");
  const stream = useStreamTurns<null>(1);
  const [digests, setDigests] = useState<Record<string, RoomDigest>>({});
  const [read, setRead] = useState<Record<string, ReadState>>({});
  // Fixed for the life of the dialog: a background refresh of the dashboard must not restart it
  const [requested] = useState(() => rooms.slice(0, CATCH_UP_MAX_ROOMS));

  const { start } = stream;
  const run = useCallback(() => {
    setDigests({});
    start(null, (handlers, signal) => streamCatchUp(requested.map((r) => r.id), handlers, signal), {
      onRoom: (digest) => setDigests((prev) => ({ ...prev, [digest.roomId]: digest })),
    });
  }, [start, requested]);

  useEffect(() => {
    run();
  }, [run]);

  const phase = stream.turns[0]?.run.phase;
  const error = stream.turns[0]?.run.error ?? null;
  const footer = formatDone(stream.turns[0]?.run.done ?? null);
  const arrived = Object.keys(digests).length;

  // Rooms in the order they were asked for, then any the server added on its own
  const extra = Object.values(digests).filter((d) => !requested.some((r) => r.id === d.roomId));
  const rows: CatchUpRoom[] = [...requested, ...extra.map((d) => ({ id: d.roomId, name: d.roomName, unread: d.unread }))];

  const openRoom = (roomId: string, sequenceNumber?: number) => {
    onClose();
    navigate(`/chatroom/${roomId}`, sequenceNumber ? { state: { jumpToSeq: sequenceNumber } } : undefined);
  };

  const markRead = async (roomId: string) => {
    setRead((prev) => ({ ...prev, [roomId]: "saving" }));
    try {
      // Up to the last message the digest covered, so anything newer stays unread
      await markRoomRead(roomId, digests[roomId]?.toSequence);
      setRead((prev) => ({ ...prev, [roomId]: "done" }));
      onRead?.(roomId);
    } catch (err) {
      setRead((prev) => {
        const next = { ...prev };
        delete next[roomId];
        return next;
      });
      makeToast("error", aiErrorMessage(aiErrorFrom(err).code, "Couldn't mark that room as read."));
    }
  };

  let announcement = "";
  if (phase === "streaming") announcement = "Summarising your unread rooms…";
  else if (phase === "done") announcement = `Catch-up ready: ${arrived} room${arrived === 1 ? "" : "s"} summarised.`;
  else if (phase === "stopped") announcement = "Stopped.";

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-[6vh] backdrop-blur-sm"
        onClick={onClose}
      >
        <motion.div
          ref={dialogRef}
          {...dialogProps}
          initial={{ scale: 0.96, opacity: 0, y: -8 }}
          animate={{ scale: 1, opacity: 1, y: 0 }}
          exit={{ scale: 0.96, opacity: 0, y: -8 }}
          className="flex max-h-[86vh] w-full max-w-2xl flex-col rounded-2xl border border-gray-700 bg-gray-800 shadow-2xl outline-none"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gray-700 p-4">
            <div className="min-w-0">
              <h2 id="catch-up-title" className="flex items-center gap-2 text-base font-semibold text-white">
                <SparklesIcon className="h-5 w-5 text-violet-400" aria-hidden="true" />
                Catch me up
              </h2>
              <p className="mt-1 text-xs leading-snug text-gray-400">
                Unread messages from {requested.length === 1 ? "this room" : `these ${requested.length} rooms`} are sent to
                your organisation's model server to write the summaries. Direct messages are never included.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {phase === "streaming" && (
                <button
                  type="button"
                  onClick={stream.stop}
                  className="flex items-center gap-1 rounded-xl bg-gray-700 px-3 py-1.5 text-xs font-medium text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                >
                  <StopIcon className="h-4 w-4" aria-hidden="true" /> Stop
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-700 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
              >
                <XMarkIcon className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {announcement}
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            {phase === "error" && <StreamError error={error} fallback="Couldn't prepare your catch-up." onRetry={run} />}
            {phase === "stopped" && arrived < rows.length && (
              <p className="text-xs text-gray-500">Stopped. Rooms that were not finished are listed without a summary.</p>
            )}

            {rows.map((room) => {
              const digest = digests[room.id];
              const name = digest?.roomName || room.name;
              const unread = digest?.unread ?? room.unread;
              const readState = read[room.id];
              return (
                <section
                  key={room.id}
                  aria-label={name}
                  aria-busy={!digest && phase === "streaming"}
                  className="rounded-2xl border border-gray-700/70 bg-gray-900/40 p-4"
                >
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="min-w-0 truncate text-sm font-semibold text-white">{name}</h3>
                    <span className="shrink-0 rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-300">
                      {unread} unread
                    </span>
                  </div>

                  {!digest ? (
                    phase === "streaming" ? (
                      <div className="mt-3 space-y-2" data-testid="catch-up-skeleton">
                        <div className="h-3 w-11/12 animate-pulse rounded bg-gray-700" />
                        <div className="h-3 w-4/5 animate-pulse rounded bg-gray-700" />
                        <div className="h-3 w-2/5 animate-pulse rounded bg-gray-700" />
                        <span className="sr-only">Summarising…</span>
                      </div>
                    ) : (
                      <p className="mt-2 text-xs text-gray-500">Not summarised.</p>
                    )
                  ) : digest.error ? (
                    <p className="mt-2 flex items-start gap-2 text-xs text-amber-200">
                      <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
                      <span>
                        Could not summarise this room. {aiErrorMessage(digest.error, "")}
                      </span>
                    </p>
                  ) : (
                    <div className="mt-2 space-y-3 text-xs leading-relaxed text-gray-300">
                      {digest.summary && <p className="text-sm text-gray-200">{digest.summary}</p>}

                      {digest.decisions.length > 0 && (
                        <div>
                          <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Decisions</h4>
                          <ul className="list-disc space-y-0.5 pl-5">
                            {digest.decisions.map((decision, i) => (
                              <li key={i}>{decision}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {digest.actionItems.length > 0 && (
                        <div>
                          <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Action items</h4>
                          <ul className="list-disc space-y-0.5 pl-5">
                            {digest.actionItems.map((item, i) => (
                              <li key={i}>
                                {item.text}
                                {item.owner && (
                                  <span className="ml-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">
                                    <span className="sr-only">Owner: </span>
                                    {item.owner}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {digest.mentions.length > 0 && (
                        <div>
                          <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">You were mentioned</h4>
                          <ul className="space-y-1">
                            {digest.mentions.map((mention) => (
                              <li key={`${mention.messageId}-${mention.sequenceNumber}`}>
                                <button
                                  type="button"
                                  onClick={() => openRoom(room.id, mention.sequenceNumber)}
                                  title="Go to this message"
                                  className="flex w-full items-start gap-2 rounded-lg border border-gray-700/60 bg-gray-900/40 px-2 py-1.5 text-left hover:border-violet-500/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                                >
                                  <AtSymbolIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-300" aria-hidden="true" />
                                  <span className="min-w-0">
                                    <span className="font-medium text-gray-200">{mention.sender}</span>
                                    <span className="line-clamp-2 block text-gray-400">{mention.snippet}</span>
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openRoom(room.id)}
                      aria-label={`Open room ${name}`}
                      className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300"
                    >
                      Open room <ArrowRightIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    {digest && !digest.error && (
                      <button
                        type="button"
                        onClick={() => void markRead(room.id)}
                        disabled={readState !== undefined}
                        aria-label={readState === "done" ? `${name} marked as read` : `Mark ${name} as read`}
                        className="inline-flex items-center gap-1 rounded-lg border border-gray-600 px-3 py-1.5 text-xs font-medium text-gray-200 hover:border-gray-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 disabled:opacity-60"
                      >
                        <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                        {readState === "done" ? "Marked as read" : readState === "saving" ? "Marking…" : "Mark as read"}
                      </button>
                    )}
                  </div>
                </section>
              );
            })}

            {footer && <p className="text-[10px] text-gray-500">{footer}</p>}
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
};

export default CatchUpDialog;
