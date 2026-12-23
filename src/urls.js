/**
 * Pure URL helpers for Facebook Marketplace. No network, no side effects, easy to unit test.
 */

export const FACEBOOK_ORIGIN = 'https://www.facebook.com';
export const MARKETPLACE_CATEGORY = 'marketplace/category';

/** Facebook's Marketplace sort values (the `sortBy` query parameter). */
export const SORT_VALUES = {
    relevance: '',
    price_low_to_high: 'PRICE_ASC',
    price_high_to_low: 'PRICE_DESC',
};

/**
 * Parses a Facebook URL written by a user. Accepts absolute URLs, protocol-relative and
 * scheme-less links (www.facebook.com/...), normalizes to https and www.
 * Returns null for anything that is not a facebook.com host.
 */
export function normalizeFacebookUrl(raw) {
    if (typeof raw !== 'string') return null;
    let value = raw.trim();
    if (!value) return null;
    if (value.startsWith('//')) value = `https:${value}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;

    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (!isFacebookHost(url.hostname)) return null;
    url.protocol = 'https:';
    url.hostname = 'www.facebook.com';
    url.port = '';
    url.hash = '';
    return url;
}

export function isFacebookHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'facebook.com' || host.endsWith('.facebook.com');
}

/** Turns "efgh1234" or ".../item/efgh1234/" or a full listing URL into "efgh1234". */
export function extractListingId(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!text) return null;
    const isBareId = /^\d{5,}$/.test(text) || (/^[a-z0-9]{8,}$/i.test(text) && !text.includes('/') && !text.includes('.'));
    if (isBareId) return text.toLowerCase();
    const match = text.match(/\/marketplace\/item\/([^/?#]+)/i) || text.match(/[?&]item_id=([^&#]+)/i);
    return match ? match[1].toLowerCase() : null;
}

/**
 * Builds the "next page" URL of a Marketplace results page.
 *
 * @param {string} currentUrl - URL that was just fetched.
 * @param {string|null} cursor - cursor string of the next page (from pagination.next_cursor).
 * @returns {string|null}
 */
export function buildNextPageUrl(currentUrl, cursor, pageNumber = 2) {
    if (!cursor) return null;
    let url;
    try {
        url = new URL(currentUrl);
    } catch {
        return null;
    }
    url.searchParams.set('cursor', cursor);
    url.searchParams.set('page', String(pageNumber));
    url.hash = '';
    return url.toString();
}

/** Canonical URL of a listing: https://www.facebook.com/marketplace/item/<id>/ */
export function buildListingUrl(id) {
    return `${FACEBOOK_ORIGIN}/marketplace/item/${encodeURIComponent(id)}/`;
}

/** Canonical base URL of a category page: https://www.facebook.com/marketplace/category/<slug> */
export function buildCategoryUrl(slug) {
    return `${FACEBOOK_ORIGIN}/${MARKETPLACE_CATEGORY}/${encodeURIComponent(slug)}`;
}

/**
 * Classifies a URL: 'results' (search or category results), 'listing' or 'other'.
 * `categorySlug` is set only for clean category URLs; category pages that carry a
 * pagination cursor are still "results" and keep their original URL.
 */
export function classifyMarketplaceUrl(rawUrl) {
    const url = normalizeFacebookUrl(rawUrl);
    if (!url) return { kind: 'other', url: null };
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] !== 'marketplace') return { kind: 'other', url: url.toString() };
    if (segments[1] === 'item' && segments[2]) {
        return { kind: 'listing', listingId: segments[2].toLowerCase(), url: url.toString() };
    }
    if (segments[1] === 'category' && segments[2]) return { kind: 'results', categorySlug: segments[2].toLowerCase(), url: url.toString() };
    if (segments[1] === 'search') return { kind: 'results', url: url.toString() };
    return { kind: 'other', url: url.toString() };
}

/**
 * Builds search URL for query from the input.
 * @param {{query: string, location?: string, minPrice?: number, maxPrice?: number, radiusKm?: number, sortBy?: string}} options
 */
export function buildSearchUrl({ query, location, minPrice, maxPrice, radiusKm, sortBy }) {
    const url = new URL(`${FACEBOOK_ORIGIN}/marketplace/search/`);
    url.searchParams.set('query', query);
    if (location) url.searchParams.set('location', location);
    if (Number(minPrice) > 0) url.searchParams.set('minPrice', String(minPrice));
    if (Number(maxPrice) > 0) url.searchParams.set('maxPrice', String(maxPrice));
    if (Number(radiusKm) > 0) url.searchParams.set('radius', String(radiusKm));
    const sort = SORT_VALUES[sortBy];
    if (sort) url.searchParams.set('sortBy', sort);
    return url.toString();
}

/**
 * Re-uses filters from the input on a user supplied search URL, but never overwrites
 * filters the URL already carries itself.
 */
export function applyFiltersToUrl(rawUrl, filters = {}) {
    const url = normalizeFacebookUrl(rawUrl);
    if (!url) return null;

    for (const [key, value] of [
        ['query', filters.query],
        ['location', filters.location],
        ['minPrice', Number(filters.minPrice) > 0 ? String(filters.minPrice) : null],
        ['maxPrice', Number(filters.maxPrice) > 0 ? String(filters.maxPrice) : null],
        ['radius', Number(filters.radiusKm) > 0 ? String(filters.radiusKm) : null],
        ['sortBy', SORT_VALUES[filters.sortBy] || null],
    ]) {
        if (value && !url.searchParams.has(key)) url.searchParams.set(key, value);
    }
    return url.toString();
}
