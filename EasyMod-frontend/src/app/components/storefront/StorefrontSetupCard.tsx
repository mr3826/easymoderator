/**
 * Task 7 (mission §C): the Business settings hub's static "Shopping page" tile
 * becomes a stateful Storefront setup card.
 *
 * Authority rules (S08/S11):
 *  - the boolean useStorefrontEntitlement() hook (30s module cache, fail-closed)
 *    plus the CURRENT shop's role gate the manage read — ineligible, member and
 *    role-unknown shops render a passive tile and issue NO management request;
 *  - the record read is one react-query entry keyed ["storefront-manage", shopId]
 *    (deduped across concurrent mounts; refetched on remount so returning from
 *    the manager shows fresh facts; StorefrontManager mutations invalidate it);
 *  - a failed or malformed read renders an honest "unavailable + retry" state —
 *    it NEVER renders Create/Set up, and retry re-issues the read (failures are
 *    not cached as facts);
 *  - "View store" is built ONLY from a persisted slug matching the safe slug
 *    grammar — a bad saved slug gets repair guidance, never a constructed link;
 *  - the card only navigates. Create/edit/publish stay deliberate actions in
 *    StorefrontManager; no catalog/stats/analytics/handoff fetch happens here.
 */
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ShoppingBag, ChevronRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { getStorefrontManage, type StorefrontManageRecord } from "@/api/domains/storefront";
import { authService } from "@/app/lib/auth";
import { queryClient } from "@/app/lib/queryClient";
import { useStorefrontEntitlement } from "../shell/useStorefrontEntitlement";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-em-focus-light focus-visible:transition-none";

/** The server-side slug grammar (routes.ts /store/:slug, StorefrontManager
 *  profile input): lowercase alphanumerics with inner hyphens only. */
const SAFE_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

const MANAGER_PATH = "/manage-shop/storefront";

/** Same truth sources the manager row uses: any persisted publication signal
 *  counts; absence of all signals is NOT treated as published. */
function isPublishedRecord(record: StorefrontManageRecord): boolean {
  return Boolean(record.is_published ?? record.published ?? record.published_at ?? record.status === "published");
}

export default function StorefrontSetupCard() {
  const { t } = useTranslation();
  const entitled = useStorefrontEntitlement();
  const shop = authService.getCurrentShop();
  const shopId = shop?.id;
  const isOwner = shop?.role?.toLowerCase() === "owner";
  const active = Boolean(entitled && isOwner && shopId);

  const manageQuery = useQuery({
    queryKey: ["storefront-manage", shopId],
    queryFn: getStorefrontManage,
    enabled: active,
    // Fresh-on-return without a second writer: staleTime 0 refetches on remount,
    // retry 0 keeps failures prompt (the tile's own Retry button is the action),
    // and no focus-refetch so the hub never multiplies reads.
    staleTime: 0,
    retry: 0,
    refetchOnWindowFocus: false,
  // The singleton is passed positionally so the hub renders correctly even
  // outside a provider subtree — and it is the SAME client the manager
  // invalidates after its mutations (the app entry provides this client too).
  }, queryClient);

  const title = t("manageShop.hub.storefrontSetup.name");
  const desc = t("manageShop.hub.storefrontSetup.desc");

  // Passive tile: ineligible, member, or role-unknown. No management read is
  // issued; the link still reaches the manager where the server enforces.
  if (!active) {
    return (
      <Link
        to={MANAGER_PATH}
        data-testid="storefront-setup-card"
        data-state="passive"
        className={`flex min-h-11 items-center gap-4 bg-em-bg-surface border border-em-border rounded-xl p-4 hover:border-em-violet-300 hover:bg-em-violet-50/40 transition-colors group ${FOCUS_RING}`}
      >
        <div className="w-11 h-11 rounded-lg flex items-center justify-center shrink-0 bg-em-violet-50 text-em-violet-700">
          <ShoppingBag className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold text-em-text-primary">{title}</div>
          <div className="text-xs text-em-text-secondary mt-0.5 truncate">{desc}</div>
        </div>
        <ChevronRight className="w-4 h-4 text-em-text-secondary group-hover:text-em-violet-700 shrink-0" aria-hidden="true" />
      </Link>
    );
  }

  const shell = (state: string, body: ReactNode) => (
    <div
      data-testid="storefront-setup-card"
      data-state={state}
      aria-busy={state === "loading"}
      className="flex min-h-11 items-center gap-4 bg-em-bg-surface border border-em-border rounded-xl p-4"
    >
      <div className="w-11 h-11 rounded-lg flex items-center justify-center shrink-0 bg-em-violet-50 text-em-violet-700">
        <ShoppingBag className="w-5 h-5" aria-hidden="true" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold text-em-text-primary">{title}</div>
        {body}
      </div>
    </div>
  );

  if (manageQuery.isPending) {
    // Stable skeleton: no owner action until the read confirms (S08).
    return shell("loading", (
      <div aria-hidden="true" className="mt-1 space-y-1.5">
        <div className="h-3 w-40 rounded bg-em-bg-muted animate-pulse" />
        <div className="h-3 w-24 rounded bg-em-bg-muted animate-pulse" />
      </div>
    ));
  }

  if (manageQuery.isError) {
    // Failure is NEVER rendered as "no store yet" — no Create affordance here.
    return shell("error", (
      <div className="mt-0.5 flex flex-wrap items-center gap-2">
        <span className="text-xs text-em-text-secondary">{t("manageShop.hub.storefrontSetup.status.error")}</span>
        <button
          type="button"
          onClick={() => void manageQuery.refetch()}
          className={`min-h-11 rounded-lg border border-em-border bg-white px-3 text-xs font-semibold text-em-text-primary hover:bg-em-bg-muted ${FOCUS_RING}`}
        >
          {t("manageShop.hub.storefrontSetup.status.retry")}
        </button>
      </div>
    ));
  }

  const record = manageQuery.data ?? null;

  if (!record) {
    return shell("none", (
      <Link
        to={MANAGER_PATH}
        className={`mt-0.5 inline-flex min-h-11 items-center text-sm font-semibold text-em-violet-700 hover:text-em-violet-900 ${FOCUS_RING}`}
      >
        {t("manageShop.hub.storefrontSetup.action.setUp")}
      </Link>
    ));
  }

  const recordTitle = record.title || record.slug;
  if (!isPublishedRecord(record)) {
    return shell("unpublished", (
      <div className="mt-0.5">
        <p className="text-xs text-em-text-secondary truncate">{recordTitle}</p>
        <Link
          to={MANAGER_PATH}
          className={`inline-flex min-h-11 items-center text-sm font-semibold text-em-violet-700 hover:text-em-violet-900 ${FOCUS_RING}`}
        >
          {t("manageShop.hub.storefrontSetup.action.continue")}
        </Link>
      </div>
    ));
  }

  const safeSlug = typeof record.slug === "string" && SAFE_SLUG.test(record.slug) ? record.slug : null;
  return shell("published", (
    <div className="mt-0.5">
      <p className="text-xs text-em-text-secondary truncate">{recordTitle}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Link
          to={MANAGER_PATH}
          className={`inline-flex min-h-11 items-center text-sm font-semibold text-em-violet-700 hover:text-em-violet-900 ${FOCUS_RING}`}
        >
          {t("manageShop.hub.storefrontSetup.action.manage")}
        </Link>
        {safeSlug ? (
          <a
            href={`/store/${encodeURIComponent(safeSlug)}`}
            className={`inline-flex min-h-11 items-center text-sm font-semibold text-em-text-primary hover:text-em-violet-700 ${FOCUS_RING}`}
          >
            {t("manageShop.hub.storefrontSetup.action.view")}
          </a>
        ) : (
          <span className="text-xs text-amber-800">{t("manageShop.hub.storefrontSetup.status.badSlug")}</span>
        )}
      </div>
    </div>
  ));
}
