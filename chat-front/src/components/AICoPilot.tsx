import { useId, useState, type KeyboardEvent } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  SparklesIcon,
  XMarkIcon,
  DocumentTextIcon,
  ChatBubbleLeftEllipsisIcon,
  StopIcon,
} from "@heroicons/react/24/outline";
import api, { apiErrorMessage } from "../services/api";
import { askRoom, streamRoomSummary } from "../services/aiApi";
import { makeToast } from "../utils/toast";
import { summarizeRedacted, type TranscriptLine } from "../privacy/redactedSummary";
import { isAiToneEnabled, setAiToneEnabled } from "../utils/aiTonePreference";
import { isSummaryRedactionEnabled, setSummaryRedactionEnabled } from "../utils/aiSummaryPreference";
import { useAiStatus } from "../hooks/useAiStatus";
import { useStreamTurns } from "../hooks/useStreamTurns";
import Markdown from "./Markdown";
import AskRoomPanel, { type AskMeta } from "./ai/AskRoomPanel";
import { StreamAnnouncer, StreamError } from "./ai/StreamParts";
import { formatDone } from "./ai/streamFormat";

interface AICoPilotProps {
  chatroomId: string | undefined;
  /** Recent text messages of the open room; the redacted summary is built from these after local redaction. */
  transcript?: TranscriptLine[];
  /** Names to redact even when they appear inside message text (room roster). */
  knownNames?: string[];
  onSelectSuggestion: (suggestion: string) => void;
  /** Scroll the room to a message an answer cites. */
  onJumpToMessage?: (sequenceNumber: number) => void;
  isOpen: boolean;
  onClose: () => void;
}

type Tab = "ask" | "tools";

/** How many question/answer pairs stay visible in the panel (this session only). */
const ASK_TURNS_KEPT = 5;
const SUMMARY_MESSAGE_LIMIT = 50;

const AICoPilot = ({ chatroomId, transcript, knownNames, onSelectSuggestion, onJumpToMessage, isOpen, onClose }: AICoPilotProps) => {
  const { status, known, loading, has } = useAiStatus();
  const canAsk = has("ask") && Boolean(chatroomId);
  const canSummarize = has("summarize") && Boolean(chatroomId);
  // Reply suggestions and tone hints predate the capability list. They need the chat model,
  // so they are hidden once the server has said it has none; if the lookup itself failed
  // they stay, as before.
  const chatTools = !loading && (!known || status?.chat === true);

  const [tab, setTab] = useState<Tab>("ask");
  const activeTab: Tab = canAsk ? tab : "tools";
  const tabsId = useId();

  // Ask: the turns live here so closing the panel does not lose them
  const ask = useStreamTurns<AskMeta>(ASK_TURNS_KEPT);
  const askQuestion = (question: string) => {
    if (!chatroomId) return;
    ask.start({ question }, (handlers, signal) => askRoom(chatroomId, question, handlers, signal));
  };

  // Summary: redacted on this device first by default; streamed as written when the reader turns that off
  const summaryStream = useStreamTurns<null>(1);
  const streamed = summaryStream.turns[0]?.run;
  const [redactFirst, setRedactFirst] = useState(() => isSummaryRedactionEnabled());
  const [summary, setSummary] = useState("");
  const [redactedCount, setRedactedCount] = useState<number | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);

  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [toneHints, setToneHints] = useState(() => isAiToneEnabled());

  const toggleToneHints = () => {
    const next = !toneHints;
    setAiToneEnabled(next);
    setToneHints(next);
  };

  const toggleRedactFirst = () => {
    const next = !redactFirst;
    setSummaryRedactionEnabled(next);
    setRedactFirst(next);
  };

  const canRedact = Boolean(transcript && transcript.length > 0);
  const useRedactedPath = redactFirst && canRedact;

  const getSummary = async () => {
    if (!chatroomId) return;
    if (!useRedactedPath) {
      // Text appears as the model writes it; Stop aborts the request.
      setSummary("");
      setRedactedCount(null);
      summaryStream.start(null, (handlers, signal) => streamRoomSummary(chatroomId, SUMMARY_MESSAGE_LIMIT, handlers, signal));
      return;
    }
    summaryStream.clear();
    setLoadingSummary(true);
    setSummary("");
    try {
      // Privacy-preserving path: names, emails, phones and ids are replaced with tokens in the
      // browser; the server and the model never see them, and the answer is rehydrated locally.
      const result = await summarizeRedacted("room", chatroomId, (transcript ?? []).slice(-SUMMARY_MESSAGE_LIMIT), knownNames ?? []);
      setSummary(result.summary);
      setRedactedCount(Object.values(result.entityCounts).reduce((a, b) => a + b, 0));
    } catch (err) {
      const msg = apiErrorMessage(err, "AI summarization unavailable");
      setSummary(`⚠️ ${msg}`);
      makeToast("error", "AI unavailable");
    } finally {
      setLoadingSummary(false);
    }
  };

  const getSuggestions = async () => {
    setLoadingSuggestions(true);
    setSuggestions([]);
    try {
      const res = await api.post(`/api/v1/ai/rooms/${chatroomId}/suggest-reply`);
      setSuggestions(res.data.suggestions);
    } catch (err) {
      // Surface the server's reason (e.g. AI not configured) instead of a generic toast
      const msg = apiErrorMessage(err, "Could not generate suggestions");
      makeToast("error", msg);
    } finally {
      setLoadingSuggestions(false);
    }
  };

  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next: Tab = activeTab === "ask" ? "tools" : "ask";
    setTab(next);
    document.getElementById(`${tabsId}-tab-${next}`)?.focus();
  };

  const summarizing = loadingSummary || summaryStream.busy;
  const summaryFooter = formatDone(streamed?.done ?? null);
  const nothingAvailable = !loading && !canAsk && !canSummarize && !chatTools;

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0, x: 24 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 24 }}
          role="complementary"
          aria-label="AI Co-Pilot"
          className="fixed right-4 bottom-24 z-40 flex max-h-[min(34rem,calc(100dvh-11rem))] w-96 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-2xl border border-violet-500/30 bg-gray-800 shadow-2xl"
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between px-4 py-3 bg-gradient-to-r from-violet-900/50 to-purple-900/50 border-b border-gray-700">
            <div className="flex items-center gap-2">
              <SparklesIcon className="w-4 h-4 text-violet-400" aria-hidden="true" />
              <span className="text-sm font-semibold text-white">AI Co-Pilot</span>
            </div>
            <button
              onClick={onClose}
              className="p-1 hover:bg-gray-700 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
              aria-label="Close AI Co-Pilot"
            >
              <XMarkIcon className="w-4 h-4 text-gray-400" aria-hidden="true" />
            </button>
          </div>

          {canAsk && (
            <div role="tablist" aria-label="Co-Pilot sections" onKeyDown={onTabKeyDown} className="flex shrink-0 border-b border-gray-700 px-2 pt-2">
              {(
                [
                  ["ask", "Ask this room"],
                  ["tools", "Summary & replies"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  id={`${tabsId}-tab-${value}`}
                  aria-selected={activeTab === value}
                  aria-controls={`${tabsId}-panel-${value}`}
                  tabIndex={activeTab === value ? 0 : -1}
                  onClick={() => setTab(value)}
                  className={`rounded-t-lg px-3 py-1.5 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 ${
                    activeTab === value ? "border-b-2 border-violet-400 text-white" : "border-b-2 border-transparent text-gray-400 hover:text-gray-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {activeTab === "ask" ? (
            <div
              role="tabpanel"
              id={`${tabsId}-panel-ask`}
              aria-labelledby={`${tabsId}-tab-ask`}
              className="flex min-h-0 flex-1 flex-col"
            >
              <AskRoomPanel
                turns={ask.turns}
                busy={ask.busy}
                onAsk={askQuestion}
                onStop={ask.stop}
                onClear={ask.clear}
                onJump={(sequenceNumber) => onJumpToMessage?.(sequenceNumber)}
              />
            </div>
          ) : (
            <div
              role={canAsk ? "tabpanel" : undefined}
              id={canAsk ? `${tabsId}-panel-tools` : undefined}
              aria-labelledby={canAsk ? `${tabsId}-tab-tools` : undefined}
              className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"
            >
              {nothingAvailable && (
                <p className="text-xs leading-relaxed text-gray-400">
                  No model is set up on this server, so there is nothing to offer here yet. Ask your administrator to
                  configure one.
                </p>
              )}

              {/* Summarize */}
              {canSummarize && (
                <div>
                  <div className="flex items-stretch gap-2">
                    <button
                      onClick={getSummary}
                      disabled={summarizing}
                      className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 bg-gray-700 hover:bg-gray-600 rounded-xl text-sm text-gray-200 transition-colors disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                    >
                      {summarizing ? (
                        <div className="w-4 h-4 border-2 border-violet-400/40 border-t-violet-400 rounded-full animate-spin" aria-hidden="true" />
                      ) : (
                        <DocumentTextIcon className="w-4 h-4 text-violet-400" aria-hidden="true" />
                      )}
                      {summarizing ? "Summarizing…" : "Summarize this conversation"}
                    </button>
                    {summaryStream.busy && (
                      <button
                        type="button"
                        onClick={summaryStream.stop}
                        className="flex shrink-0 items-center gap-1 rounded-xl bg-gray-700 px-3 text-xs font-medium text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                      >
                        <StopIcon className="h-4 w-4" aria-hidden="true" /> Stop
                      </button>
                    )}
                  </div>

                  <label className={`mt-2 flex items-start gap-2 ${canRedact ? "cursor-pointer" : "opacity-60"}`}>
                    <input
                      type="checkbox"
                      checked={redactFirst}
                      onChange={toggleRedactFirst}
                      disabled={!canRedact || summarizing}
                      className="mt-0.5 h-3.5 w-3.5 rounded border-gray-600 bg-gray-700 text-violet-500 focus:ring-violet-500"
                    />
                    <span className="text-[11px] leading-snug text-gray-500">
                      <span className="text-gray-300">Hide names and contact details from the model.</span>{" "}
                      {useRedactedPath
                        ? "Names, emails, phone numbers and ids in the messages loaded here are replaced on this device before anything is sent. The summary arrives in one piece."
                        : `Otherwise the last ${SUMMARY_MESSAGE_LIMIT} messages of this room are sent as written to your organisation's model server.`}
                    </span>
                  </label>

                  {streamed && (
                    <div className="mt-2 rounded-xl border border-gray-600 bg-gray-700/60 p-3">
                      {streamed.text ? (
                        <Markdown text={streamed.text} streaming={streamed.phase === "streaming"} className="!text-xs" />
                      ) : streamed.phase === "streaming" ? (
                        <p className="text-xs text-gray-400">Reading the conversation…</p>
                      ) : streamed.phase === "done" ? (
                        <p className="text-xs text-gray-400">The model returned an empty summary.</p>
                      ) : null}
                      {streamed.phase === "stopped" && <p className="mt-1 text-[11px] text-gray-500">Stopped before the summary was finished.</p>}
                      {streamed.phase === "error" && (
                        <div className={streamed.text ? "mt-2" : ""}>
                          <StreamError error={streamed.error} fallback="Couldn't summarize this conversation." onRetry={getSummary} />
                        </div>
                      )}
                      {summaryFooter && <p className="mt-2 text-[10px] text-gray-500">{summaryFooter}</p>}
                    </div>
                  )}
                  <StreamAnnouncer phase={streamed?.phase} text={streamed?.text ?? ""} error={streamed?.error} startLabel="Summarizing" />

                  {summary && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      aria-live="polite"
                      className="mt-2 p-3 bg-gray-700/60 rounded-xl text-xs text-gray-300 leading-relaxed whitespace-pre-line border border-gray-600"
                    >
                      {summary}
                      {redactedCount !== null && (
                        <p className="mt-2 text-[10px] text-emerald-400/80">
                          {redactedCount} identifier{redactedCount === 1 ? "" : "s"} redacted on this device before sending
                        </p>
                      )}
                    </motion.div>
                  )}
                </div>
              )}

              {/* Reply suggestions */}
              {chatTools && (
                <div>
                  <button
                    onClick={getSuggestions}
                    disabled={loadingSuggestions}
                    className="w-full flex items-center gap-2 px-3 py-2.5 bg-gray-700 hover:bg-gray-600 rounded-xl text-sm text-gray-200 transition-colors disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                  >
                    {loadingSuggestions ? (
                      <div className="w-4 h-4 border-2 border-violet-400/40 border-t-violet-400 rounded-full animate-spin" aria-hidden="true" />
                    ) : (
                      <ChatBubbleLeftEllipsisIcon className="w-4 h-4 text-violet-400" aria-hidden="true" />
                    )}
                    {loadingSuggestions ? "Thinking…" : "Suggest replies"}
                  </button>
                  <AnimatePresence>
                    {suggestions.length > 0 && (
                      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mt-2 flex flex-col gap-2">
                        {suggestions.map((s, i) => (
                          <button
                            key={i}
                            onClick={() => { onSelectSuggestion(s); onClose(); }}
                            className="text-left px-3 py-2 bg-violet-900/30 hover:bg-violet-900/50 border border-violet-600/30 rounded-xl text-xs text-gray-200 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
                          >
                            💬 {s}
                          </button>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              )}

              {/* Tone hints are opt-in: they post the draft to the server while typing */}
              {chatTools && (
                <label className="flex items-start gap-2.5 pt-3 border-t border-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={toneHints}
                    onChange={toggleToneHints}
                    className="mt-0.5 h-4 w-4 rounded border-gray-600 bg-gray-700 text-violet-500 focus:ring-violet-500"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm text-gray-200">Tone hints while typing</span>
                    <span className="block text-[11px] text-gray-500 leading-snug">
                      Drafts longer than 15 characters are sent to the server's AI model as you type. Off by default.
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default AICoPilot;
