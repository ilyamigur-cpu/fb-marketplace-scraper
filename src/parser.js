/**
 * Parser for Facebook Marketplace result pages and listing detail pages.
 *
 * Strategy (independent of Facebook's obfuscated CSS class names):
 *   1. Structured JSON embedded in <script type="application/json"> tags (relay "preloader" payloads:
 *      MarketplaceSearchResult / MarketplaceListing nodes on results pages, marketplace_listing_details
 *      on detail pages). See structured.js.
 *   2. DOM fallback: cards are anchors a[href*="/marketplace/item/<id>"], the visible price/location
 *      lines are short leaf <span> elements inside the card.
 *
 * Everything here is pure: HTML string in, plain objects out. No I/O, no network.
 */
import * as cheerio from 'cheerio';
import { extractListingFromDetail, extractResultsFromRoot, indexNodes } from './structured.js';
import { buildListingUrl, classifyMarketplaceUrl, normalizeFacebookUrl } from './urls.js';
import { cleanText, firstNonEmpty, parsePrice, splitLocationDistance } from './values.js';

const ITEM_HREF_RE = /\/marketplace\/item\/([^/?#]+)/i;

// ---------------------------------------------------------------------------------------------
// JSON blobs
// ---------------------------------------------------------------------------------------------

/** Parses JSON embedded in a script body, tolerating Facebook's trailing ";" / "relay" markers. */
function tryParseJson(raw, mentioned) {
    try {
        return JSON.parse(raw);
    } catch {
        /* fall through */
    }
    // Relay preloaders are sometimes wrapped in a function call: requireLazy([...], function(require, ...){ ... })
    // In that case only the JSON-like object literals are useful and we skip the blob (rare).
    if (mentioned) {
        const end = raw.lastIndexOf('}');
        if (end > 0) {
            try {
                return JSON.parse(raw.slice(0, end + 1));
            } catch {
                /* ignore */
            }
        }
    }
    return undefined;
}

/** Returns parsed JSON values of all Marketplace-related <script> tags. */
export function extractJsonBlobs($) {
    const blobs = [];
    $('script').each((_, el) => {
        const type = ($(el).attr('type') || '').toLowerCase();
        const raw = ($(el).html() || '').trim();
        if (raw.length < 20) return;
        const isJsonType = type === 'application/json' || type === 'application/ld+json';
        const mentioned = raw.includes('marketplace_listing_title') || raw.includes('MarketplaceSearchResult') || raw.includes('marketplace_search_result');
        if (!isJsonType && !mentioned) return;
        if (!isJsonType && !raw.startsWith('{') && !raw.startsWith('[')) return;
        const parsed = tryParseJson(raw, mentioned);
        if (parsed && typeof parsed === 'object') blobs.push(parsed);
    });
    return blobs;
}

// ---------------------------------------------------------------------------------------------
// DOM fallback
// ---------------------------------------------------------------------------------------------

const PRICE_LINE_RE = /^(?:[$€£₽¥₹]|[$€£₽¥₹]\s?)\d[\d\s.,]*$|^\d[\d\s.,]*\s?[$€£₽¥₹]$|^(?:free|бесплатно)$/i;

/** Short visible lines of a card (leaf spans / leaf link text), in document order. */
function cardLines($, card) {
    const lines = [];
    card.find('span, div').each((_, el) => {
        const el$ = $(el);
        if (el$.children().length > 0) return;
        const text = cleanText(el$.text());
        if (text && text.length >= 1 && text.length <= 120) lines.push(text);
    });
    return lines;
}

function parseCardDom($, anchor) {
    const href = anchor.attr('href') || '';
    const idMatch = href.match(ITEM_HREF_RE);
    if (!idMatch) return null;
    const id = idMatch[1].toLowerCase();

    // The card is the closest ancestor that holds the item link, an image and some text.
    let card = null;
    anchor.parents().each((_, el) => {
        const el$ = $(el);
        if (!card && el$.find('img').length > 0 && el$.find(`a[href*="/marketplace/item/${id}"]`).length === 1) card = el$;
    });
    if (!card) return null;
    const text = cleanText(card.text());
    if (text.length < 3 || text.length > 4000) return null;

    const img = card.find('img').first();
    const imageUrl = firstNonEmpty(img.attr('src'), img.attr('data-src'));

    const lines = cardLines($, card);
    const priceText = lines.find((line) => PRICE_LINE_RE.test(line)) || '';
    const parsedPrice = parsePrice(priceText);

    // Title: Facebook names the listing link through aria-label / image alt; otherwise the
    // non-price lines are [title, location · distance, seller, date].
    const informational = lines.filter((line) => line !== priceText && !/^photo of|^image may contain/i.test(line));
    const explicitTitle = firstNonEmpty(anchor.attr('aria-label'), img.attr('alt'));
    const rest = explicitTitle ? informational : informational.slice(1);
    const title = firstNonEmpty(explicitTitle, informational[0]);
    if (!title) return null;

    let location = null;
    let distance = null;
    let sellerName = null;
    let postedDate = null;
    for (const line of rest) {
        if (line === title) continue;
        const [loc, dist] = splitLocationDistance(line);
        if (!location && (dist || line.includes(','))) {
            location = loc;
            distance = dist;
            continue;
        }
        if (!distance && /\d[\d.,]*\s*(mi|km|miles?|kilometers?)\b/i.test(line)) {
            distance = line;
            continue;
        }
        if (!postedDate && /\b(ago|just now|yesterday)\b/i.test(line)) postedDate = line;
        else if (!sellerName && !line.includes(',')) sellerName = line;
        else if (!location && !postedDate) location = line;
    }

    return {
        id,
        title,
        price: parsedPrice.price,
        priceText: parsedPrice.priceText,
        currency: parsedPrice.currency,
        location,
        distance,
        imageUrl,
        listingUrl: buildListingUrl(id),
        condition: null,
        sellerName,
        postedDate,
        isVehicle: false,
        make: null,
        model: null,
        mileage: null,
        mileageKm: null,
        vin: null,
        description: null,
    };
}

function parseCardsDom($) {
    const seen = new Set();
    const items = [];
    $('a[href*="/marketplace/item/"]').each((_, el) => {
        const entry = parseCardDom($, $(el));
        if (!entry || seen.has(entry.id)) return;
        seen.add(entry.id);
        items.push(entry);
    });
    return items;
}

// ---------------------------------------------------------------------------------------------
// Block / login wall detection
// ---------------------------------------------------------------------------------------------

export function looksLikeLoginWall(html) {
    const text = String(html || '');
    const hasLoginForm = /id="login_form"|name="login_form"|action="\/login\/|You must log in to continue|isn’t available right now|Log into Facebook/i.test(text);
    const hasMarketplaceData = /MarketplaceSearchResult|marketplace_listing_title|\/marketplace\/item\//i.test(text);
    return hasLoginForm && !hasMarketplaceData;
}

export function looksLikeCheckpointOrBlock(html) {
    const text = String(html || '');
    const signals = /\/checkpoint\/|temporarily blocked|You’re Temporarily Blocked|You're Temporarily Blocked|captcha|security check|confirm your identity/i;
    const hasMarketplaceData = /MarketplaceSearchResult|marketplace_listing_title|\/marketplace\/item\//i.test(text);
    return signals.test(text) && !hasMarketplaceData;
}

/** Classifies a response body: 'ok' | 'login' | 'blocked' | 'empty'. */
export function detectPageState(html, parsed = null) {
    const text = String(html || '');
    if (parsed && (parsed.items.length > 0 || parsed.pageInfo.found)) return 'ok';
    if (looksLikeLoginWall(text)) return 'login';
    if (looksLikeCheckpointOrBlock(text)) return 'blocked';
    // A redirected or soft login page: Facebook sends logged-out users to the login form page.
    if (/\/login\/?\?|login\.php|reg\/\?next=/i.test(text) && text.length < 200000) return 'login';
    return parsed && parsed.items.length ? 'ok' : 'empty';
}

// ---------------------------------------------------------------------------------------------
// Public API: results page
// ---------------------------------------------------------------------------------------------

/**
 * Parses a Marketplace search or category results page.
 * @param {string} html
 * @returns {{ items: any[], pageInfo: object, cursor: string|null, hasNextPage: boolean, nextUrls: string[], source: string, loginWall: boolean, blocked: boolean }}
 */
export function parseResultsPage(html) {
    const $ = cheerio.load(String(html || ''));
    const blobs = extractJsonBlobs($);

    const nodes = new Map();
    for (const blob of blobs) indexNodes(blob, nodes);

    const items = [];
    const seen = new Set();
    const pageInfo = { found: false, has_next_page: false, end_cursor: null, page_number: null, unavailable_blocked_listing_count: 0, count: 0 };
    const nextUrls = [];

    for (const blob of blobs) {
        const result = extractResultsFromRoot(blob, nodes);
        for (const entry of result.entries) {
            if (seen.has(entry.id)) continue;
            seen.add(entry.id);
            items.push(entry);
        }
        for (const key of Object.keys(result.pageInfo)) {
            if (key === 'found') continue;
            const value = result.pageInfo[key];
            if (value === undefined || value === null) continue;
            if (key === 'has_next_page') pageInfo.has_next_page = pageInfo.has_next_page || Boolean(value);
            else if (key === 'end_cursor') pageInfo.end_cursor = pageInfo.end_cursor || value;
            else if (key === 'unavailable_blocked_listing_count') pageInfo[key] = Math.max(pageInfo[key], Number(value) || 0);
            else if (pageInfo[key] === null || pageInfo[key] === 0) pageInfo[key] = value;
        }
        if (result.pageInfo.found) pageInfo.found = true;
        for (const url of result.urls) nextUrls.push(url);
    }

    let source = items.length ? 'preloader' : 'none';
    if (!items.length) {
        const domItems = parseCardsDom($);
        if (domItems.length) {
            items.push(...domItems);
            source = 'dom';
        }
    }

    const parsed = {
        items,
        pageInfo,
        cursor: pageInfo.has_next_page ? pageInfo.end_cursor : null,
        hasNextPage: Boolean(pageInfo.has_next_page && pageInfo.end_cursor),
        // URLs Facebook returned as candidate follow-ups (kept only if they are Facebook Marketplace URLs).
        nextUrls: [...new Set(nextUrls.map((u) => normalizeFacebookUrl(u)?.toString()).filter(Boolean))],
        source,
        loginWall: false,
        blocked: false,
    };
    const state = detectPageState(html, parsed);
    parsed.loginWall = state === 'login';
    parsed.blocked = state === 'blocked';
    if (parsed.loginWall || parsed.blocked) {
        parsed.items = [];
        parsed.hasNextPage = false;
    }
    return parsed;
}

// ---------------------------------------------------------------------------------------------
// Public API: listing detail page
// ---------------------------------------------------------------------------------------------

/**
 * Parses a listing page (monitor mode / direct listing URL) and merges it over `base` data
 * that is already known about the listing (e.g. from a previous run).
 */
export function parseListingPage(html, base = null) {
    const $ = cheerio.load(String(html || ''));
    const blobs = extractJsonBlobs($);
    const nodes = new Map();
    for (const blob of blobs) indexNodes(blob, nodes);

    let entry = extractListingFromDetail(nodes);
    if (!entry && nodes.size) {
        // Light payloads sometimes only carry the node without its photos/price wrapper; take the
        // first title-bearing node under the listing's own id.
        const seenIds = [...new Set((base?.id ? [base.id] : []).concat([...nodes.keys()].filter((k) => nodes.get(k).marketplace_listing_title !== undefined)))];
        for (const id of seenIds) {
            const node = nodes.get(id);
            if (!node || node.marketplace_listing_title === undefined) continue;
            entry = extractListingFromDetail(new Map([[id, node]]));
            if (entry) break;
        }
    }

    if (!entry) {
        // DOM fallback: h1 = title, canonical link = id, first price-looking span = price.
        const title = firstNonEmpty(
            cleanText($('h1').first().text()),
            cleanText($('meta[property="og:title"]').attr('content')).replace(/\s*\|\s*Facebook Marketplace.*$/i, ''),
            cleanText($('title').first().text()).replace(/\s*\|\s*Facebook.*$/i, ''),
        );
        const canonical = $('link[rel="canonical"]').attr('href') || '';
        const id = base?.id || canonical.match(ITEM_HREF_RE)?.[1]?.toLowerCase() || null;
        const pageText = cleanText($('body').text());
        if (!title || !id || !/marketplace/i.test(pageText)) return null;
        let priceText = '';
        $('span').each((_, el) => {
            if (priceText) return;
            const el$ = $(el);
            if (el$.children().length > 0) return;
            const text = cleanText(el$.text());
            if (text.length <= 24 && PRICE_LINE_RE.test(text)) priceText = text;
        });
        const parsedPrice = parsePrice(priceText);
        entry = {
            id,
            title,
            price: parsedPrice.price,
            priceText: parsedPrice.priceText,
            currency: parsedPrice.currency,
            location: null,
            distance: null,
            imageUrl: cleanText($('meta[property="og:image"]').attr('content')) || null,
            listingUrl: buildListingUrl(id),
            condition: null,
            sellerName: null,
            postedDate: null,
            isVehicle: false,
            make: null,
            model: null,
            mileage: null,
            mileageKm: null,
            vin: null,
            description: cleanText($('meta[property="og:description"]').attr('content')) || null,
        };
    }

    if (base) entry = mergeListing(base, entry);
    return entry;
}

/** Merges a freshly parsed listing over the previous known data (fresh non-null values win). */
export function mergeListing(base, fresh) {
    const merged = { ...base };
    for (const key of Object.keys(fresh)) {
        const value = fresh[key];
        if (value !== null && value !== undefined && value !== '') merged[key] = value;
    }
    if (base?.id) merged.id = base.id;
    return merged;
}

export { classifyMarketplaceUrl };
