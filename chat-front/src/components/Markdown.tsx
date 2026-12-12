/**
 * Small, safe renderer for model output.
 *
 * Supports paragraphs, headings, bold, italic, inline code, fenced code, ordered and
 * unordered lists, http(s) links and inline citation markers like `[1]`. Everything is
 * built as React elements from plain strings: there is no HTML parsing and no
 * dangerouslySetInnerHTML, so markup in the input is shown as the text it is.
 *
 * `streaming` makes half-arrived syntax render the way it will once complete (an open
 * `**`, backtick or code fence is treated as running to the end), so text does not
 * restyle itself as the closing marker arrives.
 */
import { memo, useMemo, type ReactNode } from "react";

interface MarkdownProps {
  text: string;
  /** True while more text is still arriving. */
  streaming?: boolean;
  /** Makes citation markers clickable. Without it they render as plain text. */
  onCitation?: (ref: number) => void;
  /** When given, only these numbers are treated as citations (anything else stays text). */
  citationRefs?: readonly number[];
  className?: string;
}

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] };

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    const fence = FENCE.exec(line);
    if (fence) {
      flushParagraph();
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      // An unclosed fence runs to the end of the text, which is also what streaming needs
      while (i < lines.length && !(lines[i]!.trim().startsWith(marker[0]!.repeat(3)) && lines[i]!.trim().replace(/[`~]/g, "") === "")) {
        body.push(lines[i]!);
        i++;
      }
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]!.replace(/\s+#+\s*$/, "") });
      continue;
    }

    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const ordered = Boolean(numbered);
      const text = bullet ? bullet[1]! : numbered![2]!;
      const last = blocks[blocks.length - 1];
      if (last && last.kind === "list" && last.ordered === ordered && lines[i - 1]?.trim() !== "") {
        last.items.push(text);
      } else {
        blocks.push({ kind: "list", ordered, start: numbered ? Number(numbered[1]) : 1, items: [text] });
      }
      continue;
    }

    // An indented line directly under a list item continues that item
    const previous = blocks[blocks.length - 1];
    if (paragraph.length === 0 && previous?.kind === "list" && /^\s+\S/.test(line) && lines[i - 1]?.trim() !== "") {
      previous.items[previous.items.length - 1] += ` ${line.trim()}`;
      continue;
    }

    paragraph.push(line);
  }
  flushParagraph();
  return blocks;
}

function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

interface InlineContext {
  streaming: boolean;
  onCitation?: (ref: number) => void;
  isCitation: (ref: number) => boolean;
}

const CITATION = /^\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/;
const LINK = /^\[([^\]\n]+)\]\(([^)\s]+)\)/;
const PARTIAL_LINK = /^\[([^\]\n]+)\]\([^)\s]*$/;
const WORD = /[\p{L}\p{N}]/u;
const TRAILING_MARKER = /^(?:`|\*{1,2}|_{1,2})$/;

/** Index of the closing `marker` for an emphasis run opened just before `from`, or -1. */
function findClosing(src: string, marker: string, from: number): number {
  for (let at = src.indexOf(marker, from); at !== -1; at = src.indexOf(marker, at + 1)) {
    const before = src[at - 1];
    if (at === from || before === undefined || /\s/.test(before)) continue;
    // `_` only closes at a word boundary, so snake_case stays literal
    if (marker === "_" && WORD.test(src[at + 1] ?? "")) continue;
    return at;
  }
  return -1;
}

function renderInline(src: string, ctx: InlineContext): ReactNode[] {
  const out: ReactNode[] = [];
  let text = "";
  let key = 0;
  const push = (node: ReactNode) => {
    if (text) {
      out.push(text);
      text = "";
    }
    out.push(node);
  };

  // Text inside a run that has already closed is final, whatever is still arriving after it
  const complete = ctx.streaming ? { ...ctx, streaming: false } : ctx;

  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const rest = src.slice(i);

    // A marker that has only just arrived at the very end may be half of a longer one:
    // leave it out until the next characters say what it is.
    if (ctx.streaming && TRAILING_MARKER.test(rest)) break;

    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1 || (end === -1 && ctx.streaming && i + 1 < src.length)) {
        push(
          <code key={key++} className="rounded bg-gray-900/70 px-1 py-0.5 font-mono text-[0.85em] text-violet-200">
            {src.slice(i + 1, end === -1 ? undefined : end)}
          </code>
        );
        i = end === -1 ? src.length : end + 1;
        continue;
      }
    } else if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const opens = i + 2 < src.length && !/\s/.test(src[i + 2]!);
      let end = opens ? src.indexOf(marker, i + 2) : -1;
      // In a run like `***`, the closing pair is the last two characters of the run
      while (end !== -1 && src[end + 2] === marker[0]) end++;
      if (end > i + 2 || (opens && end === -1 && ctx.streaming)) {
        push(
          <strong key={key++} className="font-semibold text-white">
            {renderInline(src.slice(i + 2, end === -1 ? undefined : end), end === -1 ? ctx : complete)}
          </strong>
        );
        i = end === -1 ? src.length : end + 2;
        continue;
      }
      // Not a bold run: keep both characters literal so the second is not read as italic
      text += marker;
      i += 2;
      continue;
    } else if (ch === "*" || ch === "_") {
      const next = src[i + 1];
      const before = src[i - 1];
      const opens = next !== undefined && !/\s/.test(next) && next !== ch && (ch === "*" || before === undefined || !WORD.test(before));
      const end = opens ? findClosing(src, ch, i + 1) : -1;
      if (end !== -1) {
        push(<em key={key++}>{renderInline(src.slice(i + 1, end), complete)}</em>);
        i = end + 1;
        continue;
      }
    } else if (ch === "[") {
      const onCitation = ctx.onCitation;
      const citation = onCitation ? CITATION.exec(rest) : null;
      if (citation && onCitation) {
        const refs = citation[1]!.split(",").map((n) => Number(n.trim()));
        if (refs.every(ctx.isCitation)) {
          for (const ref of refs) {
            push(
              <button
                key={key++}
                type="button"
                onClick={() => onCitation(ref)}
                aria-label={`Source ${ref}`}
                title={`Go to source ${ref}`}
                className="mx-0.5 inline-flex h-[1.15rem] min-w-[1.15rem] items-center justify-center rounded-md bg-violet-500/25 px-1 align-baseline text-[10px] font-semibold text-violet-100 hover:bg-violet-500/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300"
              >
                {ref}
              </button>
            );
          }
          i += citation[0].length;
          continue;
        }
      }
      const link = LINK.exec(rest);
      if (link) {
        const href = safeHref(link[2]!);
        if (href) {
          push(
            <a
              key={key++}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-violet-300 underline underline-offset-2 hover:text-violet-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300 rounded-sm"
            >
              {renderInline(link[1]!, { ...complete, onCitation: undefined })}
            </a>
          );
          i += link[0].length;
          continue;
        }
      } else if (ctx.streaming) {
        // A link whose address is still arriving: show its label, not the half-typed syntax
        const partial = PARTIAL_LINK.exec(rest);
        if (partial) {
          text += partial[1]!;
          i = src.length;
          continue;
        }
      }
    }

    text += ch;
    i++;
  }
  if (text) out.push(text);
  return out;
}

const HEADING_CLASS = "font-semibold text-white";

const Markdown = memo(function Markdown({ text, streaming = false, onCitation, citationRefs, className }: MarkdownProps) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  const ctx = useMemo<InlineContext>(() => {
    const allowed = citationRefs ? new Set(citationRefs) : null;
    return { streaming, onCitation, isCitation: (ref) => (allowed ? allowed.has(ref) : ref > 0) };
  }, [streaming, onCitation, citationRefs]);

  return (
    <div className={`space-y-2 break-words text-sm leading-relaxed text-gray-200 ${className ?? ""}`}>
      {blocks.map((block, index) => {
        // Only the last block can still be growing; earlier ones are complete
        const blockCtx = streaming && index < blocks.length - 1 ? { ...ctx, streaming: false } : ctx;
        switch (block.kind) {
          case "code":
            return (
              <pre key={index} className="overflow-x-auto rounded-lg border border-gray-700 bg-gray-900/80 p-3 text-xs text-gray-200">
                <code className="font-mono">{block.text}</code>
              </pre>
            );
          case "heading":
            return (
              <p key={index} role="heading" aria-level={Math.min(block.level + 2, 6)} className={HEADING_CLASS}>
                {renderInline(block.text, blockCtx)}
              </p>
            );
          case "list": {
            const items = block.items.map((item, n) => <li key={n}>{renderInline(item, blockCtx)}</li>);
            return block.ordered ? (
              <ol key={index} start={block.start} className="list-decimal space-y-1 pl-5">
                {items}
              </ol>
            ) : (
              <ul key={index} className="list-disc space-y-1 pl-5">
                {items}
              </ul>
            );
          }
          default:
            return (
              <p key={index} className="whitespace-pre-wrap">
                {renderInline(block.text, blockCtx)}
              </p>
            );
        }
      })}
    </div>
  );
});

export default Markdown;
