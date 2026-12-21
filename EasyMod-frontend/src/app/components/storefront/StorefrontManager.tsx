import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "@/api";
import { queryClient } from "@/app/lib/queryClient";
import { authService } from "@/app/lib/auth";
import type { Product } from "@/api/types/product";
import { uploadProductImage } from "@/api/domains/product";
import { downscaleImage } from "@/app/lib/downscaleImage";
import {
  createStorefront,
  getStorefrontManage,
  getStorefrontMessagingHandoff,
  getStorefrontStats,
  publishStorefront,
  unpublishStorefront,
  updateStorefront,
  updateStorefrontProducts,
  updateStorefrontSettings,
  type StorefrontManageRecord,
  type StorefrontMessagingHandoff,
  type StorefrontMerchantStats,
  type StorefrontSelectedProduct,
} from "@/api/domains/storefront";
import { PageHeader } from "../dashboard/PageHeader";
import {
  copyTextToClipboard,
  formatStorefrontMoney,
  getSelectableCatalogVariants,
  getStorefrontErrorCode,
  getStorefrontErrorMessage,
  getStorefrontErrorStatus,
} from "./storefrontUtils";
import { useDialogFocus } from "../inbox/useDialogFocus";

type SaveState = "details" | "settings" | "products" | "publish" | "unpublish" | null;

function selectedProductMap(record: StorefrontManageRecord | null): Record<string, string[]> {
  return Object.fromEntries(
    (record?.selected_products ?? []).map((item) => [item.product_id, [...item.variant_ids]]),
  );
}

function selectedOrderFromRecord(record: StorefrontManageRecord | null): string[] {
  return (record?.selected_products ?? []).map((item) => item.product_id);
}

function publishedState(record: StorefrontManageRecord | null): boolean {
  return Boolean(record?.is_published ?? record?.published ?? record?.published_at ?? record?.status === "published");
}

function optionalValue(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isManagementGateError(error: unknown): boolean {
  return getStorefrontErrorStatus(error) === 403
    || getStorefrontErrorStatus(error) === 404
    || /STOREFRONT|ADD.?ON|GATE|DISABLED/i.test(getStorefrontErrorCode(error) ?? "");
}

function getManagementErrorMessage(error: unknown, fallback: string, lang?: string): string {
  if (getStorefrontErrorStatus(error) === 429) return getStorefrontErrorMessage(error, fallback, lang);
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

const STAT_WINDOWS = [7, 30, 90] as const;

export default function StorefrontManager() {
  const { t, i18n } = useTranslation();
  const language = i18n?.resolvedLanguage || i18n?.language || "en";
  const [record, setRecord] = useState<StorefrontManageRecord | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [selectedOrder, setSelectedOrder] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [feeMode, setFeeMode] = useState<"auto" | "flat">("auto");
  const [deliveryFee, setDeliveryFee] = useState("");
  const [deliveryNote, setDeliveryNote] = useState("");
  const [campaign, setCampaign] = useState("");
  const [copied, setCopied] = useState(false);
  const [messenger, setMessenger] = useState<StorefrontMessagingHandoff | null>(null);
  const [stats, setStats] = useState<StorefrontMerchantStats | null>(null);
  const [statsWindow, setStatsWindow] = useState<number>(7);
  const [loading, setLoading] = useState(true);
  const [productsLoading, setProductsLoading] = useState(false);
  const [managementError, setManagementError] = useState<unknown>(null);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState<SaveState>(null);
  const [productQuery, setProductQuery] = useState("");
  const [logoUploading, setLogoUploading] = useState(false);
  const [slugConfirmOpen, setSlugConfirmOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);
  // P1-1: the snapshot must be STATE, not a ref — the sectionDirty memo has to
  // recompute after a successful save, otherwise the DraftStatus pills keep
  // showing "Unsaved changes" until an unrelated keystroke re-renders them.
  const [savedSnapshot, setSavedSnapshot] = useState<DraftSnapshot>(emptySnapshot);
  const slugDialogRef = useRef<HTMLDivElement>(null);
  const previewDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(slugDialogRef, slugConfirmOpen);
  useDialogFocus(previewDialogRef, previewOpen);
  // Review F10: ignore out-of-order stats responses when the window is switched.
  const statsSeqRef = useRef(0);

  // Task 7 (S09): the settings hub renders a Storefront setup card backed by
  // ["storefront-manage", shopId]. Every deliberate manager mutation that
  // changes those facts (create/update/settings/products/publish/unpublish)
  // invalidates the key so the card is fresh on return — never before the
  // server call succeeds, and never on navigation.
  const invalidateHubStorefrontCard = () => {
    const shopId = authService.getCurrentShop()?.id;
    if (shopId) queryClient.invalidateQueries({ queryKey: ["storefront-manage", shopId] });
  };

  const activeProducts = useMemo(
    () => products.filter((product) => product.is_active ?? product.status === "active"),
    [products],
  );
  const hasStore = record !== null;
  const isPublished = publishedState(record);
  const managementDenied = managementError !== null && isManagementGateError(managementError);

  // M12 D6 (SF-08): copy/share/open ALWAYS use the PERSISTED slug, never the
  // editable form state — a half-typed slug must never leak into a shared link.
  const persistedSlug = record?.slug ?? "";
  const shopUrl = persistedSlug ? `${window.location.origin}/store/${encodeURIComponent(persistedSlug)}` : "";
  const shareUrl = shopUrl && campaign.trim() ? `${shopUrl}?c=${encodeURIComponent(campaign.trim())}` : shopUrl;
  const slugChanged = hasStore && slug.trim() !== "" && slug.trim() !== persistedSlug;

  const showOperationError = (operationError: unknown, fallback: string) => {
    if (isManagementGateError(operationError)) {
      setManagementError(operationError);
      setError(null);
    } else {
      setError(getManagementErrorMessage(operationError, fallback, language));
    }
  };

  const applyRecord = (next: StorefrontManageRecord | null) => {
    setRecord(next);
    setTitle(next?.title ?? "");
    setSlug(next?.slug ?? "");
    setDescription(next?.description ?? "");
    setLogoUrl(next?.logo_url ?? "");
    const fee = next?.settings?.delivery_fee;
    setFeeMode(typeof fee === "number" && Number.isFinite(fee) ? "flat" : "auto");
    setDeliveryFee(typeof fee === "number" ? String(fee) : "");
    setDeliveryNote(next?.settings?.delivery_note ?? "");
    setSelected(selectedProductMap(next));
    setSelectedOrder(selectedOrderFromRecord(next));
    setSavedSnapshot({
      details: detailsKey(next),
      settings: settingsKey(next?.settings ?? null),
      products: productsKey(selectedProductMap(next), selectedOrderFromRecord(next)),
    });
  };

  const loadProducts = async () => {
    setProductsLoading(true);
    setProductsError(null);
    try {
      setProducts(await apiClient.getProducts());
    } catch (loadError) {
      setProductsError(getStorefrontErrorMessage(loadError, t("storefrontPage.products.loadFailed"), language));
    } finally {
      setProductsLoading(false);
    }
  };

  const loadStats = async (days: number) => {
    const seq = ++statsSeqRef.current;
    try {
      const next = await getStorefrontStats(days);
      // Review F10: only the latest requested window may update the panel.
      if (seq === statsSeqRef.current) setStats(next);
    } catch {
      /* stats are an assist read; a failure never blocks management */
    }
  };

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const current = await getStorefrontManage();
        if (!active) return;
        applyRecord(current);
        if (current?.slug) {
          getStorefrontMessagingHandoff(current.slug).then((value) => { if (active) setMessenger(value); }).catch(() => {});
        }
        if (current) void loadStats(7);
      } catch (loadError) {
        if (active) setManagementError(loadError);
        return;
      } finally {
        if (active) setLoading(false);
      }

      if (!active) return;
      setProductsLoading(true);
      setProductsError(null);
      try {
        const catalog = await apiClient.getProducts();
        if (active) setProducts(catalog);
      } catch (loadError) {
        if (active) setProductsError(getStorefrontErrorMessage(loadError, t("storefrontPage.products.loadFailed"), language));
      } finally {
        if (active) setProductsLoading(false);
      }
    })();
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshRecord = async (fallback: StorefrontManageRecord) => {
    try {
      const refreshed = await getStorefrontManage();
      applyRecord(refreshed ?? fallback);
      if (refreshed?.slug) {
        getStorefrontMessagingHandoff(refreshed.slug).then(setMessenger).catch(() => {});
      }
    } catch (refreshError) {
      if (isManagementGateError(refreshError)) setManagementError(refreshError);
      applyRecord(fallback);
    }
  };

  const persistDetails = async () => {
    const suppliedSlug = optionalValue(slug);
    const suppliedDescription = optionalValue(description);
    const suppliedLogoUrl = optionalValue(logoUrl);
    const storeFields = { title: title.trim(), ...(suppliedSlug ? { slug: suppliedSlug } : {}) };
    const payload = record
      ? { ...storeFields, description: description.trim(), logo_url: logoUrl.trim() }
      : {
        ...storeFields,
        ...(suppliedDescription ? { description: suppliedDescription } : {}),
        ...(suppliedLogoUrl ? { logo_url: suppliedLogoUrl } : {}),
      };
    setSaving("details");
    setError(null);
    setNotice(null);
    try {
      if (record) await updateStorefront(payload);
      else await createStorefront(payload);
      const fallback: StorefrontManageRecord = {
        ...record,
        title: payload.title,
        slug: payload.slug ?? record?.slug ?? "",
        description: payload.description ?? record?.description ?? null,
        logo_url: payload.logo_url ?? record?.logo_url ?? null,
        settings: record?.settings ?? { delivery_fee: null, delivery_note: "" },
        selected_products: record?.selected_products ?? [],
      };
      await refreshRecord(fallback);
      invalidateHubStorefrontCard();
      setSavedSnapshot((current) => ({ ...current, details: detailsKey({ title: payload.title, slug: payload.slug ?? record?.slug ?? "", description: payload.description ?? record?.description ?? null, logo_url: payload.logo_url ?? record?.logo_url ?? null }) }));
      setNotice(t("storefrontPage.profile.saved"));
    } catch (saveError) {
      showOperationError(saveError, t("storefrontPage.profile.saveFailed"));
    } finally {
      setSaving(null);
    }
  };

  const handleSaveDetails = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!title.trim()) {
      setError(t("storefrontPage.profile.titleRequired"));
      return;
    }
    // M12 D6 (SF-08): changing the slug while published breaks every shared
    // link — require an explicit confirmation before persisting.
    if (isPublished && slugChanged) {
      setSlugConfirmOpen(true);
      return;
    }
    await persistDetails();
  };

  const handleLogoFile = async (file: File | undefined) => {
    if (!file) return;
    setLogoUploading(true);
    setError(null);
    try {
      const dataUrl = await downscaleImage(file);
      const url = await uploadProductImage(dataUrl);
      setLogoUrl(url);
      setNotice(t("storefrontPage.profile.logoUploaded", { defaultValue: "Logo uploaded. Save the profile to apply it." }));
    } catch (uploadError) {
      setError(getManagementErrorMessage(uploadError, t("storefrontPage.profile.logoUploadFailed", { defaultValue: "The logo could not be uploaded." }), language));
    } finally {
      setLogoUploading(false);
      if (logoInputRef.current) logoInputRef.current.value = "";
    }
  };

  const handleSaveSettings = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!record) {
      setError(t("storefrontPage.profile.createFirst"));
      return;
    }
    const fee = feeMode === "flat" ? Number(deliveryFee) : null;
    if (feeMode === "flat" && (!Number.isFinite(fee) || (fee as number) < 0 || (fee as number) > 50000)) {
      setError(t("storefrontPage.delivery.feeInvalid"));
      return;
    }
    setSaving("settings");
    setError(null);
    setNotice(null);
    try {
      await updateStorefrontSettings({ delivery_fee: fee, delivery_note: deliveryNote.trim() });
      invalidateHubStorefrontCard();
      setRecord((current) => current ? {
        ...current,
        settings: { ...current.settings, delivery_fee: fee, delivery_note: deliveryNote.trim() },
      } : current);
      setSavedSnapshot((current) => ({ ...current, settings: settingsKey({ delivery_fee: fee, delivery_note: deliveryNote.trim() }) }));
      setNotice(t("storefrontPage.delivery.saved"));
    } catch (saveError) {
      showOperationError(saveError, t("storefrontPage.delivery.saveFailed"));
    } finally {
      setSaving(null);
    }
  };

  // M12 D8: the payload is built in the merchant's chosen ORDER (position maps
  // to array order server-side), not catalog order. Review F9: memoized so it is
  // not rebuilt O(selected×catalog) on every render/keystroke; a Map replaces
  // the per-product .find.
  const selectedProducts = useMemo<StorefrontSelectedProduct[]>(() => {
    const byId = new Map(activeProducts.map((product) => [product.id, product]));
    return selectedOrder.flatMap((productId) => {
      const product = byId.get(productId);
      if (!product || !Object.prototype.hasOwnProperty.call(selected, productId)) return [];
      const { variants, hasUnsupportedVariants } = getSelectableCatalogVariants(product);
      if (hasUnsupportedVariants) return [];
      const selectedIds = selected[productId] ?? [];
      return [{
        product_id: productId,
        variant_ids: variants.length > 0 ? variants.map((variant) => variant.id).filter((id) => selectedIds.includes(id)) : [],
      }].filter((entry) => variants.length === 0 || entry.variant_ids.length > 0);
    });
  }, [selectedOrder, selected, activeProducts]);

  const handleSaveProducts = async () => {
    if (!record) {
      setError(t("storefrontPage.profile.createFirst"));
      return;
    }
    setSaving("products");
    setError(null);
    setNotice(null);
    const selected_products = selectedProducts;
    try {
      await updateStorefrontProducts({ selected_products });
      invalidateHubStorefrontCard();
      setRecord((current) => current ? { ...current, selected_products } : current);
      setSavedSnapshot((current) => ({ ...current, products: productsKey(selected, selectedOrder) }));
      setNotice(t("storefrontPage.products.saved"));
    } catch (saveError) {
      showOperationError(saveError, t("storefrontPage.products.saveFailed"));
    } finally {
      setSaving(null);
    }
  };

  const toggleProduct = (product: Product, checked: boolean) => {
    const { variants } = getSelectableCatalogVariants(product);
    setSelected((current) => {
      const next = { ...current };
      if (!checked) delete next[product.id];
      else next[product.id] = variants.map((variant) => variant.id);
      return next;
    });
    setSelectedOrder((current) => {
      if (!checked) return current.filter((id) => id !== product.id);
      return current.includes(product.id) ? current : [...current, product.id];
    });
  };

  const toggleVariant = (productId: string, variantId: string, checked: boolean) => {
    setSelected((current) => {
      const nextIds = new Set(current[productId] ?? []);
      if (checked) nextIds.add(variantId);
      else nextIds.delete(variantId);
      const next = { ...current };
      if (nextIds.size) next[productId] = [...nextIds];
      else delete next[productId];
      return next;
    });
    setSelectedOrder((current) => {
      const hasSelection = (selected[productId] ?? []).length > 0 || checked;
      if (!hasSelection) return current.filter((id) => id !== productId);
      return current.includes(productId) ? current : [...current, productId];
    });
  };

  const moveSelected = (productId: string, direction: -1 | 1) => {
    setSelectedOrder((current) => {
      const index = current.indexOf(productId);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const selectAllVisible = () => {
    for (const product of filteredProducts) {
      const { hasUnsupportedVariants } = getSelectableCatalogVariants(product);
      if (!hasUnsupportedVariants) toggleProduct(product, true);
    }
  };

  const selectNoneVisible = () => {
    for (const product of filteredProducts) toggleProduct(product, false);
  };

  const handlePublishChange = async () => {
    if (!record) return;
    const nextAction = isPublished ? "unpublish" : "publish";
    setSaving(nextAction);
    setError(null);
    setNotice(null);
    try {
      if (isPublished) await unpublishStorefront();
      else await publishStorefront();
      invalidateHubStorefrontCard();
      setRecord((current) => current ? {
        ...current,
        is_published: !isPublished,
        published: !isPublished,
        status: isPublished ? "unpublished" : "published",
      } : current);
      setNotice(isPublished ? t("storefrontPage.publish.unpublished") : t("storefrontPage.publish.published"));
    } catch (publishError) {
      showOperationError(publishError, t("storefrontPage.publish.failed"));
    } finally {
      setSaving(null);
    }
  };

  const copyLink = async () => {
    if (!shareUrl) return;
    const ok = await copyTextToClipboard(shareUrl);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 4000);
  };

  const filteredProducts = useMemo(() => {
    const needle = productQuery.trim().toLowerCase();
    if (!needle) return activeProducts;
    return activeProducts.filter((product) => [product.name, product.name_bn, (product as Product & { name_en?: string }).name_en].filter(Boolean).join(" ").toLowerCase().includes(needle));
  }, [activeProducts, productQuery]);

  const selectedCount = selectedOrder.filter((id) => Object.prototype.hasOwnProperty.call(selected, id)).length;
  const readyProducts = selectedProducts.length;

  // M12 D8: honest readiness strip — each signal is a fact, never a guess.
  const readiness = [
    { key: "exists", label: t("storefrontPage.readiness.exists", { defaultValue: "Page created" }), ok: hasStore },
    { key: "published", label: t("storefrontPage.readiness.published", { defaultValue: "Published" }), ok: isPublished },
    { key: "products", label: t("storefrontPage.readiness.products", { defaultValue: "Products ready" }), ok: readyProducts > 0 },
    { key: "link", label: t("storefrontPage.readiness.link", { defaultValue: "Public link available" }), ok: Boolean(shopUrl) && isPublished },
    { key: "messenger", label: t("storefrontPage.readiness.messenger", { defaultValue: "Messenger available" }), ok: messenger?.available === true },
  ];
  const attentionNeeded = readiness.some((item) => !item.ok);
  const sectionDirty = useMemo(() => ({
    details: detailsKey({ title, slug, description, logo_url: logoUrl } as StorefrontManageRecord) !== savedSnapshot.details,
    settings: settingsKey({ delivery_fee: feeMode === "flat" ? Number(deliveryFee) : null, delivery_note: deliveryNote } as StorefrontManageRecord["settings"]) !== savedSnapshot.settings,
    products: productsKey(selected, selectedOrder) !== savedSnapshot.products,
  }), [title, slug, description, logoUrl, feeMode, deliveryFee, deliveryNote, selected, selectedOrder, savedSnapshot]);

  useEffect(() => {
    if (!slugConfirmOpen && !previewOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (previewOpen) setPreviewOpen(false);
      else setSlugConfirmOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [slugConfirmOpen, previewOpen]);

  return (
      <div className="em-storefront em-storefront--merchant mx-auto w-full max-w-4xl min-w-0 p-4 pb-24 md:p-8" aria-busy={loading || productsLoading || saving !== null}>
      <PageHeader title={t("storefrontPage.title")} titleMode="compact" />

      {loading ? (
        <p role="status" aria-live="polite" className="py-12 text-center text-sm text-em-text-secondary">{t("storefrontPage.loading")}</p>
      ) : managementError ? (
        managementDenied ? (
          <section className="mt-4 rounded-xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-950">
            <h2 className="text-base font-bold">{t("storefrontPage.blocked.title")}</h2>
            <p className="mt-2">{getStorefrontErrorMessage(managementError, t("storefrontPage.blocked.body"), language)}</p>
            <p className="mt-1 text-xs">{t("storefrontPage.blocked.pilotNote")}</p>
          </section>
        ) : (
          <p role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            {getStorefrontErrorMessage(managementError, t("storefrontPage.loadFailed"), language)}
          </p>
        )
      ) : (
        <div className="mt-4 space-y-5">
          {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p>}
          {notice && <p role="status" aria-live="polite" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">{notice}</p>}

          {/* M12 D8: honest readiness strip */}
          {hasStore && (
            <section aria-labelledby="storefront-readiness-heading" aria-busy={saving === "publish" || saving === "unpublish"} className="rounded-2xl border border-em-border bg-em-bg-surface p-4">
              <h2 id="storefront-readiness-heading" className="sr-only">{t("storefrontPage.readiness.title", { defaultValue: "Readiness" })}</h2>
              <p role="status" aria-live="polite" className="sr-only">
                {attentionNeeded
                  ? t("storefrontPage.readiness.attention", { defaultValue: "Some steps need attention before buyers can order." })
                  : t("storefrontPage.readiness.ready", { defaultValue: "The storefront is ready for buyers." })}
              </p>
              {/* P2-4: the sr-only status paragraph above is the single live region — an
                  aria-live on the ul too would announce every readiness flip twice. */}
              <ul className="flex flex-wrap gap-2">
                {readiness.map((item) => (
                  <li key={item.key} data-state={item.ok ? "ready" : "needs-attention"} aria-label={`${item.label}: ${item.ok ? t("storefrontPage.readiness.itemReady", { defaultValue: "Ready" }) : t("storefrontPage.readiness.itemAttention", { defaultValue: "Needs attention" })}`} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${item.ok ? "bg-em-success-100 text-em-success-700" : "bg-em-bg-muted text-em-text-secondary"}`}>
                    <span aria-hidden="true">{item.ok ? "✓" : "○"}</span><span>{item.label}</span><span className="sr-only">{item.ok ? t("storefrontPage.readiness.itemReady", { defaultValue: "Ready" }) : t("storefrontPage.readiness.itemAttention", { defaultValue: "Needs attention" })}</span>
                  </li>
                ))}
              </ul>
              {attentionNeeded && (
                <p className="mt-2 text-xs text-amber-800">{t("storefrontPage.readiness.attention", { defaultValue: "Some steps need attention before buyers can order." })}</p>
              )}
            </section>
          )}

          {/* M12 D8: live-sale action bar */}
          <section className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <h2 className="text-base font-bold text-em-text-primary">{t("storefrontPage.link.title")}</h2>
            {!hasStore ? (
              <p className="mt-2 text-sm text-em-text-secondary">{t("storefrontPage.link.createFirst")}</p>
            ) : (
              <>
                <p className="mt-2 break-all rounded-lg bg-em-bg-muted px-3 py-2 font-mono text-sm text-em-text-primary">{shareUrl || shopUrl}</p>
                <div className="mt-3 grid min-w-0 gap-3 sm:flex sm:flex-wrap sm:items-end">
                  <label className="min-w-0 text-sm text-em-text-secondary sm:flex-[1_1_14rem]">
                    {t("storefrontPage.link.campaignLabel")}
                    <input
                      value={campaign}
                      onChange={(event) => setCampaign(event.target.value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64))}
                      placeholder={t("storefrontPage.link.campaignPlaceholder")}
                      className="mt-1 block min-h-11 w-full min-w-0 rounded-lg border border-em-border bg-white px-3 text-sm"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void copyLink()}
                    className="min-h-11 w-full shrink-0 rounded-lg bg-em-violet-700 px-5 text-sm font-semibold text-white hover:bg-em-violet-900 sm:w-auto"
                  >
                    {copied ? t("storefrontPage.link.copied") : t("storefrontPage.link.copy")}
                  </button>
                  <a href={shopUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-11 w-full shrink-0 items-center justify-center rounded-lg border border-em-border px-4 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted sm:w-auto">
                    {t("storefrontPage.link.open")}
                  </a>
                  <button type="button" onClick={() => setPreviewOpen(true)} className="min-h-11 w-full shrink-0 rounded-lg border border-em-border px-4 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted sm:w-auto">
                    {t("storefrontPage.preview.open", { defaultValue: "Preview" })}
                  </button>
                </div>
                <p className="mt-2 text-xs text-em-text-secondary">
                  {messenger?.available
                    ? t("storefrontPage.link.messengerReady")
                    : t("storefrontPage.link.messengerMissing")}
                </p>
              </>
            )}
          </section>

          {/* Store identity */}
          <section aria-labelledby="storefront-profile-heading" className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2"><h2 id="storefront-profile-heading" className="text-base font-bold text-em-text-primary">{t("storefrontPage.profile.title")}</h2><DraftStatus label={t("storefrontPage.profile.title")} dirty={sectionDirty.details} /></div>
            <form onSubmit={(event) => void handleSaveDetails(event)} className="grid gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label htmlFor="storefront-title" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.name")} *</label>
                <input id="storefront-title" required value={title} onChange={(event) => setTitle(event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
              </div>
              <div>
                <label htmlFor="storefront-slug" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.slug")}</label>
                <input id="storefront-slug" minLength={2} maxLength={80} pattern="[a-z0-9](?:[a-z0-9-]*[a-z0-9])?" title={t("storefrontPage.profile.slugHelp")} value={slug} onChange={(event) => setSlug(event.target.value.toLowerCase())} autoComplete="off" className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
                <p className="mt-1 text-xs text-em-text-secondary">{t("storefrontPage.profile.slugHelp")}</p>
                {isPublished && slugChanged && (
                  <p role="alert" className="mt-1 text-xs text-amber-800">{t("storefrontPage.profile.slugChangeWarning", { defaultValue: "Changing the link name breaks every link you already shared." })}</p>
                )}
              </div>
              <div>
                <label htmlFor="storefront-logo-url" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.logo")}</label>
                <div className="mt-1 flex gap-2">
                  <input id="storefront-logo-url" type="url" maxLength={2048} value={logoUrl} onChange={(event) => setLogoUrl(event.target.value)} className="min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
                  <button type="button" onClick={() => logoInputRef.current?.click()} disabled={logoUploading} className="min-h-11 shrink-0 rounded-lg border border-em-border px-3 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted disabled:opacity-60">
                    {logoUploading ? t("storefrontPage.saving") : t("storefrontPage.profile.logoUpload", { defaultValue: "Upload" })}
                  </button>
                  <input ref={logoInputRef} type="file" accept="image/*" className="hidden" aria-label={t("storefrontPage.profile.logoUpload", { defaultValue: "Upload logo" })} onChange={(event) => void handleLogoFile(event.target.files?.[0])} />
                </div>
                {logoUrl && <img src={logoUrl} alt="" className="mt-2 h-12 w-12 rounded-lg object-cover" />}
              </div>
              <div className="md:col-span-2">
                <label htmlFor="storefront-description" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.description")}</label>
                <textarea id="storefront-description" rows={3} maxLength={3000} value={description} onChange={(event) => setDescription(event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
              </div>
              <div className="md:col-span-2">
                <button type="submit" disabled={saving !== null} className="min-h-11 rounded-lg bg-em-violet-700 px-5 text-sm font-semibold text-white hover:bg-em-violet-900 disabled:opacity-60">
                  {saving === "details" ? t("storefrontPage.saving") : hasStore ? t("storefrontPage.profile.save") : t("storefrontPage.profile.create")}
                </button>
              </div>
            </form>
          </section>

          {/* Delivery */}
          <section aria-labelledby="storefront-delivery-heading" className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2"><h2 id="storefront-delivery-heading" className="text-base font-bold text-em-text-primary">{t("storefrontPage.delivery.title")}</h2><DraftStatus label={t("storefrontPage.delivery.title")} dirty={sectionDirty.settings} /></div>
            <form onSubmit={(event) => void handleSaveSettings(event)} className="mt-3 space-y-4">
              <fieldset>
                <legend className="text-sm font-medium text-em-text-primary">{t("storefrontPage.delivery.mode")}</legend>
                <label className="mt-2 flex items-start gap-3 text-sm text-em-text-secondary">
                  <input type="radio" name="fee-mode" checked={feeMode === "auto"} onChange={() => setFeeMode("auto")} className="mt-1" />
                  <span><span className="font-semibold text-em-text-primary">{t("storefrontPage.delivery.modeAuto")}</span> — {t("storefrontPage.delivery.modeAutoHint")}</span>
                </label>
                <label className="mt-2 flex items-start gap-3 text-sm text-em-text-secondary">
                  <input type="radio" name="fee-mode" checked={feeMode === "flat"} onChange={() => setFeeMode("flat")} className="mt-1" />
                  <span className="flex flex-wrap items-center gap-2"><span className="font-semibold text-em-text-primary">{t("storefrontPage.delivery.modeFlat")}</span>
                    {feeMode === "flat" && (
                      <input
                        type="number"
                        aria-label={t("storefrontPage.delivery.fee")}
                        min="0"
                        max="50000"
                        step="0.01"
                        value={deliveryFee}
                        onChange={(event) => setDeliveryFee(event.target.value)}
                        className="min-h-11 w-32 rounded-lg border border-em-border bg-white px-3 text-sm"
                      />
                    )}
                  </span>
                </label>
              </fieldset>
              <div>
                <label htmlFor="storefront-delivery-note" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.delivery.note")}</label>
                <textarea id="storefront-delivery-note" rows={2} maxLength={250} value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
              </div>
              <button type="submit" disabled={!hasStore || saving !== null} className="min-h-11 rounded-lg border border-em-border bg-white px-5 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted disabled:opacity-60">
                {saving === "settings" ? t("storefrontPage.saving") : t("storefrontPage.delivery.save")}
              </button>
            </form>
          </section>

          {/* Product picker */}
          <section aria-labelledby="storefront-products-heading" className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2"><h2 id="storefront-products-heading" className="text-base font-bold text-em-text-primary">{t("storefrontPage.products.title")}</h2><DraftStatus label={t("storefrontPage.products.title")} dirty={sectionDirty.products} /></div>
              <span className="text-xs text-em-text-secondary" data-testid="storefront-selected-count">
                {t("storefrontPage.products.selectedCount", { defaultValue: "{{count}} product reference(s)", count: selectedCount })}
              </span>
            </div>
            <p className="mt-1 text-sm text-em-text-secondary">{t("storefrontPage.products.hint")}</p>
            {activeProducts.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={productQuery}
                  onChange={(event) => setProductQuery(event.target.value)}
                  placeholder={t("storefrontPage.products.search", { defaultValue: "Search products…" })}
                  aria-label={t("storefrontPage.products.search", { defaultValue: "Search products" })}
                  className="min-h-11 w-full rounded-lg border border-em-border bg-white px-3 text-sm sm:w-56"
                />
                <button type="button" onClick={selectAllVisible} className="min-h-11 rounded-lg border border-em-border px-3 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted">{t("storefrontPage.products.selectAll", { defaultValue: "Select all" })}</button>
                <button type="button" onClick={selectNoneVisible} className="min-h-11 rounded-lg border border-em-border px-3 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted">{t("storefrontPage.products.selectNone", { defaultValue: "Select none" })}</button>
              </div>
            )}
            {productsLoading ? (
              <p role="status" className="mt-3 text-sm text-em-text-secondary">{t("storefrontPage.products.loading")}</p>
            ) : productsError ? (
              <div className="mt-3 space-y-2" role="alert">
                <p className="text-sm text-red-800">{productsError}</p>
                <button type="button" onClick={() => void loadProducts()} className="min-h-11 rounded-lg border border-em-border px-4 text-sm font-semibold">{t("storefrontPage.products.retry")}</button>
              </div>
            ) : activeProducts.length === 0 ? (
              <p className="mt-3 text-sm text-em-text-secondary">{t("storefrontPage.products.none")}</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {filteredProducts.map((product) => {
                  const { variants, hasUnsupportedVariants } = getSelectableCatalogVariants(product);
                  const selectedIds = selected[product.id] ?? [];
                  const allSelected = Object.prototype.hasOwnProperty.call(selected, product.id)
                    && (variants.length === 0 || selectedIds.length === variants.length);
                  const orderIndex = selectedOrder.indexOf(product.id);
                  const image = (product as Product & { image_url?: string }).image_url;
                  return (
                    <li key={product.id} className="rounded-xl border border-em-border p-3">
                      <div className="flex min-w-0 items-start gap-3">
                        {image && <img src={image} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover" />}
                        <label className="flex min-h-11 min-w-0 flex-1 items-start gap-3 font-medium text-em-text-primary">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            disabled={hasUnsupportedVariants}
                            onChange={(event) => toggleProduct(product, event.target.checked)}
                            className="mt-1 h-4 w-4 rounded border-gray-300 text-em-violet-700"
                          />
                          <span className="min-w-0 flex-1 break-words">{product.name}<span className="ml-2 text-sm font-normal text-em-text-secondary">৳{product.price}</span></span>
                        </label>
                        {allSelected && (
                          <span className="flex shrink-0 gap-1">
                            <button type="button" onClick={() => moveSelected(product.id, -1)} disabled={orderIndex <= 0} aria-label={`${t("storefrontPage.products.moveUp", { defaultValue: "Move up" })}: ${product.name}`} className="min-h-11 min-w-11 rounded-lg border border-em-border text-sm disabled:opacity-40">↑</button>
                            <button type="button" onClick={() => moveSelected(product.id, 1)} disabled={orderIndex < 0 || orderIndex >= selectedOrder.length - 1} aria-label={`${t("storefrontPage.products.moveDown", { defaultValue: "Move down" })}: ${product.name}`} className="min-h-11 min-w-11 rounded-lg border border-em-border text-sm disabled:opacity-40">↓</button>
                          </span>
                        )}
                      </div>
                      {variants.length > 0 && (
                        <fieldset className="ml-7 mt-1 flex flex-wrap gap-x-4 gap-y-1">
                          <legend className="sr-only">Variants for {product.name}</legend>
                          {variants.map((variant) => (
                            <label key={variant.id} className="flex min-h-11 items-center gap-2 text-sm text-em-text-secondary">
                              <input
                                type="checkbox"
                                checked={selectedIds.includes(variant.id)}
                                onChange={(event) => toggleVariant(product.id, variant.id, event.target.checked)}
                                className="h-4 w-4 rounded border-gray-300 text-em-violet-700"
                              />
                              {variant.label}
                            </label>
                          ))}
                        </fieldset>
                      )}
                      {hasUnsupportedVariants && <p className="ml-7 mt-1 text-xs text-amber-800">{t("storefrontPage.products.unsupported")}</p>}
                    </li>
                  );
                })}
              </ul>
            )}
            <button type="button" onClick={() => void handleSaveProducts()} disabled={!hasStore || saving !== null || productsLoading || productsError !== null} className="mt-4 min-h-11 rounded-lg bg-em-violet-700 px-5 text-sm font-semibold text-white hover:bg-em-violet-900 disabled:opacity-60">
              {saving === "products" ? t("storefrontPage.saving") : t("storefrontPage.products.save")}
            </button>
          </section>

          {/* Publish */}
          <section aria-labelledby="storefront-publish-heading" className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 id="storefront-publish-heading" className="text-base font-bold text-em-text-primary">{isPublished ? t("storefrontPage.publish.publishedState") : t("storefrontPage.publish.draftState")}</h2>
                <p className="mt-1 text-sm text-em-text-secondary">{shopUrl ? <span className="break-all">{shopUrl}</span> : t("storefrontPage.publish.noUrl")}</p>
              </div>
              <button type="button" onClick={() => void handlePublishChange()} disabled={!hasStore || saving !== null} className={`min-h-11 rounded-lg px-5 text-sm font-semibold text-white disabled:opacity-60 ${isPublished ? "bg-gray-700 hover:bg-gray-800" : "bg-emerald-700 hover:bg-emerald-800"}`}>
                {saving === "publish" ? t("storefrontPage.saving") : saving === "unpublish" ? t("storefrontPage.saving") : isPublished ? t("storefrontPage.publish.unpublish") : t("storefrontPage.publish.publish")}
              </button>
            </div>
            <p className="mt-3 text-xs text-em-text-secondary">{t("storefrontPage.publish.codNote")}</p>
          </section>

          {/* M12 D12: analytics with window selector + campaign table */}
          <section aria-labelledby="storefront-stats-heading" className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="storefront-stats-heading" className="text-base font-bold text-em-text-primary">{t("storefrontPage.stats.title", { defaultValue: "Analytics" })}</h2>
              <label className="text-sm text-em-text-secondary">
                <span className="sr-only">{t("storefrontPage.stats.window", { defaultValue: "Window" })}</span>
                <select
                  value={statsWindow}
                  onChange={(event) => { const days = Number(event.target.value); setStatsWindow(days); void loadStats(days); }}
                  className="min-h-11 rounded-lg border border-em-border bg-white px-3 text-sm"
                >
                  {STAT_WINDOWS.map((days) => (
                    <option key={days} value={days}>{t("storefrontPage.stats.lastDays", { defaultValue: "Last {{days}} days", days })}</option>
                  ))}
                </select>
              </label>
            </div>
            {stats && (
              <>
                <p className="mt-3 rounded-lg bg-em-bg-muted px-3 py-2 text-xs leading-5 text-em-text-secondary" data-testid="storefront-stats-row">
                  {t("storefrontPage.stats.summary", {
                    days: stats.days,
                    visits: stats.visits,
                    carts: stats.add_to_carts,
                    orders: stats.orders,
                    customers: stats.unique_customers,
                    delivered: stats.delivered_orders,
                    revenue: stats.delivered_revenue_bdt,
                  })}
                </p>
                {stats.campaigns && stats.campaigns.length > 0 && (
                  <>
                    <ul className="mt-3 space-y-2 sm:hidden" aria-label={t("storefrontPage.stats.campaigns", { defaultValue: "Per-campaign orders" })}>
                      {stats.campaigns.map((campaignRow) => (
                        <li key={campaignRow.campaign_ref} className="rounded-xl border border-em-border bg-white p-3 text-sm">
                          <p className="break-all font-mono text-xs font-semibold text-em-text-primary">{campaignRow.campaign_ref}</p>
                          <dl className="mt-2 grid grid-cols-3 gap-2 text-xs text-em-text-secondary">
                            <div><dt>{t("storefrontPage.stats.orders", { defaultValue: "Orders" })}</dt><dd className="mt-1 font-semibold text-em-text-primary">{campaignRow.orders}</dd></div>
                            <div><dt>{t("storefrontPage.stats.delivered", { defaultValue: "Delivered" })}</dt><dd className="mt-1 font-semibold text-em-text-primary">{campaignRow.delivered_orders}</dd></div>
                            <div><dt>{t("storefrontPage.stats.revenue", { defaultValue: "Delivered revenue" })}</dt><dd className="mt-1 break-words font-semibold text-em-text-primary">৳{campaignRow.delivered_revenue_bdt}</dd></div>
                          </dl>
                        </li>
                      ))}
                    </ul>
                    <div className="em-storefront__analytics-scroll mt-3 hidden sm:block" tabIndex={0} aria-label={t("storefrontPage.stats.campaigns", { defaultValue: "Per-campaign orders" })}>
                    <table className="em-storefront__analytics-table text-left text-sm">
                      <caption className="sr-only">{t("storefrontPage.stats.campaigns", { defaultValue: "Per-campaign orders" })}</caption>
                      <thead>
                        <tr className="text-xs text-em-text-secondary">
                          <th className="py-1 pr-2 font-semibold">{t("storefrontPage.stats.campaign", { defaultValue: "Campaign" })}</th>
                          <th className="py-1 pr-2 font-semibold">{t("storefrontPage.stats.orders", { defaultValue: "Orders" })}</th>
                          <th className="py-1 pr-2 font-semibold">{t("storefrontPage.stats.delivered", { defaultValue: "Delivered" })}</th>
                          <th className="py-1 font-semibold">{t("storefrontPage.stats.revenue", { defaultValue: "Delivered revenue" })}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stats.campaigns.map((campaignRow) => (
                          <tr key={campaignRow.campaign_ref} className="border-t border-em-border">
                            <td className="py-1.5 pr-2 font-mono text-xs">{campaignRow.campaign_ref}</td>
                            <td className="py-1.5 pr-2">{campaignRow.orders}</td>
                            <td className="py-1.5 pr-2">{campaignRow.delivered_orders}</td>
                            <td className="py-1.5">৳{campaignRow.delivered_revenue_bdt}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </>
                )}
              </>
            )}
          </section>
        </div>
      )}

      {/* M12 D6: slug-change confirmation while published */}
      {slugConfirmOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-em-midnight-950/60 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) setSlugConfirmOpen(false); }}>
          <div ref={slugDialogRef} role="dialog" aria-modal="true" aria-labelledby="storefront-slug-confirm-heading" aria-describedby="storefront-slug-confirm-body" tabIndex={-1} className="w-full max-w-md rounded-2xl bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-xl">
            <h2 id="storefront-slug-confirm-heading" className="text-base font-bold text-gray-900">{t("storefrontPage.profile.slugConfirmTitle", { defaultValue: "Change link name?" })}</h2>
            <p id="storefront-slug-confirm-body" className="mt-2 text-sm text-gray-700">{t("storefrontPage.profile.slugConfirmBody", { defaultValue: "Existing shared links will stop working. Buyers who saved the old link will not reach your store." })}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setSlugConfirmOpen(false)} className="min-h-11 rounded-lg border border-em-border px-4 text-sm font-semibold">{t("common.cancel", { defaultValue: "Cancel" })}</button>
              <button type="button" onClick={() => { setSlugConfirmOpen(false); void persistDetails(); }} className="min-h-11 rounded-lg bg-amber-700 px-4 text-sm font-semibold text-white">{t("storefrontPage.profile.slugConfirmAction", { defaultValue: "Change it anyway" })}</button>
            </div>
          </div>
        </div>
      )}

      {/* M12 D8: owner draft preview of the buyer catalog */}
      {previewOpen && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-em-midnight-950/60 sm:items-center sm:p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewOpen(false); }}>
          <div ref={previewDialogRef} role="dialog" aria-modal="true" aria-labelledby="storefront-preview-heading" aria-describedby="storefront-preview-note" tabIndex={-1} className="em-storefront__preview max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-t-3xl bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:rounded-3xl md:p-7">
            <div className="flex items-center justify-between">
              <h2 id="storefront-preview-heading" className="text-base font-bold text-gray-900">{title || t("storefrontPage.preview.title", { defaultValue: "Store preview" })}</h2>
              <button type="button" onClick={() => setPreviewOpen(false)} aria-label={t("common.close", { defaultValue: "Close" })} className="min-h-11 min-w-11 rounded-lg border border-em-border text-sm">✕</button>
            </div>
            <p id="storefront-preview-note" className="mt-1 text-xs text-gray-500">{t("storefrontPage.preview.note", { defaultValue: "Draft preview from your current selections — not the live public page." })}</p>
            <header className="em-storefront__identity mt-4 overflow-hidden rounded-2xl border p-4">
              <div className="flex items-center gap-3">
                {logoUrl ? <img src={logoUrl} alt="" className="h-12 w-12 shrink-0 rounded-xl object-cover" /> : <div aria-hidden="true" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-em-violet-100 font-bold text-em-violet-900">{(title || "S").slice(0, 1).toUpperCase()}</div>}
                <div className="min-w-0"><p className="text-lg font-bold text-em-text-primary">{title || t("storefrontPage.preview.title", { defaultValue: "Store preview" })}</p><p className="text-sm text-em-text-secondary">{description || t("storefrontPage.preview.descriptionFallback", { defaultValue: "Live-sale catalog preview" })}</p></div>
              </div>
              {campaign.trim() && (
                <div className="em-storefront__campaign-context mt-3 rounded-lg px-3 py-2 text-xs" aria-label="Campaign preview">
                  <strong>Live-sale selection</strong><span aria-hidden="true">·</span><span>Campaign: {campaign.trim()}</span>
                </div>
              )}
              <p className="mt-3 border-t border-em-border pt-3 text-xs text-em-text-secondary">{deliveryNote || t("storefrontPage.preview.deliveryFallback", { defaultValue: "Delivery and COD details will appear here." })}</p>
            </header>
            <ul className="mt-4 grid gap-4 sm:grid-cols-2">
              {selectedProducts.length === 0 ? (
                <li className="text-sm text-gray-600">{t("storefrontPage.preview.empty", { defaultValue: "No products selected yet." })}</li>
              ) : selectedProducts.map((entry) => {
                const product = activeProducts.find((item) => item.id === entry.product_id);
                if (!product) return null;
                const image = (product as Product & { image_url?: string }).image_url;
                 return (
                    <li key={entry.product_id} className="em-storefront__product-card min-w-0 overflow-hidden rounded-2xl border p-3">
                      {image ? <div className="em-storefront__product-card-media overflow-hidden rounded-xl"><img src={image} alt={`${product.name} preview`} className="aspect-[4/3] w-full object-cover" /></div> : <div className="em-storefront__product-card-media flex aspect-[4/3] items-center justify-center rounded-xl text-xs text-em-text-secondary">{t("storefrontPage.preview.noImage", { defaultValue: "No image" })}</div>}
                     <div className="em-storefront__product-card-content mt-3">
                        <p className="break-words text-sm font-bold text-em-text-primary">{product.name}</p>
                        <p className="text-sm text-em-text-secondary">{(product as Product & { description?: string }).description?.trim() || t("storefrontPage.preview.noDescription", { defaultValue: "No additional description was provided for this product." })}</p>
                        {/* P1-3 review item 13: the preview shows the real catalog price
                            in the buyer's Intl BDT format instead of an availability claim
                            the preview cannot verify. */}
                        <p className="em-storefront__product-card-price">{Number.isFinite(Number(product.price)) ? formatStorefrontMoney(Number(product.price), language) : t("storefrontPage.preview.priceUnavailable", { defaultValue: "Price unavailable" })}</p>
                        {getSelectableCatalogVariants(product).variants.length > 0 && <p className="text-xs text-em-text-secondary">{t("storefrontPage.preview.variantsSelected", { defaultValue: "{{count}} variant(s) selected", count: entry.variant_ids.length })}</p>}
                        <button type="button" disabled className="min-h-11 w-full rounded-xl bg-em-violet-700 px-3 text-sm font-semibold text-white opacity-60">{t("storefrontPage.preview.addToCartPreview", { defaultValue: "Add to cart (preview only)" })}</button>
                      </div>
                    </li>
                 );
              })}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

interface DraftSnapshot {
  details: string;
  settings: string;
  products: string;
}

function detailsKey(value: Pick<StorefrontManageRecord, "title" | "slug" | "description" | "logo_url"> | null): string {
  return JSON.stringify({ title: value?.title ?? "", slug: value?.slug ?? "", description: value?.description ?? "", logoUrl: value?.logo_url ?? "" });
}

function settingsKey(value: StorefrontManageRecord["settings"] | null): string {
  return JSON.stringify({ deliveryFee: value?.delivery_fee ?? null, deliveryNote: value?.delivery_note ?? "" });
}

function productsKey(selected: Record<string, string[]>, order: string[]): string {
  return JSON.stringify({ selected, order });
}

function emptySnapshot(): DraftSnapshot {
  return { details: detailsKey(null), settings: settingsKey(null), products: productsKey({}, []) };
}

function DraftStatus({ dirty, label }: { dirty: boolean; label: string }) {
  const state = dirty ? "Unsaved changes" : "Saved";
  return (
    <span role="status" aria-label={`${label}: ${state}`} data-state={dirty ? "unsaved" : "saved"} className={`rounded-full px-2.5 py-1 text-xs font-semibold ${dirty ? "bg-em-sunlight-100 text-em-sunlight-700" : "bg-em-success-100 text-em-success-700"}`}>
      {state}
    </span>
  );
}
