/**
 * Results of the in-room search (GET /ai/search with roomId): which search ran, and one row
 * per hit that jumps to the message. Room search runs on the server; this panel never shows
 * direct messages.
 */
import { XMarkIcon } from "@heroicons/react/24/outline";
import type { AiStreamError, SearchHit, SearchMode } from "../../services/aiApi";
import { aiErrorMessage } from "../../utils/errorMessages";
import { formatTime } from "../../utils/helpers";
import { MATCH_LABEL, describeSearchMode } from "./searchLabels";

export interface RoomSearchState {
  query: string;
  requestedMode: SearchMode;
  loading: boolean;
  /** The mode the server actually ran; null until it answers. */
  mode: SearchMode | null;
  hits: SearchHit[];
  error: AiStreamError | null;
}

interface RoomSearchResultsProps {
  state: RoomSearchState;
  onJump: (hit: SearchHit) => void;
  onClose: () => void;
}

export function MatchBadge({ matched }: { matched: SearchHit["matched"] }) {
  const tone =
    matched === "both"
      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
      : matched === "semantic"
        ? "border-sky-500/40 bg-sky-500/10 text-sky-300"
        : "border-gray-500/40 bg-gray-500/10 text-gray-300";
  return (
    <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${tone}`}>
      <span className="sr-only">Matched by </span>
      {MATCH_LABEL[matched] ?? matched}
    </span>
  );
}

function hitDate(createdAt: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${formatTime(date)}`;
}

const RoomSearchResults = ({ state, onJump, onClose }: RoomSearchResultsProps) => {
  const { query, requestedMode, loading, mode, hits, error } = state;
  const summary = loading
    ? `Searching for "${query}"…`
    : error
      ? ""
      : `${hits.length} result${hits.length === 1 ? "" : "s"} for "${query}". ${mode ? describeSearchMode(requestedMode, mode) : ""}`;

  return (
    <section
      aria-label="Search results"
      className="absolute right-2 top-2 z-20 flex max-h-[70%] w-[min(26rem,calc(100%-1rem))] flex-col overflow-hidden rounded-2xl border border-gray-700 bg-gray-800/95 shadow-2xl backdrop-blur-sm"
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-gray-700 px-3 py-2">
        <p role="status" aria-live="polite" className="text-[11px] leading-snug text-gray-400">
          {summary}
        </p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Hide search results"
          className="shrink-0 rounded-lg p-1 text-gray-400 hover:bg-gray-700 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
        >
          <XMarkIcon className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex justify-center py-6">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-violet-400/40 border-t-violet-400" aria-hidden="true" />
          </div>
        ) : error ? (
          <p role="alert" className="p-3 text-xs text-red-200">
            {aiErrorMessage(error.code, error.message || "Search failed. Please try again.")}
          </p>
        ) : hits.length === 0 ? (
          <p className="p-4 text-center text-xs text-gray-500">No messages in this room matched.</p>
        ) : (
          <ul>
            {hits.map((hit) => (
              <li key={hit.messageId}>
                <button
                  type="button"
                  onClick={() => onJump(hit)}
                  title="Go to this message"
                  className="w-full border-b border-gray-700/40 px-3 py-2 text-left transition-colors hover:bg-gray-700/50 focus:bg-gray-700/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-400"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-white">{hit.sender}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <MatchBadge matched={hit.matched} />
                      <span className="text-[10px] text-gray-500">{hitDate(hit.createdAt)}</span>
                    </span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-gray-400">{hit.snippet}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};

export default RoomSearchResults;
