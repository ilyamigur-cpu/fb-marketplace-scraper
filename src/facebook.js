/**
 * Network layer: parses cookies, builds the proxy configuration and runs the Crawlee crawler.
 * Parsing lives in parser.js, filtering/persistence lives in actions.js.
 */
import { CheerioCrawler, log as crawleeLog } from 'crawlee';
import { Actor, ProxyConfiguration, log } from 'apify';

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Parses the "Facebook cookies" input. Accepts a Cookie header string ("c_user=...; xs=..."),
 * a JSON array of {name, value} pairs or a JSON object name -> value.
 * @returns {{name: string, value: string}[]|null}
 */
export function parseCookies(raw) {
    if (!raw) return null;
    let text = String(raw).trim();
    if (!text) return null;
    if (/^cookie\s*:/i.test(text)) text = text.replace(/^cookie\s*:/i, '').trim();

    if (text.startsWith('[') || text.startsWith('{')) {
        try {
            const data = JSON.parse(text);
            const out = [];
            if (Array.isArray(data)) {
                for (const c of data) {
                    if (c && typeof c.name === 'string' && c.value !== undefined && c.value !== null) {
                        out.push({ name: c.name, value: String(c.value) });
                    }
                }
            } else if (data && typeof data === 'object') {
                for (const [name, value] of Object.entries(data)) {
                    if (value !== undefined && value !== null) out.push({ name, value: String(value) });
                }
            }
            if (out.length) return out;
        } catch {
            // not JSON, fall through to the header string parser
        }
    }

    const out = [];
    for (const part of text.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (name && value) out.push({ name, value });
    }
    return out.length ? out : null;
}

/** Turns a cookies array into a Cookie header string. */
export function cookieHeader(cookies) {
    return (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
}

/** Creates and initializes an Apify proxy configuration, or returns undefined when proxy is disabled. */
export async function createProxyConfiguration(rawConfig) {
    if (!rawConfig || typeof rawConfig !== 'object') return undefined;
    const enabled = rawConfig.useApifyProxy === true || (Array.isArray(rawConfig.proxyUrls) && rawConfig.proxyUrls.length > 0);
    if (!enabled) return undefined;
    const { useApifyProxy: _u, ...proxyOptions } = rawConfig;
    const proxyConfiguration = new ProxyConfiguration(proxyOptions);
    await proxyConfiguration.initialize();
    return proxyConfiguration;
}

/**
 * Runs a CheerioCrawler over the given requests.
 * @param {{ input: any, requests: any[], handler: (ctx: any) => Promise<void> }} options
 */
export async function runCrawler({ input, requests, handler }) {
    if (!requests.length) return null;

    const cookie = cookieHeader(parseCookies(input.facebookCookies));
    const proxyConfiguration = await createProxyConfiguration(input.proxyConfiguration);

    const crawler = new CheerioCrawler({
        maxConcurrency: input.maxConcurrency,
        maxRequestRetries: 3,
        requestHandlerTimeoutSecs: 90,
        navigationTimeoutSecs: 60,
        ...(proxyConfiguration ? { proxyConfiguration } : {}),
        preNavigationHooks: [
            async ({ request }) => {
                const headers = {
                    'user-agent': USER_AGENT,
                    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'accept-language': 'en-US,en;q=0.9',
                };
                if (cookie) headers.cookie = cookie;
                request.headers = { ...(request.headers || {}), ...headers };
            },
        ],
        requestHandler: async (context) => {
            const rawBody = context.body;
            const html = typeof rawBody === 'string' ? rawBody : rawBody ? rawBody.toString('utf8') : '';
            const status = context.response?.statusCode;
            log.info(`HTTP ${status} ${context.request.url} -> ${html.length} bytes`);
            try { await Actor.setValue('DEBUG_HTML', html); } catch {}
            await handler({ ...context, html });
        },
    });

    crawleeLog.setLevel(crawleeLog.LEVELS.INFO);
    log.debug(`Starting crawler with ${requests.length} request(s)`);
    await crawler.run(requests);
    return crawler;
}
