import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import i18n from "@/i18n";
import type { Conversation } from "@/api/types/conversation";
import { InboxThreadList } from "../InboxThreadList";

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const conversation = (over: Partial<Conversation> = {}): Conversation => ({
  id: "conv-1",
  customer_id: "cust-1",
  customer: { id: "cust-1", name: "Farzana Rahman" },
  channel: "messenger",
  metaChannel: { id: "mc-1", displayName: "Rahim Fashion BD", platform: "facebook" },
  status: "active",
  created_at: ago(48 * 60),
  updated_at: ago(2),
  last_inbound_at: ago(32),
  lastMessage: "হিজাব সেটের দাম কত?",
  ...over,
} as Conversation);

const renderList = (conversations: Conversation[]) => render(
  <InboxThreadList
    conversations={conversations}
    selectedConversationId={null}
    filteredConversations={conversations}
    loading={false}
    searchQuery=""
    filterTab="all"
    channelFilter=""
    availableChannels={[]}
    needsReviewCount={0}
    closedCount={0}
    loadError={null}
    currentPage={1}
    pageSize={50}
    totalConversations={conversations.length}
    totalPages={1}
    mobilePanelOpen={false}
    onSearchChange={vi.fn()}
    onFilterChange={vi.fn()}
    onChannelFilterChange={vi.fn()}
    onPageChange={vi.fn()}
    onRetry={vi.fn()}
    onSelectConversation={vi.fn()}
  />,
);

describe("InboxThreadList rows", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("row time follows last_inbound_at (latest message), never updated_at", () => {
    renderList([conversation()]);
    const row = screen.getByTestId("inbox-row");
    const time = row.querySelector("time");
    expect(time?.getAttribute("dateTime")).toBe(ago(32));
    expect(time).toHaveTextContent("32 minutes ago");
  });

  it("plain open conversation with no proven last-sender shows no status badge (no Waiting guess)", () => {
    renderList([conversation({ needs_merchant_reply: false })]);
    const row = screen.getByTestId("inbox-row");
    expect(within(row).queryByText("Waiting")).not.toBeInTheDocument();
    expect(within(row).queryByText("Needs reply")).not.toBeInTheDocument();
    expect(row.textContent).not.toContain("Waiting");
  });

  it("shows Waiting only when the data proves we sent the last message", () => {
    renderList([conversation({
      needs_merchant_reply: false,
      last_message_sender: "agent",
      last_message_at: ago(5),
    })]);
    const row = screen.getByTestId("inbox-row");
    expect(within(row).getByText("Waiting")).toBeInTheDocument();
    expect(row.querySelector("time")?.getAttribute("dateTime")).toBe(ago(5));
  });

  it("shows the latest-message preview, not the customer name", () => {
    renderList([conversation()]);
    const row = screen.getByTestId("inbox-row");
    expect(within(row).getByText("হিজাব সেটের দাম কত?")).toBeInTheDocument();
    // Name appears once (the heading), not as a second preview line.
    expect(within(row).getAllByText("Farzana Rahman")).toHaveLength(1);
  });

  it("assigned rows hide the page name instead of cutting it to 'R…'", () => {
    renderList([conversation({
      needs_merchant_reply: true,
      assignee_id: "agent-1",
      assignee: { id: "agent-1", name: "Nowrin Sultana" },
    })]);
    const row = screen.getByTestId("inbox-row");
    expect(within(row).getByText("Nowrin Sultana")).toBeInTheDocument();
    expect(within(row).queryByText("Rahim Fashion BD")).not.toBeInTheDocument();
  });

  it("unassigned rows still show the page name", () => {
    renderList([conversation({ needs_merchant_reply: true })]);
    expect(within(screen.getByTestId("inbox-row")).getByText("Rahim Fashion BD")).toBeInTheDocument();
  });

  it("renders the unnamed fallback with the same name as the header and the suffix separated", () => {
    renderList([conversation({
      customer: { id: "cust-1", name: "Facebook customer · …8455" },
      title: "Facebook customer · …8455",
    } as never)]);
    const row = screen.getByTestId("inbox-row");
    expect(within(row).getByText("Facebook")).toBeInTheDocument();
    expect(within(row).getByText("· …8455")).toBeInTheDocument();
  });

  it("shows no count on the All tab (server total includes archived rows)", () => {
    renderList([conversation({ needs_merchant_reply: true }), conversation({ id: "conv-2", needs_merchant_reply: true })]);
    expect(screen.getByTestId("inbox-tab-all").textContent).toBe("All");
    expect(screen.getByTestId("inbox-tab-all").querySelector("b")).toBeNull();
    // Needs reply keeps its count pill in the direct render.
    const needs = screen.getByTestId("inbox-tab-needs_review");
    expect(needs.textContent).toContain("Needs reply");
  });

  it("rows with no lastMessage show 'Open to see messages' — never blank or the name again", () => {
    renderList([conversation({ lastMessage: "", needs_merchant_reply: false })]);
    const row = screen.getByTestId("inbox-row");
    expect(within(row).getByText("Open to see messages")).toBeInTheDocument();
    expect(within(row).getAllByText("Farzana Rahman")).toHaveLength(1);
    // The page name / status area stays on line 3; line 2 is the helper copy.
    expect(row.textContent).not.toContain("হিজাব সেটের দাম কত?");
  });

  it("Bangla no-preview copy is 'মেসেজ দেখতে খুলুন'", async () => {
    await i18n.changeLanguage("bn");
    renderList([conversation({ lastMessage: "", needs_merchant_reply: false })]);
    expect(within(screen.getByTestId("inbox-row")).getByText("মেসেজ দেখতে খুলুন")).toBeInTheDocument();
    await i18n.changeLanguage("en");
  });
});
