import { useState, useRef, type FormEvent } from "react";
import { MagnifyingGlassIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { motion } from "framer-motion";
import { SEARCH_MAX_CHARS, SEARCH_MIN_CHARS, type SearchMode } from "../services/aiApi";
import { SEARCH_MODE_LABEL } from "./ai/searchLabels";

interface MessageSearchBarProps {
  onSearch: (query: string, mode: SearchMode) => void;
  onClose: () => void;
  /**
   * Search modes to offer. Omitted or a single entry: no selector is shown (the room is
   * searched the only way available).
   */
  modes?: SearchMode[];
}

const MessageSearchBar = ({ onSearch, onClose, modes }: MessageSearchBarProps) => {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>(modes?.[0] ?? "keyword");
  const inputRef = useRef<HTMLInputElement>(null);
  const activeMode = modes && modes.includes(mode) ? mode : (modes?.[0] ?? "keyword");

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (query.trim().length >= SEARCH_MIN_CHARS) onSearch(query.trim(), activeMode);
  };

  const handleClear = () => {
    setQuery("");
    onSearch("", activeMode);
    inputRef.current?.focus();
  };

  return (
    <motion.form
      initial={{ opacity: 0, width: 0 }}
      animate={{ opacity: 1, width: "auto" }}
      exit={{ opacity: 0, width: 0 }}
      onSubmit={handleSubmit}
      role="search"
      className="flex items-center gap-2 bg-gray-700 rounded-xl px-3 py-1.5"
    >
      <MagnifyingGlassIcon className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
      <input
        ref={inputRef}
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search messages…"
        maxLength={SEARCH_MAX_CHARS}
        aria-label="Search this room's messages"
        className="bg-transparent text-sm text-gray-200 placeholder-gray-500 outline-none w-32 sm:w-48"
      />
      {modes && modes.length > 1 && (
        <select
          value={activeMode}
          onChange={(e) => {
            const next = e.target.value as SearchMode;
            setMode(next);
            if (query.trim().length >= SEARCH_MIN_CHARS) onSearch(query.trim(), next);
          }}
          aria-label="Search mode"
          className="rounded-lg border border-gray-600 bg-gray-800 py-0.5 pl-2 pr-6 text-xs text-gray-200 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
        >
          {modes.map((m) => (
            <option key={m} value={m}>
              {SEARCH_MODE_LABEL[m]}
            </option>
          ))}
        </select>
      )}
      {query && (
        <button type="button" onClick={handleClear} aria-label="Clear search" className="rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400">
          <XMarkIcon className="w-4 h-4 text-gray-400 hover:text-white" aria-hidden="true" />
        </button>
      )}
      <button type="button" onClick={onClose} aria-label="Close search" className="rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400">
        <XMarkIcon className="w-4 h-4 text-gray-500 hover:text-red-400 ml-1" aria-hidden="true" />
      </button>
    </motion.form>
  );
};

export default MessageSearchBar;
