/**
 * Rewrites or translates the draft in a room's message box through POST /ai/compose and
 * swaps the result in, keeping the previous text for one Undo.
 *
 * The draft is sent to this app's server, which passes it to the model server the operator
 * runs. Nothing is stored. A result is only applied to the draft it was made from: editing
 * the draft while a request is running cancels the request.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { aiErrorFrom, composeText, type ComposeAction } from "../services/aiApi";
import { COMPOSE_MAX_CHARS, REWRITE_ACTIONS } from "../utils/composeOptions";
import { aiErrorMessage } from "../utils/errorMessages";

export interface ComposeAssist {
  /** What is running, as a sentence ("Rewriting your draft…"), or null. */
  working: string | null;
  /** What just happened, shown next to Undo, or null. */
  applied: string | null;
  error: string | null;
  /** Why the menu cannot be used right now, or null when it can. */
  blocked: string | null;
  run: (action: ComposeAction, targetLanguage?: string) => void;
  cancel: () => void;
  undo: () => void;
  dismiss: () => void;
}

export function useComposeAssist(value: string, onReplace: (text: string) => void): ComposeAssist {
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [change, setChange] = useState<{ previous: string; applied: string; label: string } | null>(null);
  const request = useRef<{ controller: AbortController; sent: string } | null>(null);

  const cancel = useCallback(() => {
    request.current?.controller.abort();
    request.current = null;
    setWorking(null);
  }, []);

  useEffect(() => () => request.current?.controller.abort(), []);

  // The draft moved on: a result for the old text must not overwrite it, and Undo no longer applies
  useEffect(() => {
    if (request.current && request.current.sent !== value) cancel();
    setChange((current) => (current && current.applied !== value ? null : current));
  }, [value, cancel]);

  const length = value.trim().length;
  const blocked =
    length === 0
      ? "Type a message first."
      : length > COMPOSE_MAX_CHARS
        ? `Writing help works on drafts of up to ${COMPOSE_MAX_CHARS.toLocaleString()} characters.`
        : null;

  const run = useCallback(
    (action: ComposeAction, targetLanguage?: string) => {
      if (blocked) return;
      request.current?.controller.abort();
      const controller = new AbortController();
      const sent = value;
      request.current = { controller, sent };
      const labels = REWRITE_ACTIONS.find((a) => a.action === action);
      setError(null);
      setChange(null);
      setWorking(action === "translate" ? `Translating your draft into ${targetLanguage}…` : (labels?.working ?? "Working…"));

      composeText({ text: sent.trim(), action, ...(action === "translate" ? { targetLanguage } : {}) }, controller.signal)
        .then((text) => {
          if (controller.signal.aborted || request.current?.controller !== controller) return;
          request.current = null;
          setWorking(null);
          if (!text.trim()) {
            setError("The model returned nothing, so your draft was left as it is.");
            return;
          }
          setChange({
            previous: sent,
            applied: text,
            label: action === "translate" ? `Draft translated into ${targetLanguage}.` : (labels?.done ?? "Draft replaced."),
          });
          onReplace(text);
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || request.current?.controller !== controller) return;
          request.current = null;
          setWorking(null);
          setError(aiErrorMessage(aiErrorFrom(err).code, "Couldn't change your draft. It was left as it is."));
        });
    },
    [blocked, value, onReplace]
  );

  const undo = useCallback(() => {
    if (!change) return;
    onReplace(change.previous);
    setChange(null);
  }, [change, onReplace]);

  const dismiss = useCallback(() => {
    setError(null);
    setChange(null);
  }, []);

  return {
    working,
    applied: change && change.applied === value ? change.label : null,
    error,
    blocked,
    run,
    cancel,
    undo,
    dismiss,
  };
}
