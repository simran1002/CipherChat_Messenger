/**
 * Lets any page ask the app shell to open one of its global surfaces (the command palette,
 * the assistant) without threading callbacks through every route.
 */

/**
 * Where the palette looks for messages.
 *  - "everywhere": room messages on the server (what is typed is sent there) plus direct
 *    messages on this device.
 *  - "device": direct messages on this device only; nothing typed leaves the browser.
 */
export type PaletteScope = "everywhere" | "device";

type Listener<T> = (payload: T) => void;

function channel<T>() {
  const listeners = new Set<Listener<T>>();
  return {
    emit(payload: T) {
      listeners.forEach((listener) => listener(payload));
    },
    on(listener: Listener<T>): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const paletteRequests = channel<PaletteScope | undefined>();
const assistantRequests = channel<undefined>();

/** Open the command palette, optionally forcing where it searches for messages. */
export const openCommandPalette = (scope?: PaletteScope) => paletteRequests.emit(scope);
export const onCommandPaletteRequest = paletteRequests.on;

export const openAssistant = () => assistantRequests.emit(undefined);
export const onAssistantRequest = assistantRequests.on;
