/**
 * Inbox workspace layout contracts:
 *  - the context column is pinned only while the thread keeps at least 560px
 *    (workbench width >= 304 queue + 330 context + 560 thread = 1194px)
 *  - otherwise it opens as a drawer that starts closed, closes on Esc /
 *    scrim / conversation switch, and returns focus to its toggle
 *  - on desktop the pinned open/closed choice is remembered
 *  - a narrow thread collapses header actions into the "⋯" menu
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import UnifiedInbox from "@/app/components/UnifiedInbox";
import { apiClient } from "@/api";
import { useInboxSSE } from "@/app/lib/useInboxSSE";
import { INBOX_CONTEXT_STORAGE_KEY } from "../inboxUi";

const routerState = vi.hoisted(() => ({
  location: { pathname: "/inbox", search: "", hash: "", state: null },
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
      React.createElement("a", { href: to ?? "#", ...rest }, children),
  };
});

vi.mock("@/api", () => ({
  apiClient: {
    getShopAgents: vi.fn(),
    getConversations: vi.fn(),
    getConversation: vi.fn(),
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
  getInboxActions: vi.fn(async () => ({ featureDisabled: true })),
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
  getStorefrontManage: vi.fn(async () => ({ enabled: false })),
  createStorefrontHandoffRef: vi.fn(),
}));
vi.mock("@/app/components/shell/useStorefrontEntitlement", () => ({
  useStorefrontEntitlement: () => false,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

const now = new Date().toISOString();
const conv = (id: string, name: string) => ({
  id,
  customer_id: `cust-${id}`,
  customer: { id: `cust-${id}`, name },
  channel: "facebook",
  status: "active",
  title: name,
  created_at: now,
  updated_at: now,
  unreadCount: 0,
});

const list = (rows: unknown[]) => ({
  data: rows,
  ai_reply_mode: "MANUAL",
  pagination: { page: 1, totalPages: 1, total: rows.length, pageSize: 50 },
});

let workWidth = 1300;
let threadWidth = 760;
let originalClientWidth: PropertyDescriptor | undefined;
let originalClientWidthTarget: object = Element.prototype;

function setClientWidths() {
  const target = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth")
    ? HTMLElement.prototype
    : Element.prototype;
  originalClientWidth = Object.getOwnPropertyDescriptor(target, "clientWidth");
  originalClientWidthTarget = target;
  Object.defineProperty(target, "clientWidth", {
    configurable: true,
    get(this: Element) {
      if (this.classList?.contains("mw-inbox-workbench")) return workWidth;
      if (this.classList?.contains("inbox-thread-col")) return threadWidth;
      return 0;
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  workWidth = 1300;
  threadWidth = 760;
  window.localStorage.removeItem(INBOX_CONTEXT_STORAGE_KEY);
  routerState.location = { pathname: "/inbox", search: "", hash: "", state: null };
  vi.mocked(useInboxSSE).mockImplementation(() => undefined as never);
  vi.mocked(apiClient.getConversations).mockResolvedValue(list([conv("conv-1", "Alice"), conv("conv-2", "Bob")]) as never);
  vi.mocked(apiClient.getConversation).mockResolvedValue(conv("conv-1", "Alice") as never);
  vi.mocked(apiClient.getMessages).mockResolvedValue({ messages: [], pagination: { page: 1, totalPages: 1 } } as never);
  vi.mocked(apiClient.getResponseTemplates).mockResolvedValue([] as never);
  vi.mocked(apiClient.getSubscription).mockResolvedValue({
    subscription: { plan_code: "PRO", features: { advanced_ai: true } },
  } as never);
  vi.mocked(apiClient.markConversationRead).mockResolvedValue({} as never);
  setClientWidths();
  window.localStorage.removeItem(INBOX_CONTEXT_STORAGE_KEY);
});

afterEach(() => {
  if (originalClientWidth) {
    Object.defineProperty(originalClientWidthTarget, "clientWidth", originalClientWidth);
  } else {
    delete (originalClientWidthTarget as unknown as { clientWidth?: unknown }).clientWidth;
  }
});

const renderInbox = () => render(<MemoryRouter><UnifiedInbox /></MemoryRouter>);

describe("Inbox workspace — context column pinned vs drawer", () => {
  it("pins the context column open by default when the thread keeps at least 560px", async () => {
    workWidth = 1300; // 304 queue + 560 thread + 330 context leaves 106px to spare
    renderInbox();

    const toggle = await screen.findByTestId("context-toggle");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
    const panel = await screen.findByTestId("customer-context-panel");
    expect(screen.queryByTestId("context-scrim")).not.toBeInTheDocument();
    // Pinned: rendered in-flow beside the thread, not as an absolute overlay.
    const column = panel.parentElement as HTMLElement;
    expect(column.className).toContain("border-l");
    expect(column.className).toContain("w-[330px]");
    expect(column.className).not.toContain("absolute");
  });

  it("remembers the pinned column's closed choice on desktop", async () => {
    workWidth = 1300;
    const first = renderInbox();
    const toggle = await screen.findByTestId("context-toggle");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));

    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByTestId("customer-context-panel")).not.toBeInTheDocument());
    expect(window.localStorage.getItem(INBOX_CONTEXT_STORAGE_KEY)).toBe("0");

    first.unmount();
    routerState.location = { pathname: "/inbox", search: "", hash: "", state: null };
    renderInbox();
    const secondToggle = await screen.findByTestId("context-toggle");
    await waitFor(() => expect(secondToggle).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByTestId("customer-context-panel")).not.toBeInTheDocument();

    fireEvent.click(secondToggle);
    await waitFor(() => expect(screen.getByTestId("customer-context-panel")).toBeInTheDocument());
    expect(window.localStorage.getItem(INBOX_CONTEXT_STORAGE_KEY)).toBe("1");
  });

  it("below the pin threshold: context starts closed and opens as a drawer over the thread", async () => {
    workWidth = 1000; // 304 queue + 696 thread — not enough room for a pinned 330px column
    threadWidth = 696;
    renderInbox();

    const toggle = await screen.findByTestId("context-toggle");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByTestId("customer-context-panel")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    const panel = await screen.findByTestId("customer-context-panel");
    expect(screen.getByTestId("context-scrim")).toBeInTheDocument();
    const column = panel.parentElement as HTMLElement;
    expect(column.className).toContain("absolute");
    expect(column.className).toContain("w-full");
    expect(column.className).toContain("min-[900px]:w-[330px]");
    // Never persisted from the drawer mode.
    expect(window.localStorage.getItem(INBOX_CONTEXT_STORAGE_KEY)).toBeNull();
  });

  it("drawer closes on Escape and returns focus to the context toggle", async () => {
    workWidth = 1000;
    threadWidth = 696;
    renderInbox();

    const toggle = await screen.findByTestId("context-toggle");
    toggle.focus();
    fireEvent.click(toggle);
    const panel = await screen.findByTestId("customer-context-panel");
    const closeButton = within(panel).getByTestId("context-close");
    await waitFor(() => expect(document.activeElement).toBe(closeButton));

    fireEvent.keyDown(closeButton, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("customer-context-panel")).not.toBeInTheDocument());
    expect(screen.queryByTestId("context-scrim")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  it("drawer closes when another conversation is selected", async () => {
    workWidth = 1000;
    threadWidth = 696;
    renderInbox();

    fireEvent.click(await screen.findByTestId("context-toggle"));
    expect(await screen.findByTestId("customer-context-panel")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /Bob/ }));
    await waitFor(() => expect(screen.queryByTestId("customer-context-panel")).not.toBeInTheDocument());
    expect(screen.queryByTestId("context-scrim")).not.toBeInTheDocument();
  });

  it("moves header actions except Resolve into the '⋯' menu when the thread column is narrow", async () => {
    workWidth = 1000;
    threadWidth = 420;
    renderInbox();

    // Resolve stays as its own outlined action.
    const resolve = await screen.findByRole("button", { name: /^Resolve$/i });
    expect(resolve).toBeInTheDocument();
    // The icon toggle and Take over live in the overflow menu instead of the header row.
    expect(screen.queryByTestId("context-toggle")).not.toBeInTheDocument();
    const more = screen.getByLabelText("More");
    expect(more).toBeInTheDocument();
    expect(screen.getByTestId("context-toggle-more")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Take over/i })).toHaveLength(1);
  });
});
