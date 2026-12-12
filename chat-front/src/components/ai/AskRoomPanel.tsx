/**
 * "Ask this room": a question answered from the room's own history, with the messages
 * the answer cites. The question and the matching messages are read by this app's
 * server and sent to the model server the operator runs; the wording below says so.
 *
 * The turns are owned by the parent so they survive the panel being closed and reopened;
 * they are never stored anywhere.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { PaperAirplaneIcon, StopIcon, TrashIcon } from "@heroicons/react/24/outline";
import Markdown from "../Markdown";
import { SourceList, StreamAnnouncer, StreamError } from "./StreamParts";
import { formatDone, listedSources } from "./streamFormat";
import type { StreamTurn } from "../../hooks/useStreamTurns";

const ASK_MIN_CHARS = 3;
const ASK_MAX_CHARS = 500;

export interface AskMeta {
  question: string;
}

interface AskRoomPanelProps {
  turns: StreamTurn<AskMeta>[];
  busy: boolean;
  onAsk: (question: string) => void;
  onStop: () => void;
  onClear: () => void;
  /** Scroll the room to a cited message. */
  onJump: (sequenceNumber: number) => void;
}

const AskRoomPanel = ({ turns, busy, onAsk, onStop, onClear, onJump }: AskRoomPanelProps) => {
  const [question, setQuestion] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputId = useId();
  const hintId = useId();

  const trimmed = question.trim();
  const tooShort = trimmed.length > 0 && trimmed.length < ASK_MIN_CHARS;
  const canSubmit = !busy && trimmed.length >= ASK_MIN_CHARS && trimmed.length <= ASK_MAX_CHARS;

  // Follow the answer as it grows
  const last = turns[turns.length - 1];
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, last?.run.text, last?.run.phase]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onAsk(trimmed);
    setQuestion("");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {turns.length === 0 ? (
          <div className="rounded-xl border border-gray-700/60 bg-gray-900/40 p-3 text-xs leading-relaxed text-gray-400">
            <p className="font-medium text-gray-200">Ask about this room's history</p>
            <p className="mt-1">
              For example: "What did we decide about the deadline?" The answer is written from messages in this room
              and links to the ones it used.
            </p>
            <p className="mt-2 text-gray-500">
              Your question and the matching room messages are sent to your organisation's model server.
            </p>
          </div>
        ) : (
          turns.map((turn) => {
            const { run } = turn;
            const refs = run.sources.map((s) => s.ref);
            const listed = listedSources(run.sources, run.done);
            const footer = formatDone(run.done);
            return (
              <article key={turn.id} aria-label={`Question: ${turn.meta.question}`} className="space-y-2">
                <p className="ml-6 rounded-xl rounded-br-sm bg-violet-600/30 px-3 py-2 text-xs text-gray-100">
                  <span className="sr-only">You asked: </span>
                  {turn.meta.question}
                </p>
                <div className="rounded-xl rounded-bl-sm border border-gray-700/60 bg-gray-700/40 px-3 py-2">
                  {run.text ? (
                    <Markdown
                      text={run.text}
                      streaming={run.phase === "streaming"}
                      citationRefs={refs}
                      onCitation={(ref) => {
                        const source = run.sources.find((s) => s.ref === ref);
                        if (source) onJump(source.sequenceNumber);
                      }}
                    />
                  ) : run.phase === "streaming" ? (
                    <p className="flex items-center gap-2 text-xs text-gray-400">
                      <span className="h-3 w-3 animate-spin rounded-full border-2 border-violet-400/40 border-t-violet-400" aria-hidden="true" />
                      {run.sources.length > 0 ? "Writing the answer…" : "Looking through this room's messages…"}
                    </p>
                  ) : run.phase === "done" ? (
                    <p className="text-xs text-gray-400">The model returned an empty answer.</p>
                  ) : null}
                  {run.phase === "stopped" && <p className="mt-1 text-[11px] text-gray-500">Stopped before the answer was finished.</p>}
                  {run.phase === "error" && (
                    <div className={run.text ? "mt-2" : ""}>
                      <StreamError error={run.error} fallback="Couldn't answer that question." onRetry={busy ? undefined : () => onAsk(turn.meta.question)} />
                    </div>
                  )}
                </div>
                <SourceList sources={listed} onJump={(source) => onJump(source.sequenceNumber)} />
                {footer && <p className="text-[10px] text-gray-500">{footer}</p>}
              </article>
            );
          })
        )}
      </div>

      <StreamAnnouncer phase={last?.run.phase} text={last?.run.text ?? ""} error={last?.run.error} startLabel="Answering" />

      <form onSubmit={submit} className="shrink-0 border-t border-gray-700 p-3">
        <label htmlFor={inputId} className="sr-only">
          Question about this room
        </label>
        <div className="flex items-end gap-2">
          <textarea
            id={inputId}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            rows={2}
            maxLength={ASK_MAX_CHARS}
            placeholder="Ask about this room…"
            aria-describedby={hintId}
            aria-invalid={tooShort}
            className="min-h-0 flex-1 resize-none rounded-xl border border-gray-600 bg-gray-700/60 px-3 py-2 text-xs text-gray-100 placeholder-gray-500 outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500/40"
          />
          {busy ? (
            <button
              type="button"
              onClick={onStop}
              className="flex shrink-0 items-center gap-1 rounded-xl bg-gray-700 px-3 py-2 text-xs font-medium text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            >
              <StopIcon className="h-4 w-4" aria-hidden="true" /> Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!canSubmit}
              aria-label="Ask"
              className="shrink-0 rounded-xl bg-violet-600 p-2 text-white transition-colors hover:bg-violet-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300 disabled:opacity-40"
            >
              <PaperAirplaneIcon className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-gray-500">
          <span id={hintId}>
            {tooShort ? `Type at least ${ASK_MIN_CHARS} characters.` : `${trimmed.length}/${ASK_MAX_CHARS} · Enter to ask`}
          </span>
          {turns.length > 0 && !busy && (
            <button
              type="button"
              onClick={onClear}
              className="inline-flex items-center gap-1 rounded text-gray-500 hover:text-gray-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            >
              <TrashIcon className="h-3 w-3" aria-hidden="true" /> Clear
            </button>
          )}
        </div>
      </form>
    </div>
  );
};

export default AskRoomPanel;
