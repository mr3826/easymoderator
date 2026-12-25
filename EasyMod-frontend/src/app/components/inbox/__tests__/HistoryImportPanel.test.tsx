import "@testing-library/jest-dom";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "@/i18n";
import { HistoryImportPanel } from "../HistoryImportPanel";

const metaApi = vi.hoisted(() => ({
  getMetaCapabilities: vi.fn(),
  listMetaChannels: vi.fn(),
  getMetaHistoryImport: vi.fn(),
  startMetaHistoryImport: vi.fn(),
}));

vi.mock("@/api/domains/meta-channels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/domains/meta-channels")>()),
  getMetaCapabilities: metaApi.getMetaCapabilities,
  listMetaChannels: metaApi.listMetaChannels,
  getMetaHistoryImport: metaApi.getMetaHistoryImport,
  startMetaHistoryImport: metaApi.startMetaHistoryImport,
}));

const baseState = (overrides: Record<string, unknown> = {}) => ({
  channelId: "channel-1",
  eligible: true,
  reason: null,
  status: "NOT_STARTED",
  partial: true,
  progress: {
    pagesFetched: 0,
    conversationsSeen: 0,
    conversationsImported: 0,
    conversationsSkipped: 0,
    messagesSeen: 0,
    messagesImported: 0,
    messagesSkipped: 0,
  },
  error: null,
  limits: { lookbackDays: 90, maxConversations: 200, maxMessagesPerConversation: 20 },
  startedAt: null,
  completedAt: null,
  updatedAt: null,
  ...overrides,
});

const portfolioChannel = {
  id: "channel-1",
  platform: "facebook",
  displayName: "Store Page",
  status: "CONNECTED",
  connectionPath: "portfolio",
};

const ordinaryChannel = {
  id: "channel-2",
  platform: "facebook",
  displayName: "Old Ordinary Page",
  status: "CONNECTED",
  connectionPath: "ordinary",
};

describe("HistoryImportPanel", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  it("renders no control and makes no channel request when the server gate is off", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: false,
      portfolioReason: null,
      historyImportEnabled: false,
    });
    const { container } = render(<HistoryImportPanel />);
    await waitFor(() => expect(metaApi.getMetaCapabilities).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(metaApi.listMetaChannels).not.toHaveBeenCalled();
    expect(metaApi.startMetaHistoryImport).not.toHaveBeenCalled();
  });

  it("shows an Import past chats button for portfolio-connected Pages and starts the job", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: true,
      portfolioReason: null,
      historyImportEnabled: true,
    });
    metaApi.listMetaChannels.mockResolvedValue([portfolioChannel, ordinaryChannel]);
    metaApi.getMetaHistoryImport.mockImplementation(async (channelId: string) => (
      channelId === "channel-1"
        ? baseState()
        : baseState({ channelId, eligible: false, reason: "PORTFOLIO_CONNECTION_REQUIRED" })
    ));
    metaApi.startMetaHistoryImport.mockResolvedValue(baseState({
      status: "QUEUED",
      progress: {
        pagesFetched: 0,
        conversationsSeen: 0,
        conversationsImported: 0,
        conversationsSkipped: 0,
        messagesSeen: 0,
        messagesImported: 0,
        messagesSkipped: 0,
      },
    }));

    render(<HistoryImportPanel />);
    await screen.findByTestId("history-import-panel");
    const startButton = await screen.findByTestId("history-import-start-channel-1");
    expect(startButton).toHaveTextContent("Import past chats");
    // Ordinary-connected Pages get reconnect guidance, not an import button.
    expect(screen.queryByTestId("history-import-start-channel-2")).not.toBeInTheDocument();
    expect(screen.getByTestId("history-import-channel-channel-2")).toHaveTextContent(
      "Reconnect this Page through Business Portfolio to import past chats.",
    );

    fireEvent.click(startButton);
    await waitFor(() => expect(metaApi.startMetaHistoryImport).toHaveBeenCalledWith("channel-1"));
    expect(await screen.findByText("Queued")).toBeInTheDocument();
  });

  it("shows progress while running and a partial-history label when completed", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: true,
      portfolioReason: null,
      historyImportEnabled: true,
    });
    metaApi.listMetaChannels.mockResolvedValue([portfolioChannel]);
    metaApi.getMetaHistoryImport.mockResolvedValue(baseState({
      status: "RUNNING",
      progress: {
        pagesFetched: 1,
        conversationsSeen: 4,
        conversationsImported: 3,
        conversationsSkipped: 1,
        messagesSeen: 40,
        messagesImported: 35,
        messagesSkipped: 5,
      },
    }));

    const { unmount } = render(<HistoryImportPanel />);
    await screen.findByTestId("history-import-panel");
    expect(await screen.findByText(/3 chats · 35 messages imported/)).toBeInTheDocument();
    expect(screen.getByText(/Partial history/)).toBeInTheDocument();
    expect(screen.getByTestId("history-import-start-channel-1")).toBeDisabled();
    expect(screen.getByTestId("history-import-start-channel-1")).toHaveTextContent("Importing past chats...");
    unmount();

    metaApi.getMetaHistoryImport.mockResolvedValue(baseState({
      status: "COMPLETED",
      progress: {
        pagesFetched: 2,
        conversationsSeen: 6,
        conversationsImported: 5,
        conversationsSkipped: 1,
        messagesSeen: 80,
        messagesImported: 70,
        messagesSkipped: 10,
      },
    }));
    render(<HistoryImportPanel />);
    expect(await screen.findByText(/Past chats imported/)).toBeInTheDocument();
    expect(screen.getByText(/view-only context/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send|reply/i })).not.toBeInTheDocument();
  });

  it.each(["PERMISSION_DENIED", "TOKEN_INVALID"])(
    "shows clear Business Portfolio reconnect guidance for %s errors",
    async (code) => {
      metaApi.getMetaCapabilities.mockResolvedValue({
        portfolioDiscoveryEnabled: true,
        portfolioReason: null,
        historyImportEnabled: true,
      });
      metaApi.listMetaChannels.mockResolvedValue([portfolioChannel]);
      metaApi.getMetaHistoryImport.mockResolvedValue(baseState({
        status: "FAILED",
        error: { code, kind: "reconnect_required", reconnectRequired: true },
      }));

      render(<HistoryImportPanel />);
      expect(await screen.findByText(
        "Reconnect this Page through Business Portfolio to keep past-chat access, then try again.",
      )).toBeInTheDocument();
      expect(await screen.findByTestId("history-import-start-channel-1")).toHaveTextContent("Try again");
    },
  );

  it("shows a generic retryable error when status cannot be loaded", async () => {
    metaApi.getMetaCapabilities.mockResolvedValue({
      portfolioDiscoveryEnabled: true,
      portfolioReason: null,
      historyImportEnabled: true,
    });
    metaApi.listMetaChannels.mockResolvedValue([portfolioChannel]);
    metaApi.getMetaHistoryImport.mockRejectedValue(new Error('network'));

    render(<HistoryImportPanel />);
    expect(await screen.findByText("Could not check past-chat import status.")).toBeInTheDocument();
  });
});
