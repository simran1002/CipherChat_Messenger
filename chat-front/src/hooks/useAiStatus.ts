/**
 * Which AI features the server can run right now (GET /api/v1/ai/status).
 *
 * Every component that offers an AI entry point asks `has(feature)` and renders nothing
 * when it is false, so no button exists that could only fail. The lookup is shared: one
 * request per TTL for the whole app, however many components mount this hook.
 */
import { useCallback, useEffect, useState } from "react";
import {
  loadAiStatus,
  peekAiStatus,
  subscribeAiStatus,
  type AiFeature,
  type AiStatus,
  type AiStatusSnapshot,
} from "../services/aiApi";

export interface UseAiStatus {
  /** Null until the first answer arrives. */
  status: AiStatus | null;
  /** True once the server has answered; false while loading or when the lookup failed. */
  known: boolean;
  loading: boolean;
  has: (feature: AiFeature) => boolean;
}

/**
 * @param enabled  pass false to skip the lookup entirely (the hook then reports nothing
 *                 available) — for entry points that are irrelevant in the current state.
 */
export function useAiStatus(enabled = true): UseAiStatus {
  const [snapshot, setSnapshot] = useState<AiStatusSnapshot | null>(() => (enabled ? peekAiStatus() : null));

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const apply = (next: AiStatusSnapshot) => {
      if (live) setSnapshot(next);
    };
    const unsubscribe = subscribeAiStatus(apply);
    void loadAiStatus().then(apply);
    return () => {
      live = false;
      unsubscribe();
    };
  }, [enabled]);

  const features = enabled ? snapshot?.status.features : undefined;
  const has = useCallback((feature: AiFeature) => Boolean(features?.includes(feature)), [features]);

  return {
    status: enabled ? (snapshot?.status ?? null) : null,
    known: enabled && Boolean(snapshot?.known),
    loading: enabled && snapshot === null,
    has,
  };
}
