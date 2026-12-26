import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { InboxComposer } from "../InboxComposer";
import { apiClient } from "@/api";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/api", () => ({
  apiClient: {
    getProducts: vi.fn(),
    sendProductCard: vi.fn(),
    createMessage: vi.fn(),
    createTemplate: vi.fn(),
    updateTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    getStorefrontEntitlement: vi.fn(),
    createStorefrontHandoffLink: vi.fn(),
  },
}));

const conversation = (over: Record<string, unknown> = {}): any => ({
  id: "conv-1",
  channel: "messenger",
  status: "active",
  customer_id: "cust-1",
  customer: { id: "cust-1", name: "Nusrat Jahan", phone: "+8801712345678" },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...over,
});

const baseProps = {
  selectedConversation: conversation(),
  is24hExpired: false,
  templates: [],
  quickReplyTemplates: [],
  loadingTemplates: false,
  planFeaturesAdvancedAI: true,
  onMessageSent: vi.fn(),
  onSendFailed: vi.fn(),
  onTemplatesChanged: vi.fn().mockResolvedValue(undefined),
};

describe("InboxComposer — window open vs window closed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (apiClient.createMessage as any).mockResolvedValue({
      id: "msg-1",
      conversation_id: "conv-1",
      content: "Hello",
      sender: "agent",
      message_type: "text",
      delivery_state: "SENT",
      metadata: { provider_send_confirmed: true, provider_message_id: "mid-1" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  });

  it("window open: renders the tool row, growing textarea and the single violet Send button", () => {
    const onDraftChange = vi.fn();
    const onRequestAiDraft = vi.fn();
    render(
      <InboxComposer
        {...baseProps}
        interactionChoicesEnabled={true}
        draft=""
        onDraftChange={onDraftChange}
        onRequestAiDraft={onRequestAiDraft}
        hoursLeft={5}
      />,
    );

    // Tool row: AI draft, quick replies, product card, file
    expect(screen.getByTestId("request-ai-draft-button")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Quick replies/i })).toBeInTheDocument();
    expect(screen.getByTestId("inbox-product-card-button")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Attach file/i })).toBeInTheDocument();
    expect(screen.getByTestId("inbox-hours-left")).toHaveTextContent("5h left");

    const input = screen.getByTestId("message-input");
    expect(input.tagName).toBe("TEXTAREA");
    const send = screen.getByTestId("inbox-send");
    expect(send).toBeDisabled();
    expect(send.className).not.toContain("bg-em-violet-600");

    fireEvent.click(screen.getByTestId("request-ai-draft-button"));
    expect(onRequestAiDraft).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: "Hello there" } });
    expect(onDraftChange).toHaveBeenCalledWith("Hello there", "conv-1");
  });

  it("window open: Enter sends, Shift+Enter does not, and an IME composing Enter never sends", async () => {
    render(<InboxComposer {...baseProps} />);
    const input = screen.getByTestId("message-input");
    fireEvent.change(input, { target: { value: "Hello there" } });

    const send = screen.getByTestId("inbox-send");
    expect(send).toBeEnabled();
    expect(send.className).toContain("bg-em-violet-600");

    // Bangla keyboard (Avro) still composing: Enter must not send.
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(apiClient.createMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(apiClient.createMessage).not.toHaveBeenCalled();

    // Shift+Enter is a newline, not a send.
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(apiClient.createMessage).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));
  });

  it("window closed: replaces the whole composer with one amber panel and a call button", () => {
    render(<InboxComposer {...baseProps} is24hExpired={true} />);

    const panel = screen.getByTestId("inbox-composer-closed");
    expect(panel).toBeInTheDocument();
    expect(panel.className).toContain("bg-em-sunlight-50");
    expect(screen.getByText("24-hour window closed")).toBeInTheDocument();
    expect(screen.getByText("You can reply when the customer messages again.")).toBeInTheDocument();

    const call = screen.getByRole("link", { name: /Call/i });
    expect(call).toHaveAttribute("href", "tel:+8801712345678");

    // Composer is gone: no textarea, no Send, no tools, no stale draft UI.
    expect(screen.queryByTestId("message-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-send")).not.toBeInTheDocument();
    expect(screen.queryByTestId("request-ai-draft-button")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Quick replies/i })).not.toBeInTheDocument();
  });

  it("window closed: omits the call button when the customer has no phone number", () => {
    render(
      <InboxComposer
        {...baseProps}
        selectedConversation={conversation({ customer: { id: "cust-1", name: "No Phone" } })}
        is24hExpired={true}
      />,
    );
    expect(screen.getByTestId("inbox-composer-closed")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Call/i })).not.toBeInTheDocument();
  });

  it("opted-out customer: amber panel explains why there is no composer", () => {
    render(<InboxComposer {...baseProps} customerOptedOut={true} />);
    expect(screen.getByTestId("inbox-composer-closed")).toBeInTheDocument();
    expect(screen.queryByTestId("message-input")).not.toBeInTheDocument();
  });
});

describe("InboxComposer — remaining-time label is the live window, never overstated", () => {
  const windowState = (over: Partial<{
    remainingMs: number;
    hoursLeft: number;
    minutesLeft: number;
    hoursElapsed: number;
    isExpired: boolean;
    isWarning: boolean;
    isOpen: boolean;
  }> = {}) => ({
    referenceAt: new Date().toISOString(),
    hoursElapsed: 22,
    remainingMs: 2 * 3_600_000,
    hoursLeft: 2,
    minutesLeft: 120,
    isExpired: false,
    isWarning: false,
    isOpen: true,
    ...over,
  });

  it("23h59m elapsed shows MINUTES (1m left), never a rounded-up 1h", () => {
    render(
      <InboxComposer
        {...baseProps}
        replyWindow={windowState({
          hoursElapsed: 23 + 59 / 60,
          remainingMs: 60_000,
          hoursLeft: 0,
          minutesLeft: 1,
          isWarning: true,
        })}
      />,
    );
    expect(screen.getByTestId("inbox-hours-left")).toHaveTextContent("1m left");
  });

  it("under one minute shows 'Less than a minute left' and stays open", () => {
    render(
      <InboxComposer
        {...baseProps}
        replyWindow={windowState({ remainingMs: 30_000, hoursLeft: 0, minutesLeft: 0, isWarning: true })}
      />,
    );
    expect(screen.getByTestId("inbox-hours-left")).toHaveTextContent("Less than a minute left");
    expect(screen.getByTestId("message-input")).toBeInTheDocument();
  });

  it("rounds hours down (22h13m elapsed → 1h left, not 2h)", () => {
    render(
      <InboxComposer
        {...baseProps}
        replyWindow={windowState({
          hoursElapsed: 22 + 13 / 60,
          remainingMs: 60 * 60_000 + 47 * 60_000,
          hoursLeft: 1,
          minutesLeft: 107,
        })}
      />,
    );
    expect(screen.getByTestId("inbox-hours-left")).toHaveTextContent("1h left");
  });

  it("uses the live window's expiry for the closed panel even if a stale prop says open", () => {
    render(
      <InboxComposer
        {...baseProps}
        is24hExpired={false}
        replyWindow={windowState({
          hoursElapsed: 24,
          remainingMs: 0,
          hoursLeft: 0,
          minutesLeft: 0,
          isExpired: true,
          isWarning: false,
          isOpen: false,
        })}
      />,
    );
    expect(screen.getByTestId("inbox-composer-closed")).toBeInTheDocument();
    expect(screen.queryByTestId("message-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-hours-left")).not.toBeInTheDocument();
  });
});

describe("InboxComposer — client timeout after the server may have accepted", () => {
  it("re-sending the same draft reuses the original Idempotency-Key (server replays, no double send)", async () => {
    vi.mocked(apiClient.createMessage as any)
      .mockRejectedValueOnce(new Error("timeout of 10000ms exceeded"))
      .mockResolvedValueOnce({
        id: "msg-replay",
        conversation_id: "conv-1",
        content: "Hello there",
        sender: "agent",
        message_type: "text",
        delivery_state: "SENT",
        provider_message_id: "mid-replay",
        metadata: { provider_send_confirmed: true, provider_message_id: "mid-replay" },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

    render(<InboxComposer {...baseProps} />);
    const input = screen.getByTestId("message-input");
    fireEvent.change(input, { target: { value: "Hello there" } });
    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));

    // The failed attempt keeps the draft in the textarea so the merchant can
    // press Send again; that second request reuses the SAME key.
    await waitFor(() => expect(screen.getByTestId("inbox-send")).toBeEnabled());
    expect(input).toHaveValue("Hello there");
    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(2));

    const keys = vi.mocked(apiClient.createMessage).mock.calls.map((call: any[]) => call[2]?.idempotencyKey);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });
});
