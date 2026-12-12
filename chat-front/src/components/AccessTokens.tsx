/**
 * Personal access tokens, and how to point an external agent at this server.
 *
 * A token lets a program outside the browser call the server's agent endpoint (/mcp) as
 * the signed-in user. The server stores only a hash, so the secret can be shown exactly
 * once, when it is created; this component never keeps it beyond that moment.
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { CheckIcon, ClipboardDocumentIcon, KeyIcon, TrashIcon } from "@heroicons/react/24/outline";
import {
  ACCESS_TOKEN_LIMIT,
  aiErrorFrom,
  createAccessToken,
  listAccessTokens,
  mcpEndpointUrl,
  revokeAccessToken,
  type AccessToken,
  type CreatedAccessToken,
} from "../services/aiApi";
import { TOKEN_PLACEHOLDER, agentConfigSnippet } from "../utils/agentConfig";
import { aiErrorMessage } from "../utils/errorMessages";
import { makeToast } from "../utils/toast";

const NAME_MAX_CHARS = 60;
const EXPIRY_CHOICES = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
];

const formatDay = (iso: string | null) => {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};

function describeToken(token: AccessToken): string {
  const parts = [`Created ${formatDay(token.createdAt)}`];
  parts.push(token.lastUsedAt ? `last used ${formatDay(token.lastUsedAt)}` : "never used");
  if (token.expiresAt) {
    const expired = new Date(token.expiresAt).getTime() < Date.now();
    parts.push(expired ? `expired ${formatDay(token.expiresAt)}` : `expires ${formatDay(token.expiresAt)}`);
  } else {
    parts.push("does not expire");
  }
  return parts.join(" · ");
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      makeToast("error", "Couldn't copy. Select the text and copy it yourself.");
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={label}
      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-gray-600 px-2 py-1.5 text-xs text-gray-200 hover:border-gray-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
    >
      {copied ? <CheckIcon className="h-4 w-4 text-emerald-400" aria-hidden="true" /> : <ClipboardDocumentIcon className="h-4 w-4" aria-hidden="true" />}
      <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

const AccessTokens = () => {
  const [tokens, setTokens] = useState<AccessToken[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [days, setDays] = useState(30);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedAccessToken | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const nameId = useId();
  const daysId = useId();
  const secretId = useId();
  const endpoint = mcpEndpointUrl();

  const load = useCallback(async () => {
    try {
      setTokens(await listAccessTokens());
      setLoadError(null);
    } catch (err) {
      // A server without this feature has no such route: show nothing rather than an error
      if (aiErrorFrom(err).status === 404) setUnavailable(true);
      else setLoadError("Couldn't load your access tokens.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (unavailable) return null;

  const atLimit = (tokens?.length ?? 0) >= ACCESS_TOKEN_LIMIT;

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || creating || atLimit) return;
    setCreating(true);
    setFormError(null);
    try {
      const token = await createAccessToken(trimmed, days);
      setCreated(token);
      setName("");
      await load();
    } catch (err) {
      const problem = aiErrorFrom(err);
      setFormError(aiErrorMessage(problem.code, problem.message || "Couldn't create the token. Please try again."));
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (token: AccessToken) => {
    setRevoking(token.id);
    try {
      await revokeAccessToken(token.id);
      if (created?.id === token.id) setCreated(null);
      makeToast("success", `Token "${token.name}" revoked`);
      await load();
    } catch {
      makeToast("error", "Couldn't revoke that token. Please try again.");
    } finally {
      setRevoking(null);
      setConfirming(null);
    }
  };

  return (
    <section
      aria-labelledby="access-tokens-title"
      className="mt-4 w-full max-w-md rounded-3xl border border-gray-700/50 bg-gray-800/80 p-5 shadow-2xl backdrop-blur-sm"
    >
      <h3 id="access-tokens-title" className="flex items-center gap-2 text-sm font-semibold text-white">
        <KeyIcon className="h-4 w-4 text-violet-400" aria-hidden="true" />
        Access tokens
        {tokens && <span className="text-xs font-normal text-gray-500">({tokens.length})</span>}
      </h3>
      <p className="mt-1.5 text-xs leading-relaxed text-gray-400">
        A token lets an agent or script outside this browser read your rooms through this server: list rooms, search
        messages, read recent messages and see unread counts. It cannot send or change anything. Anyone who has the token
        can read what you can read in rooms, so treat it like a password. Tokens stop working when you change your password.
      </p>

      {created && (
        <div role="status" className="mt-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3">
          <label htmlFor={secretId} className="block text-xs font-medium text-emerald-200">
            New token "{created.name}"
          </label>
          <div className="mt-1.5 flex items-center gap-2">
            <input
              id={secretId}
              readOnly
              value={created.token}
              onFocus={(e) => e.currentTarget.select()}
              className="min-w-0 flex-1 rounded-lg border border-gray-600 bg-gray-900 px-2 py-1.5 font-mono text-xs text-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
            />
            <CopyButton text={created.token} label="Copy the new token" />
          </div>
          <p className="mt-2 text-[11px] leading-snug text-emerald-100/90">
            Copy it now. This is the only time it is shown: it cannot be looked up again, here or anywhere else. If you
            lose it, revoke it and create another.
          </p>
          <button
            type="button"
            onClick={() => setCreated(null)}
            className="mt-2 rounded-lg bg-gray-700 px-3 py-1.5 text-xs text-gray-100 hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
          >
            I've copied it
          </button>
        </div>
      )}

      {loadError ? (
        <p role="alert" className="mt-3 text-xs text-red-300">
          {loadError}{" "}
          <button type="button" onClick={() => void load()} className="underline underline-offset-2 hover:text-red-200">
            Try again
          </button>
        </p>
      ) : tokens === null ? (
        <p className="mt-3 text-xs text-gray-500">Loading…</p>
      ) : tokens.length === 0 ? (
        <p className="mt-3 text-xs text-gray-500">You have no access tokens.</p>
      ) : (
        <ul className="mt-3 space-y-2" aria-label="Your access tokens">
          {tokens.map((token) => (
            <li key={token.id} className="rounded-xl border border-gray-700/40 bg-gray-900/50 px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-gray-200">{token.name}</p>
                  <p className="truncate text-[11px] text-gray-500">{describeToken(token)}</p>
                </div>
                {confirming !== token.id && (
                  <button
                    type="button"
                    onClick={() => setConfirming(token.id)}
                    aria-label={`Revoke token ${token.name}`}
                    className="shrink-0 rounded-lg p-1.5 text-gray-400 transition-colors hover:bg-rose-600/10 hover:text-rose-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                  >
                    <TrashIcon className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </div>
              {confirming === token.id && (
                <div role="group" aria-label={`Confirm revoking ${token.name}`} className="mt-2 flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 text-[11px] text-rose-200">
                    Revoke this token? Anything using it stops working straight away, and this cannot be undone.
                  </p>
                  <button
                    type="button"
                    autoFocus
                    onClick={() => void revoke(token)}
                    disabled={revoking !== null}
                    className="rounded-lg border border-rose-500/40 bg-rose-600/20 px-2.5 py-1 text-xs text-rose-200 hover:bg-rose-600/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:opacity-50"
                  >
                    {revoking === token.id ? "Revoking…" : "Revoke"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirming(null)}
                    disabled={revoking !== null}
                    className="rounded-lg px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 disabled:opacity-50"
                  >
                    Keep
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {tokens !== null && (
        <form onSubmit={create} className="mt-4 space-y-2 border-t border-gray-700/60 pt-3">
          <p className="text-xs font-medium text-gray-200">Create a token</p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <label htmlFor={nameId} className="mb-1 block text-[11px] text-gray-400">
                Name (what it is for)
              </label>
              <input
                id={nameId}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={NAME_MAX_CHARS}
                placeholder="e.g. Desktop agent"
                disabled={atLimit}
                className="w-full rounded-lg border border-gray-600 bg-gray-700/60 px-2.5 py-1.5 text-xs text-gray-100 placeholder-gray-500 outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500/40 disabled:opacity-50"
              />
            </div>
            <div>
              <label htmlFor={daysId} className="mb-1 block text-[11px] text-gray-400">
                Expires after
              </label>
              <select
                id={daysId}
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
                disabled={atLimit}
                className="rounded-lg border border-gray-600 bg-gray-700/60 py-1.5 pl-2 pr-7 text-xs text-gray-100 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500/40 disabled:opacity-50"
              >
                {EXPIRY_CHOICES.map((choice) => (
                  <option key={choice.days} value={choice.days}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              disabled={!name.trim() || creating || atLimit}
              className="rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-300 disabled:opacity-40"
            >
              {creating ? "Creating…" : "Create token"}
            </button>
          </div>
          {atLimit && (
            <p className="text-[11px] text-amber-200">
              You have {ACCESS_TOKEN_LIMIT} tokens, which is the most allowed. Revoke one to create another.
            </p>
          )}
          {formError && (
            <p role="alert" className="text-[11px] text-red-300">
              {formError}
            </p>
          )}
        </form>
      )}

      <div className="mt-4 border-t border-gray-700/60 pt-3">
        <h4 className="text-xs font-medium text-gray-200">Connect an agent</h4>
        <p className="mt-1 text-[11px] leading-relaxed text-gray-400">
          Agents that speak the Model Context Protocol connect to this address and send a token with every request.
        </p>
        <div className="mt-2 flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 text-[11px] text-gray-200" data-testid="mcp-endpoint">
            {endpoint}
          </code>
          <CopyButton text={endpoint} label="Copy the agent address" />
        </div>
        <div className="mt-2 flex items-start gap-2">
          <pre
            tabIndex={0}
            aria-label="Example agent settings"
            className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-gray-700 bg-gray-900 p-2 text-[11px] leading-snug text-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400"
          >
            {agentConfigSnippet(endpoint)}
          </pre>
          <CopyButton text={agentConfigSnippet(endpoint)} label="Copy the example settings" />
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-gray-500">
          Replace {TOKEN_PLACEHOLDER} with a token you created above. Where this block goes, and its exact field names,
          depend on the agent you use; check its own instructions.
        </p>
      </div>
    </section>
  );
};

export default AccessTokens;
