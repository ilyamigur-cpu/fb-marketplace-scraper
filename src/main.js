/**
 * Entry point of the Facebook Marketplace Scraper Actor.
 *
 * Flow: read input -> normalize -> build requests -> run CheerioCrawler -> (monitor mode: save state).
 * All parsing lives in parser.js, all filtering/persistence in actions.js, all network in facebook.js.
 */
import { Actor, log } from 'apify';
import { normalizeInput } from './input.js';
import {
    applyFiltersToUrl,
    buildListingUrl,
    buildSearchUrl,
    classifyMarketplaceUrl,
} from './urls.js';
import { runCrawler } from './facebook.js';
import {
    createListingHandler,
    createMonitorHandler,
    createResultsHandler,
} from './actions.js';

await Actor.init();

try {
    const rawInput = (await Actor.getInput()) || {};
    const config = normalizeInput(rawInput);
    for (const warning of config.warnings) log.warning(warning);

    const dataset = await Actor.openDataset();
    const state = {
        seen: new Set(),
        enqueued: new Set(),
        savedCount: 0,
        stats: { pages: 0, itemsSaved: 0, failed: 0, loginWalls: 0, blocked: 0 },
    };

    const requests = [];
    let handler;

    if (config.monitorMode) {
        // ------------------------------------------------------------------ monitor mode
        if (!config.trackedListingIds.length) {
            throw new Error('Monitor mode is on but "trackedListingIds" is empty.');
        }
        const monitorState = (await Actor.getValue('monitor-state')) || {};
        for (const id of config.trackedListingIds) {
            const listingUrl = buildListingUrl(id);
            requests.push({
                url: listingUrl,
                label: 'MONITOR',
                userData: { listingId: id, listingUrl, page: 1, sourceQuery: 'monitor' },
            });
        }
        log.info(`Monitor mode: checking ${requests.length} tracked listing(s)`);
        handler = createMonitorHandler({ config, state, dataset, monitorState });
        await runCrawler({ input: config, requests, handler });
        await Actor.setValue('monitor-state', monitorState);
    } else {
        // ------------------------------------------------------------------ scrape mode
        for (const query of config.searchQueries) {
            requests.push({
                url: buildSearchUrl({
                    query,
                    location: config.location,
                    minPrice: config.minPrice,
                    maxPrice: config.maxPrice,
                    radiusKm: config.radiusKm,
                    sortBy: config.sortBy,
                }),
                label: 'RESULTS',
                userData: { page: 1, sourceQuery: query },
            });
        }

        for (const startUrl of config.startUrls) {
            const classified = classifyMarketplaceUrl(startUrl);
            if (classified.kind === 'listing') {
                requests.push({
                    url: classified.url,
                    label: 'LISTING',
                    userData: { listingId: classified.listingId, page: 1, sourceQuery: 'startUrl' },
                });
            } else if (classified.kind === 'results') {
                const url =
                    applyFiltersToUrl(classified.url, {
                        location: config.location,
                        minPrice: config.minPrice,
                        maxPrice: config.maxPrice,
                        radiusKm: config.radiusKm,
                        sortBy: config.sortBy,
                    }) || classified.url;
                requests.push({
                    url,
                    label: 'RESULTS',
                    userData: { page: 1, sourceQuery: classified.categorySlug || 'startUrl' },
                });
            } else {
                log.warning(`Skipping startUrl ${startUrl}: not a Marketplace results or listing page`);
            }
        }

        if (!requests.length) {
            throw new Error('Nothing to scrape: fill "searchQueries" or "startUrls" (or enable monitor mode).');
        }

        const resultsHandler = createResultsHandler({ config, state, dataset });
        const listingHandler = createListingHandler({ config, state, dataset });
        handler = async (context) =>
            context.request.label === 'LISTING' ? listingHandler(context) : resultsHandler(context);

        log.info(`Scrape mode: ${requests.length} start request(s), maxItems=${config.maxItems}`);
        await runCrawler({ input: config, requests, handler });
    }

    const summary = { ...state.stats, savedCount: state.savedCount, mode: config.monitorMode ? 'monitor' : 'scrape' };
    await Actor.setValue('SUMMARY', summary);
    log.info(
        `Done: ${state.stats.itemsSaved} item(s) saved, ${state.stats.pages} page(s) fetched, ` +
            `${state.stats.loginWalls} login wall(s), ${state.stats.blocked} block(s), ${state.stats.failed} failure(s)`,
    );
    if (state.stats.loginWalls) {
        log.warning('Marketplace showed a login wall. Pass logged-in Facebook cookies in "facebookCookies" (and use Apify Proxy).');
    }
} catch (error) {
    log.exception(error, 'Actor failed');
    await Actor.fail(`Facebook Marketplace scrape failed: ${error?.message || error}`);
} finally {
    await Actor.exit();
}
