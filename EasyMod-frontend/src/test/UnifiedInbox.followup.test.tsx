/**
 * Follow-up contracts for counts (global, matching the nav badge source) and
 * bulk resolve/archive (partial reporting + per-conversation undo).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import UnifiedInbox from "@/app/components/UnifiedInbox";
import { apiClient } from "@/api";
import { getInboxActions } from "@/api/domains/inbox";
import { useInboxSSE } from "@/app/lib/useInboxSSE";
import { isInboxActionsEnabled, isInboxBulkActionsEnabled } from "@/app/lib/config";
import { toast } from "sonner";

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  const React = await import("react");
  return {
    ...actual,
    useLocation: () => ({ pathname: "/inbox", search: "", hash: "", state: null }),
    useNavigate: () => vi.fn(),
    useParams: () => ({}),
    Link: ({ to, children, ...rest }: { to?: string; children?: import("react").ReactNode; [key: string]: unknown }) =>
      React.createElement("a", { href: to ?? "#", ...rest }, children),
  };
});

vi.mock("@/api", () => ({
  apiClient: {
    getShopAgents: vi.fn(),
    getConversations: vi.fn(),
    getNeedsReplyCount: vi.fn(),
    getMessages: vi.fn(),
    createMessage: vi.fn(),
    approveAiDraft: vi.fn(),
    dismissAiDraft: vi.fn(),
    markConversationRead: vi.fn(),
    updateConversation: vi.fn(),
    bulkUpdateConversationStatus: vi.fn(),
    transcribeVoice: vi.fn(),
    getResponseTemplates: vi.fn(),
    createTemplate: vi.fn(),
    updateTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    createAuditLog: vi.fn(),
    getSubscription: vi.fn(),
  },
}));

vi.mock("@/app/lib/useSubscriptionFeatures", () => ({
  useSubscriptionFeatures: () => ({
    features: { image_understanding: true, advanced_ai: true, priority_support: true, custom_branding: false },
    planName: "PRO",
    plan: null,
    loading: false,
  }),
}));
vi.mock("@/app/lib/useInboxSSE", () => ({ useInboxSSE: vi.fn() }));
vi.mock("@/api/domains/inbox", () => ({
  getInboxActions: vi.fn().mockResolvedValue({ featureDisabled: true }),
  convertCheckoutSession: vi.fn(),
}));
vi.mock("@/api/domains/customer-intelligence", () => ({
  getPilotStatus: vi.fn(async () => ({ customer_intelligence: false, order_confidence_mode: "off" })),
  getCustomer360: vi.fn(async () => { throw new Error("off"); }),
}));
vi.mock("@/api/domains/order", () => ({ getOrders: vi.fn(async () => []) }));
vi.mock("@/api/domains/customer-crm", () => ({
  listCustomerNotes: vi.fn(async () => ({ data: [], total: 0 })),
  listCustomerTags: vi.fn(async () => ({ data: [] })),
  listTagVocabulary: vi.fn(async () => ({ data: [] })),
  createCustomerNote: vi.fn(),
  deleteCustomerNote: vi.fn(),
  setCustomerTags: vi.fn(),
  createTag: vi.fn(),
}));
vi.mock("@/api/domains/storefront", () => ({
  getStorefrontManage: vi.fn(async () => ({ slug: "shop" })),
  createStorefrontHandoffRef: vi.fn(),
}));
vi.mock("@/app/components/shell/useStorefrontEntitlement", () => ({
  useStorefrontEntitlement: () => false,
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const now = new Date().toISOString();
const conv = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  customer_id: `cust-${id}`,
  customer: { id: `cust-${id}`, name: `Customer ${id}` },
  channel: "messenger",
  status: "active",
  title: `Customer ${id}`,
  lastMessage: "hello",
  unreadCount: 0,
  created_at: now,
  updated_at: now,
  last_inbound_at: now,
  ...extra,
});

const listResult = (rows: unknown[], total: number) => ({
  data: rows,
  ai_reply_mode: "MANUAL",
  pagination: { page: 1, pageSize: 50, total, totalPages: Math.ceil(total / 50) || 1 },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useInboxSSE).mockImplementation(() => undefined as never);
  vi.mocked(apiClient.getMessages).mockResolvedValue({ messages: [], pagination: { page: 1, totalPages: 1 } } as never);
  vi.mocked(apiClient.getResponseTemplates).mockResolvedValue([] as never);
  vi.mocked(apiClient.getShopAgents).mockResolvedValue([] as never);
  vi.mocked(apiClient.getSubscription).mockResolvedValue({
    plan: "PRO",
    status: "active",
    features: { advanced_ai: true },
  } as never);
  vi.mocked(apiClient.markConversationRead).mockResolvedValue({} as never);
  vi.mocked(apiClient.updateConversation).mockImplementation(async (id: string) => conv(id) as never);
  vi.mocked(apiClient.getNeedsReplyCount).mockResolvedValue({
    count: 0,
    scanned: 0,
    cap: 200,
    coverageComplete: true,
    generated_at: now,
  } as never);
});

describe("Inbox counts — Needs reply matches the nav badge source; All shows no number", () => {
  it("All has no count (server total includes archived) and Needs reply uses GET /api/conversation/needs-reply-count", async () => {
    vi.mocked(apiClient.getConversations).mockResolvedValue(
      listResult([conv("conv-1", { needs_merchant_reply: true })], 57) as never,
    );
    vi.mocked(apiClient.getNeedsReplyCount).mockResolvedValue({
      count: 7,
      scanned: 10,
      cap: 200,
      coverageComplete: true,
      generated_at: now,
    } as never);

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);

    // "সব" / "All" never carries a number unless it matches the list; the
    // server total (57) includes archived rows the list hides → no count.
    await waitFor(() => expect(screen.getByTestId("inbox-row")).toBeInTheDocument());
    expect(screen.getByTestId("inbox-tab-all").textContent).toBe("All");
    expect(screen.getByTestId("inbox-tab-all").querySelector("b")).toBeNull();
    expect(screen.getByTestId("inbox-tab-all").textContent).not.toContain("57");
    // Page has 1 needs-reply row; the server reading (7) wins so the tab
    // matches the side-nav badge.
    await waitFor(() => expect(screen.getByTestId("inbox-tab-needs_review")).toHaveTextContent("7"));
    expect(apiClient.getNeedsReplyCount).toHaveBeenCalled();
  });

  it("shows a lower bound (N+) when the server scan is capped, and still no All count", async () => {
    vi.mocked(apiClient.getConversations).mockResolvedValue(listResult([conv("conv-1")], 20) as never);
    vi.mocked(apiClient.getNeedsReplyCount).mockResolvedValue({
      count: 120,
      scanned: 200,
      cap: 200,
      coverageComplete: false,
      generated_at: now,
    } as never);

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);

    await waitFor(() => expect(screen.getByTestId("inbox-tab-needs_review")).toHaveTextContent("99+"));
    expect(screen.getByTestId("inbox-tab-all").textContent).toBe("All");
    expect(screen.getByTestId("inbox-tab-all").querySelector("b")).toBeNull();
  });
});

describe("Bulk actions flag — OFF by default for this release", () => {
  it("default build flags are off when no VITE_INBOX_* variable is set", () => {
    vi.unstubAllEnvs();
    expect(isInboxBulkActionsEnabled()).toBe(false);
    expect(isInboxActionsEnabled()).toBe(false);
  });

  it("renders no row checkboxes and no bulk bar when the flag is unset", async () => {
    vi.stubEnv("VITE_INBOX_BULK_ACTIONS", "");
    vi.mocked(apiClient.getConversations).mockResolvedValue(
      listResult([conv("conv-1"), conv("conv-2")], 2) as never,
    );

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);
    await screen.findAllByTestId("inbox-row");

    expect(screen.queryByTestId("inbox-pick-conv-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-pick-conv-2")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-bulk-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inbox-bulk-resolve")).not.toBeInTheDocument();
    vi.unstubAllEnvs();
  });
});

describe("Action queue flag — no /api/inbox/actions call while off", () => {
  it("does not mount the panel or call getInboxActions when the flag is unset", async () => {
    vi.stubEnv("VITE_INBOX_ACTIONS_ENABLED", "");
    vi.mocked(getInboxActions).mockClear();
    vi.mocked(apiClient.getConversations).mockResolvedValue(listResult([conv("conv-1")], 1) as never);

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);
    await screen.findAllByTestId("inbox-row");
    await waitFor(() => expect(apiClient.getConversations).toHaveBeenCalled());

    expect(getInboxActions).not.toHaveBeenCalled();
    expect(screen.queryByTestId("action-queue")).not.toBeInTheDocument();
    vi.unstubAllEnvs();
  });

  it("calls getInboxActions only when the flag is explicitly 'true'", async () => {
    vi.stubEnv("VITE_INBOX_ACTIONS_ENABLED", "true");
    vi.mocked(getInboxActions).mockClear();
    vi.mocked(apiClient.getConversations).mockResolvedValue(listResult([conv("conv-1")], 1) as never);

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);
    await screen.findAllByTestId("inbox-row");

    await waitFor(() => expect(getInboxActions).toHaveBeenCalled());
    vi.unstubAllEnvs();
  });
});

describe("Bulk resolve — partial reporting and per-conversation undo", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_INBOX_BULK_ACTIONS", "true");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports skipped conversations and undo restores each previous status and takeover", async () => {
    const rows = [
      conv("conv-1", { hitl: true, needs_merchant_reply: true, needs_merchant_reply_reason: "HITL_REQUIRED" }),
      conv("conv-2", { needs_merchant_reply: false }),
    ];
    vi.mocked(apiClient.getConversations).mockResolvedValue(listResult(rows, 2) as never);
    vi.mocked(apiClient.bulkUpdateConversationStatus).mockImplementation(async (ids: string[], status: string) => (
      status === "closed"
        ? { requested: 2, updated: 1, skipped: 1, status, updated_conversation_ids: ["conv-1"] }
        : { requested: ids.length, updated: ids.length, skipped: 0, status, updated_conversation_ids: ids }
    ) as never);

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);
    await screen.findAllByTestId("inbox-row");

    fireEvent.click(screen.getByTestId("inbox-pick-conv-1"));
    fireEvent.click(screen.getByTestId("inbox-pick-conv-2"));
    expect(await screen.findByTestId("inbox-bulk-bar")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("inbox-bulk-resolve"));

    await waitFor(() => expect(apiClient.bulkUpdateConversationStatus).toHaveBeenCalledWith(
      ["conv-1", "conv-2"],
      "closed",
    ));

    // Partial success is reported honestly: 1 of 2 updated, 1 skipped.
    await waitFor(() => {
      const partialCall = vi.mocked(toast.success).mock.calls.find(([message]) =>
        String(message).includes("1 of 2 updated · 1 skipped"),
      );
      expect(partialCall).toBeTruthy();
    });
    const successCall = vi.mocked(toast.success).mock.calls.find(([, options]) =>
      Boolean((options as { action?: { onClick?: () => void } } | undefined)?.action?.onClick),
    );
    const action = (successCall?.[1] as { action: { label: string; onClick: () => void } }).action;
    expect(action.label).toBe("Undo");

    // Undo restores conv-1's previous status (active) and its human takeover.
    act(() => { action.onClick(); });
    await waitFor(() => expect(apiClient.bulkUpdateConversationStatus).toHaveBeenCalledWith(["conv-1"], "active"));
    await waitFor(() => expect(apiClient.updateConversation).toHaveBeenCalledWith("conv-1", { hitl: true }));
    await waitFor(() => {
      const restored = vi.mocked(toast.success).mock.calls.some(([message]) =>
        String(message) === "Bulk change undone — 1 restored",
      );
      expect(restored).toBe(true);
    });
  });

  it("bulk archive with skipped rows reports the partial counts", async () => {
    const rows = [conv("conv-1"), conv("conv-2")];
    vi.mocked(apiClient.getConversations).mockResolvedValue(listResult(rows, 2) as never);
    vi.mocked(apiClient.bulkUpdateConversationStatus).mockResolvedValue({
      requested: 2,
      updated: 1,
      skipped: 1,
      status: "archived",
    } as never);

    render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);
    await screen.findAllByTestId("inbox-row");
    fireEvent.click(screen.getByTestId("inbox-pick-conv-1"));
    fireEvent.click(screen.getByTestId("inbox-pick-conv-2"));
    fireEvent.click(await screen.findByTestId("inbox-bulk-archive"));

    await waitFor(() => expect(apiClient.bulkUpdateConversationStatus).toHaveBeenCalledWith(
      ["conv-1", "conv-2"],
      "archived",
    ));
    await waitFor(() => {
      const partialCall = vi.mocked(toast.success).mock.calls.find(([message]) =>
        String(message).includes("1 of 2 updated · 1 skipped"),
      );
      expect(partialCall).toBeTruthy();
    });
  });
});
