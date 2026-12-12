/**
 * Translate one room message. The text goes to this app's own server (POST /ai/compose
 * with action "translate"), which hands it to the model server the operator runs; no
 * third-party translation service is involved. Rooms only: the caller renders this for
 * room messages when the compose feature is available.
 */
import { useEffect, useId, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { LanguageIcon } from "@heroicons/react/24/outline";
import { aiErrorFrom, composeText } from "../services/aiApi";
import { aiErrorMessage } from "../utils/errorMessages";
import { TRANSLATION_LANGUAGES } from "../utils/composeOptions";

interface TranslateButtonProps {
  text: string;
  /** Accepted for call-site parity; not used inside the component. */
  messageId?: string;
}

const TranslateButton = ({ text }: TranslateButtonProps) => {
  const [open, setOpen] = useState(false);
  const [translated, setTranslated] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [activeLang, setActiveLang] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const menuId = useId();

  useEffect(() => () => abortRef.current?.abort(), []);

  // Close the language list on Escape or a click elsewhere
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [open]);

  const clear = () => {
    abortRef.current?.abort();
    setTranslated(null);
    setActiveLang(null);
    setFailed(false);
    setLoading(false);
  };

  const handleTranslate = async (language: string) => {
    setOpen(false);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setFailed(false);
    setTranslated(null);
    setActiveLang(language);
    try {
      const result = await composeText({ text, action: "translate", targetLanguage: language }, controller.signal);
      if (controller.signal.aborted) return;
      setTranslated(result);
    } catch (err) {
      if (controller.signal.aborted) return;
      setFailed(true);
      setTranslated(aiErrorMessage(aiErrorFrom(err).code, "Translation isn't available right now."));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  };

  const showing = loading || translated !== null;

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={() => {
          if (showing) clear();
          else setOpen((v) => !v);
        }}
        title={showing ? "Hide translation" : "Translate (the text is sent to your organisation's model server)"}
        aria-label={showing ? "Hide translation" : "Translate message"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        className={`p-1 rounded hover:bg-white/10 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300 ${showing && !failed ? "text-blue-300" : "text-white/50 hover:text-white/80"}`}
      >
        <LanguageIcon className="w-3.5 h-3.5" aria-hidden="true" />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            id={menuId}
            role="menu"
            aria-label="Translate into"
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            className="absolute bottom-6 right-0 w-44 max-h-64 overflow-y-auto bg-gray-800 border border-gray-700 rounded-xl shadow-2xl z-50"
          >
            {TRANSLATION_LANGUAGES.map((language) => (
              <button
                key={language}
                type="button"
                role="menuitem"
                onClick={() => void handleTranslate(language)}
                className="w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-700 focus:bg-gray-700 focus:outline-none transition-colors"
              >
                {language}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showing && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            aria-live="polite"
            className={`mt-1.5 text-xs italic leading-relaxed border-l-2 pl-2 ${failed ? "border-red-400/50 text-red-200" : "border-blue-400/40 opacity-75"}`}
          >
            {loading ? `Translating into ${activeLang}…` : translated}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default TranslateButton;
