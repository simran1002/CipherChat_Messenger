import { expect, test } from "@playwright/test";
import { API, bearer, createRoom, sendRoomMessage, uid, type Account } from "../../support/api";
import { accessToken, currentUserId, registerViaUi } from "../../support/ui";

/** What the server says it can do right now; with no model configured only "search" is listed. */
async function features(page: import("@playwright/test").Page, who: Account): Promise<string[]> {
  const res = await page.request.get(`${API}/api/v1/ai/status`, { headers: bearer(who) });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { features: string[] }).features;
}

test.describe("finding and asking across rooms", () => {
  test("Ctrl+K finds a room message by its words, never one from a room the visitor cannot read, and opens the room at it", async ({ page }) => {
    const user = await registerViaUi(page, "Finder");
    const me: Account = { ...user, id: await currentUserId(page), token: await accessToken(page), refreshCookie: "" };
    const roomId = await createRoom(page.request, me, false);
    const word = `zanzibar${uid()}`;
    const text = `The ${word} shipment leaves on Thursday`;
    await sendRoomMessage(page.request, me, roomId, "Nothing to see in this one");
    await sendRoomMessage(page.request, me, roomId, text);

    // A room the visitor cannot read holds the same word; it must never show up.
    const other = await page.context().browser()!.newContext();
    const stranger = await other.newPage();
    const strangerUser = await registerViaUi(stranger, "Keeper");
    const them: Account = { ...strangerUser, id: await currentUserId(stranger), token: await accessToken(stranger), refreshCookie: "" };
    const secretRoom = await createRoom(stranger.request, them, true);
    await sendRoomMessage(stranger.request, them, secretRoom, `The ${word} invoice is confidential`);
    await other.close();

    await page.goto("/dashboard");
    await page.keyboard.press("Control+k");
    await page.getByPlaceholder("Search or type a command…").fill(word);

    const hit = page.getByRole("option").filter({ hasText: text });
    await expect(hit).toBeVisible();
    await expect(page.getByRole("option").filter({ hasText: "confidential" })).toHaveCount(0);

    await hit.click();
    await expect(page).toHaveURL(new RegExp(`/chatroom/${roomId}`));
    await expect(page.getByText(text).first()).toBeVisible();
  });

  test("asking a room answers from its messages and shows which ones", async ({ page }) => {
    const user = await registerViaUi(page, "Asker");
    const me: Account = { ...user, id: await currentUserId(page), token: await accessToken(page), refreshCookie: "" };
    test.skip(!(await features(page, me)).includes("ask"), "no chat model is configured on this stack");
    test.slow(); // a small model on a CPU takes its time

    const roomId = await createRoom(page.request, me, false);
    await sendRoomMessage(page.request, me, roomId, "Update from the clerk: the filing deadline moved to Friday at 5pm.");
    await sendRoomMessage(page.request, me, roomId, "Lunch is at noon today if anyone wants to join.");

    await page.goto(`/chatroom/${roomId}`);
    await page.getByRole("button", { name: "AI Co-Pilot" }).first().click();
    await page.getByPlaceholder("Ask about this room…").fill("When is the filing deadline?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();

    const answer = page.getByRole("article", { name: "Question: When is the filing deadline?" });
    await expect(answer).toContainText(/friday/i, { timeout: 120_000 });
    // The message the answer rests on is listed under it, word for word.
    await expect(answer).toContainText("the filing deadline moved to Friday at 5pm");
  });
});
