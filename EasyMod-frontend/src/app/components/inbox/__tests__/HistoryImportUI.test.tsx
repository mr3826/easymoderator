import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { InboxThreadDetail } from "../InboxThreadDetail";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
    i18n: { language: "en" },
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/api/domains/product", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/domains/product")>()),
  getProducts: vi.fn(),
  getProductVariants: vi.fn(),
}));
vi.mock("@/api/domains/inbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/domains/inbox")>()),
  createInboxAssistedOrder: vi.fn(),
  convertCheckoutSession: vi.fn(),
}));
vi.mock("@/app/components/shell/useStorefrontEntitlement", () => ({
  useStorefrontEntitlement: () => false,
}));

const conversation = {
  id: "conv-history",
  customer_id: "cust-history",
  customer: { id: "cust-history", name: "Past Customer" },
  channel: "messenger" as const,
  meta_channel_id: "ch-page",
  status: "closed" as const,
  hitl: false,
  is_history_import: true,
  history_import_partial: true,
  created_at: "2026-10-01T10:00:00Z",
  updated_at: "2026-10-01T10:05:00Z",
};

const importedMessages = [
  {
    id: "m-1",
    conversation_id: conversation.id,
    content: "Old customer question",
    sender: "customer" as const,
    message_type: "text" as const,
    created_at: "2026-10-01T10:00:00Z",
    updated_at: "2026-10-01T10:00:00Z",
    is_history_import: true,
    is_transcript_message: true,
    metadata: { history_import: true },
  },
  {
    id: "m-2",
    conversation_id: conversation.id,
    content: "",
    sender: "business" as const,
    message_type: "image" as const,
    created_at: "2026-10-01T10:05:00Z",
    updated_at: "2026-10-01T10:05:00Z",
    is_history_import: true,
    is_transcript_message: true,
    metadata: {
      history_import: true,
      message_type: "image",
      attachments: [{ type: "image", name: "photo.jpg", mime_type: "image/jpeg" }],
    },
  },
];

function renderThread() {
  return render(
    <MemoryRouter>
      <InboxThreadDetail
        selectedConversation={conversation as never}
        aiReplyMode="OFF"
        aiReplyStatus={null}
        messages={importedMessages as never}
        loadingMessages={false}
        hasMoreMessages={false}
        loadingMoreMessages={false}
        togglingHITL={false}
        resolvingConversation={false}
        planFeaturesAdvancedAI={false}
        showResolveDialog={false}
        resolveNote=""
        dismissedSuggestionId={null}
        templates={[]}
        quickReplyTemplates={[]}
        loadingTemplates={false}
        messagesEndRef={{ current: null }}
        is24hExpired={true}
        is24hWarning={false}
        customerOptedOut={false}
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
}

describe("Inbox imported history rendering", () => {
  it("labels the thread as partial past-chat history", () => {
    renderThread();
    const banner = screen.getByTestId("inbox-history-partial-banner");
    expect(banner).toHaveTextContent("inbox.historyImport.partialLabel");
    expect(screen.getByText("Old customer question")).toBeInTheDocument();
  });

  it("renders attachment placeholders for imported messages without loading media URLs", () => {
    const { container } = renderThread();
    const placeholder = screen.getByTestId("history-import-attachment-placeholder");
    expect(placeholder).toHaveTextContent("inbox.historyImport.attachmentPlaceholderNamed");
    expect(placeholder).toHaveTextContent("photo.jpg");
    // No image/download elements are rendered for imported attachment metadata.
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("audio")).toBeNull();
    expect(container.querySelector("a[download]")).toBeNull();
  });
});
