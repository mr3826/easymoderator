import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistedOrderDrawer, normalizeBdDigits } from "../AssistedOrderDrawer";
import { InboxThreadDetail } from "../InboxThreadDetail";
import { getProducts, getProductVariants } from "@/api/domains/product";
import { createInboxAssistedOrder } from "@/api/domains/inbox";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/api/domains/product", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/domains/product")>();
  return {
    ...actual,
    getProducts: vi.fn(),
    getProductVariants: vi.fn(),
  };
});

vi.mock("@/api/domains/inbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/domains/inbox")>();
  return {
    ...actual,
    createInboxAssistedOrder: vi.fn(),
    convertCheckoutSession: vi.fn(),
  };
});

vi.mock("@/app/components/shell/useStorefrontEntitlement", () => ({
  useStorefrontEntitlement: () => false,
}));

const sampleConversation = {
  id: "conv-m05-1",
  customer_id: "cust-m05-1",
  customer: { id: "cust-m05-1", name: "Nusrat Jahan", phone: "০১৭১২৩৪৫৬৭৮" },
  channel: "messenger" as const,
  meta_channel_id: "ch-page-2",
  status: "active" as const,
  hitl: false,
  created_at: "2026-12-18T10:00:00Z",
  updated_at: "2026-12-18T10:05:00Z",
};

describe("M05 INB-12 / INB-16 — AssistedOrderDrawer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("normalizes Bengali digits cleanly", () => {
    expect(normalizeBdDigits("০১৭১২৩৪৫৬৭৮")).toBe("01712345678");
  });

  it("prepares a variant-accurate order and submits idempotently to M08 POST /api/order", async () => {
    vi.mocked(getProducts).mockResolvedValue([
      {
        id: "prod-1",
        name: "Cotton Panjabi",
        price: 1200,
        is_active: true,
        product_variants: [{ id: "var-l", quantity: 5, is_active: true }],
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ]);
    vi.mocked(getProductVariants).mockResolvedValue({
      product_id: "prod-1",
      variants: [
        {
          id: "var-l",
          product_id: "prod-1",
          option_name: "Size",
          option_value: "L",
          sku: "PAN-L",
          price: "1350.00",
          compare_at_price: null,
          quantity: 5,
          is_active: true,
        },
      ],
    });
    vi.mocked(createInboxAssistedOrder).mockResolvedValue({
      id: "ord-99",
      order_number: "ORD-2026-0099",
      total: 1410,
    });

    const onClose = vi.fn();
    const onCreated = vi.fn();
    render(
      <MemoryRouter>
        <AssistedOrderDrawer
          conversation={sampleConversation}
          onClose={onClose}
          onOrderCreated={onCreated}
        />
      </MemoryRouter>,
    );

    const addBtn = await screen.findByTestId("assisted-order-add-prod-1");
    fireEvent.click(addBtn);

    const variantBtn = await screen.findByTestId("assisted-order-variant-var-l");
    fireEvent.click(variantBtn);

    expect(screen.getByTestId("assisted-order-total")).toHaveTextContent("৳1410");

    fireEvent.change(screen.getByTestId("assisted-order-address"), {
      target: { value: "House 12, Road 4, Dhanmondi, Dhaka" },
    });

    fireEvent.click(screen.getByTestId("assisted-order-submit"));

    await waitFor(() => {
      expect(createInboxAssistedOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          customer_id: "cust-m05-1",
          conversation_id: "conv-m05-1",
          channel: "messenger",
          customer_name: "Nusrat Jahan",
          customer_phone: "01712345678",
          delivery_address: "House 12, Road 4, Dhanmondi, Dhaka",
          delivery_fee: 60,
          payment_method: "COD",
          items: [{ product_id: "prod-1", variant_id: "var-l", quantity: 1, price: 1350 }],
        }),
        expect.any(String),
      );
      expect(onCreated).toHaveBeenCalledWith("ord-99", "ORD-2026-0099");
      expect(onClose).toHaveBeenCalled();
    });
  });
});

describe("M05 INB-04 / INB-06 / INB-15 — InboxThreadDetail superseded drafts, opt-out & audio", () => {
  it("hides stale Use This approval and shows superseded banner + regenerate when newer customer message arrives", () => {
    const onRegenerateDraft = vi.fn();
    const messages = [
      {
        id: "m-c1",
        conversation_id: sampleConversation.id,
        content: "Price koto?",
        sender: "customer" as const,
        message_type: "text" as const,
        created_at: "2026-12-18T10:00:00Z",
        updated_at: "2026-12-18T10:00:00Z",
      },
      {
        id: "m-d1",
        conversation_id: sampleConversation.id,
        content: "Price is 1200 BDT",
        ai_suggestion: "Price is 1200 BDT",
        sender: "ai" as const,
        message_type: "text" as const,
        delivery_state: "DRAFT_READY" as const,
        metadata: { delivery_state: "DRAFT_READY", suggestion_visibility: "VISIBLE_DRAFT_REVIEW" as const },
        created_at: "2026-12-18T10:01:00Z",
        updated_at: "2026-12-18T10:01:00Z",
        is_transcript_message: false,
      },
      {
        id: "m-c2",
        conversation_id: sampleConversation.id,
        content: "Actually size L ache?",
        sender: "customer" as const,
        message_type: "text" as const,
        created_at: "2026-12-18T10:02:00Z",
        updated_at: "2026-12-18T10:02:00Z",
      },
    ];

    render(
      <MemoryRouter>
        <InboxThreadDetail
          selectedConversation={sampleConversation}
          aiReplyMode="DRAFT"
          aiReplyStatus={null}
          messages={messages}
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
          customerOptedOut={true}
          onRegenerateDraft={onRegenerateDraft}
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
      </MemoryRouter>,
    );

    expect(screen.getByTestId("superseded-draft-banner")).toBeInTheDocument();
    expect(screen.queryByText("inbox.useThis")).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-opted-out-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("regenerate-superseded-draft"));
    expect(onRegenerateDraft).toHaveBeenCalledWith("m-d1");
  });
});
