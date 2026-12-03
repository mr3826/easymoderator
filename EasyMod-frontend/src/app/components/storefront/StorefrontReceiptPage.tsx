import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { getStorefrontReceipt, type StorefrontReceiptView } from "@/api/domains/storefront";
import { getStorefrontErrorMessage } from "./storefrontUtils";

function formatMoney(value: number, language: string): string {
  return new Intl.NumberFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", {
    style: "currency",
    currency: "BDT",
    maximumFractionDigits: 2,
  }).format(value);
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

function statusLabel(value: string | null | undefined, language: string): string {
  const key = String(value || "").trim();
  const entry = STATUS_KEYS[key];
  return entry ? (language.toLowerCase().startsWith("bn") ? entry.bn : entry.en) : key;
}

export default function StorefrontReceiptPage() {
  const { slug, token } = useParams<{ slug: string; token: string }>();
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage || i18n.language || "en";
  const isBangla = language.toLowerCase().startsWith("bn");
  const [receipt, setReceipt] = useState<StorefrontReceiptView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!token) {
      setError(isBangla ? "এই রশিদ লিংকটি অসম্পূর্ণ।" : "This receipt link is incomplete.");
      setLoading(false);
      return () => { active = false; };
    }
    setLoading(true);
    getStorefrontReceipt(token)
      .then((value) => { if (active) { setReceipt(value); setError(null); } })
      .catch((loadFailure) => {
        if (active) setError(getStorefrontErrorMessage(
          loadFailure,
          isBangla ? "এই লিংক দিয়ে অর্ডার খোলা যায়নি। সংযোগটি আবার ব্যবহার করুন অথবা দোকানকে জানান।" : "This order could not be opened with this link. Use the link you received or contact the shop.",
        ));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, slug, isBangla]);

  const placedAt = useMemo(() => {
    if (!receipt?.placed_at) return null;
    const date = new Date(receipt.placed_at);
    return Number.isNaN(date.getTime())
      ? null
      : new Intl.DateTimeFormat(language.toLowerCase().startsWith("bn") ? "bn-BD" : "en-BD", { dateStyle: "medium", timeStyle: "short" }).format(date);
  }, [receipt, language]);

  return (
    <main className="mx-auto w-full max-w-2xl space-y-5 p-4 pb-16 md:p-8">
      <h1 className="text-2xl font-bold text-gray-900">{isBangla ? "আপনার অর্ডার" : "Your order"}</h1>
      {loading ? (
        <p role="status" aria-live="polite" className="py-10 text-sm text-gray-600">{isBangla ? "লোড হচ্ছে…" : "Loading…"}</p>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">{error}</div>
      ) : receipt ? (
        <div className="space-y-5">
          <section className="rounded-2xl border border-gray-200 bg-white p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-lg font-bold text-gray-900">{receipt.order_number}</p>
              {receipt.store_title && <p className="text-sm text-gray-600">{receipt.store_title}</p>}
            </div>
            {placedAt && <p className="mt-1 text-sm text-gray-600">{isBangla ? `অর্ডারের সময়: ${placedAt}` : `Placed: ${placedAt}`}</p>}
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
              <div><dt className="text-gray-500">{isBangla ? "অর্ডারের অবস্থা" : "Order status"}</dt><dd className="mt-1 font-semibold text-gray-900">{statusLabel(receipt.order_status, language)}</dd></div>
              <div><dt className="text-gray-500">{isBangla ? "পেমেন্ট" : "Payment"}</dt><dd className="mt-1 font-semibold text-gray-900">{statusLabel(receipt.payment_status, language)}</dd></div>
              <div><dt className="text-gray-500">{isBangla ? "ডেলিভারি" : "Delivery"}</dt><dd className="mt-1 font-semibold text-gray-900">{statusLabel(receipt.fulfillment_status, language)}</dd></div>
            </dl>
          </section>

          <section className="rounded-2xl border border-gray-200 bg-white p-5">
            <h2 className="text-base font-bold text-gray-900">{isBangla ? "পণ্য" : "Items"}</h2>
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
            <div className="mt-3 rounded-lg bg-gray-50 p-3 text-sm">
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
        </div>
      ) : null}
    </main>
  );
}
