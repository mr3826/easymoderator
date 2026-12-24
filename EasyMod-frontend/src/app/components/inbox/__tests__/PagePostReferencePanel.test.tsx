import "@testing-library/jest-dom";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { PagePostReferencePanel } from "../PagePostReferencePanel";

const metaApi = vi.hoisted(() => ({
  getMetaCapabilities: vi.fn(),
  listMetaChannels: vi.fn(),
  getMetaPagePosts: vi.fn(),
}));
vi.mock("@/api/domains/meta-channels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/domains/meta-channels")>()),
  getMetaCapabilities: metaApi.getMetaCapabilities,
  listMetaChannels: metaApi.listMetaChannels,
  getMetaPagePosts: metaApi.getMetaPagePosts,
}));

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PagePostReferencePanel />
    </QueryClientProvider>,
  );
}

const enabledCapabilities = {
  portfolioDiscoveryEnabled: false,
  portfolioReason: null,
  historyPreviewEnabled: false,
  pagePostReferenceEnabled: true,
};

const connectedPage = {
  id: "channel-1",
  platform: "facebook",
  displayName: "Store Page",
  status: "CONNECTED",
};

async function openPosts() {
  renderPanel();
  await screen.findByTestId("page-post-reference-panel");
  const openButton = await screen.findByRole("button", { name: "View Page posts" });
  await waitFor(() => expect(openButton).not.toBeDisabled());
  fireEvent.click(openButton);
  return openButton;
}

describe("PagePostReferencePanel", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  it("renders no control and makes no channel call when the server gate is off", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: false,
      portfolioReason: null,
      historyPreviewEnabled: false,
      pagePostReferenceEnabled: false,
    });

    const { container } = renderPanel();

    await waitFor(() => expect(metaApi.getMetaCapabilities).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(metaApi.listMetaChannels).not.toHaveBeenCalled();
    expect(metaApi.getMetaPagePosts).not.toHaveBeenCalled();
    expect(screen.queryByText(/Reconnect/i)).not.toBeInTheDocument();
  });

  it("shows loading, then read-only posts with the catalog source-of-truth note", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    let resolvePosts: (value: unknown) => void = () => {};
    metaApi.getMetaPagePosts.mockReturnValue(new Promise((resolve) => { resolvePosts = resolve; }));

    await openPosts();

    expect(await screen.findByText("Loading recent Page posts...")).toBeInTheDocument();
    expect(metaApi.getMetaPagePosts).toHaveBeenCalledWith("channel-1");

    resolvePosts({
      posts: [{
        postKey: "opaque-post-1",
        message: "Weekend offer: free delivery",
        createdTime: "2026-12-01T10:00:00Z",
      }],
      partial: false,
      reason: null,
    });

    expect(await screen.findByText("Weekend offer: free delivery")).toBeInTheDocument();
    expect(screen.getByText(/Read-only reference/)).toBeInTheDocument();
    expect(screen.getByText(/product catalog remains the source of truth/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save|catalog|publish/i })).not.toBeInTheDocument();
  });

  it("shows the honest empty state", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    metaApi.getMetaPagePosts.mockResolvedValue({ posts: [], partial: false, reason: null });

    await openPosts();

    expect(await screen.findByText("No recent text posts were available for this Page.")).toBeInTheDocument();
  });

  it("shows a permission-denied state when pages_read_engagement was not granted", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    metaApi.getMetaPagePosts.mockRejectedValue({ code: "PAGE_POSTS_PERMISSION_DENIED" });

    await openPosts();

    expect(await screen.findByText(/Facebook has not granted permission/)).toBeInTheDocument();
  });

  it("shows a reconnect state when the Page token was revoked", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    metaApi.getMetaPagePosts.mockRejectedValue({ code: "PAGE_POSTS_TOKEN_INVALID" });

    await openPosts();

    expect(await screen.findByText(/connection has expired or was revoked/)).toBeInTheDocument();
  });

  it("shows the generic error state for unexpected failures", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    metaApi.getMetaPagePosts.mockRejectedValue(new Error("network"));

    await openPosts();

    expect(await screen.findByText("Recent Page posts are temporarily unavailable.")).toBeInTheDocument();
  });

  it("discloses a partial result", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    metaApi.getMetaPagePosts.mockResolvedValue({
      posts: [{ postKey: "opaque-post-1", message: "Visible post", createdTime: null }],
      partial: true,
      reason: "PAGE_POSTS_PARTIAL",
    });

    await openPosts();

    expect(await screen.findByText("Some posts could not be shown.")).toBeInTheDocument();
    expect(screen.getByText("Visible post")).toBeInTheDocument();
  });

  it("renders Bangla copy when the merchant language is Bangla", async () => {
    await i18n.changeLanguage("bn");
    metaApi.getMetaCapabilities.mockResolvedValue(enabledCapabilities);
    metaApi.listMetaChannels.mockResolvedValue([connectedPage]);
    metaApi.getMetaPagePosts.mockResolvedValue({ posts: [], partial: false, reason: null });

    renderPanel();

    expect(await screen.findByText("সাম্প্রতিক Page পোস্ট")).toBeInTheDocument();
    expect(screen.getByText(/শুধু-পড়ার/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Page পোস্ট দেখুন" })).toBeInTheDocument();
  });
});
