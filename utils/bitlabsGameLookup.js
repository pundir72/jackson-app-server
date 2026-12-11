/**
 * Bitlabs game lookup for the admin "add game" routes.
 *
 * The admin list uses the Publisher catalog (bitlabsService.getPublisherOffers), but
 * the add/sync routes used to look games up only in bitlabsOfferCache (user inventory,
 * which can be empty). This helper tries the cache first, then falls back to the
 * Publisher catalog for any id still missing.
 * @module utils/bitlabsGameLookup
 */

const bitlabsService = require("../services/bitlabs.service");
const bitlabsOfferCache = require("./bitlabsOfferCache");

const str = (v) =>
  v === undefined || v === null || v === "" ? null : String(v).trim();

const primaryIds = (offer) =>
  [offer?.id ?? offer?.offer_id ?? offer?.game_id].map(str).filter(Boolean);

const secondaryIds = (offer) =>
  [offer?.product_id, offer?.productId, offer?.app_metadata?.app_id]
    .map(str)
    .filter(Boolean);

/**
 * Return the requested id (from idSet) that this offer matches, or null.
 * A match on the primary id (id || offer_id || game_id) wins over secondary fields.
 */
function matchedId(offer, idSet) {
  return (
    primaryIds(offer).find((v) => idSet.has(v)) ||
    secondaryIds(offer).find((v) => idSet.has(v)) ||
    null
  );
}

/**
 * Resolve each wanted id to one offer from a list. Primary-id matches are taken
 * before secondary-field matches. foundById is filled in place.
 */
function resolveIds(offers, idSet, foundById, normalize = (o) => o) {
  // Normalise each offer once, so two ids hitting one offer share one object (dedupe below)
  const normalized = new Map();
  const once = (offer) => {
    if (!normalized.has(offer)) normalized.set(offer, normalize(offer));
    return normalized.get(offer);
  };
  for (const pass of [primaryIds, secondaryIds]) {
    for (const offer of offers) {
      for (const v of pass(offer)) {
        if (idSet.has(v) && !foundById.has(v)) foundById.set(v, once(offer));
      }
    }
  }
}

const NON_GENRE = new Set(["cpe", "free", "android", "iphone", "ipad"]);

/**
 * Genre/category name of an offer. `categories` may be [{name}] objects or plain
 * strings (Publisher catalog: ["CPE","Free"]). Platform/pricing tags are skipped.
 * Returns null when nothing usable is found.
 */
function offerCategoryName(offer) {
  const cats = Array.isArray(offer?.categories) ? offer.categories : [];
  for (const c of cats) {
    const name = typeof c === "string" ? c : c?.name;
    if (name && !NON_GENRE.has(String(name).trim().toLowerCase())) {
      return String(name).trim();
    }
  }
  return null;
}

/**
 * Give a raw Publisher offer the same extra fields that bitlabsService.getOffers adds
 * to cache offers (type, provider, camelCase aliases). Original fields are never overridden.
 */
function normalizePublisherOffer(offer) {
  return {
    ...offer,
    // Publisher offers carry the icon as `icon` (string or {url}), not `icon_url`
    icon_url:
      offer.icon_url ||
      (typeof offer.icon === "string" ? offer.icon : offer.icon?.url) ||
      undefined,
    type: offer.type || "game",
    provider: offer.provider || "bitlabs",
    sdkProvider: offer.sdkProvider || "bitlabs",
    offerId: offer.offerId || offer.id?.toString() || offer.offer_id?.toString(),
    clickUrl: offer.clickUrl || offer.click_url || "",
    deepLink: offer.deepLink || offer.deep_link || offer.click_url || "",
    supportUrl: offer.supportUrl || offer.support_url || "",
    estimatedTime:
      offer.estimatedTime || offer.estimated_time || offer.duration || 0,
    sessionHours: offer.sessionHours || offer.session_hours || 0,
  };
}

/**
 * Find Bitlabs game offers by id. Cache first, then the Publisher catalog.
 * @param {Object} args
 * @param {string[]} args.ids - game ids to find
 * @param {string} [args.country]
 * @param {string[]} [args.devices]
 * @param {Object[]} [args.cacheQueries] - cache query params to try in order
 * @returns {Promise<{found: Object[], missing: string[], searched: number, sample: Object[]}>}
 */
async function findBitlabsGameOffers({
  ids,
  country = "US",
  devices,
  cacheQueries,
  refreshOnMiss = false,
}) {
  const idSet = new Set(ids.map((i) => String(i).trim()));
  const foundById = new Map();
  let searched = 0;
  let sample = [];
  let cacheError = null;

  const queries =
    cacheQueries && cacheQueries.length
      ? cacheQueries
      : [{ is_game: true, country, ...(devices ? { devices } : {}) }];

  const scan = (offers) => {
    searched += offers.length;
    if (sample.length === 0) sample = offers.slice(0, 5);
    resolveIds(offers, idSet, foundById);
  };

  // 1) Cache (current behaviour)
  for (const q of queries) {
    if (foundById.size === idSet.size) break;
    try {
      let offers = await bitlabsOfferCache.getOffers(q);
      scan(offers || []);
      if (
        foundById.size < idSet.size &&
        (refreshOnMiss || !offers || offers.length === 0)
      ) {
        offers = await bitlabsOfferCache.refreshOffers(q);
        scan(offers || []);
      }
    } catch (e) {
      cacheError = e;
      console.error(
        `[bitlabsGameLookup] cache query ${JSON.stringify(q)} failed:`,
        e.message
      );
    }
  }

  // 2) Publisher catalog for anything still missing
  let publisherError = null;
  let publisherOk = false;
  let publisherErrorMessage = null;
  if (foundById.size < idSet.size) {
    try {
      const result = await bitlabsService.getPublisherOffers({
        is_game: "true",
        type: "game",
        country,
        ...(devices ? { devices } : {}),
      });
      publisherOk = true;
      publisherErrorMessage = result?.error || null;
      const list = Array.isArray(result?.data) ? result.data : [];
      searched += list.length;
      if (sample.length === 0) sample = list.slice(0, 5);
      resolveIds(list, idSet, foundById, normalizePublisherOffer);
    } catch (e) {
      publisherError = e;
      console.error("[bitlabsGameLookup] publisher fallback failed:", e.message);
    }
  }

  // Nothing found and every source errored: surface the failure
  if (foundById.size === 0 && !publisherOk && (publisherError || cacheError)) {
    throw publisherError || cacheError;
  }

  // One offer is never returned twice (e.g. two requested ids hitting the same offer)
  const found = [...new Set(foundById.values())];
  const missing = [...idSet].filter((i) => !foundById.has(i));
  return { found, missing, searched, sample, publisherError: publisherErrorMessage };
}

module.exports = { findBitlabsGameOffers, offerCategoryName, normalizePublisherOffer, matchedId };
