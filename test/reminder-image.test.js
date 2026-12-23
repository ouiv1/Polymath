import test from 'node:test';
import assert from 'node:assert/strict';
import { readReminderImage } from '../src/commands/Tools/modules/reminderImage.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const file = {
    name: 'poster.PNG', size: png.length, contentType: 'image/png',
    url: 'https://cdn.discordapp.com/ephemeral-attachments/123/456/poster.PNG?ex=6789abcd',
};
const read = (image, image_url) => readReminderImage({
    options: { getAttachment: key => ({ image })[key], getString: key => ({ image_url })[key] },
});

test('no upload or pasted reminder link triggers a download', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected download'));
    const link = 'https://example.org/image.png?size=400';
    assert.deepEqual(await read(), {});
    assert.deepEqual(await read(null, ' ' + link + ' '), { imageUrl: link });
    await assert.rejects(read(file, link), /either/i);
    for (const invalid of ['invalid', 'http://example.org/file', 'attachment://image.png',
        'https://user:password@example.org', 'https://localhost', 'https://127.0.0.1/image.png']) {
        await assert.rejects(read(null, invalid), RangeError);
    }
    for (const changes of [{ size: 2 * 1024 * 1024 + 1 }, { size: 0 }, { contentType: 'text/plain' },
        { name: 'poster.txt' }, { url: 'https://example.org/attachments/123/456/test.png' }]) {
        await assert.rejects(read({ ...file, ...changes }), RangeError);
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test('reminder uploads keep the verified bytes without the expiring URL', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png));
    const saved = JSON.parse(JSON.stringify(await read(file)));
    assert.deepEqual(saved, { imageUrl: 'attachment://image.png', imageData: png.toString('base64') });
    assert.equal(fetch.mock.calls[0].arguments[0], file.url);
    assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'error');
});

test('unavailable, truncated and mislabeled reminder uploads are rejected', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    await assert.rejects(read(file), RangeError);
    for (const data of [png.subarray(0, 10), Buffer.alloc(file.size)]) {
        fetch.mock.mockImplementation(async () => new Response(data));
        await assert.rejects(read(file), RangeError);
    }
});
