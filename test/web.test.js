import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { createWebApp, rateLimit } from '../src/services/web.js';

// Drive Express with in-memory request and response streams. No listener,
// external service, Discord session or database is involved.
function request(app, url, { method = 'GET', headers = {}, body = '' } = {}) {
    return new Promise((resolve, reject) => {
        const socket = new PassThrough();
        socket.remoteAddress = '192.0.2.1';
        const req = new IncomingMessage(socket);
        req.method = method;
        req.url = url;
        req.headers = { 'content-length': String(Buffer.byteLength(body)), ...headers };
        if (body) req.push(Buffer.from(body));
        req.push(null);
        req.complete = true;
        const res = new ServerResponse(req);
        res.end = data => {
            resolve({ status: res.statusCode, headers: res.getHeaders(), body: String(data ?? '') });
        };
        app.handle(req, res, error => reject(error || new Error('Unhandled request')));
    });
}

test('liveness and readiness reveal only status, including in degraded mode', async () => {
    let degraded = true;
    const client = { isReady: () => true, db: { getStatus: () => ({ isDegraded: degraded }) } };
    const app = createWebApp(client);
    for (const path of ['/', '/health']) {
        const response = await request(app, path);
        assert.equal(response.status, 200);
        assert.deepEqual(JSON.parse(response.body), { status: 'healthy' });
        assert.equal(response.headers['x-powered-by'], undefined);
        assert.equal(response.headers['cache-control'], 'no-store');
    }
    const unavailable = await request(app, '/ready');
    assert.equal(unavailable.status, 503);
    assert.deepEqual(JSON.parse(unavailable.body), { ready: false });
    degraded = false;
    const ready = await request(app, '/ready');
    assert.equal(ready.status, 200);
    assert.deepEqual(JSON.parse(ready.body), { ready: true });
    client.isReady = () => false;
    assert.equal((await request(app, '/ready')).status, 503);
});

test('CORS requires a configured exact HTTPS origin even with a legacy wildcard', async () => {
    const origin = 'https://admin.example';
    const app = createWebApp({ config: { api: { cors: { origin: ['*', origin] } } } });
    const options = { method: 'OPTIONS', headers: { origin } };
    const allowed = await request(app, '/health', options);
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers['access-control-allow-origin'], origin);
    const denied = await request(app, '/health', { headers: { origin: 'https://other.example' } });
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    assert.equal((await request(createWebApp({}), '/health', options)).status, 403);
});

test('limiter bounds both peer count and window size and resets', t => {
    let now = 1;
    t.mock.method(Date, 'now', () => now);
    const limit = rateLimit({ max: 2, capacity: 1, windowMs: 1000 });
    const response = { set: () => {}, sendStatus: status => status };
    const attempt = remoteAddress => limit({ socket: { remoteAddress } }, response, () => 200);
    assert.equal(attempt('a'), 200);
    assert.equal(attempt('a'), 200);
    assert.equal(attempt('a'), 429);
    assert.equal(attempt('b'), 429);
    now += 1000;
    assert.equal(attempt('b'), 200);
});

test('relay is opt-in, authenticates before parsing and returns generic errors', async t => {
    const saved = process.env.ALERTS_WEBHOOK_SECRET;
    t.after(() => {
        if (saved === undefined) delete process.env.ALERTS_WEBHOOK_SECRET;
        else process.env.ALERTS_WEBHOOK_SECRET = saved;
    });
    const secret = 's'.repeat(32);
    const client = { isReady: () => false };
    const relay = (app, body, headers = {}) => request(app, '/hooks/alerts', {
        method: 'POST', body, headers: {
            'content-type': 'application/json', authorization: 'Bearer ' + secret, ...headers,
        },
    });
    delete process.env.ALERTS_WEBHOOK_SECRET;
    assert.equal((await relay(createWebApp(client), '{')).status, 404);
    process.env.ALERTS_WEBHOOK_SECRET = secret;
    const app = createWebApp(client);
    assert.equal((await relay(app, '{', { authorization: '' })).status, 401);
    assert.equal((await relay(app, '{}', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await relay(app, '{}', { 'content-encoding': 'gzip' })).status, 415);
    assert.equal((await relay(app, ' '.repeat(8193))).status, 413);
    const invalid = await relay(app, '{' + secret);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body, 'Bad Request');
    const event = { guildId: '123456789012345678', creator: 'alice', platform: 'tiktok', kind: 'video', id: '124' };
    assert.equal((await relay(app, JSON.stringify(event))).status, 503);
});
