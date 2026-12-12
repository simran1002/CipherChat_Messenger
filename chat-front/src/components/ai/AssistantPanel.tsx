/**
 * The assistant: a conversation with a model that can look things up in the rooms the
 * signed-in user can read (list rooms, search messages, read recent messages, unread
 * counts). Those lookups run on this app's server with the user's own permissions and are
 * read-only; what they return, and the conversation so far, go to the model server the
 * operator runs. Direct messages are end-to-end encrypted and are never part of it.
 *
 * The conversation lives in this component's state only. The panel stays mounted while
 * closed so reopening it shows the same conversation; signing out discards it.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { CheckIcon, PaperAirplaneIcon, PlusIcon, StopIcon, XMarkIcon } from "@heroicons/react/24/outline";
import Markdown from "../Markdown";
import { useDialog } from "../../hooks/useDialog";
import { useStreamTurns } from "../../hooks/useStreamTurns";
import {
  ASSISTANT_MAX_TURNS,
  capAssistantMessages,
  streamAssistant,
  type AssistantMessage,
  type Source,
} from "../../services/aiApi";
import { SourceList, StreamAnnouncer, StreamError } from "./StreamParts";
import { describeTool, formatDone, listedSources } from "./streamFormat";

const QUESTION_MAX_CHARS = 2000;
/** One exchange is two turns (the question and the answer). */
const MAX_EXCHANGES = ASSISTANT_MAX_TURNS / 2;

const SUGGESTIONS = ["What did I miss in my unread rooms?", "Which rooms have unread messages?", "Find where a deadline was discussed"];

interface AssistantMeta {
  question: string;
}

interface AssistantPanelProps {
  open: boolean;
  onClose: () => void;
}

const AssistantPanel = ({ open, onClose }: AssistantPanelProps) => {
  const navigate = useNavigate();
  const { turns, start, stop, clear, busy } = useStreamTurns<AssistantMeta>(MAX_EXCHANGES);
  const [draft, setDraft] = useState("");
  const { ref: dialogRef, dialogProps } = useDialog(onClose, "assistant-title", open);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputId = useId();

  // After the dialog hook has noted what opened it: start in the message box
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const last = turns[turns.length - 1];
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, last?.run.text, last?.run.phase, last?.run.tools.length]);

  const ask = (question: string) => {
    const text = question.trim();
    if (!text || busy) return;
    // What the model is shown: the exchanges that produced an answer, then the new question
    const messages: AssistantMessage[] = [];
    for (const turn of turns) {
      if (!turn.run.text.trim()) continue;
      messages.push({ role: "user", content: turn.meta.question }, { role: "assistant", content: turn.run.text });
    }
    messages.push({ role: "user", content: text });
    start({ question: text }, (handlers, signal) => streamAssistant(capAssistantMessages(messages), handlers, signal));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || busy) return;
    ask(draft);
    setDraft("");
  };

  const jump = (source: Source) => {
    onClose();
    navigate(`/chatroom/${source.roomId}`, { state: { jumpToSeq: source.sequenceNumber } });
  };

  return (
    <div hidden={!open} className={open ? "fixed inset-0 z-50 flex justify-end bg-black/50" : "hidden"} onClick={onClose}>
      <div
        ref={dialogRef}
        {...dialogProps}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-lg flex-col border-l border-gray-700 bg-gray-800 shadow-2xl outline-none"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-gray-700 px-4 py-3">
          <h2 id="assistant-title" className="text-sm font-semibold text-white">
            Assistant
          </h2>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                clear();
                inputRef.current?.focus();
              }}
              disabled={turns.length === 0}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-gray-300 hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 disabled:opacity-40"
            >
              <PlusIcon className="h-4 w-4" aria-hidden="true" /> New conversation
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close assistant"
              className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-700 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            >
              <XMarkIcon className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div ref={scrollRef} className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
          {turns.length === 0 ? (
            <div className="space-y-3 text-xs leading-relaxed text-gray-400">
              <p className="text-sm font-medium text-gray-200">Ask about your rooms</p>
              <p>
                The assistant can list your rooms, search their messages, read recent messages and check unread counts. It
                only sees rooms you can read, and it cannot send or change anything.
              </p>
              <p className="text-gray-500">
                Your questions and the room messages it looks up are sent to your organisation's model server. Direct
                messages are never included. This conversation is not saved: it is gone when you sign out or reload.
              </p>
              <ul className="space-y-1.5" aria-label="Example questions">
                {SUGGESTIONS.map((suggestion) => (
                  <li key={suggestion}>
                    <button
                      type="button"
                      onClick={() => ask(suggestion)}
                      className="w-full rounded-xl border border-gray-700 bg-gray-900/40 px-3 py-2 text-left text-xs text-gray-200 hover:border-violet-500/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                    >
                      {suggestion}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            turns.map((turn) => {
              const { run } = turn;
              const footer = formatDone(run.done);
              return (
                <article key={turn.id} aria-label={`You asked: ${turn.meta.question}`} className="space-y-2">
                  <p className="ml-10 whitespace-pre-wrap rounded-2xl rounded-br-sm bg-violet-600/30 px-3 py-2 text-sm text-gray-100">
                    {turn.meta.question}
                  </p>

                  {run.tools.length > 0 && (
                    <ul aria-label="What the assistant looked up" className="space-y-0.5">
                      {run.tools.map((tool, i) => (
                        <li key={`${tool.name}-${i}`} className="flex items-center gap-1.5 text-[11px] text-gray-500">
                          {tool.status === "running" ? (
                            <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-violet-400/40 border-t-violet-400" aria-hidden="true" />
                          ) : (
                            <CheckIcon className="h-3 w-3 shrink-0 text-emerald-400" aria-hidden="true" />
                          )}
                          {describeTool(tool)}
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="mr-4 rounded-2xl rounded-bl-sm border border-gray-700/60 bg-gray-700/40 px-3 py-2">
                    {run.text ? (
                      <Markdown
                        text={run.text}
                        streaming={run.phase === "streaming"}
                        citationRefs={run.sources.map((s) => s.ref)}
                        onCitation={(ref) => {
                          const source = run.sources.find((s) => s.ref === ref);
                          if (source) jump(source);
                        }}
                      />
                    ) : run.phase === "streaming" ? (
                      <p className="flex items-center gap-2 text-xs text-gray-400">
                        <span className="h-3 w-3 animate-spin rounded-full border-2 border-violet-400/40 border-t-violet-400" aria-hidden="true" />
                        Thinking…
                      </p>
                    ) : run.phase === "done" ? (
                      <p className="text-xs text-gray-400">The model returned an empty answer.</p>
                    ) : null}
                    {run.phase === "stopped" && <p className="mt-1 text-[11px] text-gray-500">Stopped before the answer was finished.</p>}
                    {run.phase === "error" && (
                      <div className={run.text ? "mt-2" : ""}>
                        <StreamError error={run.error} fallback="The assistant couldn't answer that." onRetry={busy ? undefined : () => ask(turn.meta.question)} />
                      </div>
                    )}
                  </div>

                  <SourceList sources={listedSources(run.sources, run.done)} onJump={jump} showRoom />
                  {footer && <p className="text-[10px] text-gray-500">{footer}</p>}
                </article>
              );
            })
          )}
          {turns.length >= MAX_EXCHANGES && (
            <p className="text-[11px] text-gray-500">
              This conversation is long, so only its most recent {ASSISTANT_MAX_TURNS} messages are sent with each question. Start
              a new conversation for a new topic.
            </p>
          )}
        </div>

        <StreamAnnouncer phase={last?.run.phase} text={last?.run.text ?? ""} error={last?.run.error} startLabel="The assistant is working" />

        <form onSubmit={submit} className="shrink-0 border-t border-gray-700 p-3">
          <label htmlFor={inputId} className="sr-only">
            Message to the assistant
          </label>
          <div className="flex items-end gap-2">
            <textarea
              id={inputId}
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              rows={2}
              maxLength={QUESTION_MAX_CHARS}
              placeholder="Ask about your rooms…"
              className="min-h-0 flex-1 resize-none rounded-xl border border-gray-600 bg-gray-700/60 px-3 py-2 text-sm text-gray-100 placeholder-gray-500 outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500/40"
            />
            {busy ? (
              <button
                type="button"
                onClick={stop}
                className="flex shrink-0 items-center gap-1 rounded-xl bg-gray-700 px-3 py-2 text-xs font-medium text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
              >
                <StopIcon className="h-4 w-4" aria-hidden="true" /> Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={!draft.trim()}
                aria-label="Send"
                className="shrink-0 rounded-xl bg-violet-600 p-2.5 text-white transition-colors hover:bg-violet-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300 disabled:opacity-40"
              >
                <PaperAirplaneIcon className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
          <p className="mt-1.5 text-[10px] text-gray-500">Enter to send · Shift+Enter for a new line</p>
        </form>
      </div>
    </div>
  );
};

export default AssistantPanel;
