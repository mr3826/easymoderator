import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import type { Conversation } from "@/api/types/conversation";

const authStub = vi.hoisted(() => ({
  state: { user: { id: "user-me" }, currentShop: { id: "shop-1", role: "owner" } },
}));

vi.mock("@/app/lib/auth", () => ({
  authService: {
    getState: () => authStub.state,
    getCurrentShopId: () => "shop-1",
    subscribe: () => () => {},
  },
}));

vi.mock("../InboxComposer", () => ({
  InboxComposer: () => <div data-testid="composer-stub" />,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { InboxThreadDetail } from "../InboxThreadDetail";

const conversation = (over: Partial<Conversation> = {}): Conversation => ({
  id: "conv-1",
  customer_id: "cust-1",
  customer: { id: "cust-1", name: "Mohammad Rahman" },
  channel: "messenger",
  status: "active",
  hitl: true,
  created_at: "2026-12-26T06:00:00Z",
  updated_at: "2026-12-26T06:00:00Z",
  last_inbound_at: "2026-12-26T06:00:00Z",
  needs_merchant_reply: true,
  needs_merchant_reply_reason: "HITL_REQUIRED",
  ...over,
} as Conversation);

const renderDetail = (conv: Conversation) => render(
  <InboxThreadDetail
    selectedConversation={conv}
    aiReplyMode="MANUAL"
    aiReplyStatus={null}
    messages={[]}
    loadingMessages={false}
    hasMoreMessages={false}
    loadingMoreMessages={false}
    togglingHITL={false}
    resolvingConversation={false}
    planFeaturesAdvancedAI={true}
    showResolveDialog={false}
    resolveNote=""
    dismissedSuggestionId={null}
    templates={[]}
    quickReplyTemplates={[]}
    loadingTemplates={false}
    messagesEndRef={{ current: null }}
    is24hExpired={false}
    is24hWarning={false}
    mobilePanelOpen={true}
    onMobileBack={vi.fn()}
    onToggleHITL={vi.fn()}
    onResolve={vi.fn()}
    onLoadOlderMessages={vi.fn()}
    onDismissSuggestion={vi.fn()}
    onSetShowResolveDialog={vi.fn()}
    onSetResolveNote={vi.fn()}
    onMessageSent={vi.fn()}
    onSendFailed={vi.fn()}
    onTemplatesChanged={vi.fn().mockResolvedValue(undefined)}
  />,
);

describe("InboxThreadDetail — takeover status line names who is replying", () => {
  beforeEach(async () => {
    authStub.state = { user: { id: "user-me" }, currentShop: { id: "shop-1", role: "owner" } };
  });

  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  it("assigned to me: says I am replying", async () => {
    await i18n.changeLanguage("en");
    renderDetail(conversation({
      assignee_id: "user-me",
      assignee: { id: "user-me", name: "Test Owner" },
    }));
    const line = screen.getByTestId("inbox-takeover-status");
    expect(line).toHaveTextContent("You're replying yourself — AI is off for this conversation.");
  });

  it("assigned to someone else: names that teammate instead of claiming it is me", async () => {
    await i18n.changeLanguage("en");
    renderDetail(conversation({
      assignee_id: "agent-2",
      assignee: { id: "agent-2", name: "Nowrin Sultana" },
    }));
    const line = screen.getByTestId("inbox-takeover-status");
    expect(line).toHaveTextContent("Nowrin Sultana is replying — AI is off for this conversation.");
    expect(line.textContent).not.toMatch(/You're replying yourself/);
  });

  it("AI paused with no assignee", async () => {
    await i18n.changeLanguage("en");
    renderDetail(conversation({ assignee_id: null, assignee: null }));
    expect(screen.getByTestId("inbox-takeover-status"))
      .toHaveTextContent("AI is off — no one is assigned.");
  });

  it("Bangla copy for each case", async () => {
    await i18n.changeLanguage("bn");

    const { unmount } = renderDetail(conversation({
      assignee_id: "user-me",
      assignee: { id: "user-me", name: "Test Owner" },
    }));
    expect(screen.getByTestId("inbox-takeover-status"))
      .toHaveTextContent("আপনি নিজে উত্তর দিচ্ছেন — AI বন্ধ আছে।");
    unmount();

    const other = renderDetail(conversation({
      assignee_id: "agent-2",
      assignee: { id: "agent-2", name: "Nowrin Sultana" },
    }));
    expect(screen.getByTestId("inbox-takeover-status"))
      .toHaveTextContent("Nowrin Sultana উত্তর দিচ্ছেন — AI বন্ধ আছে।");
    other.unmount();

    renderDetail(conversation({ assignee_id: null, assignee: null }));
    expect(screen.getByTestId("inbox-takeover-status"))
      .toHaveTextContent("AI বন্ধ আছে — কেউ দায়িত্বে নেই।");
  });
});
