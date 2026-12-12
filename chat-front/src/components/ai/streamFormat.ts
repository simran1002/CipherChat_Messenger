/** Text helpers shared by the panels that show a streamed answer. */
import type { DoneEvent, Source, ToolEvent } from "../../services/aiApi";

const TOOL_LABELS: Record<string, { running: string; done: string }> = {
  list_rooms: { running: "Listing your rooms…", done: "Listed your rooms" },
  search_messages: { running: "Searching messages…", done: "Searched messages" },
  recent_messages: { running: "Reading recent messages…", done: "Read recent messages" },
  unread_overview: { running: "Checking unread counts…", done: "Checked unread counts" },
};

/** One line for an assistant tool call: what it is doing or did, plus the server's summary of the result. */
export function describeTool(tool: ToolEvent): string {
  const labels = TOOL_LABELS[tool.name] ?? { running: `Running ${tool.name}…`, done: `Ran ${tool.name}` };
  if (tool.status === "running") return labels.running;
  return tool.summary ? `${labels.done}: ${tool.summary}` : labels.done;
}

/**
 * The sources to list under an answer. Once the answer is complete the server says which
 * ones it really cited: list those. Until then, or when it cited none, list all it was given.
 */
export function listedSources(sources: Source[], done: DoneEvent | null): Source[] {
  const cited = done?.citations;
  return cited && cited.length > 0 ? sources.filter((s) => cited.includes(s.ref)) : sources;
}

/** Markdown syntax read aloud is noise: reduce an answer to its words for announcements. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, "")
    .replace(/\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/g, "")
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1")
    .replace(/[*_`#]+/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** "4.2 s · 908 tokens (812 read, 96 written) · model-name" from a stream's `done` event. */
export function formatDone(done: DoneEvent | null): string {
  if (!done) return "";
  const parts: string[] = [];
  if (typeof done.ms === "number") parts.push(done.ms < 1000 ? `${Math.round(done.ms)} ms` : `${(done.ms / 1000).toFixed(1)} s`);
  if (typeof done.promptTokens === "number" && typeof done.completionTokens === "number") {
    parts.push(`${done.promptTokens + done.completionTokens} tokens (${done.promptTokens} read, ${done.completionTokens} written)`);
  }
  if (done.model) parts.push(done.model);
  return parts.join(" · ");
}
