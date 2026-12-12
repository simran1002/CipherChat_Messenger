/**
 * Writing help for a room draft: a menu of rewrites and translations, and the line above
 * the message box that says what is happening and offers Undo. Rooms only — a direct
 * message is end-to-end encrypted and its draft is never sent to the server for this.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUturnLeftIcon, ChevronLeftIcon, ChevronRightIcon, PencilSquareIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { ComposeAssist } from "../../hooks/useComposeAssist";
import { REWRITE_ACTIONS, TRANSLATION_LANGUAGES } from "../../utils/composeOptions";

interface ComposeMenuProps {
  assist: ComposeAssist;
  disabled?: boolean;
}

export function ComposeMenu({ assist, disabled }: ComposeMenuProps) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"actions" | "languages">("actions");
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = (refocus: boolean) => {
    setOpen(false);
    setView("actions");
    if (refocus) buttonRef.current?.focus();
  };

  // Keyboard users land on the first item of whichever list is showing
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [open, view]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setView("actions");
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (view === "languages") setView("actions");
      else close(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      items[(index + step + items.length) % items.length]!.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items[e.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (e.key === "ArrowLeft" && view === "languages") {
      e.preventDefault();
      setView("actions");
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  const itemClass =
    "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-gray-200 transition-colors hover:bg-gray-700 focus:bg-gray-700 focus:outline-none disabled:opacity-40";
  const busy = assist.working !== null;

  return (
    <div className="relative" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => (open ? close(false) : setOpen(true))}
        disabled={disabled || busy}
        title="Writing help: rewrite or translate your draft"
        aria-label="Writing help"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-busy={busy}
        className="rounded-xl p-2 text-gray-400 transition-colors hover:bg-gray-700 hover:text-violet-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 disabled:opacity-40"
      >
        <PencilSquareIcon className="h-5 w-5" aria-hidden="true" />
      </button>

      {open && (
        <div
          id={menuId}
          ref={menuRef}
          role="menu"
          aria-label={view === "actions" ? "Writing help" : "Translate into"}
          onKeyDown={onMenuKeyDown}
          className="absolute bottom-full left-0 z-50 mb-2 max-h-72 w-60 overflow-y-auto rounded-xl border border-gray-700 bg-gray-800 py-1 shadow-2xl"
        >
          <p className="border-b border-gray-700 px-3 pb-1.5 pt-1 text-[10px] leading-snug text-gray-500">
            {assist.blocked ??
              "Your draft is sent to your organisation's model server and replaced with the result. You can undo it."}
          </p>
          {view === "actions" ? (
            <>
              {REWRITE_ACTIONS.map(({ action, label }) => (
                <button
                  key={action}
                  type="button"
                  role="menuitem"
                  disabled={assist.blocked !== null}
                  onClick={() => {
                    close(true);
                    assist.run(action);
                  }}
                  className={itemClass}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={false}
                disabled={assist.blocked !== null}
                onClick={() => setView("languages")}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight") {
                    e.preventDefault();
                    setView("languages");
                  }
                }}
                className={itemClass}
              >
                Translate… <ChevronRightIcon className="h-3.5 w-3.5 text-gray-500" aria-hidden="true" />
              </button>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" onClick={() => setView("actions")} className={`${itemClass} !justify-start text-gray-400`}>
                <ChevronLeftIcon className="h-3.5 w-3.5" aria-hidden="true" /> Back
              </button>
              {TRANSLATION_LANGUAGES.map((language) => (
                <button
                  key={language}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    close(true);
                    assist.run("translate", language);
                  }}
                  className={itemClass}
                >
                  {language}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The line above the message box: progress with Cancel, the result with Undo, or the error. */
export function ComposeNotice({ assist }: { assist: ComposeAssist }) {
  const { working, applied, error } = assist;
  const linkClass =
    "inline-flex items-center gap-1 rounded text-xs text-violet-400 underline underline-offset-2 hover:text-violet-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400";
  return (
    <div role="status" aria-live="polite">
      {(working || applied || error) && (
        <div className="flex items-center gap-2 px-4 pb-0 pt-2">
          {working ? (
            <>
              <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-violet-400/40 border-t-violet-400" aria-hidden="true" />
              <span className="text-xs text-gray-400">{working}</span>
              <button type="button" onClick={assist.cancel} className={linkClass}>
                Cancel
              </button>
            </>
          ) : error ? (
            <span className="text-xs text-red-300">{error}</span>
          ) : (
            <>
              <span className="text-xs text-gray-400">{applied}</span>
              <button type="button" onClick={assist.undo} className={linkClass}>
                <ArrowUturnLeftIcon className="h-3 w-3" aria-hidden="true" /> Undo
              </button>
            </>
          )}
          {!working && (
            <button
              type="button"
              onClick={assist.dismiss}
              aria-label="Dismiss"
              className="ml-auto rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            >
              <XMarkIcon className="h-3.5 w-3.5 text-gray-600 hover:text-gray-400" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
