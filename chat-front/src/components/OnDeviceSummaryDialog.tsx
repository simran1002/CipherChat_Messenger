/**
 * Summary of a direct-message conversation, written on this device by the browser's own
 * built-in model (privacy/onDeviceSummarizer.ts). The decrypted text never leaves the
 * browser: nothing here calls this app's server or any other service, and the dialog says
 * so. Shown only where the browser has that model.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { DevicePhoneMobileIcon, StopIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useDialog } from "../hooks/useDialog";
import { onDeviceErrorMessage, summarizeOnDevice, type TranscriptLine } from "../privacy/onDeviceSummarizer";

interface OnDeviceSummaryDialogProps {
  /** The decrypted text messages currently loaded, oldest first. */
  lines: TranscriptLine[];
  peerName: string;
  onClose: () => void;
}

type State =
  | { phase: "working"; download: number | null }
  | { phase: "done"; summary: string; used: number }
  | { phase: "stopped" }
  | { phase: "error"; message: string };

const OnDeviceSummaryDialog = ({ lines, peerName, onClose }: OnDeviceSummaryDialogProps) => {
  const { ref: dialogRef, dialogProps } = useDialog(onClose, "on-device-summary-title");
  const [state, setState] = useState<State>({ phase: "working", download: null });
  // The conversation as it was when the dialog opened; later messages do not restart it
  const [snapshot] = useState(lines);
  const abortRef = useRef<AbortController | null>(null);

  const run = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ phase: "working", download: null });
    summarizeOnDevice(snapshot, {
      signal: controller.signal,
      onDownloadProgress: (fraction) => {
        if (!controller.signal.aborted && fraction < 1) setState({ phase: "working", download: fraction });
      },
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        setState(
          result.summary
            ? { phase: "done", summary: result.summary, used: result.used }
            : { phase: "error", message: "The browser's built-in model returned an empty summary." }
        );
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ phase: "error", message: onDeviceErrorMessage(err) });
      });
  }, [snapshot]);

  useEffect(() => {
    run();
    return () => abortRef.current?.abort();
  }, [run]);

  const stop = () => {
    abortRef.current?.abort();
    setState({ phase: "stopped" });
  };

  let announcement = "";
  if (state.phase === "working") announcement = "Summarising on this device…";
  else if (state.phase === "done") announcement = state.summary;
  else if (state.phase === "stopped") announcement = "Stopped.";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={onClose}>
      <div
        ref={dialogRef}
        {...dialogProps}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-md flex-col rounded-2xl border border-gray-700 bg-gray-800 shadow-2xl outline-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gray-700 p-4">
          <div className="min-w-0">
            <h2 id="on-device-summary-title" className="flex items-center gap-2 text-sm font-semibold text-white">
              <DevicePhoneMobileIcon className="h-4 w-4 text-emerald-400" aria-hidden="true" />
              Summary of your conversation with {peerName}
            </h2>
            <p className="mt-1 text-[11px] leading-snug text-gray-400">
              Written on this device by a model built into your browser. Your messages are not sent to this app's server
              or to any other service.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close summary"
            className="shrink-0 rounded-lg p-1.5 text-gray-400 hover:bg-gray-700 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
          >
            <XMarkIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-sm leading-relaxed text-gray-200">
          {state.phase === "working" && (
            <div className="space-y-3">
              <p className="flex items-center gap-2 text-xs text-gray-400">
                <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-emerald-400/40 border-t-emerald-400" aria-hidden="true" />
                {state.download === null
                  ? "Summarising on this device…"
                  : `Your browser is downloading its own model first (${Math.round(state.download * 100)}%). Your messages are not part of that download.`}
              </p>
              <button
                type="button"
                onClick={stop}
                className="inline-flex items-center gap-1 rounded-xl bg-gray-700 px-3 py-1.5 text-xs font-medium text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
              >
                <StopIcon className="h-4 w-4" aria-hidden="true" /> Stop
              </button>
            </div>
          )}
          {state.phase === "done" && (
            <>
              <p className="whitespace-pre-wrap">{state.summary}</p>
              <p className="mt-3 text-[11px] text-gray-500">
                Based on the {state.used === 1 ? "most recent message" : `${state.used} most recent messages`} loaded here
                {state.used < snapshot.length ? ` (of ${snapshot.length})` : ""}. A small model can miss or misread things.
              </p>
            </>
          )}
          {state.phase === "stopped" && <p className="text-xs text-gray-400">Stopped. No summary was written.</p>}
          {state.phase === "error" && (
            <p role="alert" className="text-xs text-red-200">
              {state.message}
            </p>
          )}
          {(state.phase === "stopped" || state.phase === "error") && (
            <button
              type="button"
              onClick={run}
              className="mt-3 rounded-xl bg-gray-700 px-3 py-1.5 text-xs font-medium text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            >
              Try again
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default OnDeviceSummaryDialog;
