/** Wording for the room search modes and for how a hit matched, shared by every search surface. */
import type { SearchMatch, SearchMode } from "../../services/aiApi";

export const SEARCH_MODE_LABEL: Record<SearchMode, string> = {
  hybrid: "Best match",
  keyword: "Exact words",
  semantic: "Meaning",
};

export const SEARCH_MODE_HINT: Record<SearchMode, string> = {
  hybrid: "words and meaning combined",
  keyword: "messages containing these words",
  semantic: "messages that mean something similar",
};

export const MATCH_LABEL: Record<SearchMatch, string> = {
  keyword: "Words",
  semantic: "Meaning",
  both: "Words + meaning",
};

/**
 * One line saying which search actually ran. When the server fell back (asked for best
 * match, ran exact words because meaning search is not set up) the line says that.
 */
export function describeSearchMode(requested: SearchMode, ran: SearchMode): string {
  if (requested !== ran && ran === "keyword") {
    return "Searched by exact words — search by meaning isn't set up on this server.";
  }
  return `Searched by ${SEARCH_MODE_LABEL[ran].toLowerCase()} (${SEARCH_MODE_HINT[ran]}).`;
}

/** Modes worth offering: "Meaning" only exists when the server has an embedding model. */
export function availableSearchModes(embeddings: boolean): SearchMode[] {
  return embeddings ? ["hybrid", "keyword", "semantic"] : ["keyword"];
}
