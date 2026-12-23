/**
 * Offline tests for the Facebook Marketplace scraper. No network: fixtures are inline HTML.
 * Run with: npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseMileageToKm, parsePrice, splitLocationDistance } from '../src/values.js';
import { buildNextPageUrl, buildSearchUrl, classifyMarketplaceUrl, extractListingId } from '../src/urls.js';
import { normalizeInput } from '../src/input.js';
import { parseListingPage, parseResultsPage } from '../src/parser.js';
import { matchesCondition, matchesPrice } from '../src/actions.js';

const RESULTS_HTML = `<!DOCTYPE html><html><head><title>Marketplace</title></head><body>
<script type="application/json">${JSON.stringify({
    require: [
        { __typename: 'MarketplaceSearchResult', id: 'r1', listing: { __ref: 'require:l1' }, listing_price: { __ref: 'require:p1' } },
        { __typename: 'MarketplaceListing', id: 'l1', marketplace_listing_title: 'iPhone 13', location: { reverse_geocode: { city_page: { display_name: 'Austin, Texas' } } } },
        { __typename: 'MarketplaceListingPrice', id: 'p1', formatted_amount: '$450' },
    ],
    page_info: { end_cursor: 'CURSOR1', has_next_page: true, page_number: 1 },
})}</script>
</body></html>`;

const RESULTS_DOM_HTML = `<!DOCTYPE html><html><body>
<div id="card">
  <a href="/marketplace/item/1234567890/"><img src="https://scontent.example/i.jpg" alt=""></a>
  <span>Vintage bike</span>
  <span>$120</span>
  <span>Austin, TX \u00b7 5 mi away</span>
</div>
</body></html>`;

const LOGIN_WALL_HTML = `<!DOCTYPE html><html><body>
<form id="login_form" action="/login/" method="post"><input name="email"></form>
<p>You must log in to continue.</p>
</body></html>`;

const LISTING_HTML = `<!DOCTYPE html><html><head><title>Sofa | Facebook</title></head><body>
<script type="application/json">${JSON.stringify({
    __typename: 'MarketplaceListing',
    id: '999000111',
    marketplace_listing_title: 'Sofa',
    listing_price: { formatted_amount: '$75' },
    condition: 'Used - Good',
    redacted_description: { text: 'Good condition sofa, pickup only' },
})}</script>
</body></html>`;

test('parsePrice handles thousands, decimals, symbols and Free', () => {
    assert.equal(parsePrice('$1,250').price, 1250);
    assert.equal(parsePrice('\u20ac1.250').price, 1250);
    assert.equal(parsePrice('12,50').price, 12.5);
    assert.equal(parsePrice('1 250 \u20bd').price, 1250);
    assert.equal(parsePrice('1 250 \u20bd').currency, '\u20bd');
    assert.deepEqual(parsePrice('Free'), { price: 0, currency: null, priceText: 'Free' });
    assert.equal(parsePrice('').price, null);
});

test('splitLocationDistance separates city and distance', () => {
    assert.deepEqual(splitLocationDistance('Austin, Texas \u00b7 5.2 mi away'), ['Austin, Texas', '5.2 mi away']);
    assert.deepEqual(splitLocationDistance('Berlin 8 km'), ['Berlin', '8 km']);
    assert.deepEqual(splitLocationDistance('Paris'), ['Paris', null]);
});

test('parseMileageToKm converts miles to kilometres', () => {
    assert.equal(parseMileageToKm('12,500 miles'), 20117);
    assert.equal(parseMileageToKm('45 000 km'), 45000);
    assert.equal(parseMileageToKm(''), null);
});

test('buildSearchUrl carries query and filters', () => {
    const url = new URL(buildSearchUrl({ query: 'bike', minPrice: 100, maxPrice: 500, radiusKm: 25, sortBy: 'price_low_to_high' }));
    assert.equal(url.pathname, '/marketplace/search/');
    assert.equal(url.searchParams.get('query'), 'bike');
    assert.equal(url.searchParams.get('minPrice'), '100');
    assert.equal(url.searchParams.get('maxPrice'), '500');
    assert.equal(url.searchParams.get('radius'), '25');
    assert.equal(url.searchParams.get('sortBy'), 'PRICE_ASC');
});

test('extractListingId and classifyMarketplaceUrl', () => {
    assert.equal(extractListingId('https://www.facebook.com/marketplace/item/1234567890/?ref=search'), '1234567890');
    assert.equal(extractListingId('1234567890'), '1234567890');
    assert.equal(classifyMarketplaceUrl('https://www.facebook.com/marketplace/category/electronics').kind, 'results');
    assert.equal(classifyMarketplaceUrl('https://www.facebook.com/marketplace/item/42/').kind, 'listing');
    assert.equal(classifyMarketplaceUrl('https://example.com/x').kind, 'other');
});

test('buildNextPageUrl adds cursor and page number', () => {
    const next = new URL(buildNextPageUrl('https://www.facebook.com/marketplace/search/?query=bike', 'CUR1', 2));
    assert.equal(next.searchParams.get('query'), 'bike');
    assert.equal(next.searchParams.get('cursor'), 'CUR1');
    assert.equal(next.searchParams.get('page'), '2');
    assert.equal(buildNextPageUrl('https://www.facebook.com/marketplace/search/', null), null);
});

test('normalizeInput fills defaults', () => {
    const config = normalizeInput({});
    assert.equal(config.maxItems, 100);
    assert.equal(config.maxPagesPerUrl, 10);
    assert.equal(config.maxConcurrency, 1);
    assert.equal(config.condition, 'any');
    assert.equal(config.sortBy, 'relevance');
    assert.deepEqual(config.searchQueries, []);
    assert.deepEqual(config.warnings, []);
    assert.equal(config.monitorMode, false);
});

test('normalizeInput drops a maxPrice below minPrice and warns', () => {
    const config = normalizeInput({ minPrice: 500, maxPrice: 100 });
    assert.equal(config.minPrice, 500);
    assert.equal(config.maxPrice, 0);
    assert.equal(config.warnings.length, 1);
});

test('normalizeInput keeps only Facebook start URLs and listing ids', () => {
    const config = normalizeInput({
        startUrls: ['https://example.com/nope', 'https://www.facebook.com/marketplace/category/electronics'],
        trackedListingIds: ['https://www.facebook.com/marketplace/item/777/', 'not-an-id'],
        monitorMode: true,
    });
    assert.equal(config.startUrls.length, 1);
    assert.equal(config.warnings.length, 1);
    assert.deepEqual(config.trackedListingIds, ['777']);
    assert.equal(config.monitorMode, true);
});

test('parseResultsPage reads the relay preloader payload', () => {
    const parsed = parseResultsPage(RESULTS_HTML);
    assert.equal(parsed.source, 'preloader');
    assert.equal(parsed.items.length, 1);
    const item = parsed.items[0];
    assert.equal(item.id, 'l1');
    assert.equal(item.title, 'iPhone 13');
    assert.equal(item.price, 450);
    assert.equal(item.currency, '$');
    assert.equal(item.location, 'Austin, Texas');
    assert.equal(item.listingUrl, 'https://www.facebook.com/marketplace/item/l1/');
    assert.equal(parsed.hasNextPage, true);
    assert.equal(parsed.cursor, 'CURSOR1');
    assert.equal(parsed.loginWall, false);
    assert.equal(parsed.blocked, false);
});

test('parseResultsPage falls back to the DOM', () => {
    const parsed = parseResultsPage(RESULTS_DOM_HTML);
    assert.equal(parsed.source, 'dom');
    assert.equal(parsed.items.length, 1);
    const item = parsed.items[0];
    assert.equal(item.id, '1234567890');
    assert.equal(item.title, 'Vintage bike');
    assert.equal(item.price, 120);
    assert.equal(item.location, 'Austin, TX');
    assert.equal(item.distance, '5 mi away');
    assert.equal(parsed.hasNextPage, false);
});

test('parseResultsPage detects the login wall and returns no items', () => {
    const parsed = parseResultsPage(LOGIN_WALL_HTML);
    assert.equal(parsed.loginWall, true);
    assert.equal(parsed.items.length, 0);
});

test('parseResultsPage on garbage input does not throw', () => {
    const parsed = parseResultsPage('');
    assert.equal(parsed.items.length, 0);
    assert.equal(parsed.hasNextPage, false);
    assert.equal(parseResultsPage(null).items.length, 0);
});

test('parseListingPage extracts a detail page and merges the base id', () => {
    const entry = parseListingPage(LISTING_HTML, { id: '999000111' });
    assert.ok(entry);
    assert.equal(entry.id, '999000111');
    assert.equal(entry.title, 'Sofa');
    assert.equal(entry.price, 75);
    assert.equal(entry.condition, 'Used - Good');
    assert.equal(entry.description, 'Good condition sofa, pickup only');
    assert.equal(entry.listingUrl, 'https://www.facebook.com/marketplace/item/999000111/');
    assert.equal(entry.isVehicle, false);
});

test('parseListingPage returns null for a page without a listing', () => {
    assert.equal(parseListingPage('<html><body><p>Nothing here</p></body></html>'), null);
});

test('matchesPrice and matchesCondition filter listings', () => {
    const item = { price: 300, condition: 'Used - Like new' };
    assert.equal(matchesPrice(item, { minPrice: 100, maxPrice: 500 }), true);
    assert.equal(matchesPrice(item, { minPrice: 400 }), false);
    assert.equal(matchesPrice(item, { maxPrice: 200 }), false);
    assert.equal(matchesPrice({ price: 0 }, { minPrice: 1 }), false);
    assert.equal(matchesPrice(item, {}), true);
    assert.equal(matchesCondition(item, 'used'), true);
    assert.equal(matchesCondition(item, 'new'), false);
    assert.equal(matchesCondition(item, 'any'), true);
    assert.equal(matchesCondition({ condition: null }, 'used'), false);
});
