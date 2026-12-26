import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { InboxThreadDetail } from "../InboxThreadDetail";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/api/domains/product", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/domains/product")>();
  return { ...actual, getProducts: vi.fn(), getProductVariants: vi.fn() };
});

vi.mock("@/api/domains/inbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/domains/inbox")>();
  return { ...actual, createInboxAssistedOrder: vi.fn(), convertCheckoutSession: vi.fn() };
});

vi.mock("@/app/components/shell/useStorefrontEntitlement", () => ({
  useStorefrontEntitlement: () => false,
}));

const conversation = {
  id: "conv-m06-cards",
  customer_id: "cust-m06",
  customer: { id: "cust-m06", name: "M06 Customer" },
  channel: "messenger" as const,
  meta_channel_id: "ch-page-m06",
  status: "active" as const,
  hitl: false,
  created_at: "2026-12-19T10:00:00Z",
  updated_at: "2026-12-19T10:05:00Z",
};

const customerMsg = {
  id: "m-c1",
  conversation_id: conversation.id,
  content: "Price koto?",
  sender: "customer" as const,
  message_type: "text" as const,
  created_at: "2026-12-19T10:00:00Z",
  updated_at: "2026-12-19T10:00:00Z",
};

const card = (n: number) => ({
  product_id: `prod-${n}`,
  title: `M06 Product ${n}`,
  subtitle: `Subtitle ${n}`,
});

const draftMsg = (productCard: unknown) => ({
  id: "m-d1",
  conversation_id: conversation.id,
  content: "Draft reply",
  ai_suggestion: "Draft reply",
  sender: "ai" as const,
  message_type: "text" as const,
  delivery_state: "DRAFT_READY" as const,
  metadata: {
    delivery_state: "DRAFT_READY",
    suggestion_visibility: "VISIBLE_DRAFT_REVIEW" as const,
    held_reason: "draft_mode",
    ...(productCard === undefined ? {} : { product_card: productCard }),
  },
  created_at: "2026-12-19T10:01:00Z",
  updated_at: "2026-12-19T10:01:00Z",
  is_transcript_message: false,
});

const deliveredMsg = (productCard: unknown) => ({
  id: "m-sent-1",
  conversation_id: conversation.id,
  content: "Sent reply",
  sender: "ai" as const,
  message_type: "text" as const,
  delivery_state: "DELIVERED" as const,
  provider_message_id: "pmid-m06-1",
  metadata: {
    delivery_state: "DELIVERED",
    delivered: true,
    ...(productCard === undefined ? {} : { product_card: productCard }),
  },
  created_at: "2026-12-19T10:02:00Z",
  updated_at: "2026-12-19T10:02:00Z",
  is_transcript_message: true,
});

function ThreadHarness({ messages }: { messages: unknown[] }) {
  const [draft, setDraft] = React.useState("");
  return (
    <MemoryRouter>
      <InboxThreadDetail
        selectedConversation={conversation}
        aiReplyMode="DRAFT"
        aiReplyStatus={null}
        messages={messages as never}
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
        customerOptedOut={false}
        onRegenerateDraft={vi.fn()}
        draftText={draft}
        onDraftChange={setDraft}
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
      />
    </MemoryRouter>
  );
}

const renderThread = (messages: unknown[]) => render(<ThreadHarness messages={messages} />);

describe("M06 R7 — product-card normalization (1–3 cards, invalid metadata, overflow)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders a single legacy object card unchanged", () => {
    renderThread([customerMsg, deliveredMsg(card(1))]);
    const cards = screen.getAllByTestId("message-product-card");
    expect(cards).toHaveLength(1);
    expect(screen.getByText("M06 Product 1")).toBeInTheDocument();
  });

  it("renders an array of three cards", () => {
    renderThread([customerMsg, deliveredMsg([card(1), card(2), card(3)])]);
    expect(screen.getByText("M06 Product 1")).toBeInTheDocument();
    expect(screen.getByText("M06 Product 2")).toBeInTheDocument();
    expect(screen.getByText("M06 Product 3")).toBeInTheDocument();
  });

  it("caps overflow at three cards", () => {
    renderThread([customerMsg, deliveredMsg([card(1), card(2), card(3), card(4), card(5)])]);
    expect(screen.getByText("M06 Product 3")).toBeInTheDocument();
    expect(screen.queryByText("M06 Product 4")).not.toBeInTheDocument();
    expect(screen.queryByText("M06 Product 5")).not.toBeInTheDocument();
  });

  it("filters invalid entries instead of crashing", () => {
    renderThread([customerMsg, deliveredMsg([null, "not-a-card", 42, card(1), undefined])]);
    expect(screen.getByText("M06 Product 1")).toBeInTheDocument();
  });

  it("renders no card block for null/absent metadata", () => {
    renderThread([customerMsg, deliveredMsg(null)]);
    expect(screen.queryByTestId("message-product-card")).not.toBeInTheDocument();
  });
});

describe("M06 R7 — draft lives only in the reply box (no separate preview card)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows the held draft in the reply box without a draft-product-card or card send buttons", () => {
    renderThread([customerMsg, draftMsg([card(1), card(2)])]);
    expect(screen.getByTestId("ai-draft-bar")).toBeInTheDocument();
    expect(screen.getByTestId("message-input")).toHaveValue("Draft reply");
    expect(screen.queryByTestId("draft-product-card")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "inbox.useThis" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "inbox.editAndUse" })).not.toBeInTheDocument();
    expect(screen.queryByText("M06 Product 1")).not.toBeInTheDocument();
  });

  it("keeps the draft editable in the reply box", () => {
    renderThread([customerMsg, draftMsg(card(1))]);
    const input = screen.getByTestId("message-input");
    fireEvent.change(input, { target: { value: "Edited reply" } });
    expect(input).toHaveValue("Edited reply");
    expect(screen.getByTestId("ai-draft-bar")).toBeInTheDocument();
  });
});