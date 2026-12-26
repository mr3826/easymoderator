/**
 * InboxThreadList — Queue column of the 3-column inbox workspace.
 * Starts directly with the search box; rows are 76px, 3 lines:
 * name + relative time / last message / status + page order + owner.
 */
import { useEffect, useRef, useState } from "react";
import {
  Search,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  X,
  MessageCircle,
  UserCheck,
} from "lucide-react";
import type { Conversation } from "@/api/types/conversation";
import { strengthStyles } from "../customers/customerDisplay";
import { useTranslation } from "react-i18next";
import { cn } from "../ui/utils";
import {
  ROW_TONE_CLASS,
  conversationPageLabel,
  conversationPreview,
  conversationRowName,
  formatInboxNumber,
  formatInboxRelative,
  latestMessageAtForRow,
  rowBadgeModel,
  type RowTone,
} from "./inboxUi";

export {
  REPLY_REASON_LABEL_KEYS,
  replyReasonLabel,
} from "./inboxUi";

interface InboxThreadListProps {
  conversations?: Conversation[];
  selectedConversationId: string | null;
  filteredConversations: Conversation[];
  loading: boolean;
  searchQuery: string;
  filterTab: "all" | "needs_review" | "closed" | "archived";
  channelFilter?: string;
  availableChannels?: Array<{ id: string; name: string }>;
  needsReviewCount: number;
  closedCount: number;
  loadError: string | null;
  currentPage: number;
  pageSize: number;
  totalConversations: number;
  totalPages: number;
  mobilePanelOpen: boolean;
  onSearchChange: (q: string) => void;
  onFilterChange: (tab: "all" | "needs_review" | "closed" | "archived") => void;
  onChannelFilterChange?: (channelId: string) => void;
  onPageChange: (page: number) => void;
  onRetry: () => void;
  onSelectConversation: (conv: Conversation) => void;
  pickedIds?: string[];
  onTogglePick?: (id: string, checked: boolean) => void;
  onBulkResolve?: () => void;
  onBulkArchive?: () => void;
  onClearPicks?: () => void;
  bulkBusy?: boolean;
  outboundPreviewIds?: Record<string, boolean>;
  leadOpen?: boolean;
  onLeadChipClick?: (conv: Conversation) => void;
  /** URL customer filter chip (from the customer profile "Open conversation" link). */
  customerFilter?: { label: string; onClear: () => void } | null;
  /** Global conversation total from the server (covers all pages, not the loaded page). */
  allCount?: number;
  /** Server needs-reply count is a lower bound (scan cap hit) → show "N+". */
  needsReviewCountLowerBound?: boolean;
  /** Flag-gated operational panels (ActionQueue / HistoryImport) docked under the rows. */
  auxPanels?: React.ReactNode;
}

const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

export function CustomerAvatar({
  name,
  profilePic,
  size = 36,
}: {
  name?: string;
  profilePic?: string | null;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);
  if (profilePic && !failed) {
    return (
      <img
        src={profilePic}
        alt=""
        referrerPolicy="no-referrer"
        loading="lazy"
        onError={() => setFailed(true)}
        style={{ width: size, height: size }}
        className="rounded-full object-cover flex-none bg-em-bg-muted"
      />
    );
  }
  return (
    <div
      style={{ width: size, height: size, fontSize: Math.max(12, Math.round(size * 0.4)) }}
      className="rounded-full bg-em-violet-100 text-em-violet-700 flex items-center justify-center flex-none font-bold"
      aria-hidden="true"
    >
      {name?.charAt(0) || "C"}
    </div>
  );
}

const SKELETON_ROWS = 8;

export function InboxThreadList({
  conversations = [],
  filteredConversations,
  selectedConversationId,
  loading,
  searchQuery,
  filterTab,
  channelFilter = "",
  availableChannels = [],
  needsReviewCount,
  loadError,
  currentPage,
  pageSize,
  totalConversations,
  totalPages,
  mobilePanelOpen,
  onSearchChange,
  onFilterChange,
  onChannelFilterChange,
  onPageChange,
  onRetry,
  onSelectConversation,
  pickedIds = [],
  onTogglePick,
  onBulkResolve,
  onBulkArchive,
  onClearPicks,
  bulkBusy = false,
  outboundPreviewIds = {},
  onLeadChipClick,
  customerFilter = null,
  allCount: allCountProp,
  needsReviewCountLowerBound = false,
  auxPanels,
}: InboxThreadListProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || "en";
  const rangeStart = totalConversations === 0 ? 0 : (currentPage - 1) * pageSize + 1;
  const rangeEnd = Math.min(currentPage * pageSize, totalConversations);
  const allCount = allCountProp ?? conversations.filter((c) => c.status !== "archived").length;
  const picking = pickedIds.length > 0;
  // Counts format with Bangla digits in bn; over 99 or a capped server count is
  // shown as "N+" (never presented as exhaustive).
  const formatTabCount = (value: number, lowerBound = false) => {
    const capped = Math.min(Math.max(0, value), 99);
    return `${formatInboxNumber(capped, lang)}${value > 99 || lowerBound ? "+" : ""}`;
  };
  const emptyMessageKey = searchQuery && filterTab === "needs_review"
    ? "inbox.empty.searchAndFilter"
    : searchQuery
      ? "inbox.empty.search"
      : filterTab !== "all"
        ? "inbox.empty.filter"
        : totalConversations > 0
          ? "inbox.empty.page"
          : "inbox.noConversations";

  const tabs = (
    [
      { key: "all", label: t("inbox.tabAll"), count: allCount },
      { key: "needs_review", label: t("inbox.tabNeedsReview"), count: needsReviewCount },
      { key: "closed", label: t("inbox.tabClosed") },
      { key: "archived", label: t("inbox.tabArchived") },
    ] as const
  );

  const tabRowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const active = tabRowRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!active) return;
    const row = tabRowRef.current;
    if (row && active.offsetLeft + active.offsetWidth > row.clientWidth + row.scrollLeft - 26) {
      row.scrollLeft = active.offsetLeft + active.offsetWidth - row.clientWidth + 40;
    }
  }, [filterTab]);

  return (
    <section
      aria-label={t("inbox.title")}
      className={cn(
        "flex min-h-0 min-w-0 flex-col border-r border-em-border bg-em-bg-app w-full min-[900px]:w-[304px] min-[900px]:flex-none",
        mobilePanelOpen ? "hidden" : "flex",
        "min-[900px]:flex",
      )}
    >
      <div className="flex-none grid gap-2 border-b border-em-border px-3 pb-2 pt-2.5">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-em-text-secondary"
            aria-hidden="true"
          />
          <input
            type="search"
            placeholder={t("inbox.searchPlaceholder")}
            aria-label={t("inbox.searchPlaceholder")}
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            className={cn(
              "h-11 min-[900px]:h-[38px] w-full rounded-[10px] border border-em-border-input bg-em-bg-surface pl-9 pr-3 text-sm text-em-text-primary placeholder:text-em-text-secondary focus:border-em-violet-600 focus:outline-none",
              FOCUS,
            )}
          />
        </div>

        <div
          ref={tabRowRef}
          role="group"
          aria-label={t("inbox.title")}
          className="flex gap-1.5 overflow-x-auto pr-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(90deg,#000_calc(100%-26px),transparent)]"
        >
          {tabs.map((tab) => {
            const selected = filterTab === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                data-testid={`inbox-tab-${tab.key}`}
                onClick={() => onFilterChange(tab.key)}
                aria-pressed={selected}
                className={cn(
                  "flex h-11 min-[900px]:h-[30px] flex-none items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs font-semibold transition-colors",
                  selected
                    ? "border-em-violet-600 bg-em-violet-600 text-white"
                    : "border-em-border bg-em-bg-surface text-em-text-secondary hover:bg-em-violet-50",
                  FOCUS,
                )}
              >
                {tab.label}
                {"count" in tab && tab.count !== undefined && (
                  <b
                    className={cn(
                      "em-tabular rounded-full px-1.5 text-xs font-semibold leading-[18px]",
                      selected
                        ? "bg-white/25 text-white"
                        : tab.key === "needs_review"
                          ? "bg-em-sunlight-500 text-em-midnight-900"
                          : "bg-em-bg-muted text-em-text-secondary",
                    )}
                  >
                    {formatTabCount(tab.count, tab.key === "needs_review" && needsReviewCountLowerBound)}
                  </b>
                )}
              </button>
            );
          })}
        </div>

        {availableChannels.length > 1 && onChannelFilterChange && (
          <select
            data-testid="inbox-page-filter"
            aria-label={t("inbox.pageFilterLabel")}
            value={channelFilter}
            onChange={(e) => onChannelFilterChange(e.target.value)}
            className={cn(
              "h-11 min-[900px]:h-7 w-full min-w-0 rounded-lg border border-em-border bg-em-bg-surface px-2 text-xs text-em-text-secondary",
              FOCUS,
            )}
          >
            <option value="">{t("inbox.allPages")}</option>
            {availableChannels.map((ch) => (
              <option key={ch.id} value={ch.id}>{ch.name}</option>
            ))}
          </select>
        )}
      </div>

      {customerFilter && (
        <div
          data-testid="inbox-customer-filter"
          className="flex flex-none items-center gap-2 border-b border-em-border bg-em-bg-muted px-3 py-1.5 text-xs text-em-text-secondary"
        >
          <span className="min-w-0 flex-1 truncate">{customerFilter.label}</span>
          <button
            type="button"
            onClick={customerFilter.onClear}
            className={cn(
              "min-h-8 flex-none rounded-full px-2 font-semibold text-em-text-primary hover:bg-em-bg-surface",
              FOCUS,
            )}
          >
            {t("inbox.clearFilter")}
          </button>
        </div>
      )}

      {picking && (
        <div
          data-testid="inbox-bulk-bar"
          className="flex flex-none items-center gap-1.5 bg-em-violet-100 px-3 py-1.5 text-xs font-semibold text-em-violet-900"
        >
          <span className="em-tabular mr-auto">
            {t("inbox.bulk.selected", { count: formatInboxNumber(pickedIds.length, lang) })}
          </span>
          <button
            type="button"
            data-testid="inbox-bulk-resolve"
            disabled={bulkBusy || !onBulkResolve}
            onClick={onBulkResolve}
            className={cn(
              "flex h-11 min-[900px]:h-8 items-center rounded-lg border border-em-border-strong bg-em-bg-surface px-2.5 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 disabled:opacity-50",
              FOCUS,
            )}
          >
            {t("inbox.bulk.resolve")}
          </button>
          <button
            type="button"
            data-testid="inbox-bulk-archive"
            disabled={bulkBusy || !onBulkArchive}
            onClick={onBulkArchive}
            className={cn(
              "flex h-11 min-[900px]:h-8 items-center rounded-lg border border-em-border-strong bg-em-bg-surface px-2.5 text-xs font-semibold text-em-text-primary hover:border-em-violet-600 disabled:opacity-50",
              FOCUS,
            )}
          >
            {t("inbox.bulk.archive")}
          </button>
          <button
            type="button"
            data-testid="inbox-bulk-clear"
            disabled={bulkBusy}
            aria-label={t("inbox.bulk.clear")}
            onClick={onClearPicks}
            className={cn(
              "flex h-11 w-11 min-[900px]:h-8 min-[900px]:w-8 items-center justify-center rounded-lg text-em-text-secondary hover:bg-em-bg-surface",
              FOCUS,
            )}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="mx-3 mt-3 rounded-xl border border-em-danger-700/20 bg-em-danger-100 p-3 text-sm text-em-danger-700"
        >
          <p>{loadError}</p>
          <button
            type="button"
            onClick={onRetry}
            className={cn(
              "mt-2 min-h-11 rounded-lg border border-em-border-strong bg-em-bg-surface px-3 font-semibold text-em-text-primary hover:bg-em-bg-muted",
              FOCUS,
            )}
          >
            {t("inbox.tryAgain")}
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex-1 overflow-hidden px-1.5 pb-3 pt-1.5" aria-busy="true">
          <span className="sr-only">{t("inbox.context.loading")}</span>
          {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
            <div key={i} className="mb-0.5 flex h-[76px] items-start gap-2.5 rounded-[11px] px-2.5 py-[7px]" aria-hidden="true">
              <div className="h-9 w-9 flex-none animate-pulse rounded-full bg-em-bg-muted" />
              <div className="min-w-0 flex-1 space-y-2 pt-1">
                <div className="h-3.5 w-1/2 animate-pulse rounded bg-em-bg-muted" />
                <div className="h-3 w-4/5 animate-pulse rounded bg-em-bg-muted" />
                <div className="h-3 w-1/3 animate-pulse rounded bg-em-bg-muted" />
              </div>
            </div>
          ))}
        </div>
      ) : filteredConversations.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-em-text-secondary">
          <MessageCircle className="h-10 w-10 text-em-border-strong" aria-hidden="true" />
          <p role="status" aria-live="polite" className="text-sm">
            {t(emptyMessageKey)}
          </p>
          {(searchQuery || filterTab !== "all") && (
            <p className="text-xs text-em-text-secondary">{t("inbox.empty.currentPageOnly")}</p>
          )}
        </div>
      ) : (
        <div
          data-testid="inbox-rows"
          className={cn("min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-1.5 pb-20 pt-1.5 min-[900px]:pb-3", picking && "picking")}
        >
          {filteredConversations.map((conversation) => {
            const selected = selectedConversationId === conversation.id;
            const unreadCount = conversation.unreadCount || 0;
            const unread = unreadCount > 0;
            const picked = pickedIds.includes(conversation.id);
            const rowName = conversationRowName(conversation, t);
            const preview = conversationPreview(conversation, t, outboundPreviewIds[conversation.id] === true);
            const badge = rowBadgeModel(conversation, filterTab, t);
            const pageLabel = conversationPageLabel(conversation);
            const ownerLabel = conversation.assignee?.name
              || (conversation.assignee_id || conversation.hitl ? t("inbox.owner.you") : null);
            const closed = conversation.status === "closed";
            // Row time comes from the latest message, never updated_at.
            const rowTimeAt = latestMessageAtForRow(conversation);

            return (
              <div
                key={conversation.id}
                data-testid="inbox-row"
                data-conversation-id={conversation.id}
                className={cn(
                  "group relative mb-0.5 flex h-[76px] items-stretch rounded-[11px] border transition-colors",
                  selected
                    ? "border-em-violet-600 bg-em-bg-surface"
                    : "border-transparent hover:bg-em-bg-surface",
                  picked && "bg-em-violet-100",
                )}
              >
                <div
                  role="button"
                  tabIndex={0}
                  aria-current={selected ? "true" : undefined}
                  aria-pressed={selected}
                  onClick={() => onSelectConversation(conversation)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectConversation(conversation);
                    }
                  }}
                  className={cn(
                    "flex h-full w-full cursor-pointer items-start gap-2.5 rounded-[11px] py-[7px] pl-[9px] pr-2.5 text-left",
                    FOCUS,
                  )}
                >
                  <div className="relative flex-none">
                    <CustomerAvatar
                      key={conversation.customer?.profile_pic || conversation.id}
                      name={rowName.primary}
                      profilePic={conversation.customer?.profile_pic}
                    />
                    {unread && (
                      <span
                        data-testid="unread-badge"
                        aria-label={t("inbox.unread", { count: unreadCount })}
                        className="absolute -right-px -top-px h-[11px] w-[11px] rounded-full bg-em-violet-600 ring-2 ring-em-bg-app"
                      >
                        <span className="sr-only">{unreadCount}</span>
                      </span>
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2 leading-[21px]">
                      <h3
                        className={cn(
                          "min-w-0 flex-1 truncate text-sm",
                          unread ? "font-bold" : "font-medium",
                          closed ? "text-em-text-secondary" : "text-em-text-primary",
                        )}
                      >
                        {rowName.primary}
                      </h3>
                      {rowName.suffix && (
                        <span className="flex-none text-sm font-medium text-em-text-primary">
                          · {rowName.suffix}
                        </span>
                      )}
                      {rowTimeAt && (
                        <time
                          className="em-tabular flex-none text-xs text-em-text-secondary"
                          dateTime={rowTimeAt}
                        >
                          {formatInboxRelative(rowTimeAt, lang)}
                        </time>
                      )}
                    </div>

                    <p
                      className={cn(
                        "truncate text-[13px] leading-[19px]",
                        unread ? "text-em-text-primary" : "text-em-text-secondary",
                      )}
                    >
                      {preview || "\u00A0"}
                    </p>

                    <div className="mt-px flex h-5 items-center gap-1.5 overflow-hidden text-xs text-em-text-secondary">
                      {badge && (
                        <span
                          className={cn(
                            "inline-flex h-5 flex-none items-center rounded-full px-2 text-xs font-semibold",
                            ROW_TONE_CLASS[badge.tone as RowTone],
                          )}
                        >
                          {badge.label}
                        </span>
                      )}
                      {!ownerLabel && <span className="truncate">{pageLabel}</span>}
                      {conversation.open_opportunity && (
                        <button
                          type="button"
                          data-testid="lead-chip"
                          title={t(`customer360.strength.${conversation.open_opportunity.strength}`)}
                          onClick={(event) => {
                            event.stopPropagation();
                            (onLeadChipClick ?? onSelectConversation)(conversation);
                          }}
                          className={cn(
                            "inline-flex flex-none items-center gap-1 rounded-full px-1.5 text-xs font-semibold",
                            FOCUS,
                            strengthStyles[conversation.open_opportunity.strength],
                          )}
                        >
                          <Sparkles className="h-3 w-3" aria-hidden="true" />
                          {t(`customer360.strength.${conversation.open_opportunity.strength}`)}
                        </button>
                      )}
                      {conversation.matchSnippet && (
                        <span data-testid="inbox-search-snippet" className="truncate text-em-violet-700">
                          {conversation.matchSnippet}
                        </span>
                      )}
                      {ownerLabel && (
                        <span
                          data-testid="inbox-owner-chip"
                          title={t("inbox.owner.assigned", { name: ownerLabel })}
                          className="ml-auto inline-flex max-w-[9rem] flex-none items-center gap-1 rounded-full bg-em-violet-50 px-1.5 text-xs font-medium text-em-violet-700"
                        >
                          <UserCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{ownerLabel}</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {onTogglePick && (
                  <label
                    className={cn(
                      "absolute left-[9px] top-[7px] grid h-9 w-9 cursor-pointer place-items-center rounded-full bg-em-bg-surface opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100",
                      (picking || picked) && "opacity-100",
                      "max-[899px]:hidden",
                    )}
                  >
                    <input
                      type="checkbox"
                      data-testid={`inbox-pick-${conversation.id}`}
                      aria-label={t("inbox.row.select", { name: rowName.primary })}
                      checked={picked}
                      onChange={(e) => onTogglePick(conversation.id, e.target.checked)}
                      className="h-[17px] w-[17px] accent-em-violet-600"
                    />
                  </label>
                )}
              </div>
            );
          })}
        </div>
      )}

      {auxPanels && (
        <div
          data-testid="inbox-aux-panels"
          className="empty:hidden flex-none max-h-[60%] overflow-y-auto border-t border-em-border bg-em-bg-surface"
        >
          {auxPanels}
        </div>
      )}

      {totalConversations > pageSize && (
        <nav
          aria-label={t("inbox.pagination.label")}
          className="mt-auto flex-none border-t border-em-border bg-em-bg-app p-3"
        >
          <p className="em-tabular mb-2 text-center text-xs text-em-text-secondary" aria-live="polite">
            {t("inbox.pagination.range", {
              start: formatInboxNumber(rangeStart, lang),
              end: formatInboxNumber(rangeEnd, lang),
              total: formatInboxNumber(totalConversations, lang),
            })}
          </p>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              aria-label={t("inbox.pagination.previousPage")}
              disabled={currentPage <= 1 || loading}
              onClick={() => onPageChange(currentPage - 1)}
              className={cn(
                "inline-flex h-11 min-[900px]:h-8 items-center gap-1 rounded-lg border border-em-border bg-em-bg-surface px-2 text-xs text-em-text-primary hover:bg-em-bg-muted disabled:opacity-50",
                FOCUS,
              )}
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              {t("inbox.pagination.previousPage")}
            </button>
            <span className="em-tabular text-xs font-medium text-em-text-primary" aria-current="page">
              {t("inbox.pagination.page", {
                current: formatInboxNumber(currentPage, lang),
                total: formatInboxNumber(totalPages, lang),
              })}
            </span>
            <button
              type="button"
              aria-label={t("inbox.pagination.nextPage")}
              disabled={currentPage >= totalPages || loading}
              onClick={() => onPageChange(currentPage + 1)}
              className={cn(
                "inline-flex h-11 min-[900px]:h-8 items-center gap-1 rounded-lg border border-em-border bg-em-bg-surface px-2 text-xs text-em-text-primary hover:bg-em-bg-muted disabled:opacity-50",
                FOCUS,
              )}
            >
              {t("inbox.pagination.nextPage")}
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </nav>
      )}
    </section>
  );
}

export default InboxThreadList;
