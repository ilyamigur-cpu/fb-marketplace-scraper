/**
 * Pure input normalization for the Actor. Takes the raw Actor input (may be null/partial,
 * user supplied values are loose) and returns a fully populated, validated config object.
 * No network/dependency on the Apify SDK so it can be unit tested offline.
 */
import { classifyMarketplaceUrl, extractListingId, normalizeFacebookUrl } from './urls.js';

export const DEFAULT_MAX_ITEMS = 100;
export const DEFAULT_MAX_PAGES = 10;
export const DEFAULT_MAX_CONCURRENCY = 1;

const VALID_CONDITIONS = new Set(['any', 'new', 'used', 'refurbished']);
const VALID_SORTS = new Set(['relevance', 'price_low_to_high', 'price_high_to_low']);

function toInt(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    const parsed = Number.parseInt(String(value).replace(/[\s,$_]/g, ''), 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function toStringList(value) {
    if (!Array.isArray(value)) return [];
    return value
        .map((item) => (typeof item === 'string' ? item.trim() : item && typeof item.url === 'string' ? item.url.trim() : ''))
        .filter(Boolean);
}

/**
 * @param {Record<string, any>} raw
 */
export function normalizeInput(raw = {}) {
    const input = raw && typeof raw === 'object' ? raw : {};

    const searchQueries = toStringList(input.searchQueries);
    const startUrlStrings = toStringList(input.startUrls);
    const startUrls = [];
    const warnings = [];
    for (const candidate of startUrlStrings) {
        const normalized = normalizeFacebookUrl(candidate);
        if (!normalized) {
            warnings.push(`Skipping startUrl "${candidate}": not a Facebook URL`);
            continue;
        }
        startUrls.push(normalized.toString());
    }

    const location = typeof input.location === 'string' ? input.location.trim() : '';

    const rawMinPrice = toInt(input.minPrice, 0);
    const rawMaxPrice = toInt(input.maxPrice, 0);
    const minPrice = Math.max(0, rawMinPrice);
    let maxPrice = Math.max(0, rawMaxPrice);
    if (maxPrice > 0 && minPrice > maxPrice) {
        warnings.push(`minPrice (${minPrice}) is greater than maxPrice (${maxPrice}); ignoring maxPrice`);
        maxPrice = 0;
    }

    const radiusKm = Math.max(0, toInt(input.radiusKm, 0));

    const condition = VALID_CONDITIONS.has(String(input.condition)) ? String(input.condition) : 'any';
    const sortBy = VALID_SORTS.has(String(input.sortBy)) ? String(input.sortBy) : 'relevance';

    const maxItems = Math.max(1, toInt(input.maxItems, DEFAULT_MAX_ITEMS));
    const maxPagesPerUrl = Math.max(1, toInt(input.maxPagesPerUrl, DEFAULT_MAX_PAGES));
    const maxConcurrency = Math.max(1, Math.min(16, toInt(input.maxConcurrency, DEFAULT_MAX_CONCURRENCY)));

    const proxyConfiguration =
        input.proxyConfiguration && typeof input.proxyConfiguration === 'object'
            ? input.proxyConfiguration
            : { useApifyProxy: false };

    const facebookCookies = typeof input.facebookCookies === 'string' ? input.facebookCookies.trim() : '';

    const monitorMode = input.monitorMode === true;
    const trackedListingIds = [];
    for (const item of toStringList(input.trackedListingIds)) {
        const id = extractListingId(item) || classifyMarketplaceUrl(item).listingId || null;
        if (id && !trackedListingIds.includes(id)) trackedListingIds.push(id);
    }

    return {
        searchQueries,
        startUrls,
        location,
        minPrice,
        maxPrice,
        radiusKm,
        condition,
        sortBy,
        maxItems,
        maxPagesPerUrl,
        maxConcurrency,
        proxyConfiguration,
        facebookCookies,
        monitorMode,
        trackedListingIds,
        warnings,
    };
}
