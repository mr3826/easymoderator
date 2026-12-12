import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { getStorefrontReceipt, type StorefrontReceiptView } from "@/api/domains/storefront";
import { copyTextToClipboard, getStorefrontErrorMessage } from "./storefrontUtils";

function formatMoney(value: number, language: string): string {
  // M12 pixel review: leading ৳ (BD convention); see StorefrontBuyer note.
  const numeric = new Intl.NumberFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
  return `৳${numeric}`;
}

const STATUS_KEYS: Record<string, { bn: string; en: string }> = {
  pending: { bn: "অপেক্ষমাণ", en: "Pending" },
  confirmed: { bn: "নিশ্চিত", en: "Confirmed" },
  processing: { bn: "প্রস্তুত হচ্ছে", en: "Processing" },
  shipped: { bn: "পাঠানো হয়েছে", en: "Shipped" },
  delivered: { bn: "ডেলিভারি সম্পন্ন", en: "Delivered" },
  cancelled: { bn: "বাতিল", en: "Cancelled" },
  returned: { bn: "ফেরত", en: "Returned" },
  unpaid: { bn: "বকেয়া (ক্যাশ অন ডেলিভারি)", en: "Unpaid (cash on delivery)" },
  paid: { bn: "পরিশোধিত", en: "Paid" },
  unfulfilled: { bn: "ডেলিভারি বাকি", en: "Awaiting delivery" },
  fulfilled: { bn: "হাসিল হয়েছে", en: "Fulfilled" },
};

// P2-5: an unmapped or empty server status must never surface the raw enum to
// a buyer — fall back to an honest, localized generic line instead.
function statusLabel(value: string | null | undefined, language: string): string {
  const key = String(value || "").trim();
  const entry = STATUS_KEYS[key];
  if (entry) return language.toLowerCase().startsWith("bn") ? entry.bn : entry.en;
  return language.toLowerCase().startsWith("bn")
    ? "অবস্থা হালনাগাদ হচ্ছে — দোকানকে জানান"
    : "Status update in progress — contact the shop";
}

export default function StorefrontReceiptPage() {
  const { slug, token } = useParams<{ slug: string; token: string }>();
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage || i18n.language || "en";
  const isBangla = language.toLowerCase().startsWith("bn");
  const [receipt, setReceipt] = useState<StorefrontReceiptView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [receiptCopied, setReceiptCopied] = useState(false);
  const [receiptCopyFailed, setReceiptCopyFailed] = useState(false);

  useEffect(() => {
    let active = true;
    if (!token) {
      setError(isBangla ? "এই রশিদ লিংকটি অসম্পূর্ণ।" : "This receipt link is incomplete.");
      setLoading(false);
      return () => { active = false; };
    }
    setLoading(true);
    setError(null);
    getStorefrontReceipt(token)
      .then((value) => { if (active) { setReceipt(value); setError(null); } })
      .catch((loadFailure) => {
        if (active) setError(getStorefrontErrorMessage(
          loadFailure,
          isBangla ? "এই লিংক দিয়ে অর্ডার খোলা যায়নি। সংযোগটি আবার ব্যবহার করুন অথবা দোকানকে জানান।" : "This order could not be opened with this link. Use the link you received or contact the shop.",
          language,
        ));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, slug, isBangla, retryAttempt]);

  const placedAt = useMemo(() => {
    if (!receipt?.placed_at) return null;
    const date = new Date(receipt.placed_at);
    return Number.isNaN(date.getTime())
      ? null
      : new Intl.DateTimeFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", { dateStyle: "medium", timeStyle: "short" }).format(date);
  }, [receipt, language]);

  const receiptUrl = typeof window === "undefined" ? "" : window.location.href;
  const copyReceiptLink = async () => {
    const copied = receiptUrl ? await copyTextToClipboard(receiptUrl) : false;
    setReceiptCopied(copied);
    setReceiptCopyFailed(!copied);
    if (copied) window.setTimeout(() => setReceiptCopied(false), 4000);
  };

  return (
    <main className="em-storefront mx-auto w-full max-w-2xl space-y-5 p-4 pb-16 md:p-8" aria-busy={loading}>
      <header className="em-storefront__identity rounded-2xl border p-5 md:p-7">
        <div className="flex items-center gap-4">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-em-violet-100 text-lg font-black text-em-violet-800" aria-hidden="true">
            {(receipt?.store_title || (isBangla ? "অ" : "S")).trim().slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-em-violet-700">{isBangla ? "নিরাপদ রশিদ" : "Secure receipt"}</p>
            <h1 className="mt-1 text-2xl font-bold text-em-text-primary">{receipt?.store_title || (isBangla ? "আপনার অর্ডার" : "Your order")}</h1>
            <p className="mt-1 text-sm text-em-text-secondary">{isBangla ? "দোকানের দেওয়া অর্ডার ও ডেলিভারি তথ্য" : "Order and delivery details from the shop"}</p>
          </div>
        </div>
      </header>
      {loading ? (
        <p role="status" aria-live="polite" className="py-10 text-sm text-gray-600">{isBangla ? "লোড হচ্ছে…" : "Loading…"}</p>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
          <p>{error}</p>
          {token && <button type="button" onClick={() => setRetryAttempt((value) => value + 1)} className="mt-3 min-h-11 rounded-lg border border-red-800 px-4 font-semibold text-red-900">
            {isBangla ? "আবার চেষ্টা করুন" : "Try again"}
          </button>}
        </div>
      ) : receipt ? (
        <div className="space-y-5">
          <section className="em-storefront__receipt rounded-2xl border p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-lg font-bold text-gray-900">{receipt.order_number}</p>
              <p className="em-storefront__stock-badge em-storefront__stock-badge--available">{statusLabel(receipt.order_status, language)}</p>
            </div>
            {placedAt && <p className="mt-1 text-sm text-gray-600">{isBangla ? `অর্ডারের সময়: ${placedAt}` : `Placed: ${placedAt}`}</p>}
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
              <div><dt className="text-gray-700">{isBangla ? "অর্ডারের অবস্থা" : "Order status"}</dt><dd className="mt-1 font-semibold text-gray-900">{statusLabel(receipt.order_status, language)}</dd></div>
              <div><dt className="text-gray-700">{isBangla ? "পেমেন্ট" : "Payment"}</dt><dd className="mt-1 font-semibold text-gray-900">{statusLabel(receipt.payment_status, language)}</dd></div>
              <div><dt className="text-gray-700">{isBangla ? "ডেলিভারি" : "Delivery"}</dt><dd className="mt-1 font-semibold text-gray-900">{statusLabel(receipt.fulfillment_status, language)}</dd></div>
            </dl>
          </section>

          <section className="rounded-2xl border border-gray-200 bg-white p-5" aria-labelledby="storefront-receipt-items-heading">
            <h2 id="storefront-receipt-items-heading" className="text-base font-bold text-gray-900">{isBangla ? "পণ্য" : "Items"}</h2>
            <ul className="mt-3 divide-y divide-gray-100 text-sm">
              {receipt.items.map((line, index) => (
                <li key={index} className="flex flex-wrap justify-between gap-2 py-2">
                  <span>
                    {isBangla && line.name_bn ? line.name_bn : line.name}
                    {line.option_name ? ` · ${line.option_name}: ${line.option_value}` : ""}
                    {" × "}{line.quantity}
                  </span>
                  <span className="font-semibold">{formatMoney(Number(line.line_total), language)}</span>
                </li>
              ))}
            </ul>
            <div className="em-storefront__cart-summary mt-3 rounded-lg p-3 text-sm">
              <p>{isBangla ? "পণ্যের মোট" : "Items total"}: {formatMoney(receipt.subtotal, language)}</p>
              <p>{isBangla ? "ডেলিভারি চার্জ" : "Delivery charge"}: {formatMoney(receipt.delivery_fee, language)}</p>
              <p className="font-bold">{isBangla ? "সর্বমোট" : "Total"}: {formatMoney(receipt.total, language)} ({isBangla ? "ক্যাশ অন ডেলিভারি" : "COD"})</p>
            </div>
          </section>

          <section className="rounded-2xl border border-blue-200 bg-blue-50 p-5 text-sm text-blue-950">
            <p className="font-semibold">{isBangla ? "সাহায্য" : "Need help?"}</p>
            {receipt.assistance?.available && receipt.assistance.mme_url ? (
              <a href={receipt.assistance.mme_url} target="_blank" rel="noreferrer" className="mt-2 inline-flex min-h-11 items-center rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white">
                {isBangla ? "মেসেঞ্জারে দোকানকে জানান" : "Message the shop on Messenger"}
              </a>
            ) : (
              <p className="mt-1">{isBangla ? "দোকানের ফেসবুক পেজ থেকে মেসেজ করুন।" : "Message the shop from their Facebook page."}</p>
            )}
            <p className="mt-3 text-xs">{isBangla
              ? "পেমেন্ট ডেলিভারির সময় দেন। বাতিল বা পরিবর্তনের জন্য দোকানকে জানান।"
              : "Pay in cash at delivery. Ask the shop to change or cancel this order."}</p>
          </section>
          <div className="em-storefront__receipt-actions flex flex-col gap-2 rounded-2xl border p-4 sm:flex-row sm:flex-wrap" aria-label={isBangla ? "রশিদের কাজ" : "Receipt actions"}>
            <button type="button" onClick={() => void copyReceiptLink()} className="min-h-12 flex-1 rounded-xl border border-em-violet-700 px-4 text-sm font-bold text-em-violet-800 hover:bg-em-violet-50">
              {receiptCopied ? (isBangla ? "কপি হয়েছে" : "Receipt link copied") : (isBangla ? "রশিদ লিংক কপি" : "Copy receipt link")}
            </button>
            {receiptUrl && <a href={receiptUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-12 flex-1 items-center justify-center rounded-xl border border-em-violet-700 px-4 text-sm font-bold text-em-violet-800 hover:bg-em-violet-50">
              {isBangla ? "রশিদ খুলুন" : "Open receipt"}
            </a>}
            <button type="button" onClick={() => window.print()} className="min-h-12 flex-1 rounded-xl bg-em-violet-700 px-4 text-sm font-bold text-white hover:bg-em-violet-900">
              {isBangla ? "রশিদ সংরক্ষণ / প্রিন্ট" : "Save / print receipt"}
            </button>
            {slug && <Link to={`/store/${encodeURIComponent(slug)}`} className="inline-flex min-h-12 flex-1 items-center justify-center rounded-xl border border-em-violet-700 px-4 text-sm font-bold text-em-violet-800">
              {isBangla ? "দোকানে ফিরুন" : "Back to store"}
            </Link>}
            {receiptCopied && <p role="status" className="basis-full text-xs text-em-violet-800">{isBangla ? "লিংকটি ক্লিপবোর্ডে কপি হয়েছে।" : "The receipt link is on your clipboard."}</p>}
            {receiptCopyFailed && <p role="alert" className="basis-full text-xs text-amber-800">{isBangla ? "লিংক কপি করা যায়নি। ব্রাউজারের শেয়ার বা ঠিকানা বারের কপি ব্যবহার করুন।" : "The link could not be copied. Use your browser's share or address-bar copy instead."}</p>}
          </div>
        </div>
      ) : null}
    </main>
  );
}
