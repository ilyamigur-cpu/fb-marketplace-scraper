/**
 * Request handlers and business logic: filtering, dataset pushes, pagination and monitor mode.
 */
import { Actor, log } from 'apify';
import { parseListingPage, parseResultsPage } from './parser.js';
import { buildNextPageUrl } from './urls.js';
import { finalizeEntry } from './structured.js';

// ---------------------------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------------------------

function normalizeCondition(value) {
    return String(value || '').trim().toLowerCase();
}

/** Condition filter: "new" matches New; "used" matches Used / Used - Like new; "refurbished" matches Refurbished. */
export function matchesCondition(item, condition) {
    const wanted = normalizeCondition(condition);
    if (!wanted || wanted === 'any') return true;
    const actual = normalizeCondition(item?.condition);
    if (!actual) return false;
    if (wanted === 'new') return actual === 'new';
    if (wanted === 'used') return actual.startsWith('used');
    if (wanted === 'refurbished') return actual.includes('refurbished');
    return true;
}

/** Price filter: when any price bound is set, listings without a price (e.g. Free) are dropped. */
export function matchesPrice(item, { minPrice = 0, maxPrice = 0 } = {}) {
    const hasBounds = Number(minPrice) > 0 || Number(maxPrice) > 0;
    if (!hasBounds) return true;
    const price = item?.price;
    if (price === null || price === undefined || Number.isNaN(Number(price))) return false;
    if (Number(minPrice) > 0 && Number(price) < Number(minPrice)) return false;
    if (Number(maxPrice) > 0 && Number(price) > Number(maxPrice)) return false;
    return true;
}

/** Full item filter against the normalized input config. */
export function passesFilters(item, config) {
    return matchesPrice(item, config) && matchesCondition(item, config.condition);
}

/** Filters an array of parsed items (exported for tests and offline use). */
export function filterItems(items, config) {
    return (items || []).filter((item) => passesFilters(item, config));
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

async function safeCharge(eventName) {
    try {
        await Actor.charge({ eventName });
    } catch (error) {
        log.debug(`Charging ${eventName} failed: ${error?.message || error}`);
    }
}

function withMeta(item, request) {
    return {
        ...finalizeEntry(item),
        scrapedAt: new Date().toISOString(),
        sourceUrl: request.url,
        sourceQuery: request.userData?.sourceQuery || '',
    };
}

// ---------------------------------------------------------------------------------------------
// Results handler
// ---------------------------------------------------------------------------------------------

/**
 * Creates the handler for search/category result pages: filters, deduplicates, pushes to the
 * dataset and enqueues the next page while the pagination limit is not reached.
 */
export function createResultsHandler({ config, state, dataset }) {
    return async ({ request, html, crawler }) => {
        const parsed = parseResultsPage(html);
        state.stats.pages += 1;

        if (parsed.loginWall) {
            state.stats.loginWalls += 1;
            log.warning(`Login wall on ${request.url}. Provide facebookCookies in the input to access Marketplace.`);
            return;
        }
        if (parsed.blocked) {
            state.stats.blocked += 1;
            log.warning(`Facebook blocked/checkpoint page on ${request.url}. Try Apify Proxy with a session pool.`);
            return;
        }

        for (const item of parsed.items) {
            if (state.savedCount >= config.maxItems) break;
            if (state.seen.has(item.id)) continue;
            if (!passesFilters(item, config)) continue;
            state.seen.add(item.id);
            await dataset.pushData(withMeta(item, request));
            state.savedCount += 1;
            state.stats.itemsSaved += 1;
            await safeCharge('item-scraped');
        }

        const page = Number(request.userData?.page) || 1;
        if (parsed.hasNextPage && parsed.cursor && page < config.maxPagesPerUrl && state.savedCount < config.maxItems) {
            const nextUrl = buildNextPageUrl(request.url, parsed.cursor, page + 1);
            if (nextUrl && !state.enqueued.has(nextUrl)) {
                state.enqueued.add(nextUrl);
                await crawler.addRequests([
                    {
                        url: nextUrl,
                        label: request.label,
                        userData: { ...request.userData, page: page + 1 },
                    },
                ]);
            }
        }
    };
}

// ---------------------------------------------------------------------------------------------
// Listing handler (startUrls that point at individual listings)
// ---------------------------------------------------------------------------------------------

export function createListingHandler({ config, state, dataset }) {
    return async ({ request, html }) => {
        const id = request.userData?.listingId;
        const entry = parseListingPage(html, id ? { id } : null);
        state.stats.pages += 1;
        if (!entry) {
            log.warning(`Could not parse listing page ${request.url}`);
            state.stats.failed += 1;
            return;
        }
        if (state.seen.has(entry.id) || state.savedCount >= config.maxItems) return;
        if (!passesFilters(entry, config)) return;
        state.seen.add(entry.id);
        await dataset.pushData(withMeta(entry, request));
        state.savedCount += 1;
        state.stats.itemsSaved += 1;
        await safeCharge('item-scraped');
    };
}

// ---------------------------------------------------------------------------------------------
// Monitor mode
// ---------------------------------------------------------------------------------------------

function describeChanges(previous, fresh) {
    const changes = [];
    if (!previous) return ['new'];
    if ((previous.price ?? null) !== (fresh.price ?? null) || (previous.priceText || '') !== (fresh.priceText || '')) {
        changes.push('price_changed');
    }
    if ((previous.title || '') !== (fresh.title || '')) changes.push('title_changed');
    if ((previous.description || '') !== (fresh.description || '')) changes.push('description_changed');
    return changes.length ? changes : ['unchanged'];
}

/**
 * Creates the handler for monitor mode: re-scrapes each tracked listing, compares it with the
 * snapshot from the previous run and pushes a report record.
 */
export function createMonitorHandler({ config, state, dataset, monitorState }) {
    return async ({ request, html }) => {
        const id = String(request.userData?.listingId || '').toLowerCase();
        state.stats.pages += 1;
        const previousRecord = monitorState[id] || null;
        const previous = previousRecord?.listing || null;

        const fresh = parseListingPage(html, previous ? { id } : { id });
        if (!fresh) {
            await dataset.pushData({
                id,
                listingUrl: request.userData?.listingUrl || null,
                status: 'unavailable',
                changes: ['unavailable'],
                previous: previous || null,
                current: null,
                checkedAt: new Date().toISOString(),
            });
            state.stats.failed += 1;
            return;
        }

        const changes = describeChanges(previous, fresh);
        const record = {
            id,
            listingUrl: fresh.listingUrl,
            title: fresh.title,
            price: fresh.price,
            priceText: fresh.priceText,
            currency: fresh.currency,
            status: 'ok',
            changes,
            previous: previous
                ? { title: previous.title, price: previous.price, priceText: previous.priceText, description: previous.description || null }
                : null,
            current: {
                title: fresh.title,
                price: fresh.price,
                priceText: fresh.priceText,
                description: fresh.description || null,
            },
            checkedAt: new Date().toISOString(),
        };
        monitorState[id] = { listing: finalizeEntry(fresh), checkedAt: record.checkedAt };
        await dataset.pushData(record);
        state.savedCount += 1;
        state.stats.itemsSaved += 1;
        await safeCharge('monitor-check');
    };
}
