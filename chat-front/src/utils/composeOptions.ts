/**
 * Shared options for the compose endpoint (POST /api/v1/ai/compose): the languages offered
 * for translation and the length limit the server enforces on the text.
 */

/** The server accepts 1–2000 characters of text. */
export const COMPOSE_MAX_CHARS = 2000;

/** Sent as `targetLanguage`; the model is told the language by name. */
export const TRANSLATION_LANGUAGES: readonly string[] = [
  "English",
  "Spanish",
  "French",
  "German",
  "Portuguese",
  "Italian",
  "Hindi",
  "Arabic",
  "Chinese",
  "Japanese",
  "Korean",
  "Russian",
];

/** The rewrites offered on a draft (everything the endpoint does except translation). */
export const REWRITE_ACTIONS: ReadonlyArray<{
  action: "rewrite" | "shorten" | "formal" | "friendly" | "fix";
  label: string;
  /** Said while the request runs. */
  working: string;
  /** Said once the draft has been replaced. */
  done: string;
}> = [
  { action: "rewrite", label: "Rewrite", working: "Rewriting your draft…", done: "Draft rewritten." },
  { action: "shorten", label: "Shorten", working: "Shortening your draft…", done: "Draft shortened." },
  { action: "formal", label: "More formal", working: "Making your draft more formal…", done: "Draft made more formal." },
  { action: "friendly", label: "Friendlier", working: "Making your draft friendlier…", done: "Draft made friendlier." },
  { action: "fix", label: "Fix grammar", working: "Fixing grammar…", done: "Grammar fixed." },
];
