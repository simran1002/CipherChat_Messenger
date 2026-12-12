/**
 * Small pieces shared by every panel that shows a streamed answer: the screen-reader
 * announcement, the "what it cost" footer, the error row and the source list.
 */
import { ArrowPathIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import type { AiStreamError, Source } from "../../services/aiApi";
import type { StreamPhase } from "../../hooks/useStreamTurns";
import { aiErrorMessage, isRetryableAiError } from "../../utils/errorMessages";
import { formatTime } from "../../utils/helpers";
import { plainText } from "./streamFormat";

interface StreamAnnouncerProps {
  phase: StreamPhase | undefined;
  /** The full answer; read once, when it is complete. */
  text: string;
  error?: AiStreamError | null;
  /** Said once when generation starts, e.g. "Answering". */
  startLabel: string;
}

/**
 * Tells screen-reader users what a streaming region is doing without reading every token:
 * one message when it starts and the whole text once it has finished.
 */
export function StreamAnnouncer({ phase, text, error, startLabel }: StreamAnnouncerProps) {
  let message = "";
  if (phase === "streaming") message = `${startLabel}…`;
  else if (phase === "done") message = plainText(text) || "Finished.";
  else if (phase === "stopped") message = "Stopped.";
  else if (phase === "error") message = aiErrorMessage(error?.code, error?.message || "Something went wrong.");
  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}

interface StreamErrorProps {
  error: AiStreamError | null;
  fallback: string;
  onRetry?: () => void;
}

export function StreamError({ error, fallback, onRetry }: StreamErrorProps) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
      <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-red-300" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p>{aiErrorMessage(error?.code, error?.message || fallback)}</p>
        {onRetry && isRetryableAiError(error?.code) && (
          <button
            type="button"
            onClick={onRetry}
            className="mt-1.5 inline-flex items-center gap-1 rounded-md text-red-100 underline underline-offset-2 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
          >
            <ArrowPathIcon className="h-3.5 w-3.5" aria-hidden="true" /> Try again
          </button>
        )}
      </div>
    </div>
  );
}

function sourceTime(createdAt: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? formatTime(date) : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${formatTime(date)}`;
}

interface SourceListProps {
  sources: Source[];
  onJump: (source: Source) => void;
  /** Show which room each source is from (answers that span rooms). */
  showRoom?: boolean;
  /** Prefix for element ids so a citation chip can scroll its source into view. */
  idPrefix?: string;
}

export function SourceList({ sources, onJump, showRoom, idPrefix }: SourceListProps) {
  if (sources.length === 0) return null;
  return (
    <div>
      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Sources</p>
      <ol className="space-y-1">
        {sources.map((source) => (
          <li key={`${source.ref}-${source.messageId}`}>
            <button
              type="button"
              id={idPrefix ? `${idPrefix}-${source.ref}` : undefined}
              onClick={() => onJump(source)}
              title="Go to this message"
              className="flex w-full items-start gap-2 rounded-lg border border-gray-700/60 bg-gray-900/40 px-2 py-1.5 text-left transition-colors hover:border-violet-500/50 hover:bg-gray-900/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            >
              <span className="mt-0.5 inline-flex h-[1.15rem] min-w-[1.15rem] shrink-0 items-center justify-center rounded-md bg-violet-500/25 px-1 text-[10px] font-semibold text-violet-100">
                <span className="sr-only">Source </span>
                {source.ref}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-xs font-medium text-gray-200">
                    {source.sender}
                    {showRoom && source.roomName && <span className="font-normal text-gray-500"> in {source.roomName}</span>}
                  </span>
                  <span className="shrink-0 text-[10px] text-gray-500">{sourceTime(source.createdAt)}</span>
                </span>
                <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-gray-400">{source.snippet}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
