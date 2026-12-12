import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../../test/motionMock")).motionMock());
vi.mock("../../services/api", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
vi.mock("../../utils/toast", () => ({ makeToast: vi.fn() }));
vi.mock("../EmojiPickerWrapper", () => ({ default: () => null }));
vi.mock("../VoiceRecorder", () => ({ default: () => null }));
vi.mock("../SelfDestructPicker", () => ({ default: () => null }));

import MessageInput from "../MessageInput";
import api from "../../services/api";
import { resetAiStatusCache } from "../../services/aiApi";

type PostFn = (url: string, body?: unknown, config?: { signal?: AbortSignal }) => Promise<{ data: unknown }>;
const getMock = api.get as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;
const postMock = api.post as unknown as Mock<PostFn>;

function statusWith(features: string[]) {
  getMock.mockImplementation(async (url) => {
    if (url === "/api/v1/ai/status") {
      return { data: { chat: true, embeddings: false, model: "m", embeddingModel: null, indexed: { messages: 0, pending: 0 }, features } };
    }
    return { data: { members: [] } };
  });
}

function Harness({ chatroomId, initial = "" }: { chatroomId?: string; initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <MessageInput
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onSubmit={vi.fn()}
      onTyping={vi.fn()}
      onSendFile={vi.fn()}
      onSendVoice={vi.fn()}
      onSendLocation={vi.fn()}
      onCancelReply={vi.fn()}
      expiresIn={null}
      onExpiresInChange={vi.fn()}
      chatroomId={chatroomId}
    />
  );
}

const draftBox = () => screen.getByLabelText("Message input");
const composeCalls = () => postMock.mock.calls.filter(([url]) => url === "/api/v1/ai/compose");
const openMenu = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Writing help" }));
  return screen.getByRole("menu");
};

describe("writing help in the room message box", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAiStatusCache();
    localStorage.clear();
    statusWith(["compose"]);
  });

  it("is not offered when the server has no compose feature", async () => {
    statusWith(["search"]);
    render(<Harness chatroomId="room-1" initial="hello there" />);
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/v1/ai/status", expect.anything()));
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Writing help" })).not.toBeInTheDocument();
  });

  it("is not offered outside a room, and no capability lookup is made", async () => {
    render(<Harness initial="hello there" />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Writing help" })).not.toBeInTheDocument();
    expect(getMock).not.toHaveBeenCalled();
  });

  it("lists the rewrites and says where the draft goes", async () => {
    render(<Harness chatroomId="room-1" initial="can u send me teh file" />);
    const menu = await openMenu();
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Rewrite", "Shorten", "More formal", "Friendlier", "Fix grammar", "Translate… ",
    ]);
    expect(within(menu).getByText(/sent to your organisation's model server/i)).toBeInTheDocument();
    expect(within(menu).getAllByRole("menuitem")[0]).toHaveFocus();
  });

  it("replaces the draft with the result and restores it on Undo", async () => {
    postMock.mockResolvedValue({ data: { text: "Could you send me the file?" } });
    render(<Harness chatroomId="room-1" initial="can u send me teh file" />);
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Fix grammar" }));

    expect(postMock).toHaveBeenCalledWith(
      "/api/v1/ai/compose",
      { text: "can u send me teh file", action: "fix" },
      { signal: expect.any(AbortSignal) }
    );
    await waitFor(() => expect(draftBox()).toHaveValue("Could you send me the file?"));
    expect(screen.getByText("Grammar fixed.")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(draftBox()).toHaveValue("can u send me teh file");
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("translates through the same endpoint with the chosen language", async () => {
    postMock.mockResolvedValue({ data: { text: "¿Puedes enviarme el archivo?" } });
    render(<Harness chatroomId="room-1" initial="Can you send me the file?" />);
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Translate/ }));
    const languages = within(screen.getByRole("menu", { name: "Translate into" })).getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(languages).toHaveLength(13); // Back + 12 languages
    expect(languages).toEqual(expect.arrayContaining(["Spanish", "Hindi", "Japanese", "Arabic"]));

    fireEvent.click(screen.getByRole("menuitem", { name: "Spanish" }));
    expect(postMock).toHaveBeenCalledWith(
      "/api/v1/ai/compose",
      { text: "Can you send me the file?", action: "translate", targetLanguage: "Spanish" },
      { signal: expect.any(AbortSignal) }
    );
    await waitFor(() => expect(draftBox()).toHaveValue("¿Puedes enviarme el archivo?"));
    expect(screen.getByText("Draft translated into Spanish.")).toBeInTheDocument();
  });

  it("drops Undo once the user edits the new text", async () => {
    postMock.mockResolvedValue({ data: { text: "Shorter." } });
    render(<Harness chatroomId="room-1" initial="A rather long sentence." />);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Shorten" }));
    await screen.findByRole("button", { name: "Undo" });
    fireEvent.change(draftBox(), { target: { value: "Shorter. Mostly." } });
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("cancels the request and leaves the draft alone when the user keeps typing", async () => {
    let resolve!: (value: { data: unknown }) => void;
    let signal: AbortSignal | undefined;
    postMock.mockImplementation((_url, _body, config) => {
      signal = config?.signal;
      return new Promise((r) => (resolve = r));
    });
    render(<Harness chatroomId="room-1" initial="first thought" />);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Rewrite" }));
    expect(screen.getByText("Rewriting your draft…")).toBeInTheDocument();

    fireEvent.change(draftBox(), { target: { value: "first thought, extended" } });
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByText("Rewriting your draft…")).not.toBeInTheDocument();
    await act(async () => resolve({ data: { text: "A late answer" } }));
    expect(draftBox()).toHaveValue("first thought, extended");
  });

  it("has a Cancel while the request is running", async () => {
    let signal: AbortSignal | undefined;
    postMock.mockImplementation((_url, _body, config) => {
      signal = config?.signal;
      return new Promise(() => {});
    });
    render(<Harness chatroomId="room-1" initial="first thought" />);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Rewrite" }));
    expect(screen.getByRole("button", { name: "Writing help" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(signal?.aborted).toBe(true);
    expect(draftBox()).toHaveValue("first thought");
    expect(screen.getByRole("button", { name: "Writing help" })).toBeEnabled();
  });

  it("explains a refusal in plain language and keeps the draft", async () => {
    postMock.mockRejectedValue({ response: { status: 422, data: { code: "pii_detected", detail: "x" } } });
    render(<Harness chatroomId="room-1" initial="my card is 4111 1111 1111 1111" />);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Rewrite" }));
    expect(await screen.findByText(/personal details/i)).toBeInTheDocument();
    expect(draftBox()).toHaveValue("my card is 4111 1111 1111 1111");
    expect(composeCalls()).toHaveLength(1);
  });

  it("refuses an empty or over-long draft without calling the server", async () => {
    render(<Harness chatroomId="room-1" />);
    let menu = await openMenu();
    expect(within(menu).getByText("Type a message first.")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Rewrite" })).toBeDisabled();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Writing help" })).toHaveFocus();

    fireEvent.change(draftBox(), { target: { value: "x".repeat(2001) } });
    menu = await openMenu();
    expect(within(menu).getByText(/up to 2,000 characters/)).toBeInTheDocument();
    expect(composeCalls()).toHaveLength(0);
  });

  it("moves through the menu with the arrow keys", async () => {
    render(<Harness chatroomId="room-1" initial="hello" />);
    const menu = await openMenu();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(within(menu).getByRole("menuitem", { name: "Shorten" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(within(menu).getByRole("menuitem", { name: /Translate/ })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Home" });
    expect(within(menu).getByRole("menuitem", { name: "Rewrite" })).toHaveFocus();
  });
});
