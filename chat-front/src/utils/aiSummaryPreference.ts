/**
 * Whether room summaries are redacted on this device before they are sent. On by default:
 * names, emails, phone numbers and ids are swapped for tokens before anything leaves the
 * browser, so the model never learns who was in the conversation. Turning it off sends the
 * messages as written and lets the summary stream as it is generated.
 */
export const AI_SUMMARY_REDACT_KEY = "CC_AI_SUMMARY_REDACT";

export function isSummaryRedactionEnabled(): boolean {
  try {
    return localStorage.getItem(AI_SUMMARY_REDACT_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSummaryRedactionEnabled(on: boolean): void {
  try {
    if (on) localStorage.removeItem(AI_SUMMARY_REDACT_KEY);
    else localStorage.setItem(AI_SUMMARY_REDACT_KEY, "off");
  } catch {
    // storage blocked: the choice simply lasts for this page only
  }
}
