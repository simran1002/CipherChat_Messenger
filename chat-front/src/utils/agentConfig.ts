/** What to show someone connecting an external agent to this server's agent endpoint. */

/** Stands in for the secret in examples; the real token is never written into one. */
export const TOKEN_PLACEHOLDER = "YOUR_ACCESS_TOKEN";

/** The settings block most agents that speak the Model Context Protocol over HTTP accept. */
export function agentConfigSnippet(url: string): string {
  return JSON.stringify(
    { mcpServers: { cipherchat: { type: "http", url, headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` } } } },
    null,
    2
  );
}
