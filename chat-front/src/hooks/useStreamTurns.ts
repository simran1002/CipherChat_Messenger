/**
 * State for one or more streamed model answers shown in a panel: each turn carries the
 * caller's own metadata (the question asked, say) plus the text, sources and tool activity
 * received so far and how the stream ended. Tokens are applied in small batches so a fast
 * model does not re-render the panel once per token.
 *
 * Nothing here is persisted: turns live in component state and vanish with the component.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AiStreamError, DoneEvent, RoomDigest, Source, SseHandlers, ToolEvent } from "../services/aiApi";

export type StreamPhase = "streaming" | "done" | "error" | "stopped";

export interface StreamRun {
  phase: StreamPhase;
  text: string;
  sources: Source[];
  tools: ToolEvent[];
  done: DoneEvent | null;
  error: AiStreamError | null;
}

export interface StreamTurn<M> {
  id: number;
  meta: M;
  run: StreamRun;
}

/** Opens the stream; receives the handlers to feed and the signal that stops it. */
export type StreamStarter = (handlers: SseHandlers, signal: AbortSignal) => Promise<void>;

const TOKEN_FLUSH_MS = 40;

const emptyRun = (): StreamRun => ({ phase: "streaming", text: "", sources: [], tools: [], done: null, error: null });

/** A finished tool call replaces its own "running" line instead of adding a second one. */
export function mergeToolEvent(tools: ToolEvent[], event: ToolEvent): ToolEvent[] {
  if (event.status === "done") {
    for (let i = tools.length - 1; i >= 0; i--) {
      if (tools[i]!.name === event.name && tools[i]!.status === "running") {
        const next = [...tools];
        next[i] = event;
        return next;
      }
    }
  }
  return [...tools, event];
}

export function useStreamTurns<M>(maxTurns: number) {
  const [turns, setTurns] = useState<StreamTurn<M>[]>([]);
  const nextId = useRef(1);
  const active = useRef<{ id: number; controller: AbortController } | null>(null);

  const stop = useCallback(() => {
    active.current?.controller.abort();
  }, []);

  // Leaving the page ends the request too: nobody is left to read the answer
  useEffect(() => () => active.current?.controller.abort(), []);

  const start = useCallback(
    (meta: M, starter: StreamStarter, extra?: { onRoom?: (digest: RoomDigest) => void }) => {
      active.current?.controller.abort();
      const id = nextId.current++;
      const controller = new AbortController();
      active.current = { id, controller };

      const patch = (change: (run: StreamRun) => StreamRun) =>
        setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, run: change(t.run) } : t)));

      let pending = "";
      let timer: ReturnType<typeof setTimeout> | null = null;
      const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (!pending) return;
        const chunk = pending;
        pending = "";
        patch((run) => ({ ...run, text: run.text + chunk }));
      };
      const finish = (change: (run: StreamRun) => StreamRun) => {
        flush();
        patch(change);
        if (active.current?.id === id) active.current = null;
      };

      setTurns((prev) => [...prev, { id, meta, run: emptyRun() }].slice(-maxTurns));

      void starter(
        {
          onSources: (e) => patch((run) => ({ ...run, sources: e.sources })),
          onTool: (e) => patch((run) => ({ ...run, tools: mergeToolEvent(run.tools, e) })),
          onToken: (e) => {
            pending += e.t;
            if (!timer) timer = setTimeout(flush, TOKEN_FLUSH_MS);
          },
          onRoom: (digest) => extra?.onRoom?.(digest),
          onDone: (done) => finish((run) => ({ ...run, phase: "done", done })),
          onError: (error) => finish((run) => ({ ...run, phase: "error", error })),
          onAbort: () => finish((run) => ({ ...run, phase: "stopped" })),
        },
        controller.signal
      );
      return id;
    },
    [maxTurns]
  );

  const clear = useCallback(() => {
    active.current?.controller.abort();
    setTurns([]);
  }, []);

  const last = turns[turns.length - 1];
  return { turns, start, stop, clear, busy: last?.run.phase === "streaming" };
}
