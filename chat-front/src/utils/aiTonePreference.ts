/**
 * Opt-in switch for the composer's tone hints. Off by default: enabling it
 * means drafts longer than a few words are posted to the server's AI model
 * while you type, which is a privacy trade the user has to make explicitly.
 */
export const AI_TONE_STORAGE_KEY = "CC_AI_TONE";

export function isAiToneEnabled(): boolean {
  try {
    return localStorage.getItem(AI_TONE_STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

export function setAiToneEnabled(on: boolean): void {
  try {
    if (on) localStorage.setItem(AI_TONE_STORAGE_KEY, "on");
    else localStorage.removeItem(AI_TONE_STORAGE_KEY);
  } catch {
    // storage blocked: the composer simply keeps the default (off)
  }
}
