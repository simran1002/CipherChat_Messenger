/**
 * Shared modal semantics: role/aria attributes, Escape-to-close, focus moved
 * into the dialog when it opens and handed back to whatever opened it when it
 * closes. Not a full focus trap — Tab can still leave the dialog.
 */
import { useEffect, useRef } from "react";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DialogProps {
  role: "dialog";
  "aria-modal": true;
  "aria-labelledby": string;
  tabIndex: -1;
}

/**
 * @param enabled  false while the dialog is mounted but hidden (panels that
 *                 stay mounted and toggle an `isOpen` prop) — nothing is wired
 *                 up until it flips to true.
 */
export function useDialog(onClose: () => void, titleId: string, enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  // Latest handler without re-running the effect (the caller usually passes an inline arrow)
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!enabled) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) {
      const first = el.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? el).focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      // Only hand focus back if the opener is still on the page
      if (opener && opener.isConnected) opener.focus();
    };
  }, [enabled]);

  const dialogProps: DialogProps = {
    role: "dialog",
    "aria-modal": true,
    "aria-labelledby": titleId,
    tabIndex: -1,
  };

  return { ref, dialogProps };
}
