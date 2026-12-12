import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../services/api", () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  getApiUrl: () => "https://chat.example.test",
}));
vi.mock("../utils/toast", () => ({ makeToast: vi.fn() }));

import AccessTokens from "./AccessTokens";
import api from "../services/api";
import { makeToast } from "../utils/toast";
import { agentConfigSnippet } from "../utils/agentConfig";

const getMock = api.get as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;
const postMock = api.post as unknown as Mock<(url: string, body?: unknown) => Promise<{ data: unknown }>>;
const deleteMock = api.delete as unknown as Mock<(url: string) => Promise<{ data: unknown }>>;

const SECRET = "ccpat_3f9a1c7e5b2d4a6f8091a2b3c4d5e6f7";
const token = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, scopes: ["mcp:read"], createdAt: "2026-11-01T09:00:00Z", lastUsedAt: null, expiresAt: "2099-01-01T00:00:00Z", ...over,
});

describe("AccessTokens", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("lists tokens with when they were used and when they expire, never a secret", async () => {
    getMock.mockResolvedValue({
      data: [token("t1", "Desktop agent", { lastUsedAt: "2026-12-10T08:00:00Z" }), token("t2", "Old script", { expiresAt: "2020-01-01T00:00:00Z" })],
    });
    render(<AccessTokens />);
    const list = await screen.findByRole("list", { name: "Your access tokens" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Desktop agent");
    expect(rows[0]).toHaveTextContent(/last used .*2026/);
    expect(rows[0]).toHaveTextContent(/expires .*2099/);
    expect(rows[1]).toHaveTextContent(/never used/);
    expect(rows[1]).toHaveTextContent(/expired .*20(19|20)/);
    expect(getMock).toHaveBeenCalledWith("/api/v1/auth/tokens");
    expect(document.body.textContent).not.toContain("ccpat_");
  });

  it("says what a token can and cannot do", async () => {
    getMock.mockResolvedValue({ data: [] });
    render(<AccessTokens />);
    expect(await screen.findByText("You have no access tokens.")).toBeInTheDocument();
    expect(screen.getByText(/It cannot send or change anything/)).toBeInTheDocument();
    expect(screen.getByText(/treat it like a password/i)).toBeInTheDocument();
  });

  it("creates a token, shows the secret once with a copy button, and forgets it when dismissed", async () => {
    getMock.mockResolvedValueOnce({ data: [] }).mockResolvedValue({ data: [token("t9", "Desktop agent")] });
    postMock.mockResolvedValue({ data: { id: "t9", name: "Desktop agent", token: SECRET, expiresAt: "2099-01-01T00:00:00Z" } });
    render(<AccessTokens />);
    await screen.findByText("You have no access tokens.");

    expect(screen.getByRole("button", { name: "Create token" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Name (what it is for)"), { target: { value: "  Desktop agent " } });
    fireEvent.change(screen.getByLabelText("Expires after"), { target: { value: "90" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/auth/tokens", { name: "Desktop agent", expiresInDays: 90 }));
    const secret = await screen.findByLabelText('New token "Desktop agent"');
    expect(secret).toHaveValue(SECRET);
    expect(secret).toHaveAttribute("readonly");
    expect(screen.getByText(/This is the only time it is shown/)).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: "Your access tokens" })).toHaveTextContent("Desktop agent");

    fireEvent.click(screen.getByRole("button", { name: "Copy the new token" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SECRET));
    expect(await screen.findByText("Copied")).toBeInTheDocument();

    // The example settings never carry the real secret
    expect(screen.getByLabelText("Example agent settings").textContent).not.toContain(SECRET);

    fireEvent.click(screen.getByRole("button", { name: "I've copied it" }));
    expect(screen.queryByDisplayValue(SECRET)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it("defaults to 30 days", async () => {
    getMock.mockResolvedValue({ data: [] });
    postMock.mockResolvedValue({ data: { id: "t9", name: "ci", token: SECRET, expiresAt: null } });
    render(<AccessTokens />);
    await screen.findByText("You have no access tokens.");
    fireEvent.change(screen.getByLabelText("Name (what it is for)"), { target: { value: "ci" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/auth/tokens", { name: "ci", expiresInDays: 30 }));
  });

  it("shows why a token could not be created", async () => {
    getMock.mockResolvedValue({ data: [] });
    postMock.mockRejectedValue({ response: { status: 400, data: { code: "validation_failed", detail: "Name is already in use." } } });
    render(<AccessTokens />);
    await screen.findByText("You have no access tokens.");
    fireEvent.change(screen.getByLabelText("Name (what it is for)"), { target: { value: "ci" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Name is already in use.");
  });

  it("revokes only after confirmation", async () => {
    getMock.mockResolvedValueOnce({ data: [token("t1", "Desktop agent")] }).mockResolvedValue({ data: [] });
    deleteMock.mockResolvedValue({ data: null });
    render(<AccessTokens />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke token Desktop agent" }));

    const confirm = screen.getByRole("group", { name: "Confirm revoking Desktop agent" });
    expect(within(confirm).getByText(/stops working straight away, and this cannot be undone/)).toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(within(confirm).getByRole("button", { name: "Revoke" })).toHaveFocus();

    fireEvent.click(within(confirm).getByRole("button", { name: "Keep" }));
    expect(screen.queryByRole("group", { name: "Confirm revoking Desktop agent" })).not.toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Revoke token Desktop agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("/api/v1/auth/tokens/t1"));
    expect(await screen.findByText("You have no access tokens.")).toBeInTheDocument();
    expect(makeToast).toHaveBeenCalledWith("success", 'Token "Desktop agent" revoked');
  });

  it("stops offering new tokens at the limit of ten", async () => {
    getMock.mockResolvedValue({ data: Array.from({ length: 10 }, (_, i) => token(`t${i}`, `token ${i}`)) });
    render(<AccessTokens />);
    expect(await screen.findByText(/You have 10 tokens, which is the most allowed/)).toBeInTheDocument();
    expect(screen.getByLabelText("Name (what it is for)")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create token" })).toBeDisabled();
  });

  it("shows the agent address and an example that uses a placeholder token", async () => {
    getMock.mockResolvedValue({ data: [] });
    render(<AccessTokens />);
    await screen.findByText("You have no access tokens.");
    expect(screen.getByTestId("mcp-endpoint")).toHaveTextContent("https://chat.example.test/mcp");
    const example = JSON.parse(screen.getByLabelText("Example agent settings").textContent ?? "") as {
      mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>;
    };
    const [server] = Object.values(example.mcpServers);
    expect(server).toEqual({ type: "http", url: "https://chat.example.test/mcp", headers: { Authorization: "Bearer YOUR_ACCESS_TOKEN" } });

    fireEvent.click(screen.getByRole("button", { name: "Copy the agent address" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://chat.example.test/mcp"));
    fireEvent.click(screen.getByRole("button", { name: "Copy the example settings" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(agentConfigSnippet("https://chat.example.test/mcp")));
  });

  it("tells the user when copying is not possible", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    getMock.mockResolvedValue({ data: [] });
    render(<AccessTokens />);
    await screen.findByText("You have no access tokens.");
    fireEvent.click(screen.getByRole("button", { name: "Copy the agent address" }));
    await waitFor(() => expect(makeToast).toHaveBeenCalledWith("error", "Couldn't copy. Select the text and copy it yourself."));
  });

  it("renders nothing on a server that has no token endpoint", async () => {
    getMock.mockRejectedValue({ response: { status: 404, data: {} } });
    const { container } = render(<AccessTokens />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("offers a retry when the list cannot be loaded", async () => {
    getMock.mockRejectedValueOnce({ response: { status: 500, data: {} } }).mockResolvedValue({ data: [] });
    render(<AccessTokens />);
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("You have no access tokens.")).toBeInTheDocument();
  });
});
