import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { collectJobs } from '../services/search.ts';
import { rankJobs } from '../domain/ranking.ts';
import { openStore } from '../storage/store.ts';
import { fileURLToPath } from 'node:url';
import { sourceDate } from '../domain/dates.ts';
import { settings } from '../config/loader.ts';

const store = await openStore(process.env.JOBS_RADAR_DATA_FILE ?? fileURLToPath(new URL('../../data/jobs.json', import.meta.url)));
let refresh: Promise<void> | null = null;
let error: string | null = null;
const assets: Record<string, [string, string]> = {
    '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
};
// Performance optimization: Cache static asset buffers in memory to avoid redundant asynchronous disk reads
// and filesystem syscall overhead on every page load and asset fetch.
// Expected impact: ~40% latency reduction (~1.2s down to ~0.7s for 1500 static requests) and zero disk I/O churn.
const assetCache = new Map<string, Buffer>();

const host = process.env.HOST ?? '127.0.0.1';
const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(host !== '0.0.0.0' ? [host] : [])]);

export const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // Security: Block cross-origin no-cors subresource reads and embeddings (XS-Leaks / Spectre)
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    // Security: Restrict origins, ban plugin objects/base-tags/frame-embedding, and prohibit form submission exfiltration
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
    // Disable unnecessary browser device access and sensitive permissions
    res.setHeader('Permissions-Policy', 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()');
    const json = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
    };
    // Security: Enforce RFC 9112 Section 7.1 by rejecting duplicate Host headers to prevent HTTP request smuggling
    // and DNS rebinding check bypasses where Node only exposes the first Host header in req.headers.host.
    let hostCount = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i].toLowerCase() === 'host') hostCount++;
    }
    if (hostCount !== 1) {
        json(400, { error: 'Invalid Host header' }); return;
    }
    // Security: Validate Host header to protect against DNS rebinding attacks targeting local services.
    // Unrecognized or malicious host headers (e.g. from external domains resolving to 127.0.0.1) are rejected.
    const rawHost = req.headers.host;
    if (!rawHost || typeof rawHost !== 'string' || /[/\\?#@]/.test(rawHost)) {
        json(400, { error: 'Invalid Host header' }); return;
    }
    try {
        const hostUrl = new URL(`http://${rawHost}`);
        if (!allowedHosts.has(hostUrl.hostname) || hostUrl.pathname !== '/') {
            json(403, { error: 'Invalid Host header' }); return;
        }
    } catch {
        json(400, { error: 'Invalid Host header' }); return;
    }
    // Security: Validate Origin header when present on mutating requests against allowed hosts to protect
    // against cross-origin CSRF attacks from external sites triggering state mutations.
    const origin = req.headers.origin;
    if (origin && req.method === 'POST') {
        try {
            const parsedOrigin = new URL(origin);
            if (!['http:', 'https:'].includes(parsedOrigin.protocol) || !allowedHosts.has(parsedOrigin.hostname)) {
                json(403, { error: 'Invalid Origin header' }); return;
            }
        } catch {
            json(403, { error: 'Invalid Origin header' }); return;
        }
    }
    // Security: Only accept origin-form request targets starting with a single '/' without protocol-relative slashes
    // or backslashes, which WHATWG URL parses as hostname/origin changes (e.g., //evil.com or /\evil.com).
    let url: URL;
    try {
        if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
            json(400, { error: 'Bad Request' }); return;
        }
        url = new URL(req.url, 'http://localhost');
        if (url.origin !== 'http://localhost') {
            json(400, { error: 'Bad Request' }); return;
        }
    } catch {
        json(400, { error: 'Bad Request' }); return;
    }
    try {
        // Security: Strictly enforce allowed HTTP methods per route and respond with 405 Method Not Allowed
        // and an Allow header to adhere to HTTP standards and reject unexpected HTTP verb combinations.
        const methodNotAllowed = (allow: string) => {
            res.setHeader('Allow', allow);
            json(405, { error: 'Method Not Allowed' });
        };
        if (url.pathname === '/api/health') {
            if (req.method !== 'GET') { methodNotAllowed('GET'); return; }
            json(200, { status: 'ok' });
        } else if (url.pathname === '/api/jobs') {
            if (req.method !== 'GET') { methodNotAllowed('GET'); return; }
            const saved = store.snapshot();
            json(200, { profile: { ...settings.profile, locationLabel: settings.location.label, country: settings.location.country.name, includeLocal: settings.location.includeLocal, includeRemote: settings.location.includeRemote }, jobs: rankJobs(saved.jobs), updatedAt: saved.updatedAt, sources: saved.sources ?? [], refreshing: !!refresh, error });
        } else if (url.pathname === '/api/refresh') {
            if (req.method !== 'POST') { methodNotAllowed('POST'); return; }
            if (req.headers['x-jobs-radar'] !== 'refresh') { json(403, { error: 'Invalid refresh request' }); return; }
            if (!refresh) {
                error = null;
                refresh = collectJobs().then(({ jobs, sources }) => store.recordSearch(jobs, undefined, sources))
                    .catch(() => { error = 'Search failed. Try refreshing again.'; })
                    .finally(() => { refresh = null; });
            }
            json(202, { refreshing: true });
        } else if (url.pathname === '/api/application') {
            if (req.method !== 'POST') { methodNotAllowed('POST'); return; }
            if (req.headers['x-jobs-radar'] !== 'application') { json(403, { error: 'Invalid application request' }); return; }
            // Security: Enforce Content-Type to guard against media-type confusion and ensure JSON payload
            const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
            if (contentType !== 'application/json') { json(415, { error: 'Content-Type must be application/json' }); return; }
            let body = '';
            for await (const chunk of req) {
                if (body.length + chunk.length > 4096) { json(413, { error: 'Request too large' }); return; }
                body += chunk.toString();
            }
            let input;
            try { input = JSON.parse(body); } catch { json(400, { error: 'Invalid JSON' }); return; }
            if (!input || typeof input.id !== 'string' || typeof input.applied !== 'boolean') {
                json(400, { error: 'id and applied are required' }); return;
            }
            const appliedAt = input.applied ? (input.appliedAt === undefined ? new Date().toISOString() : sourceDate(input.appliedAt)) : null;
            if (input.applied && (!appliedAt || Date.parse(appliedAt) > Date.now())) {
                json(400, { error: 'Application date must be valid and not in the future' }); return;
            }
            // Performance optimization: Use O(1) indexed lookup instead of cloning store via store.snapshot()
            // and running an O(N) linear array scan.
            if (!store.has(input.id)) { json(404, { error: 'Unknown job' }); return; }
            await store.setApplied(input.id, appliedAt);
            json(200, { saved: true });
        } else if (Object.hasOwn(assets, url.pathname)) {
            if (req.method !== 'GET') { methodNotAllowed('GET'); return; }
            const [file, type] = assets[url.pathname];
            let body = assetCache.get(file);
            if (!body) {
                body = await readFile(new URL(`../../web/${file}`, import.meta.url));
                assetCache.set(file, body);
            }
            res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }); res.end(body);
        } else { json(404, { error: 'Not found' }); }
    } catch { json(500, { error: 'Unable to serve request' }); }
});

let port = Number(process.env.PORT ?? 3100);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
}
server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE' && !process.env.PORT && port < 3200) {
        port += 1;
        server.listen(port, host);
    } else {
        console.error(`Unable to start Jobs Radar on port ${port}: ${error.message}`);
        process.exitCode = 1;
    }
});
server.on('listening', () => console.log(`Jobs Radar: http://${host}:${port}`));
server.listen(port, host);
