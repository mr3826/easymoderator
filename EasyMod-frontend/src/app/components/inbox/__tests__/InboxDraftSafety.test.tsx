/**
 * InboxDraftSafety — R1–R6 contract tests.
 *
 * R1  Never replace or clear merchant text; auto-load only into an empty box;
 *     offer "AI draft ready / View draft" when the box has text; confirm then
 *     load with undo; merchant text sends as a normal reply.
 * R2  On a newer customer message: clear an unedited draft only; keep an edited
 *     draft, show the new-message notice and send it as a normal reply.
 * R3  The AI draft button follows R1, including text typed while generating.
 * R4  A blocked draft never locks the box; a merchant reply sends normally.
 * R5  With a file attached, sending a draft is blocked with a visible reason
 *     (never silently dropped).
 * R6  Text typed while a message is sending is not cleared.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import UnifiedInbox from "@/app/components/UnifiedInbox";
import { apiClient } from "@/api";
import { regenerateAiDraft } from "@/api/domains/conversation";
import { useInboxSSE } from "@/app/lib/useInboxSSE";

const routerState = vi.hoisted(() => ({
  location: { pathname: "/", search: "", hash: "", state: null },
  navigate: vi.fn(),
}));

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  const React = await import("react");
  return {
    ...actual,
    useLocation: () => routerState.location,
    useNavigate: () => routerState.navigate,
    useParams: () => ({}),
    Link: ({ to, children, ...rest }: { to?: string; children?: import("react").ReactNode; [key: string]: unknown }) =>
      React.createElement(
        "a",
        { href: to ?? "#", ...rest } as React.AnchorHTMLAttributes<HTMLAnchorElement>,
        children,
      ),
  };
});

vi.mock("@/api", () => ({
  apiClient: {
    getShopAgents: vi.fn(),
    getConversations: vi.fn(),
    getMessages: vi.fn(),
    createMessage: vi.fn(),
    approveAiDraft: vi.fn(),
    dismissAiDraft: vi.fn(),
    markConversationRead: vi.fn(),
    updateConversation: vi.fn(),
    transcribeVoice: vi.fn(),
    getResponseTemplates: vi.fn(),
    createTemplate: vi.fn(),
    updateTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    createAuditLog: vi.fn(),
    getSubscription: vi.fn(),
  },
}));

vi.mock("@/api/domains/conversation", () => ({
  regenerateAiDraft: vi.fn(),
}));

vi.mock("@/app/lib/useSubscriptionFeatures", () => ({
  useSubscriptionFeatures: () => ({
    features: {
      image_understanding: true,
      advanced_ai: true,
      priority_support: true,
      custom_branding: false,
    },
    planName: "PRO",
    plan: null,
    loading: false,
  }),
}));

vi.mock("@/app/lib/useInboxSSE", () => ({ useInboxSSE: vi.fn() }));

vi.mock("@/api/domains/inbox", () => ({
  getInboxActions: vi.fn().mockResolvedValue({ featureDisabled: true }),
}));

vi.mock("@/api/domains/customer-intelligence", () => ({
  getPilotStatus: vi.fn(async () => ({ customer_intelligence: false, order_confidence_mode: "off" })),
  getCustomer360: vi.fn(async () => { throw new Error("not mounted in this test"); }),
}));

vi.mock("@/api/domains/order", () => ({
  getOrders: vi.fn(async () => []),
}));

vi.mock("@/api/domains/customer-crm", () => ({
  listCustomerNotes: vi.fn(async () => ({ data: [], total: 0 })),
  listCustomerTags: vi.fn(async () => ({ data: [] })),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const now = () => new Date().toISOString();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const makeConversation = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  customer_id: `cust-${id}`,
  customer: { id: `cust-${id}`, name },
  channel: "facebook" as const,
  status: "active" as const,
  ai_reply_mode: "DRAFT" as const,
  created_at: now(),
  updated_at: now(),
  last_inbound_at: now(),
  ...extra,
});

const customerMessage = (conversationId: string, id: string, content: string, createdAt = minutesAgo(2)) => ({
  id,
  conversation_id: conversationId,
  content,
  sender: "customer" as const,
  message_type: "text" as const,
  created_at: createdAt,
  updated_at: createdAt,
});

const heldDraft = (
  conversationId: string,
  id: string,
  content: string,
  options: { reason?: string; visibility?: string; createdAt?: string; deliveryState?: string } = {},
) => ({
  id,
  conversation_id: conversationId,
  content,
  ai_suggestion: content,
  sender: "ai" as const,
  message_type: "text" as const,
  metadata: {
    delivered: false,
    delivery_state: options.deliveryState ?? "DRAFT_READY",
    held_reason: options.reason ?? "draft_mode",
    suggestion_visibility: options.visibility ?? "VISIBLE_DRAFT_REVIEW",
  },
  created_at: options.createdAt ?? minutesAgo(1),
  updated_at: options.createdAt ?? minutesAgo(1),
});

const approvedMessage = (conversationId: string, id: string, content: string) => ({
  id,
  conversation_id: conversationId,
  content,
  sender: "ai" as const,
  message_type: "text" as const,
  delivery_state: "SENT",
  provider_message_id: `mid-${id}`,
  metadata: {
    delivery_state: "SENT",
    delivered: true,
    provider_message_id: `mid-${id}`,
    provider_send_confirmed: true,
    delivery_source: "DRAFT_APPROVAL",
    suggestion_visibility: "HIDDEN_DISPATCHED",
  },
  is_transcript_message: true,
  created_at: now(),
  updated_at: now(),
});

const sentAgentMessage = (conversationId: string, content: string, extra: Record<string, unknown> = {}) => ({
  id: `agent-${Math.random().toString(36).slice(2)}`,
  conversation_id: conversationId,
  content,
  sender: "agent" as const,
  message_type: "text" as const,
  delivery_state: "SENT",
  metadata: { delivered: true, delivery_state: "SENT", provider_message_id: "mid-agent" },
  created_at: now(),
  updated_at: now(),
  ...extra,
});

type InboxSSECallbacks = Parameters<typeof useInboxSSE>[0];
const latestSSECallbacks = (): InboxSSECallbacks => {
  const calls = vi.mocked(useInboxSSE).mock.calls;
  return calls[calls.length - 1]?.[0] as InboxSSECallbacks;
};

const conversationsA = makeConversation("conv-1", "Alice");
const conversationsB = makeConversation("conv-2", "Bob");

const setupInbox = (
  conversations: Record<string, unknown>[],
  messagesByConversation: Record<string, unknown[]>,
) => {
  (apiClient.getConversations as any).mockResolvedValue({
    data: conversations,
    ai_reply_mode: "DRAFT",
    pagination: { page: 1, totalPages: 1, totalConversations: conversations.length },
  });
  (apiClient.getMessages as any).mockImplementation(async (conversationId: string) => ({
    messages: messagesByConversation[conversationId] ?? [],
    pagination: { page: 1, totalPages: 1 },
  }));
};

const rowByName = (name: string) => screen.getAllByText(name)[0];

describe("InboxDraftSafety R1-R6", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routerState.location = { pathname: "/inbox", search: "", hash: "", state: null };
    (apiClient.getResponseTemplates as any).mockResolvedValue([]);
    (apiClient.getShopAgents as any).mockResolvedValue([]);
    (apiClient.markConversationRead as any).mockImplementation(async (id: string) => ({
      ...(id === "conv-2" ? conversationsB : conversationsA), unreadCount: 0,
    }));
    (apiClient.updateConversation as any).mockResolvedValue({ id: "conv-1", status: "active" });
    (apiClient.getSubscription as any).mockResolvedValue({
      plan: "PRO", status: "active",
      features: { image_understanding: true, advanced_ai: true, priority_support: true, custom_branding: false },
    });
    (apiClient.createMessage as any).mockImplementation(async (conversationId: string, payload: { content: string }) =>
      sentAgentMessage(conversationId, payload.content));
    (apiClient.approveAiDraft as any).mockImplementation(async (conversationId: string, messageId: string, edited?: string) =>
      approvedMessage(conversationId, messageId, edited ?? "Draft answer"));
    (apiClient.dismissAiDraft as any).mockImplementation(async (conversationId: string, messageId: string) => ({
      id: messageId,
      conversation_id: conversationId,
      content: "Draft answer",
      sender: "ai",
      message_type: "text",
      metadata: { delivered: false, delivery_state: "DISMISSED", suggestion_visibility: "HIDDEN_DISMISSED" },
      created_at: now(),
      updated_at: now(),
    }));
  });

  it("R1: keeps merchant text, offers the draft, loads only on confirm and offers undo", async () => {
    const customer = customerMessage("conv-1", "cust-msg-1", "দাম কত?");
    setupInbox([conversationsA], { "conv-1": [customer] });
    render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    fireEvent.change(input, { target: { value: "আমার নিজের লেখা" } });
    expect(input).toHaveValue("আমার নিজের লেখা");

    // A held draft arrives while the merchant has typed text.
    act(() => {
      latestSSECallbacks().onNewMessage({
        conversation_id: "conv-1",
        message: heldDraft("conv-1", "draft-1", "AI Draft answer") as never,
        unread_count: 0,
      });
    });

    const offer = await screen.findByTestId("ai-draft-offer");
    expect(offer).toHaveTextContent(/AI draft ready|এআই খসড়া তৈরি/);
    expect(screen.getByTestId("ai-draft-load")).toHaveTextContent(/View draft|খসড়া দেখুন/);
    expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument();
    // Merchant text was NOT replaced.
    expect(input).toHaveValue("আমার নিজের লেখা");

    // Confirm → draft replaces text, undo is offered.
    fireEvent.click(screen.getByTestId("ai-draft-load"));
    expect(input).toHaveValue("AI Draft answer");
    expect(screen.getByTestId("ai-draft-bar")).toBeInTheDocument();
    const undo = screen.getByTestId("ai-draft-undo");
    expect(undo).toBeInTheDocument();

    // Undo restores the merchant's text and the draft is offered again.
    fireEvent.click(undo);
    expect(input).toHaveValue("আমার নিজের লেখা");
    expect(screen.getByTestId("ai-draft-offer")).toBeInTheDocument();
    expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument();

    // Merchant text sends as a normal reply, never as an AI draft approval.
    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));
    expect((apiClient.createMessage as any).mock.calls[0][1]).toMatchObject({ content: "আমার নিজের লেখা", sender: "agent" });
    expect(apiClient.approveAiDraft).not.toHaveBeenCalled();
  });

  it("R1: only a merchant-confirmed edited draft is sent through edit-and-send", async () => {
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?"), heldDraft("conv-1", "draft-1", "AI Draft answer")],
    });
    render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue("AI Draft answer"));
    fireEvent.change(input, { target: { value: "AI Draft answer edited" } });
    fireEvent.click(screen.getByTestId("inbox-send"));

    await waitFor(() => expect(apiClient.approveAiDraft).toHaveBeenCalledTimes(1));
    expect(apiClient.approveAiDraft).toHaveBeenCalledWith("conv-1", "draft-1", "AI Draft answer edited");
    expect(apiClient.createMessage).not.toHaveBeenCalled();
  });

  it("R2: clears an unedited draft when the customer writes again", async () => {
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?"), heldDraft("conv-1", "draft-1", "AI Draft answer")],
    });
    render(<UnifiedInbox />);
    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue("AI Draft answer"));

    act(() => {
      latestSSECallbacks().onNewMessage({
        conversation_id: "conv-1",
        message: customerMessage("conv-1", "cust-msg-2", "আরেকটা প্রশ্ন", now()),
        unread_count: 1,
      });
    });

    await waitFor(() => expect(input).toHaveValue(""));
    expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument();
  });

  it("R2: keeps an edited draft on a newer customer message and sends it as a normal reply", async () => {
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?"), heldDraft("conv-1", "draft-1", "AI Draft answer")],
    });
    render(<UnifiedInbox />);
    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue("AI Draft answer"));
    fireEvent.change(input, { target: { value: "Edited draft answer" } });

    act(() => {
      latestSSECallbacks().onNewMessage({
        conversation_id: "conv-1",
        message: customerMessage("conv-1", "cust-msg-2", "আরেকটা প্রশ্ন", now()),
        unread_count: 1,
      });
    });

    const notice = await screen.findByTestId("draft-new-message-notice");
    expect(notice).toHaveTextContent(/new message arrived|নতুন মেসেজ এসেছে/i);
    expect(input).toHaveValue("Edited draft answer");
    expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));
    expect((apiClient.createMessage as any).mock.calls[0][1]).toMatchObject({ content: "Edited draft answer", sender: "agent" });
    expect(apiClient.approveAiDraft).not.toHaveBeenCalled();
  });

  it("R3: the AI draft button never overwrites text typed while it generates", async () => {
    let resolveRegenerate!: (value: unknown) => void;
    (regenerateAiDraft as any).mockImplementation(() => new Promise((res) => { resolveRegenerate = res; }));
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?")],
    });
    render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue(""));
    fireEvent.click(screen.getByTestId("request-ai-draft-button"));
    await waitFor(() => expect(regenerateAiDraft).toHaveBeenCalledWith("conv-1", null));

    // Merchant types while the draft is generating.
    fireEvent.change(input, { target: { value: "জেনারেট হওয়ার সময় লেখা" } });

    await act(async () => {
      resolveRegenerate(heldDraft("conv-1", "draft-fresh", "Fresh AI draft"));
    });

    expect(await screen.findByTestId("ai-draft-offer")).toBeInTheDocument();
    expect(input).toHaveValue("জেনারেট হওয়ার সময় লেখা");
    expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));
    expect((apiClient.createMessage as any).mock.calls[0][1]).toMatchObject({ content: "জেনারেট হওয়ার সময় লেখা", sender: "agent" });
    expect(apiClient.approveAiDraft).not.toHaveBeenCalled();
  });

  it("R4: a blocked draft does not lock the box — the merchant can send their own reply", async () => {
    setupInbox([makeConversation("conv-1", "Alice", { ai_reply_mode: "AUTO" })], {
      "conv-1": [
        customerMessage("conv-1", "cust-msg-1", "দাম কত?"),
        heldDraft("conv-1", "draft-blocked", "Blocked AI text", { reason: "policy_blocked", visibility: "VISIBLE_HITL_REVIEW", deliveryState: "HELD" }),
      ],
    });
    render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue("Blocked AI text"));
    expect(screen.getByTestId("ai-draft-blocked")).toBeInTheDocument();
    expect(input).not.toBeDisabled();

    // Typing replaces the blocked text with the merchant's own reply → enabled + normal send.
    fireEvent.change(input, { target: { value: "আমার নিজের উত্তর" } });
    const send = screen.getByTestId("inbox-send");
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);

    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));
    expect((apiClient.createMessage as any).mock.calls[0][1]).toMatchObject({ content: "আমার নিজের উত্তর", sender: "agent" });
    expect(apiClient.approveAiDraft).not.toHaveBeenCalled();
  });

  it("R5: blocks sending a loaded draft with a file attached and says why (never drops the file)", async () => {
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?"), heldDraft("conv-1", "draft-1", "AI Draft answer")],
    });
    const { container } = render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue("AI Draft answer"));
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText("note.txt")).toBeInTheDocument());

    expect(screen.getByTestId("ai-draft-attachment-blocked")).toHaveTextContent(/file can't be sent with an AI draft|এআই খসড়ার সাথে ফাইল/i);
    fireEvent.click(screen.getByTestId("inbox-send"));

    await waitFor(() => expect(screen.getByTestId("ai-draft-attachment-blocked")).toBeInTheDocument());
    expect(apiClient.approveAiDraft).not.toHaveBeenCalled();
    expect(apiClient.createMessage).not.toHaveBeenCalled();
    // File + text remain in the box (nothing was silently left behind).
    expect(screen.getByText("note.txt")).toBeInTheDocument();
    expect(input).toHaveValue("AI Draft answer");
  });

  it("R6: text typed while a normal reply is sending is kept after the send resolves", async () => {
    let resolveSend!: (value: unknown) => void;
    (apiClient.createMessage as any).mockImplementation(() => new Promise((res) => { resolveSend = res; }));
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?")],
    });
    render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue(""));
    fireEvent.change(input, { target: { value: "প্রথম লেখা" } });
    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.createMessage).toHaveBeenCalledTimes(1));

    fireEvent.change(input, { target: { value: "দ্বিতীয় লেখা" } });
    await act(async () => {
      resolveSend(sentAgentMessage("conv-1", "প্রথম লেখা"));
    });

    await waitFor(() => expect(screen.getByTestId("inbox-send")).toBeInTheDocument());
    expect(input).toHaveValue("দ্বিতীয় লেখা");
  });

  it("R6: text typed while an AI draft approval is sending is kept after approval resolves", async () => {
    let resolveApprove!: (value: unknown) => void;
    (apiClient.approveAiDraft as any).mockImplementation(() => new Promise((res) => { resolveApprove = res; }));
    setupInbox([conversationsA], {
      "conv-1": [customerMessage("conv-1", "cust-msg-1", "দাম কত?"), heldDraft("conv-1", "draft-1", "AI Draft answer")],
    });
    render(<UnifiedInbox />);

    const input = await screen.findByTestId("message-input");
    await waitFor(() => expect(input).toHaveValue("AI Draft answer"));
    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.approveAiDraft).toHaveBeenCalledTimes(1));

    fireEvent.change(input, { target: { value: "পাঠানোর সময় লেখা" } });
    await act(async () => {
      resolveApprove(approvedMessage("conv-1", "draft-1", "AI Draft answer"));
    });

    await waitFor(() => expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument());
    expect(input).toHaveValue("পাঠানোর সময় লেখা");
  });

  it("switching chats while a draft loads never writes that draft into the other chat", async () => {
    let resolveAliceMessages!: (value: unknown) => void;
    const customerA = customerMessage("conv-1", "cust-msg-a", "Alice question");
    const customerB = customerMessage("conv-2", "cust-msg-b", "Bob question");
    setupInbox([conversationsA, conversationsB], {});
    const aliceDraft = heldDraft("conv-1", "draft-a", "Alice draft");
    let aliceCalls = 0;
    (apiClient.getMessages as any).mockImplementation((conversationId: string) => {
      if (conversationId === "conv-2") {
        return Promise.resolve({ messages: [customerB], pagination: { page: 1, totalPages: 1 } });
      }
      aliceCalls += 1;
      if (aliceCalls === 1) {
        return new Promise((res) => { resolveAliceMessages = res; });
      }
      return Promise.resolve({ messages: [customerA, aliceDraft], pagination: { page: 1, totalPages: 1 } });
    });
    render(<UnifiedInbox />);

    await waitFor(() => expect(apiClient.getMessages).toHaveBeenCalledWith("conv-1", expect.anything()));
    // Switch to Bob before Alice's messages (and draft) finish loading.
    fireEvent.click(rowByName("Bob"));
    await waitFor(() => expect(screen.getByText("Bob question")).toBeInTheDocument());
    const bobInput = screen.getByTestId("message-input");
    expect(bobInput).toHaveValue("");

    // Alice's delayed response resolves late: it must not touch Bob's composer.
    await act(async () => {
      resolveAliceMessages({ messages: [customerA, aliceDraft], pagination: { page: 1, totalPages: 1 } });
    });
    expect(bobInput).toHaveValue("");
    expect(screen.queryByTestId("ai-draft-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("ai-draft-offer")).not.toBeInTheDocument();

    // Returning to Alice loads Alice's draft only in Alice's empty box.
    fireEvent.click(rowByName("Alice"));
    await waitFor(() => expect(screen.getByText("Alice question")).toBeInTheDocument());
    const aliceInput = screen.getByTestId("message-input");
    await waitFor(() => expect(aliceInput).toHaveValue("Alice draft"));
    expect(screen.getByTestId("ai-draft-bar")).toBeInTheDocument();
  });

  it("returning to a chat keeps an edited draft and still approves it on Send", async () => {
    const customerA = customerMessage("conv-1", "cust-msg-a", "Alice question");
    const customerB = customerMessage("conv-2", "cust-msg-b", "Bob question");
    const aliceDraft = heldDraft("conv-1", "draft-a", "Alice draft");
    setupInbox([conversationsA, conversationsB], {
      "conv-1": [customerA, aliceDraft],
      "conv-2": [customerB],
    });
    render(<UnifiedInbox />);

    const aliceInput = await screen.findByTestId("message-input");
    await waitFor(() => expect(aliceInput).toHaveValue("Alice draft"));
    fireEvent.change(aliceInput, { target: { value: "Alice edited draft" } });

    fireEvent.click(rowByName("Bob"));
    await waitFor(() => expect(screen.getByText("Bob question")).toBeInTheDocument());
    expect(screen.getByTestId("message-input")).toHaveValue("");

    fireEvent.click(rowByName("Alice"));
    await waitFor(() => expect(screen.getByText("Alice question")).toBeInTheDocument());
    const backInput = screen.getByTestId("message-input");
    // The edited text survives the round-trip and is not overwritten by the draft.
    await waitFor(() => expect(backInput).toHaveValue("Alice edited draft"));
    expect(screen.getByTestId("ai-draft-bar")).toBeInTheDocument();
    expect(screen.getByTestId("message-input")).not.toHaveValue("Alice draft");

    fireEvent.click(screen.getByTestId("inbox-send"));
    await waitFor(() => expect(apiClient.approveAiDraft).toHaveBeenCalledTimes(1));
    expect(apiClient.approveAiDraft).toHaveBeenCalledWith("conv-1", "draft-a", "Alice edited draft");
    expect(apiClient.createMessage).not.toHaveBeenCalled();
  });
});
