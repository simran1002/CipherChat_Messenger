import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import AskRoomPanel, { type AskMeta } from "./AskRoomPanel";
import type { StreamRun, StreamTurn } from "../../hooks/useStreamTurns";
import type { Source } from "../../services/aiApi";

const SOURCE: Source = {
  ref: 1,
  messageId: "8841",
  roomId: "room-1",
  roomName: "case-review",
  sequenceNumber: 412,
  sender: "Priya Sharma",
  createdAt: "2026-12-01T10:11:12Z",
  snippet: "Filing moves to Friday.",
};

function turn(run: Partial<StreamRun>, question = "When is the filing due?"): StreamTurn<AskMeta> {
  return {
    id: 1,
    meta: { question },
    run: { phase: "done", text: "", sources: [], tools: [], done: null, error: null, ...run },
  };
}

function setup(turns: StreamTurn<AskMeta>[] = [], busy = false) {
  const props = { onAsk: vi.fn(), onStop: vi.fn(), onClear: vi.fn(), onJump: vi.fn() };
  render(<AskRoomPanel turns={turns} busy={busy} {...props} />);
  return props;
}

describe("AskRoomPanel", () => {
  it("says where the question goes before anything is asked", () => {
    setup();
    expect(screen.getByText(/sent to your organisation's model server/i)).toBeInTheDocument();
  });

  it("asks a trimmed question on Enter and refuses one under three characters", () => {
    const props = setup();
    const box = screen.getByLabelText("Question about this room");

    fireEvent.change(box, { target: { value: "hi" } });
    expect(screen.getByRole("button", { name: "Ask" })).toBeDisabled();
    expect(screen.getByText("Type at least 3 characters.")).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(props.onAsk).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: "  what did we decide?  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(props.onAsk).toHaveBeenCalledWith("what did we decide?");
    expect(box).toHaveValue("");
  });

  it("shows a Stop button instead of Ask while an answer is streaming", () => {
    const props = setup([turn({ phase: "streaming", text: "The filing" })], true);
    expect(screen.queryByRole("button", { name: "Ask" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });

  it("renders the answer, its sources and the footer, and jumps from a citation or a source", () => {
    const props = setup([
      turn({
        text: "It moves to **Friday** [1].",
        sources: [SOURCE],
        done: { ms: 4210, promptTokens: 812, completionTokens: 96, model: "local-model" },
      }),
    ]);
    const article = screen.getByRole("article");
    expect(within(article).getByText("Friday").tagName).toBe("STRONG");
    expect(within(article).getByText("4.2 s · 908 tokens (812 read, 96 written) · local-model")).toBeInTheDocument();

    fireEvent.click(within(article).getByRole("button", { name: "Source 1" }));
    expect(props.onJump).toHaveBeenLastCalledWith(412);

    const source = within(article).getByRole("button", { name: /Priya Sharma/ });
    expect(source).toHaveTextContent("Filing moves to Friday.");
    fireEvent.click(source);
    expect(props.onJump).toHaveBeenCalledTimes(2);
  });

  it("announces only the finished answer to screen readers, without markdown or citation markers", () => {
    setup([turn({ text: "It moves to **Friday** [1].", sources: [SOURCE] })]);
    expect(screen.getByRole("status")).toHaveTextContent("It moves to Friday .");
  });

  it("announces that it is working, not the partial text, while streaming", () => {
    setup([turn({ phase: "streaming", text: "It moves" })], true);
    expect(screen.getByRole("status")).toHaveTextContent("Answering…");
  });

  it.each([
    ["ai_busy", /answering other people/i, true],
    ["ai_unavailable", /isn't responding/i, true],
    ["rate_limited", /wait a minute/i, true],
    ["ai_not_configured", /no model is set up/i, false],
    ["embeddings_not_configured", /search by meaning isn't set up/i, false],
  ])("explains %s in plain language", (code, text, retryable) => {
    const props = setup([turn({ phase: "error", error: { code, message: "raw server detail" } })]);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent(code);
    const retry = within(alert).queryByRole("button", { name: /try again/i });
    expect(Boolean(retry)).toBe(retryable);
    if (retry) {
      fireEvent.click(retry);
      expect(props.onAsk).toHaveBeenCalledWith("When is the filing due?");
    }
  });

  it("keeps the partial answer visible when the stream is stopped", () => {
    setup([turn({ phase: "stopped", text: "It moves to" })]);
    expect(screen.getByText("It moves to")).toBeInTheDocument();
    expect(screen.getByText(/stopped before the answer was finished/i)).toBeInTheDocument();
  });

  it("clears the visible turns on request", () => {
    const props = setup([turn({ text: "Done." })]);
    fireEvent.click(screen.getByRole("button", { name: /clear/i }));
    expect(props.onClear).toHaveBeenCalledTimes(1);
  });
});
