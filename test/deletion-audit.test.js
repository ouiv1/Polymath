import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionsBitField } from 'discord.js';
import onCreate from '../src/events/messageCreate.js';
import onUpdate from '../src/events/messageUpdate.js';
import onDelete from '../src/events/messageDelete.js';
import onBulkDelete from '../src/events/messageDeleteBulk.js';
import { clearImages, rememberImages } from '../src/services/deletedImageCache.js';
import { clearText, rememberText } from '../src/services/deletedTextCache.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

function fixture(t) {
    const previous = process.env.LOG_MESSAGE_CONTENT;
    process.env.LOG_MESSAGE_CONTENT = 'false';
    const sent = [];
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png));
    const guild = {
        id: 'guild', name: 'Example', iconURL: () => null, roles: { everyone: {} },
        channels: { cache: new Map() }, members: { me: {} },
    };
    t.after(() => {
        clearImages(guild.id);
        clearText(guild.id);
        if (previous === undefined) delete process.env.LOG_MESSAGE_CONTENT;
        else process.env.LOG_MESSAGE_CONTENT = previous;
    });
    const everyone = new PermissionsBitField();
    const bot = new PermissionsBitField(['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles']);
    const audit = {
        id: 'audit', guild, type: ChannelType.GuildText,
        permissionsFor: target => target === guild.roles.everyone ? everyone : bot,
        send: async payload => sent.push({ ...payload, ...payload.embeds[0].toJSON() }),
    };
    guild.channels.cache.set(audit.id, audit);
    const logging = { enabled: true, channels: { audit: audit.id } };
    const client = {
        user: { id: 'polymath', bot: true }, guilds: { cache: new Map([[guild.id, guild]]) },
        db: { get: async key => key === 'guild:guild:config' ? { logging } : null, delete: async () => true },
    };
    const message = (id, user = 'member') => ({
        id, client, guild, channel: { id: 'general' }, channelId: 'general',
        author: { id: user, bot: user === 'bot', toString: () => '<@' + user + '>' },
        content: 'Original ' + id + ' @everyone https://example.org/secret password=hidden',
        createdTimestamp: 1800000000000,
        attachments: new Map([[id, {
            id, name: 'sensitive.png', size: png.length, contentType: 'image/png',
            url: 'https://cdn.discordapp.com/attachments/123/' + id + '/sensitive.png',
        }]]),
    });
    const bulk = messages => onBulkDelete.execute(new Map(messages.map(m => [m.id, m])));
    return { sent, fetch, logging, bot, everyone, audit, message, bulk };
}

test('edits quote both versions for members and bots and deletion uses the latest version', async t => {
    const { logging, message, sent } = fixture(t);
    logging.deletedText = true;
    for (const user of ['member', 'bot']) {
        const original = message(user, user);
        const updated = { ...original, content: 'New @everyone Bearer private-token', editedTimestamp: Date.now() };
        await onUpdate.execute(original, updated);
        const log = sent.at(-1);
        assert.match(log.content, /Before.*Original.*After.*New @everyone/s);
        assert.doesNotMatch(log.content, /example.org|hidden|private-token/);
        assert.match(log.description, /Jump to message.*discord.com\/channels\/guild\/general/);
        assert.deepEqual(log.allowedMentions, { parse: [] });
        await onDelete.execute({ ...updated, partial: true, content: null, author: null });
        assert.match(sent.at(-1).content, /New @everyone/);
        assert.doesNotMatch(sent.at(-1).content, /Original/);
    }
});

test('edits handle unavailable originals, use cached originals when present and stay within Discord limits', async t => {
    const { logging, message, sent } = fixture(t);
    logging.deletedText = true;
    const original = message('503');
    const edited = { ...original, content: 'z'.repeat(2000), editedTimestamp: Date.now() };
    await onUpdate.execute(null, edited);
    assert.match(sent[0].content, /Original text unavailable/);
    await rememberText(original);
    await onUpdate.execute({ ...original, partial: true, content: null }, edited);
    assert.match(sent[1].content, /Original 503/);
    assert.ok(sent[1].content.length <= 2000);
});

test('edit settings, privacy, source exclusions and ignore filters apply before quoting text', async t => {
    const { logging, message, sent, everyone } = fixture(t);
    Object.assign(logging, { deletedText: true, editedText: false });
    const old = message('504');
    const edit = overrides => onUpdate.execute(old, { ...old, content: 'updated', ...overrides });
    await edit();
    logging.editedText = true;
    everyone.add('ViewChannel');
    await edit();
    assert.equal(sent.length, 2);
    assert.ok(sent.every(post => !post.content));
    everyone.remove('ViewChannel');
    await edit({ channelId: 'audit' });
    await edit({ author: old.client.user });
    await edit({ content: old.content });
    logging.ignore = { users: ['member'] };
    await edit();
    logging.ignore = { channels: ['general'] };
    await edit();
    logging.ignore = {};
    logging.enabledEvents = { 'message.edit': false };
    await edit();
    assert.equal(sent.length, 2);
});

test('default deletion logs identify members and bots without copying message text or images', async t => {
    const { sent, fetch, message } = fixture(t);
    for (const entry of [message('101'), message('102', 'bot')]) {
        await rememberImages(entry);
        await onDelete.execute(entry);
    }
    assert.equal(sent.length, 2);
    assert.match(sent[0].description, /Member.*member/);
    assert.match(sent[1].description, /Bot.*bot/);
    for (const payload of sent) {
        assert.match(payload.description, /<#general>/);
        assert.match(payload.description, /Images.*1/);
        assert.doesNotMatch(JSON.stringify(payload), /Original|sensitive.png|password|cdn.discordapp.com/);
        assert.ok(!payload.files?.length);
        assert.deepEqual(payload.allowedMentions, { parse: [] });
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test('private audit opt-in copies a deleted bot upload alongside a redacted excerpt without pinging', async t => {
    const { logging, message, sent, fetch } = fixture(t);
    Object.assign(logging, { deletedText: true, deletedImages: true });
    const entry = message('103', 'bot');
    await onCreate.execute(entry, entry.client);
    await onDelete.execute(entry);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /> Original 103/);
    assert.doesNotMatch(sent[0].content, /example.org|hidden|sensitive.png/);
    assert.equal(sent[0].image.url, 'attachment://deletion-103-1.png');
    assert.deepEqual(sent[0].files, [{ name: 'deletion-103-1.png', attachment: png }]);
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
});

test('ephemeral images are never downloaded or attached to a deletion log', async t => {
    const { logging, message, sent, fetch } = fixture(t);
    logging.deletedImages = true;
    const flagged = message('104');
    flagged.attachments.get('104').ephemeral = true;
    const ephemeralUrl = message('105');
    const file = ephemeralUrl.attachments.get('105');
    file.url = file.url.replace('/attachments/', '/ephemeral-attachments/');
    for (const entry of [flagged, ephemeralUrl]) await rememberImages(entry);
    await onDelete.execute(flagged);
    await onDelete.execute(ephemeralUrl);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(sent.length, 2);
    assert.ok(sent.every(log => !log.files?.length));
});

test('a partial deletion shows the cached quote, author, and images while keeping spoilers covered', async t => {
    const { logging, message, sent } = fixture(t);
    Object.assign(logging, { deletedText: true, deletedImages: true });
    const entry = message('108', 'bot');
    const image = entry.attachments.get('108');
    entry.attachments.set('109', { ...image, id: '109' });
    entry.attachments.set('110', { ...image, id: '110', spoiler: true });
    await onCreate.execute(entry, entry.client);
    await onDelete.execute({ ...entry, partial: true, author: null, content: null, attachments: new Map() });
    const [log] = sent;
    assert.match(log.content, /<@bot>\n> Original 108/);
    assert.doesNotMatch(log.content, /hidden|example.org/);
    assert.match(log.description, /Bot.*bot/);
    assert.equal(log.image.url, 'attachment://deletion-108-1.png');
    assert.equal(log.embeds[1].image.url, 'attachment://deletion-108-2.png');
    assert.equal(log.embeds.length, 2);
    assert.equal(log.files[2].name, 'SPOILER_deletion-108-3.png');
});

test('if Discord refuses the file, the fallback preserves text and drops every attachment reference', async t => {
    const { logging, message, sent, audit } = fixture(t);
    Object.assign(logging, { deletedText: true, deletedImages: true });
    const entry = message('111');
    await rememberImages(entry);
    const send = audit.send;
    audit.send = async payload => {
        if (payload.files.length) throw Object.assign(new Error('Too large'), { status: 413 });
        return send(payload);
    };
    await onDelete.execute(entry);
    assert.match(sent[0].content, /Original 111.*\nDiscord rejected/);
    assert.doesNotMatch(JSON.stringify(sent), /attachment:\/\//);
});

test('missing cached images and uncached text have explicit explanations', async t => {
    const { logging, message, sent } = fixture(t);
    Object.assign(logging, { deletedText: true, deletedImages: true });
    await onDelete.execute(message('112'));
    await onDelete.execute({ ...message('113'), partial: true, author: null, content: null, attachments: new Map() });
    assert.match(sent[0].content, /images were unavailable/);
    assert.match(sent[1].content, /No cached text/);
});

test('bulk deletion paginates records and excludes ignored authors and their files', async t => {
    const { logging, message, sent, bulk } = fixture(t);
    Object.assign(logging, { deletedText: true, deletedImages: true });
    const entries = [message('201'), message('202', 'bot'), message('203', 'ignored'),
        message('204'), message('205'), message('206')];
    for (const entry of entries) await rememberImages(entry);
    logging.ignore = { users: ['ignored'] };
    await bulk(entries);
    assert.equal(sent.length, 2);
    assert.ok(sent.every(log => log.title === 'Bulk message deletion' && log.description.length <= 4096));
    const text = sent.map(log => log.description + '\n' + log.content).join('\n');
    assert.match(text, /Member/);
    assert.match(text, /Bot/);
    assert.doesNotMatch(text, /ignored|203|hidden/);
    const ids = ['201', '202', '204', '205', '206'];
    for (const id of ids) assert.ok(text.includes('Original ' + id));
    assert.deepEqual(sent.flatMap(log => log.files.map(f => f.name)), ids.map(id => 'deletion-' + id + '-1.png'));
});

test('privacy and bot permission changes are enforced again at deletion time', async t => {
    const { logging, message, sent, bot, everyone } = fixture(t);
    Object.assign(logging, { deletedImages: true, deletedText: true });
    const first = message('301');
    await rememberImages(first);
    everyone.add('ViewChannel');
    await onDelete.execute(first);
    assert.doesNotMatch(JSON.stringify(sent[0]), /Original/);
    assert.ok(!sent[0].files?.length);
    everyone.remove('ViewChannel');
    const second = message('302');
    await rememberImages(second);
    bot.remove('AttachFiles');
    await onDelete.execute(second);
    assert.match(sent[1].content, /Original 302/);
    assert.ok(!sent[1].files?.length);
    bot.remove('EmbedLinks');
    await onDelete.execute(message('303'));
    assert.equal(sent.length, 2);
});

test('deleting audit posts cannot create more deletion logs and filters apply to single and bulk deletes', async t => {
    const { logging, message, sent, audit, fetch, bulk } = fixture(t);
    Object.assign(logging, { deletedImages: true, deletedText: true });
    const original = message('401');
    const auditPost = { ...message('402', 'bot'), channelId: audit.id, channel: audit };
    await rememberImages(auditPost);
    await onDelete.execute(auditPost);
    await bulk([auditPost]);
    for (const ignore of [{ users: ['member'] }, { channels: ['general'] }]) {
        logging.ignore = ignore;
        await rememberImages(original);
        await onDelete.execute(original);
        await bulk([original]);
    }
    assert.equal(sent.length, 0);
    assert.equal(fetch.mock.callCount(), 0);
});
