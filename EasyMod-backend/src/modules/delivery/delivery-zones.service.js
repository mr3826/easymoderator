'use strict';

/**
 * Shared delivery-zone pricing authority (Commerce OS, Stage B).
 *
 * One place resolves the merchant's configured delivery charges
 * (`shop.settings.delivery.area_pricing`, written only by
 * delivery.controller.updateSettings) and best-effort maps a Bangla/English
 * address to a zone. Messenger order sessions already apply this shape
 * (order-session-standalone.service getShopDeliveryZones/detectZoneFromAddress);
 * Storefront checkout must produce the SAME fee for the SAME address — two
 * delivery authorities is exactly the parallel-system failure this module
 * prevents. Keyword/zone vocabulary kept in lock-step with the session logic
 * (dedup candidate noted in the Agent C handoff; the session file is Agent B
 * owned and is NOT modified here).
 */

const { Shop } = require('../entities');

const ZONE_KEYS = ['inside_dhaka', 'sub_dhaka', 'outside_dhaka'];

const ZONE_LABELS = {
    inside_dhaka: { bn: 'ঢাকার ভেতরে', en: 'Inside Dhaka' },
    sub_dhaka: { bn: 'ঢাকার কাছাকাছি', en: 'Sub-Dhaka' },
    outside_dhaka: { bn: 'ঢাকার বাইরে', en: 'Outside Dhaka' },
};

const DEFAULT_ZONE_CHARGES = { inside_dhaka: 60, sub_dhaka: 80, outside_dhaka: 120 };

// Specificity first: a named Dhaka neighbourhood beats the generic word "Dhaka"
// (and the district "Dhaka" must NOT force inside_dhaka when the area is e.g.
// Narsingdi). Same rule as the session detector: "Only zones the shop has
// actually configured are eligible" is enforced by the caller's `zones` list.
const ZONE_AREA_KEYWORDS = {
    inside_dhaka: [
        'mirpur', 'uttara', 'dhanmondi', 'dhanmandi', 'gulshan', 'banani', 'mohammadpur',
        'motijheel', 'badda', 'rampura', 'bashundhara', 'baridhara', 'tejgaon', 'farmgate',
        'mohakhali', 'malibagh', 'khilgaon', 'jatrabari', 'jatra bari', 'wari', 'lalbagh',
        'kotwali', 'paltan', 'shahbag', 'shahbagh', 'new market', 'newmarket', 'azimpur',
        'shyamoli', 'kalabagan', 'panthapath', 'kakrail', 'shantinagar', 'mugda', 'khilkhet',
        'cantonment', 'agargaon', 'kafrul', 'pallabi', 'kazipara', 'shewrapara', 'demra',
        'sabujbagh', 'hazaribagh', 'shyampur', 'gendaria', 'sutrapur', 'chawkbazar', 'bangshal',
        'nikunja', 'adabor', 'ramna', 'hatirjheel', 'gulistan', 'mouchak', 'banasree', 'banashree',
        'bashabo', 'maghbazar', 'moghbazar', 'kuril', 'vatara', 'jurain',
        'মিরপুর', 'উত্তরা', 'ধানমন্ডি', 'গুলশান', 'বনানী', 'মোহাম্মদপুর', 'মতিঝিল', 'বাড্ডা',
        'রামপুরা', 'বসুন্ধরা', 'বারিধারা', 'তেজগাঁও', 'ফার্মগেট', 'মহাখালী', 'মালিবাগ', 'খিলগাঁও',
        'যাত্রাবাড়ী', 'ওয়ারী', 'লালবাগ', 'পল্টন', 'শাহবাগ', 'আজিমপুর', 'শ্যামলী', 'কলাবাগান',
        'পান্থপথ', 'কাকরাইল', 'শান্তিনগর', 'মুগদা', 'খিলক্ষেত', 'ক্যান্টনমেন্ট', 'আগারগাঁও',
        'পল্লবী', 'বনশ্রী', 'বাসাবো', 'মগবাজার', 'গুলিস্তান',
    ],
    sub_dhaka: [
        'savar', 'ashulia', 'keraniganj', 'dhamrai', 'nabinagar', 'tongi', 'gazipur',
        'narayanganj', 'fatullah', 'siddhirganj', 'rupganj', 'sonargaon', 'board bazar',
        'kaliakair', 'joydebpur', 'kanchpur', 'hemayetpur', 'savar',
        'সাভার', 'আশুলিয়া', 'কেরানীগঞ্জ', 'ধামরাই', 'টঙ্গী', 'গাজীপুর', 'নারায়ণগঞ্জ',
        'ফতুল্লা', 'সিদ্ধিরগঞ্জ', 'রূপগঞ্জ', 'সোনারগাঁও', 'জয়দেবপুর',
    ],
    outside_dhaka: [
        'chittagong', 'chattogram', 'sylhet', 'rajshahi', 'khulna', 'barisal', 'barishal',
        'rangpur', 'mymensingh', 'comilla', 'cumilla', 'kushtia', 'bogura', 'bogra', 'jessore',
        'jashore', 'dinajpur', 'cox', 'feni', 'noakhali', 'brahmanbaria', 'tangail', 'pabna',
        'sirajganj', 'narsingdi', 'faridpur', 'gopalganj', 'madaripur', 'shariatpur', 'jamalpur',
        'sherpur', 'netrokona', 'kishoreganj', 'manikganj', 'munshiganj', 'magura', 'jhenaidah',
        'chuadanga', 'meherpur', 'satkhira', 'bagerhat', 'narail', 'pirojpur', 'patuakhali',
        'bhola', 'barguna', 'gaibandha', 'kurigram', 'lalmonirhat', 'nilphamari', 'panchagarh',
        'thakurgaon', 'joypurhat', 'naogaon', 'natore', 'chapainawabganj', 'habiganj',
        'moulvibazar', 'sunamganj', 'lakshmipur', 'chandpur', 'khagrachari', 'rangamati', 'bandarban',
        'চট্টগ্রাম', 'সিলেট', 'রাজশাহী', 'খুলনা', 'বরিশাল', 'রংপুর', 'ময়মনসিংহ', 'কুমিল্লা',
        'কুষ্টিয়া', 'বগুড়া', 'যশোর', 'দিনাজপুর', 'কক্সবাজার', 'ফেনী', 'নোয়াখালী',
        'ব্রাহ্মণবাড়িয়া', 'টাঙ্গাইল', 'পাবনা', 'সিরাজগঞ্জ', 'নরসিংদী', 'ফরিদপুর', 'চাঁদপুর',
    ],
};

const ZONE_DETECT_ORDER = ['inside_dhaka', 'sub_dhaka', 'outside_dhaka'];

const toCharge = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

/**
 * Load the shop's configured zone charges from the delivery settings authority.
 * Mirrors order-session-standalone.getShopDeliveryZones so both channels price
 * the same shop identically.
 *
 * M12 D2: an optional transaction lets storefront checkout re-resolve the
 * delivery charge INSIDE the order transaction against the same settings
 * snapshot the commit will use. An optional preloaded `shop` (review F7) avoids
 * re-reading a row the caller already loaded and locked in-tx. Callers without
 * these options keep the exact previous behavior.
 */
const getShopZoneCharges = async (shopId, { transaction, shop: preloadedShop } = {}) => {
    let shop = preloadedShop;
    if (!shop) {
        const query = { attributes: ['id', 'settings'] };
        if (transaction) {
            query.transaction = transaction;
            const sharedLock = transaction.LOCK?.SHARE || transaction.LOCK?.UPDATE;
            if (sharedLock) query.lock = sharedLock;
        }
        shop = await Shop.findByPk(shopId, query);
    }
    const areaPricing = shop?.settings?.delivery?.area_pricing;
    const defaultCharge = toCharge(shop?.settings?.delivery?.default_delivery_charge, null);

    if (Array.isArray(areaPricing) && areaPricing.length > 0) {
        const zones = areaPricing
            .filter((zone) => ZONE_KEYS.includes(zone?.zone))
            .map((zone) => ({
                zone: zone.zone,
                charge: toCharge(zone.charge, DEFAULT_ZONE_CHARGES[zone.zone] ?? 0),
            }));
        if (zones.length > 0) return { zones, defaultCharge };
    }

    return {
        zones: ZONE_KEYS.map((zone) => ({ zone, charge: DEFAULT_ZONE_CHARGES[zone] })),
        defaultCharge,
    };
};

/**
 * Best-effort address → zone. Accepts a structured address or free text.
 * Returns the matching configured zone object or null when no confident signal
 * (callers must then fall back honestly, never invent a charge).
 */
const detectZoneFromAddress = (address, zones) => {
    if (!zones || zones.length === 0) return null;
    const parts = typeof address === 'string'
        ? [address]
        : [address?.area, address?.upazila, address?.district, address?.street_address, address?.zone];
    const haystack = parts.filter((part) => typeof part === 'string' && part.trim())
        .join(' ')
        .toLowerCase();
    if (!haystack.trim()) return null;

    const configured = new Set(zones.map((zone) => zone.zone));
    for (const zoneKey of ZONE_DETECT_ORDER) {
        if (!configured.has(zoneKey)) continue;
        const keywords = ZONE_AREA_KEYWORDS[zoneKey] || [];
        if (keywords.some((keyword) => haystack.includes(keyword))) {
            return zones.find((zone) => zone.zone === zoneKey) || null;
        }
    }
    // Generic "dhaka" only means inside when nothing more specific matched and
    // the shop configured inside_dhaka; the district field alone is weak, so we
    // still return null rather than guess — same fail-safe posture as the bot.
    return null;
};

/**
 * Resolve the delivery charge a customer pays:
 *   flat  — explicit storefront override (merchant set a concrete fee),
 *   zone  — merchant delivery settings hit from the address,
 *   default — merchant default_delivery_charge,
 *   fallback — documented default zone pricing (never silently zero).
 */
const resolveDeliveryCharge = (address, { zones, defaultCharge }, flatFee = null) => {
    if (flatFee !== null && flatFee !== undefined) {
        const charge = toCharge(flatFee, null);
        if (charge !== null) return { charge, zone: null, source: 'flat' };
    }
    const detected = detectZoneFromAddress(address, zones);
    if (detected) return { charge: detected.charge, zone: detected.zone, source: 'zone' };
    if (defaultCharge !== null) return { charge: defaultCharge, zone: null, source: 'default' };
    const outside = zones.find((zone) => zone.zone === 'outside_dhaka');
    if (outside) return { charge: outside.charge, zone: outside.zone, source: 'fallback_outside' };
    const first = zones[0];
    return { charge: first ? first.charge : 0, zone: first ? first.zone : null, source: 'fallback_first' };
};

module.exports = {
    ZONE_KEYS,
    ZONE_LABELS,
    DEFAULT_ZONE_CHARGES,
    getShopZoneCharges,
    detectZoneFromAddress,
    resolveDeliveryCharge,
};
