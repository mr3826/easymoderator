import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "@/api";
import type { Product } from "@/api/types/product";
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
  getSelectableCatalogVariants,
  getStorefrontErrorCode,
  getStorefrontErrorMessage,
  getStorefrontErrorStatus,
} from "./storefrontUtils";

type SaveState = "details" | "settings" | "products" | "publish" | "unpublish" | null;

function selectedProductMap(record: StorefrontManageRecord | null): Record<string, string[]> {
  return Object.fromEntries(
    (record?.selected_products ?? []).map((item) => [item.product_id, [...item.variant_ids]]),
  );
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

function getManagementErrorMessage(error: unknown, fallback: string): string {
  if (getStorefrontErrorStatus(error) === 429) return getStorefrontErrorMessage(error, fallback);
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

export default function StorefrontManager() {
  const { t } = useTranslation();
  const [record, setRecord] = useState<StorefrontManageRecord | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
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
  const [loading, setLoading] = useState(true);
  const [productsLoading, setProductsLoading] = useState(false);
  const [managementError, setManagementError] = useState<unknown>(null);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState<SaveState>(null);

  const activeProducts = useMemo(
    () => products.filter((product) => product.is_active ?? product.status === "active"),
    [products],
  );
  const hasStore = record !== null;
  const isPublished = publishedState(record);
  const managementDenied = managementError !== null && isManagementGateError(managementError);
  const shopUrl = slug.trim() ? `${window.location.origin}/store/${encodeURIComponent(slug.trim())}` : "";
  const shareUrl = shopUrl && campaign.trim() ? `${shopUrl}?c=${encodeURIComponent(campaign.trim())}` : shopUrl;

  const showOperationError = (operationError: unknown, fallback: string) => {
    if (isManagementGateError(operationError)) {
      setManagementError(operationError);
      setError(null);
    } else {
      setError(getManagementErrorMessage(operationError, fallback));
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
  };

  const loadProducts = async () => {
    setProductsLoading(true);
    setProductsError(null);
    try {
      setProducts(await apiClient.getProducts());
    } catch (loadError) {
      setProductsError(getStorefrontErrorMessage(loadError, t("storefrontPage.products.loadFailed")));
    } finally {
      setProductsLoading(false);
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
        if (current) getStorefrontStats().then((value) => { if (active) setStats(value); }).catch(() => {});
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
        if (active) setProductsError(getStorefrontErrorMessage(loadError, t("storefrontPage.products.loadFailed")));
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

  const handleSaveDetails = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!title.trim()) {
      setError(t("storefrontPage.profile.titleRequired"));
      return;
    }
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
      setNotice(t("storefrontPage.profile.saved"));
    } catch (saveError) {
      showOperationError(saveError, t("storefrontPage.profile.saveFailed"));
    } finally {
      setSaving(null);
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
      setRecord((current) => current ? {
        ...current,
        settings: { ...current.settings, delivery_fee: fee, delivery_note: deliveryNote.trim() },
      } : current);
      setNotice(t("storefrontPage.delivery.saved"));
    } catch (saveError) {
      showOperationError(saveError, t("storefrontPage.delivery.saveFailed"));
    } finally {
      setSaving(null);
    }
  };

  const selectedPayload = (): StorefrontSelectedProduct[] => activeProducts.flatMap((product) => {
    if (!Object.prototype.hasOwnProperty.call(selected, product.id)) return [];
    const { variants, hasUnsupportedVariants } = getSelectableCatalogVariants(product);
    if (hasUnsupportedVariants) return [];
    const selectedIds = selected[product.id] ?? [];
    return [{
      product_id: product.id,
      variant_ids: variants.length > 0 ? variants.map((variant) => variant.id).filter((id) => selectedIds.includes(id)) : [],
    }].filter((entry) => variants.length === 0 || entry.variant_ids.length > 0);
  });

  const handleSaveProducts = async () => {
    if (!record) {
      setError(t("storefrontPage.profile.createFirst"));
      return;
    }
    setSaving("products");
    setError(null);
    setNotice(null);
    const selected_products = selectedPayload();
    try {
      await updateStorefrontProducts({ selected_products });
      setRecord((current) => current ? { ...current, selected_products } : current);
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

  return (
    <div className="mx-auto w-full max-w-4xl p-4 pb-24 md:p-8">
      <PageHeader title={t("storefrontPage.title")} titleMode="compact" />

      {loading ? (
        <p role="status" aria-live="polite" className="py-12 text-center text-sm text-em-text-secondary">{t("storefrontPage.loading")}</p>
      ) : managementError ? (
        managementDenied ? (
          <section className="mt-4 rounded-xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-950">
            <h2 className="text-base font-bold">{t("storefrontPage.blocked.title")}</h2>
            <p className="mt-2">{getStorefrontErrorMessage(managementError, t("storefrontPage.blocked.body"))}</p>
            <p className="mt-1 text-xs">{t("storefrontPage.blocked.pilotNote")}</p>
          </section>
        ) : (
          <p role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            {getStorefrontErrorMessage(managementError, t("storefrontPage.loadFailed"))}
          </p>
        )
      ) : (
        <div className="mt-4 space-y-5">
          {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p>}
          {notice && <p role="status" aria-live="polite" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">{notice}</p>}

          <section className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <h2 className="text-base font-bold text-em-text-primary">{t("storefrontPage.link.title")}</h2>
            {!hasStore ? (
              <p className="mt-2 text-sm text-em-text-secondary">{t("storefrontPage.link.createFirst")}</p>
            ) : (
              <>
                <p className="mt-2 break-all rounded-lg bg-em-bg-muted px-3 py-2 font-mono text-sm text-em-text-primary">{shareUrl || shopUrl}</p>
                <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
                  <label className="text-sm text-em-text-secondary">
                    {t("storefrontPage.link.campaignLabel")}
                    <input
                      value={campaign}
                      onChange={(event) => setCampaign(event.target.value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64))}
                      placeholder={t("storefrontPage.link.campaignPlaceholder")}
                      className="mt-1 block min-h-11 w-full rounded-lg border border-em-border bg-white px-3 text-sm sm:w-56"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void copyLink()}
                    className="min-h-11 rounded-lg bg-em-violet-700 px-5 text-sm font-semibold text-white hover:bg-em-violet-900"
                  >
                    {copied ? t("storefrontPage.link.copied") : t("storefrontPage.link.copy")}
                  </button>
                  <a href={shopUrl} target="_blank" rel="noreferrer" className="min-h-11 inline-flex items-center rounded-lg border border-em-border px-4 text-sm font-semibold text-em-text-primary hover:bg-em-bg-muted">
                    {t("storefrontPage.link.open")}
                  </a>
                </div>
                <p className="mt-2 text-xs text-em-text-secondary">
                  {messenger?.available
                    ? t("storefrontPage.link.messengerReady")
                    : t("storefrontPage.link.messengerMissing")}
                </p>
                {stats && (
                  <p
                    className="mt-3 rounded-lg bg-em-bg-muted px-3 py-2 text-xs leading-5 text-em-text-secondary"
                    data-testid="storefront-stats-row"
                  >
                    {t("storefrontPage.stats.summary", {
                      visits: stats.visits,
                      carts: stats.add_to_carts,
                      orders: stats.orders,
                      customers: stats.unique_customers,
                      delivered: stats.delivered_orders,
                      revenue: stats.delivered_revenue_bdt,
                    })}
                  </p>
                )}
              </>
            )}
          </section>

          <section className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <h2 className="text-base font-bold text-em-text-primary">{t("storefrontPage.profile.title")}</h2>
            <form onSubmit={(event) => void handleSaveDetails(event)} className="grid gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label htmlFor="storefront-title" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.name")} *</label>
                <input id="storefront-title" required value={title} onChange={(event) => setTitle(event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
              </div>
              <div>
                <label htmlFor="storefront-slug" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.slug")}</label>
                <input id="storefront-slug" minLength={2} maxLength={80} pattern="[a-z0-9](?:[a-z0-9-]*[a-z0-9])?" title={t("storefrontPage.profile.slugHelp")} value={slug} onChange={(event) => setSlug(event.target.value.toLowerCase())} autoComplete="off" className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
                <p className="mt-1 text-xs text-em-text-secondary">{t("storefrontPage.profile.slugHelp")}</p>
              </div>
              <div>
                <label htmlFor="storefront-logo-url" className="text-sm font-medium text-em-text-primary">{t("storefrontPage.profile.logo")}</label>
                <input id="storefront-logo-url" type="url" maxLength={2048} value={logoUrl} onChange={(event) => setLogoUrl(event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-em-border bg-white px-3 py-2 text-sm" />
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

          <section className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <h2 className="text-base font-bold text-em-text-primary">{t("storefrontPage.delivery.title")}</h2>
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

          <section className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <h2 className="text-base font-bold text-em-text-primary">{t("storefrontPage.products.title")}</h2>
            <p className="mt-1 text-sm text-em-text-secondary">{t("storefrontPage.products.hint")}</p>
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
                {activeProducts.map((product) => {
                  const { variants, hasUnsupportedVariants } = getSelectableCatalogVariants(product);
                  const selectedIds = selected[product.id] ?? [];
                  const allSelected = Object.prototype.hasOwnProperty.call(selected, product.id)
                    && (variants.length === 0 || selectedIds.length === variants.length);
                  return (
                    <li key={product.id} className="rounded-xl border border-em-border p-3">
                      <label className="flex min-h-11 items-start gap-3 font-medium text-em-text-primary">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          disabled={hasUnsupportedVariants}
                          onChange={(event) => toggleProduct(product, event.target.checked)}
                          className="mt-1 h-4 w-4 rounded border-gray-300 text-em-violet-700"
                        />
                        <span className="min-w-0 flex-1">{product.name}<span className="ml-2 text-sm font-normal text-em-text-secondary">৳{product.price}</span></span>
                      </label>
                      {variants.length > 0 && (
                        <fieldset className="ml-7 mt-1 flex flex-wrap gap-x-4 gap-y-1">
                          <legend className="sr-only">Variants for {product.name}</legend>
                          {variants.map((variant) => (
                            <label key={variant.id} className="flex min-h-9 items-center gap-2 text-sm text-em-text-secondary">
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

          <section className="rounded-2xl border border-em-border bg-em-bg-surface p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-bold text-em-text-primary">{isPublished ? t("storefrontPage.publish.publishedState") : t("storefrontPage.publish.draftState")}</h2>
                <p className="mt-1 text-sm text-em-text-secondary">{shopUrl ? <span className="break-all">{shopUrl}</span> : t("storefrontPage.publish.noUrl")}</p>
              </div>
              <button type="button" onClick={() => void handlePublishChange()} disabled={!hasStore || saving !== null} className={`min-h-11 rounded-lg px-5 text-sm font-semibold text-white disabled:opacity-60 ${isPublished ? "bg-gray-700 hover:bg-gray-800" : "bg-emerald-700 hover:bg-emerald-800"}`}>
                {saving === "publish" ? t("storefrontPage.saving") : saving === "unpublish" ? t("storefrontPage.saving") : isPublished ? t("storefrontPage.publish.unpublish") : t("storefrontPage.publish.publish")}
              </button>
            </div>
            <p className="mt-3 text-xs text-em-text-secondary">{t("storefrontPage.publish.codNote")}</p>
          </section>
        </div>
      )}
    </div>
  );
}
