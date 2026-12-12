/**
 * M12 D8 (SF-15): storefront workspace-rail entitlement.
 *
 * ONE lightweight read decides whether the Storefront nav entry exists. The
 * authority is the SAME shop-addon state the manager and the public gate use:
 * `enabled = pilot-feature eligible AND shop opted in` (shop-addons.service).
 * The nav never invents a looser policy.
 *
 * Honesty: a failed / aborted / unavailable read → false → the entry is HIDDEN.
 * Absence is never a claim that the feature is off; it simply is not offered
 * until the server confirms entitlement. The entry is also hidden for shops
 * without the pilot flag, so the rail stays uncluttered for non-pilot merchants.
 */
import { useEffect, useRef, useState } from 'react';
import { getShopAddons } from '@/api/domains/addons';
import { useOptionalAuth } from '@/features/auth/AuthProvider';

// Review F11: one shared in-flight/resolved read per shop so the shell rail and
// every Inbox handoff button reuse a single fetch instead of each firing their
// own getShopAddons() on mount/remount. Resolved values expire so addon/pilot
// changes become visible while the shell remains mounted.
export const STOREFRONT_ENTITLEMENT_TTL_MS = 30_000;

interface EntitlementCacheEntry {
  promise: Promise<boolean>;
  expiresAt: number;
}

const entitlementCache = new Map<string, EntitlementCacheEntry>();

function fetchStorefrontEntitlement(shopId: string): Promise<boolean> {
  const now = Date.now();
  const cached = entitlementCache.get(shopId);
  if (cached && cached.expiresAt > now) return cached.promise;

  const entry: EntitlementCacheEntry = {
    promise: Promise.resolve(false),
    // An in-flight request is shared even if it takes longer than the TTL.
    expiresAt: Number.POSITIVE_INFINITY,
  };
  entry.promise = Promise.resolve()
    .then(() => getShopAddons())
    .then((state) => state?.addons?.find((addon) => addon.code === 'STOREFRONT')?.enabled === true)
    .then((value) => {
      if (entitlementCache.get(shopId) === entry) entry.expiresAt = Date.now() + STOREFRONT_ENTITLEMENT_TTL_MS;
      return value;
    })
    .catch((error) => {
      // Failed reads are not cached, so the next active refresh can retry.
      if (entitlementCache.get(shopId) === entry) entitlementCache.delete(shopId);
      throw error;
    });
  entitlementCache.set(shopId, entry);
  return entry.promise;
}

export function useStorefrontEntitlement(): boolean {
  // useOptionalAuth (not useAuth) so an isolated render without an AuthProvider
  // — e.g. a thread-detail unit test — degrades to "hidden" instead of throwing.
  const auth = useOptionalAuth();
  const shopId = auth?.currentShop?.id ?? null;
  const [enabled, setEnabled] = useState(false);
  const generationRef = useRef(0);

  useEffect(() => {
    const generation = ++generationRef.current;
    let active = true;
    if (!shopId) {
      setEnabled(false);
      return () => { active = false; };
    }

    setEnabled(false);
    const refresh = () => {
      fetchStorefrontEntitlement(shopId)
        .then((value) => {
          if (active && generation === generationRef.current) setEnabled(value);
        })
        .catch(() => {
          if (active && generation === generationRef.current) setEnabled(false);
        });
    };
    refresh();
    const refreshTimer = window.setInterval(refresh, STOREFRONT_ENTITLEMENT_TTL_MS);
    return () => {
      active = false;
      window.clearInterval(refreshTimer);
    };
  }, [shopId]);

  return enabled;
}
