import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  SparklesIcon,
  XMarkIcon,
  DocumentTextIcon,
  ChatBubbleLeftEllipsisIcon,
} from "@heroicons/react/24/outline";
import api, { apiErrorMessage } from "../services/api";
import { makeToast } from "../utils/toast";
import { summarizeRedacted, type TranscriptLine } from "../privacy/redactedSummary";
import { isAiToneEnabled, setAiToneEnabled } from "../utils/aiTonePreference";

interface AICoPilotProps {
  chatroomId: string | undefined;
  /** Recent text messages of the open room; the summary is built from these after local redaction. */
  transcript?: TranscriptLine[];
  /** Names to redact even when they appear inside message text (room roster). */
  knownNames?: string[];
  onSelectSuggestion: (suggestion: string) => void;
  isOpen: boolean;
  onClose: () => void;
}

const AICoPilot = ({ chatroomId, transcript, knownNames, onSelectSuggestion, isOpen, onClose }: AICoPilotProps) => {
  const [summary, setSummary] = useState("");
  const [redactedCount, setRedactedCount] = useState<number | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [toneHints, setToneHints] = useState(() => isAiToneEnabled());

  const toggleToneHints = () => {
    const next = !toneHints;
    setAiToneEnabled(next);
    setToneHints(next);
  };

  const getSummary = async () => {
    setLoadingSummary(true);
    setSummary("");
    try {
      if (transcript && transcript.length > 0 && chatroomId) {
        // Privacy-preserving path: names, emails, phones and ids are replaced with tokens in the
        // browser; the server and the model never see them, and the answer is rehydrated locally.
        const result = await summarizeRedacted("room", chatroomId, transcript.slice(-50), knownNames ?? []);
        setSummary(result.summary);
        setRedactedCount(Object.values(result.entityCounts).reduce((a, b) => a + b, 0));
      } else {
        const res = await api.post(`/api/v1/ai/rooms/${chatroomId}/summarize`, { limit: 50 });
        setSummary(res.data.summary);
        setRedactedCount(null);
      }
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

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0, x: 24 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 24 }}
          className="fixed right-4 bottom-24 w-80 bg-gray-800 border border-violet-500/30 rounded-2xl shadow-2xl z-50 overflow-hidden"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 bg-gradient-to-r from-violet-900/50 to-purple-900/50 border-b border-gray-700">
            <div className="flex items-center gap-2">
              <SparklesIcon className="w-4 h-4 text-violet-400" />
              <span className="text-sm font-semibold text-white">AI Co-Pilot</span>
            </div>
            <button onClick={onClose} className="p-1 hover:bg-gray-700 rounded-lg" aria-label="Close AI Co-Pilot">
              <XMarkIcon className="w-4 h-4 text-gray-400" />
            </button>
          </div>

          <div className="p-4 space-y-4">
            {/* Summarize */}
            <div>
              <button
                onClick={getSummary}
                disabled={loadingSummary}
                className="w-full flex items-center gap-2 px-3 py-2.5 bg-gray-700 hover:bg-gray-600 rounded-xl text-sm text-gray-200 transition-colors disabled:opacity-60"
              >
                {loadingSummary ? (
                  <div className="w-4 h-4 border-2 border-violet-400/40 border-t-violet-400 rounded-full animate-spin" />
                ) : (
                  <DocumentTextIcon className="w-4 h-4 text-violet-400" />
                )}
                {loadingSummary ? "Summarizing…" : "Summarize this conversation"}
              </button>
              {summary && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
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

            {/* Reply suggestions */}
            <div>
              <button
                onClick={getSuggestions}
                disabled={loadingSuggestions}
                className="w-full flex items-center gap-2 px-3 py-2.5 bg-gray-700 hover:bg-gray-600 rounded-xl text-sm text-gray-200 transition-colors disabled:opacity-60"
              >
                {loadingSuggestions ? (
                  <div className="w-4 h-4 border-2 border-violet-400/40 border-t-violet-400 rounded-full animate-spin" />
                ) : (
                  <ChatBubbleLeftEllipsisIcon className="w-4 h-4 text-violet-400" />
                )}
                {loadingSuggestions ? "Thinking…" : "Suggest replies"}
              </button>
              <AnimatePresence>
                {suggestions.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="mt-2 flex flex-col gap-2"
                  >
                    {suggestions.map((s, i) => (
                      <button
                        key={i}
                        onClick={() => { onSelectSuggestion(s); onClose(); }}
                        className="text-left px-3 py-2 bg-violet-900/30 hover:bg-violet-900/50 border border-violet-600/30 rounded-xl text-xs text-gray-200 transition-colors"
                      >
                        💬 {s}
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Tone hints are opt-in: they post the draft to the server while typing */}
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
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default AICoPilot;
