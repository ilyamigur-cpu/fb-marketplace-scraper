/**
 * Value helpers for the Facebook Marketplace parser.
 * Pure functions: no I/O, no network, no dependency on Apify SDK.
 */

export function cleanText(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/\u00a0/g, ' ')
        .replace(/[\u200b-\u200f\u202a-\u202e]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

export function firstNonEmpty(...values) {
    for (const value of values) {
        if (value === null || value === undefined || value === '') continue;
        if (typeof value === 'string') {
            const cleaned = cleanText(value);
            if (cleaned) return cleaned;
        } else {
            return value;
        }
    }
    return null;
}

/** Text out of a string, number or a Facebook text node ({ text } / { title } / { label } / { name }). */
export function asText(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string' || typeof value === 'number') return cleanText(value) || null;
    if (typeof value === 'object') return firstNonEmpty(value.text, value.title, value.label, value.name);
    return null;
}

/**
 * Decodes the escapes Facebook puts into JSON URIs (\u0025, \u002F, \/) and HTML entities.
 * Also upgrades http:// image URLs to https://.
 */
export function decodeJsonUri(uri) {
    if (typeof uri !== 'string') return '';
    const decoded = uri
        .replace(/\\u0025/g, '%')
        .replace(/\\u002f/gi, '/')
        .replace(/\\\//g, '/')
        .replace(/&amp;/g, '&');
    return decoded.startsWith('http://') ? `https://${decoded.slice('http://'.length)}` : decoded;
}

const CURRENCY_SYMBOLS = '[$€£₽¥₹₩₪₺₴₦₱฿]';

/**
 * Parses a display price such as "$1,250", "$20,000", "€1.250", "1 250 ₽", "Free", "200 €".
 * - "1,250" / "1.250" / "1 250" (3 digits after the separator) are thousands groups;
 * - "12,50" / "12.50" (1-2 digits after the separator) are cents.
 * @returns {{ price: number|null, currency: string|null, priceText: string }}
 */
export function parsePrice(rawText) {
    const priceText = cleanText(rawText);
    if (!priceText) return { price: null, currency: null, priceText: '' };
    if (/^(free|бесплатно|gratis|kostenlos|gratuit)$/i.test(priceText)) {
        return { price: 0, currency: null, priceText };
    }

    const match = priceText.match(/\d[\d\s.,'\u2019]*\d|\d/);
    if (!match) return { price: null, currency: null, priceText };
    const numeric = match[0];

    const lastSeparator = Math.max(numeric.lastIndexOf('.'), numeric.lastIndexOf(','), numeric.lastIndexOf('\u2019'), numeric.lastIndexOf("'"));
    const hasDecimal = lastSeparator >= 0 && /^\d{1,2}$/.test(numeric.slice(lastSeparator + 1));
    let normalized;
    if (hasDecimal) {
        const whole = numeric.slice(0, lastSeparator).replace(/[^\d]/g, '');
        normalized = `${whole}.${numeric.slice(lastSeparator + 1)}`;
    } else {
        normalized = numeric.replace(/[^\d]/g, '');
    }

    const price = Number.parseFloat(normalized);
    if (!Number.isFinite(price)) return { price: null, currency: null, priceText };

    const currencyMatch = priceText.match(new RegExp(`${CURRENCY_SYMBOLS}|[A-Z]{3}\\b`));
    return { price, currency: currencyMatch ? currencyMatch[0] : null, priceText };
}

/** "12,500 miles" -> 20117 km; "45 000 km" -> 45000; "12.5k km" -> 12500. */
export function parseMileageToKm(mileageText) {
    if (!mileageText) return null;
    const text = cleanText(mileageText).toLowerCase();
    const match = text.match(/([\d][\d.,\s]*)\s*(k)?\s*(km|mi|miles?|kilometers?|kilometres?)/i);
    if (!match) return null;
    const number = Number.parseFloat(match[1].replace(/[\s,]/g, ''));
    if (!Number.isFinite(number)) return null;
    const isK = Boolean(match[2]) || /\dk\b/.test(match[1].toLowerCase() + match[2]);
    const value = isK ? number * 1000 : number;
    const unit = match[3].toLowerCase();
    return Math.round(unit.startsWith('mi') ? value * 1.609344 : value);
}

/**
 * Splits "Austin, Texas · 5.2 mi away" or "Austin, Texas · 8 km" into location and distance.
 * @returns {[string|null, string|null]}
 */
export function splitLocationDistance(text) {
    if (!text) return [null, null];
    const cleaned = cleanText(text);
    const parts = cleaned.split(/\s*[·•|]\s*/).filter(Boolean);
    if (parts.length > 1) {
        const distance = parts.find((p) => /\d[\d.,]*\s*(mi|km|miles?|kilometers?|kilometres?)/i.test(p));
        const location = parts.filter((p) => p !== distance).join(', ');
        return [location || null, distance || (parts.length > 1 ? parts.slice(1).join(' · ') : null)];
    }
    const withDistance = cleaned.match(/^(.*?)\s+(\d[\d.,]*\s*(?:mi|km|miles?|kilometers?|kilometres?)\s*(?:away)?)$/i);
    if (withDistance) return [withDistance[1] || null, withDistance[2]];
    return [cleaned || null, null];
}
