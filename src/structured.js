/**
 * Extracts listing data from Facebook's structured JSON.
 * Walks the JSON blobs that Facebook embeds in <script type="application/json"> tags:
 *   - search results: GraphQL "relay preloader" payloads with __bbox.require nodes
 *     (MarketplaceSearchResult, MarketplaceListing, MarketplaceListingPrice, ...);
 *   - detail pages: marketplace_listing_details nodes;
 *   - bookmark-search payloads with a flat "listings" array.
 * Node references ({"__ref": "require:..."} or bare {"id", "__typename"}) are resolved through an index.
 */
import {
    asText,
    decodeJsonUri,
    firstNonEmpty,
    parseMileageToKm,
    parsePrice,
    splitLocationDistance,
} from './values.js';
import { buildListingUrl } from './urls.js';

// ---------------------------------------------------------------------------------------------
// Node index and resolution
// ---------------------------------------------------------------------------------------------

/** Indexes every typed node by its id (relay "require:" references point at these ids). */
export function indexNodes(root, into = new Map()) {
    const stack = [root];
    let budget = 400000;
    while (stack.length && budget-- > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        if (Array.isArray(current)) {
            for (const item of current) if (item && typeof item === 'object') stack.push(item);
            continue;
        }
        if (typeof current.id === 'string' && (current.__typename || current.__isEntity)) {
            if (!into.has(current.id)) into.set(current.id, current);
        }
        for (const key of Object.keys(current)) {
            const value = current[key];
            if (value && typeof value === 'object') stack.push(value);
        }
    }
    return into;
}

function stripRequire(id) {
    return typeof id === 'string' ? id.replace(/^require:/, '') : id;
}

/** Resolves a {"__ref": "require:X"} pointer or a bare {"id": "X", "__typename": "..."} stub. */
export function resolveRef(node, nodes) {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.__ref === 'string') {
        return nodes.get(stripRequire(node.__ref)) || null;
    }
    const keys = Object.keys(node);
    if (typeof node.id === 'string' && node.__typename && keys.length <= 3) {
        return nodes.get(stripRequire(node.id)) || node;
    }
    return node;
}

/** Follows a chain of references up to a few hops (e.g. result.listing_price -> ref -> node). */
function resolveDeep(node, nodes, hops = 3) {
    let current = node;
    for (let i = 0; i < hops; i++) {
        const next = resolveRef(current, nodes);
        if (!next || next === current) break;
        current = next;
    }
    return current;
}

// ---------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------

/**
 * Picks the largest image from a listing photo node:
 * { image: { uri, width, height, ... } } or { image: { uri, candidate_image_uri: [{uri,width,height}] } }.
 */
export function pickImage(photoNode) {
    if (!photoNode || typeof photoNode !== 'object') return null;
    const image = photoNode.image || photoNode;
    if (typeof image.uri !== 'string') return null;
    let best = { uri: image.uri, area: (Number(image.width) || 0) * (Number(image.height) || 0) };
    const candidates = Array.isArray(image.candidate_image_uri) ? image.candidate_image_uri : [];
    for (const candidate of candidates) {
        if (!candidate || typeof candidate.uri !== 'string') continue;
        const area = (Number(candidate.width) || 0) * (Number(candidate.height) || 0);
        if (area > best.area) best = { uri: candidate.uri, area };
    }
    return decodeJsonUri(best.uri);
}

// ---------------------------------------------------------------------------------------------
// Attributes (vehicle data lives here on Marketplace vehicle listings)
// ---------------------------------------------------------------------------------------------

function normalizeAttributeName(name) {
    return String(name).toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * Collects key/value attributes (name -> value) from MarketplaceListingAttribute nodes.
 * Typical payload shape: { __typename: "MarketplaceListingAttribute", name: "Satellite navigation system", value: "Yes" }.
 */
export function collectAttributes(roots) {
    const attrs = new Map();
    const seen = new Set();
    const stack = roots.filter(Boolean);
    let budget = 60000;
    while (stack.length && budget-- > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        if (Array.isArray(current)) {
            for (const item of current) if (item && typeof item === 'object') stack.push(item);
            continue;
        }
        const name = current.name || current.attribute_name || current.attribute_type_name;
        const value = current.value ?? current.value_text ?? current.value_string;
        if (typeof name === 'string' && (typeof value === 'string' || typeof value === 'number')) {
            const key = normalizeAttributeName(name);
            if (!attrs.has(key)) attrs.set(key, String(value));
        }
        for (const key of Object.keys(current)) {
            const child = current[key];
            if (child && typeof child === 'object' && key !== 'similar_listings') stack.push(child);
        }
    }
    return attrs;
}

function extractVehicle(attrs) {
    const make = firstNonEmpty(attrs.get('make'), attrs.get('vehicle_make'), attrs.get('brand'));
    const model = firstNonEmpty(attrs.get('model'), attrs.get('vehicle_model'));
    const mileage = firstNonEmpty(attrs.get('mileage'), attrs.get('vehicle_mileage'));
    let vin = firstNonEmpty(attrs.get('vin'), attrs.get('vehicle_vin'));
    if (vin) {
        const cleaned = vin.toUpperCase().replace(/[^A-Z0-9]/g, '');
        vin = /^[A-HJ-NPR-Z0-9]{17}$/.test(cleaned) ? cleaned : null;
    }
    return { make: make || null, model: model || null, mileage: mileage || null, vin: vin || null };
}

// ---------------------------------------------------------------------------------------------
// Location
// ---------------------------------------------------------------------------------------------

function locationFromNode(location) {
    if (!location || typeof location !== 'object') {
        const [loc, dist] = splitLocationDistance(typeof location === 'string' ? location : '');
        return { location: loc, distance: dist };
    }
    const text = firstNonEmpty(
        asText(location.reverse_geocode?.city_page?.display_name),
        asText(location.city_page?.display_name),
        asText(location.reverse_geocode?.city),
        asText(location.reverse_geocode?.city_page?.name),
        asText(location.display_name),
        asText(location.text),
    );
    const distanceText = firstNonEmpty(asText(location.distance?.text), asText(location.distance_text));
    const [loc, distFromText] = splitLocationDistance(text);
    return { location: loc, distance: distanceText || distFromText };
}

// ---------------------------------------------------------------------------------------------
// Listing -> output entry
// ---------------------------------------------------------------------------------------------

/** Builds a normalized listing entry from a MarketplaceListing node (+ optional extras). */
export function buildEntry(listing, extras = {}, nodes = new Map()) {
    if (!listing || typeof listing !== 'object') return null;
    const id = String(stripRequire(listing.id || extras.id || '')).toLowerCase();
    const title = firstNonEmpty(
        asText(listing.marketplace_listing_title),
        asText(listing.custom_title),
        asText(extras.title),
    );
    if (!id || !title) return null;

    // Price
    let price = null;
    let currency = null;
    let priceText = '';
    const priceNode = resolveDeep(extras.listingPrice ?? listing.listing_price, nodes);
    if (priceNode && typeof priceNode === 'object') {
        const formatted = firstNonEmpty(
            asText(priceNode.formatted_amount),
            asText(priceNode.formatted_amount_with_currency),
            asText(priceNode.formatted_price),
        );
        if (formatted) {
            const parsed = parsePrice(formatted);
            price = parsed.price;
            currency = parsed.currency;
            priceText = parsed.priceText;
        }
        if (!formatted && priceNode.amount !== undefined) {
            // Newer payloads: { amount: "1250.00", currency: "USD" }
            const amount = Number(String(priceNode.amount).replace(/[^\d.]/g, ''));
            if (Number.isFinite(amount)) {
                const symbol = currencyFor(priceNode.currency);
                price = amount;
                currency = priceNode.currency || symbol;
                priceText = `${symbol ? `${symbol}` : ''}${amount}`.trim();
            }
        }
        currency = currency || (priceText ? parsePrice(priceText).currency : null);
    }
    if (!priceText && listing.listing_price) {
        const parsed = parsePrice(asText(listing.listing_price));
        if (parsed.price !== null) {
            price = parsed.price;
            currency = parsed.currency;
            priceText = parsed.priceText;
        }
    }

    // Location & distance
    const fromLocation = locationFromNode(extras.location);
    const fromListing = locationFromNode(listing.location);
    const location = firstNonEmpty(fromLocation.location, fromListing.location);
    const distance = firstNonEmpty(fromLocation.distance, fromListing.distance);

    // Condition
    const condition = firstNonEmpty(
        asText(listing.condition),
        asText(listing.listing_condition),
        asText(listing.item_condition),
        asText(extras.condition),
    );

    // Seller
    const seller = extras.seller;
    let sellerName = null;
    if (seller && typeof seller === 'object') {
        sellerName = firstNonEmpty(asText(seller.name), asText(seller.marketplace_listing_creator?.name));
    }
    sellerName = sellerName || asText(extras.sellerName) || asText(listing.seller_name);

    // Posted date (Facebook shows relative times such as "2 hours ago")
    const postedDate = firstNonEmpty(
        asText(extras.postedDate),
        asText(listing.creation_time_text),
        asText(listing.creation_time_formatted),
        asText(listing.listing_creation_time_formatted),
    );

    // Image
    const imageUrl = firstNonEmpty(
        pickImage(listing.primary_listing_photo),
        pickImage(listing.primary_photo),
        extras.imageUrl ? decodeJsonUri(String(extras.imageUrl)) : null,
    );

    // Description
    const description = firstNonEmpty(
        asText(listing.redacted_description),
        asText(listing.listing_description),
        asText(extras.description),
    );

    // Vehicle data
    const isVehicleCategory = /vehicle/i.test(`${listing.category_name || ''} ${listing.category_id || ''} ${listing.marketplace_listing_category_id || ''}`);
    const vehicle = isVehicleCategory || listing.is_vehicle || listing.vehicle_details || listing.vehicle_info
        ? extractVehicle(collectAttributes([listing, listing.listing_attributes, listing.vehicle_details, listing.vehicle_info, extras.searchResult]))
        : { make: null, model: null, mileage: null, vin: null };

    return finalizeEntry({
        id,
        title,
        price,
        priceText,
        currency,
        location,
        distance,
        imageUrl,
        listingUrl: buildListingUrl(id),
        condition,
        sellerName,
        postedDate,
        isVehicle: Boolean(isVehicleCategory || listing.is_vehicle || vehicle.make || vehicle.model),
        make: vehicle.make,
        model: vehicle.model,
        mileage: vehicle.mileage,
        mileageKm: parseMileageToKm(vehicle.mileage),
        vin: vehicle.vin,
        description,
    });
}

const CURRENCY_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', RUB: '₽', INR: '₹', JPY: '¥', KZT: '₸', UAH: '₴', TRY: '₺', ILS: '₪', KRW: '₩', PHP: '₱', THB: '฿' };

function currencyFor(code) {
    return code && CURRENCY_SYMBOLS[String(code).toUpperCase()] ? CURRENCY_SYMBOLS[String(code).toUpperCase()] : null;
}

/** Normalizes optional fields: missing strings become null, isVehicle always boolean. */
export function finalizeEntry(entry) {
    return {
        id: String(entry.id),
        title: entry.title,
        price: entry.price === null || entry.price === undefined || Number.isNaN(entry.price) ? null : Number(entry.price),
        priceText: entry.priceText || '',
        currency: entry.currency || null,
        location: entry.location || null,
        distance: entry.distance || null,
        imageUrl: entry.imageUrl || null,
        listingUrl: entry.listingUrl || buildListingUrl(entry.id),
        condition: entry.condition || null,
        sellerName: entry.sellerName || null,
        postedDate: entry.postedDate || null,
        isVehicle: Boolean(entry.isVehicle),
        make: entry.make || null,
        model: entry.model || null,
        mileage: entry.mileage || null,
        mileageKm: entry.mileageKm ?? null,
        vin: entry.vin || null,
        description: entry.description || null,
    };
}

// ---------------------------------------------------------------------------------------------
// Relay payloads
// ---------------------------------------------------------------------------------------------

/**
 * Extracts listing entries and pagination from a GraphQL results payload (__bbox.require nodes).
 * Works for search results and category results.
 */
export function extractResultsFromRoot(root, nodes) {
    const entries = [];
    const seen = new Set();
    const pageInfo = { found: false };
    const urls = [];

    const addFromSearchResult = (node) => {
        const listing = resolveDeep(node.listing, nodes);
        if (!listing || typeof listing !== 'object') return;
        const entry = buildEntry(
            listing,
            {
                listingPrice: node.listing_price,
                seller: resolveDeep(node.seller || node.listing_seller, nodes),
                location: node.location,
                postedDate: asText(node.creation_time_text),
                condition: node.condition,
            },
            nodes,
        );
        if (entry && !seen.has(entry.id)) {
            seen.add(entry.id);
            entries.push(entry);
        }
    };

    // 1. MarketplaceSearchResult nodes (search + category pages)
    for (const node of nodes.values()) {
        if (node.__typename === 'MarketplaceSearchResult') {
            if (node.listing || node.listing_id) addFromSearchResult(node);
        }
    }

    // 2. For-You / feed style: {"listings": [ { listing: {...}, listing_price: {...}, ... } ]}
    const stack = [root];
    let budget = 400000;
    while (stack.length && budget-- > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        if (Array.isArray(current)) {
            for (const item of current) if (item && typeof item === 'object') stack.push(item);
            continue;
        }
        if (Array.isArray(current.listings) && current.listings.length && current.listings.every((l) => l && (l.listing || l.listing_id) && typeof l.listing !== 'string')) {
            for (const item of current.listings) addFromSearchResult(item);
        }
        if (current.page_info && typeof current.page_info === 'object' && ('end_cursor' in current.page_info || 'has_next_page' in current.page_info)) {
            pageInfo.found = true;
            pageInfo.has_next_page = Boolean(pageInfo.has_next_page || current.page_info.has_next_page);
            if (current.page_info.end_cursor) pageInfo.end_cursor = current.page_info.end_cursor;
            if (current.page_info.page_number !== undefined) pageInfo.page_number = Number(current.page_info.page_number) || pageInfo.page_number;
            if (current.page_info.unavailable_blocked_listing_count !== undefined) {
                pageInfo.unavailable_blocked_listing_count = Number(current.page_info.unavailable_blocked_listing_count) || 0;
            }
            if (current.count !== undefined && current.__typename && /SearchResult/.test(current.__typename)) pageInfo.count = Number(current.count) || 0;
        }
        if (Array.isArray(current.urls) && current.urls.every((u) => typeof u === 'string')) urls.push(...current.urls);
        for (const key of Object.keys(current)) {
            const value = current[key];
            if (value && typeof value === 'object' && key !== 'page_info') stack.push(value);
        }
    }

    // 3. "results": [ MarketplaceListing nodes ] without MarketplaceSearchResult wrappers
    if (!entries.length) {
        const scan = [root];
        while (scan.length && budget-- > 0) {
            const current = scan.pop();
            if (!current || typeof current !== 'object') continue;
            if (Array.isArray(current)) {
                for (const item of current) if (item && typeof item === 'object') scan.push(item);
                continue;
            }
            for (const key of ['results', 'listings', 'edges']) {
                const arr = current[key];
                if (!Array.isArray(arr)) continue;
                for (const item of arr) {
                    const candidate = resolveDeep(item.node || item.listing || item, nodes);
                    if (candidate && typeof candidate === 'object' && candidate.marketplace_listing_title) {
                        const entry = buildEntry(candidate, { listingPrice: candidate.listing_price }, nodes);
                        if (entry && !seen.has(entry.id)) {
                            seen.add(entry.id);
                            entries.push(entry);
                        }
                    }
                }
            }
            for (const key of Object.keys(current)) {
                const value = current[key];
                if (value && typeof value === 'object') scan.push(value);
            }
        }
    }

    return { entries, pageInfo, urls };
}

/** Walks any JSON value and yields objects that look like a Marketplace listing (detail or card). */
export function findListingNodes(root) {
    const found = [];
    const stack = [root];
    let budget = 400000;
    while (stack.length && budget-- > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        if (Array.isArray(current)) {
            for (const item of current) if (item && typeof item === 'object') stack.push(item);
            continue;
        }
        if (current.marketplace_listing_title !== undefined) found.push(current);
        for (const key of Object.keys(current)) {
            const value = current[key];
            if (value && typeof value === 'object') stack.push(value);
        }
    }
    return found;
}

/** Detail page payload: MarketplaceListing node with marketplace_listing_title. */
export function extractListingFromDetail(nodes) {
    let best = null;
    for (const node of nodes.values()) {
        if (node.marketplace_listing_title === undefined) continue;
        const score = (node.redacted_description || node.listing_price || node.listing_photos ? 2 : 1) + (node.__typename === 'MarketplaceListing' ? 2 : 0);
        if (!best || score > best.score) best = { node, score };
    }
    if (!best) return null;
    const node = best.node;
    return buildEntry(
        node,
        {
            listingPrice: node.listing_price,
            seller: node.marketplace_listing_creator || node.seller,
            location: node.location || node.listing_location,
            postedDate: node.creation_time_text || node.creation_time_formatted,
            condition: node.condition,
        },
        nodes,
    );
}
