import "@testing-library/jest-dom";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { HistoryPreviewPanel } from "../HistoryPreviewPanel";

const metaApi = vi.hoisted(() => ({
  getMetaCapabilities: vi.fn(),
  listMetaChannels: vi.fn(),
  getMetaHistoryPreview: vi.fn(),
}));
vi.mock("@/api/domains/meta-channels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/domains/meta-channels")>()),
  getMetaCapabilities: metaApi.getMetaCapabilities,
  listMetaChannels: metaApi.listMetaChannels,
  getMetaHistoryPreview: metaApi.getMetaHistoryPreview,
}));

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HistoryPreviewPanel />
    </QueryClientProvider>,
  );
}

describe("HistoryPreviewPanel", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  it("renders no new control when the server gate is off", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: false,
      portfolioReason: null,
      historyPreviewEnabled: false, pagePostReferenceEnabled: false,
    });

    const { container } = renderPanel();

    await waitFor(() => expect(metaApi.getMetaCapabilities).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(metaApi.listMetaChannels).not.toHaveBeenCalled();
  });

  it("keeps the preview separate and read-only", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: false,
      portfolioReason: null,
      historyPreviewEnabled: true,
    });
    metaApi.listMetaChannels.mockResolvedValue([
      { id: "channel-1", platform: "facebook", displayName: "Store Page", status: "CONNECTED" },
    ]);
    metaApi.getMetaHistoryPreview.mockResolvedValue({
      threads: [{
        threadKey: "opaque-thread",
        updatedTime: "2026-12-01T10:00:00Z",
        participantLabel: "Known buyer",
        partial: false,
        messages: [{
          messageKey: "opaque-message",
          direction: "inbound",
          text: "Earlier message",
          createdTime: "2026-12-01T09:59:00Z",
        }],
      }],
      partial: false,
      reason: null,
    });

    renderPanel();
    await screen.findByTestId("history-preview-panel");
    const openButton = await screen.findByRole("button", { name: "Open preview" });
    await waitFor(() => expect(openButton).not.toBeDisabled());
    fireEvent.click(openButton);

    expect(await screen.findByText("Earlier message")).toBeInTheDocument();
    expect(screen.getByText(/Read-only preview/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send|reply/i })).not.toBeInTheDocument();
    expect(metaApi.getMetaHistoryPreview).toHaveBeenCalledWith("channel-1");
  });
});
