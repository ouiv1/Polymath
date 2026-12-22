import { promisify } from 'node:util';
import express from 'express';
import { alertsWebhook, hasRelay } from './alerts/index.js';

// Limit socket peers rather than trusting forwarded addresses. A proxy may
// share a quota between clients, so probes use an independent counter.
export function rateLimit({ max = 120, capacity = 1024, windowMs = 60000 } = {}) {
    const peers = new Map();
    let resetAt = 0;
    return (req, res, next) => {
        const now = Date.now();
        if (now >= resetAt) {
            peers.clear();
            resetAt = now + windowMs;
        }
        const peer = req.socket.remoteAddress;
        const count = peers.get(peer) ?? 0;
        if (count >= max || (!count && peers.size >= capacity)) {
            res.set('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
            return res.sendStatus(429);
        }
        peers.set(peer, count + 1);
        return next();
    };
}

function allowedOrigins(configured) {
    const origins = new Set();
    for (const value of String(configured ?? '').split(',')) {
        const origin = value.trim();
        if (!URL.canParse(origin)) continue;
        const url = new URL(origin);
        if (url.protocol === 'https:' && url.origin === origin) origins.add(origin);
    }
    return origins;
}

export function createWebApp(client) {
    const app = express();
    app.disable('x-powered-by');
    app.disable('etag');
    const allowed = allowedOrigins(client.config?.api?.cors?.origin);
    const probes = rateLimit();
    const requests = rateLimit();
    app.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        const probe = ['GET', 'HEAD'].includes(req.method) && ['/health', '/ready'].includes(req.path);
        return (probe ? probes : requests)(req, res, next);
    });
    app.use((req, res, next) => {
        const origin = req.headers.origin;
        if (allowed.has(origin)) {
            res.vary('Origin');
            res.set('Access-Control-Allow-Origin', origin);
            res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        }
        if (req.method === 'OPTIONS') return res.sendStatus(allowed.has(origin) ? 204 : 403);
        next();
    });

    app.get(['/', '/health'], (req, res) => res.json({ status: 'healthy' }));
    app.get('/ready', (req, res) => {
        const ready = client.isReady() && client.db?.getStatus?.()?.isDegraded === false;
        res.status(ready ? 200 : 503).json({ ready });
    });
    if (hasRelay()) {
        const parse = promisify(express.json({ limit: '8kb', inflate: false, strict: true }));
        app.post('/hooks/alerts', (req, res) => alertsWebhook(req, res, client, parse));
    }
    app.use((req, res) => res.sendStatus(404));
    // Never return raw parser messages, request contents or stack traces.
    app.use((error, req, res, next) => {
        if (res.headersSent) return res.end();
        res.sendStatus([400, 413, 415].includes(error.status) ? error.status : 500);
    });
    return app;
}
