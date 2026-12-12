import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("framer-motion", async () => (await import("../../test/motionMock")).motionMock());
vi.mock("../../services/api", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
vi.mock("../../utils/toast", () => ({ makeToast: vi.fn() }));
vi.mock("../../services/aiApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/aiApi")>()),
  streamCatchUp: vi.fn(),
  markRoomRead: vi.fn(),
}));

import CatchUpDialog from "./CatchUpDialog";
import { markRoomRead, streamCatchUp, toRoomDigest, type RoomDigest, type SseHandlers } from "../../services/aiApi";
import { makeToast } from "../../utils/toast";

const streamMock = streamCatchUp as unknown as Mock<(roomIds: string[] | undefined, handlers: SseHandlers, signal?: AbortSignal) => Promise<void>>;
const markReadMock = markRoomRead as unknown as Mock<(roomId: string, upTo?: number | null) => Promise<void>>;

const ROOMS = [
  { id: "r1", name: "case-review", unread: 37 },
  { id: "r2", name: "ops", unread: 4 },
];

const digest = (raw: Record<string, unknown>): RoomDigest => toRoomDigest(raw)!;

const CASE_REVIEW = digest({
  roomId: "r1",
  roomName: "case-review",
  unread: 37,
  summary: "The team moved the filing.",
  decisions: ["Filing moves to Friday"],
  actionItems: [
    { text: "Send the draft motion to Marcus", owner: "Elena Vasquez" },
    { text: "Book the meeting room", owner: null },
  ],
  mentions: [{ messageId: "8841", sequenceNumber: 412, sender: "Priya Sharma", snippet: "can you confirm Friday?" }],
  fromSequence: 376,
  toSequence: 412,
});

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}|${JSON.stringify(location.state)}`}</p>;
}

function setup() {
  let handlers!: SseHandlers;
  let signal: AbortSignal | undefined;
  streamMock.mockImplementation((_ids, h, s) => {
    handlers = h;
    signal = s;
    s?.addEventListener("abort", () => h.onAbort?.());
    return Promise.resolve();
  });
  const onClose = vi.fn();
  const onRead = vi.fn();
  render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Routes>
        <Route path="*" element={<><CatchUpDialog rooms={ROOMS} onClose={onClose} onRead={onRead} /><Where /></>} />
      </Routes>
    </MemoryRouter>
  );
  return { onClose, onRead, get handlers() { return handlers; }, get signal() { return signal; } };
}

describe("CatchUpDialog", () => {
  beforeEach(() => vi.clearAllMocks());

  it("asks for the unread rooms and shows a skeleton per room while waiting", () => {
    setup();
    expect(streamMock).toHaveBeenCalledWith(["r1", "r2"], expect.any(Object), expect.any(AbortSignal));
    expect(screen.getByRole("dialog", { name: "Catch me up" })).toBeInTheDocument();
    expect(screen.getAllByTestId("catch-up-skeleton")).toHaveLength(2);
    expect(screen.getByText(/sent to\s+your organisation's model server/i)).toBeInTheDocument();
    expect(screen.getByText(/direct messages are never included/i)).toBeInTheDocument();
  });

  it("fills each room in as its digest arrives, leaving the others loading", () => {
    const ctx = setup();
    act(() => ctx.handlers.onRoom?.(CASE_REVIEW));

    const room = screen.getByRole("region", { name: "case-review" });
    expect(within(room).getByText("37 unread")).toBeInTheDocument();
    expect(within(room).getByText("The team moved the filing.")).toBeInTheDocument();
    expect(within(room).getByText("Filing moves to Friday")).toBeInTheDocument();
    expect(within(room).getByText("Send the draft motion to Marcus")).toBeInTheDocument();
    expect(within(room).getByText("Elena Vasquez")).toBeInTheDocument();
    expect(within(room).getByText("Book the meeting room")).toBeInTheDocument();
    expect(screen.getAllByTestId("catch-up-skeleton")).toHaveLength(1);
  });

  it("reports one room's failure inline without failing the others", () => {
    const ctx = setup();
    act(() => {
      ctx.handlers.onRoom?.(digest({ roomId: "r2", roomName: "ops", unread: 4, error: "ai_busy" }));
      ctx.handlers.onRoom?.(CASE_REVIEW);
      ctx.handlers.onDone?.({ ms: 8200, rooms: 2 });
    });
    const failed = screen.getByRole("region", { name: "ops" });
    expect(within(failed).getByText(/could not summarise this room/i)).toBeInTheDocument();
    expect(within(failed).queryByRole("button", { name: /mark ops as read/i })).not.toBeInTheDocument();
    expect(within(failed).getByRole("button", { name: "Open room ops" })).toBeInTheDocument();
    expect(screen.getByText("The team moved the filing.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Catch-up ready: 2 rooms summarised.");
  });

  it("jumps to a mention in its room", () => {
    const ctx = setup();
    act(() => ctx.handlers.onRoom?.(CASE_REVIEW));
    fireEvent.click(screen.getByRole("button", { name: /Priya Sharma/ }));
    expect(ctx.onClose).toHaveBeenCalled();
    expect(screen.getByTestId("where")).toHaveTextContent('/chatroom/r1|{"jumpToSeq":412}');
  });

  it("opens a room", () => {
    const ctx = setup();
    fireEvent.click(screen.getByRole("button", { name: "Open room ops" }));
    expect(ctx.onClose).toHaveBeenCalled();
    expect(screen.getByTestId("where")).toHaveTextContent("/chatroom/r2|null");
  });

  it("marks a room read up to the last message the digest covered", async () => {
    markReadMock.mockResolvedValue(undefined);
    const ctx = setup();
    act(() => ctx.handlers.onRoom?.(CASE_REVIEW));
    fireEvent.click(screen.getByRole("button", { name: "Mark case-review as read" }));
    expect(markReadMock).toHaveBeenCalledWith("r1", 412);
    expect(await screen.findByRole("button", { name: "case-review marked as read" })).toBeDisabled();
    expect(ctx.onRead).toHaveBeenCalledWith("r1");
  });

  it("lets the user try again when marking as read fails", async () => {
    markReadMock.mockRejectedValue({ response: { status: 403, data: { code: "forbidden" } } });
    const ctx = setup();
    act(() => ctx.handlers.onRoom?.(CASE_REVIEW));
    fireEvent.click(screen.getByRole("button", { name: "Mark case-review as read" }));
    await waitFor(() => expect(makeToast).toHaveBeenCalledWith("error", "You don't have access to this room."));
    expect(screen.getByRole("button", { name: "Mark case-review as read" })).toBeEnabled();
    expect(ctx.onRead).not.toHaveBeenCalled();
  });

  it("Stop aborts the stream and stops showing unfinished rooms as loading", () => {
    const ctx = setup();
    act(() => ctx.handlers.onRoom?.(CASE_REVIEW));
    fireEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(ctx.signal?.aborted).toBe(true);
    expect(screen.queryByTestId("catch-up-skeleton")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "ops" })).getByText("Not summarised.")).toBeInTheDocument();
    expect(screen.getByText("The team moved the filing.")).toBeInTheDocument();
  });

  it("explains a failure of the whole request and retries on demand", () => {
    const ctx = setup();
    act(() => ctx.handlers.onError?.({ code: "ai_not_configured", message: "", status: 503 }));
    expect(screen.getByRole("alert")).toHaveTextContent(/no model is set up/i);
    expect(screen.queryByRole("button", { name: /try again/i })).not.toBeInTheDocument();
  });

  it("offers to try again when the model was busy, and asks for the same rooms", () => {
    const ctx = setup();
    act(() => ctx.handlers.onError?.({ code: "ai_busy", message: "" }));
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: /try again/i }));
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(streamMock.mock.calls[1]![0]).toEqual(["r1", "r2"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("catch-up-skeleton")).toHaveLength(2);
  });
});
