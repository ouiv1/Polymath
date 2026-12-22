import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags, PermissionsBitField } from 'discord.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { postVideoSignup, withdrawVideoSignups } from '../src/services/videoSignups.js';
import signup from '../src/interactions/buttons/video/signup.js';

const guildId = '310000000000000001';
const channelId = '310000000000000002';
const messageId = '310000000000000003';
const staff = '310000000000000004';
const alice = '310000000000000005';
const bob = '310000000000000006';
const carol = '310000000000000007';
const payload = {
    embeds: [{ title: 'Video recording' }],
    files: [{ name: 'poster.png', attachment: Buffer.from('poster') }],
    allowedMentions: { parse: [] },
};

function fixture() {
    const edits = [];
    const sent = [];
    const guild = { id: guildId, channels: { cache: new Map() } };
    const client = {
        db: new MemoryStorage(), guilds: { cache: new Map([[guildId, guild]]) },
        user: { id: '310000000000000008' }, isSecurityLocked: () => false,
    };
    const message = {
        id: messageId, guildId, channelId, guild, author: client.user, deleted: false,
        async edit(update) {
            edits.push(update);
            this.components = update.components;
            return this;
        },
        async delete() { this.deleted = true; },
    };
    const channel = {
        id: channelId, guildId, guild, client, permissionsFor: member => member.permissions,
        async send(post) {
            sent.push(post);
            message.components = post.components;
            return message;
        },
        messages: { fetch: async () => message },
    };
    message.channel = channel;
    guild.channels.cache.set(channelId, channel);
    const post = (visibility = 'staff', capacity = null) =>
        postVideoSignup(client, channel, payload, { visibility, capacity });

    async function click(id, action, overrides = {}) {
        const user = { id, bot: false };
        const permissions = new PermissionsBitField(id === staff ? ['ManageMessages', 'ViewChannel'] : ['ViewChannel']);
        let flags;
        let updated = false;
        let response;
        await signup.execute({
            id: '310000000000000009', guild, guildId, channel, channelId, client, message, user,
            customId: 'video_signup:' + action, memberPermissions: permissions,
            member: { id, user, permissions, guild }, inGuild: () => true,
            async deferUpdate() { updated = true; this.deferred = true; },
            async deferReply(options) { flags = options.flags; this.deferred = true; },
            async reply(options) { flags = options.flags; response = options; this.replied = true; },
            async editReply(options) { response = options; this.replied = true; },
            ...overrides,
        }, client, action.split(':'));
        if (action.startsWith('page:')) assert.ok(updated, 'pagination updates the original private reply');
        else assert.ok(flags & MessageFlags.Ephemeral, 'button responses must be private');
        assert.ok(response, 'button should acknowledge the result');
        assert.deepEqual(response.allowedMentions, { parse: [] });
        return JSON.stringify(response);
    }
    return { post, click, client, message, sent, edits };
}

test('staff lists stay private and signup edits preserve media without pinging participants', async () => {
    const { post, message, sent, edits, click } = fixture();
    assert.equal(signup.name, 'video_signup');
    assert.equal(await post(), message);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
    assert.deepEqual(sent[0].embeds, payload.embeds);
    assert.deepEqual(sent[0].files, payload.files);
    assert.ok(!sent[0].components?.length);
    assert.match(edits[0].content, /0 joined/);
    const buttons = message.components.flatMap(row => row.toJSON().components.map(item => item.custom_id));
    for (const action of ['join', 'leave', 'list', 'close']) assert.ok(buttons.includes('video_signup:' + action));
    await click(alice, 'join');
    assert.ok(!(await click(bob, 'list')).includes(alice));
    assert.ok((await click(staff, 'list')).includes(alice));
    assert.ok(edits.length >= 2);
    assert.match(edits.at(-1).content, /1 joined/);
    for (const update of edits) {
        assert.ok(update.components?.length);
        assert.match(update.content, /Manage Messages/);
        assert.equal(update.embeds, undefined);
        assert.equal(update.files, undefined);
        assert.equal(update.attachments, undefined);
        assert.ok(!JSON.stringify(update).includes(alice));
        assert.deepEqual(update.allowedMentions, { parse: [] });
    }
});

test('pagination reads the original post and checks staff access again for every private page', async () => {
    const { post, click, edits } = fixture();
    await post();
    const ids = Array.from({ length: 21 }, (_, i) => String(310000000000000100n + BigInt(i)));
    for (const id of ids) await click(id, 'join');
    const initialEdits = edits.length;
    const first = JSON.parse(await click(staff, 'list'));
    const names = first.embeds[0].description;
    assert.ok(ids.slice(0, 20).every(id => names.includes(id)));
    assert.ok(!names.includes(ids[20]));
    const [previous, next] = first.components[0].components;
    assert.ok(previous.disabled && !next.disabled);
    assert.equal(next.custom_id, 'video_signup:page:' + messageId + ':1');
    const page = next.custom_id.slice('video_signup:'.length);
    const ephemeral = { message: { id: '310000000000000011' } };
    const second = JSON.parse(await click(staff, page, ephemeral));
    assert.ok(second.embeds[0].description.includes(ids[20]));
    assert.ok(!second.embeds[0].description.includes(ids[19]));
    assert.ok(second.components[0].components[1].disabled);
    const denied = JSON.parse(await click(bob, page, ephemeral));
    assert.deepEqual(denied.embeds, []);
    assert.deepEqual(denied.components, []);
    assert.equal(edits.length, initialEdits);
});

test('public lists survive a storage reload and repeated joins use only one spot', async () => {
    const { post, click, client } = fixture();
    await post('public', 2);
    await Promise.all([click(alice, 'join'), click(alice, 'join'), click(bob, 'join')]);
    const restored = new MemoryStorage();
    const keys = await client.db.list('');
    assert.ok(keys.length);
    for (const key of keys) await restored.set(key, JSON.parse(JSON.stringify(await client.db.get(key))));
    client.db = restored;
    const list = await click(carol, 'list');
    assert.equal(list.split(alice).length - 1, 1);
    assert.ok(list.includes(bob));
});

test('concurrent joins cannot exceed capacity and leaving frees the slot', async () => {
    const { post, click, edits } = fixture();
    await post('public', 1);
    await Promise.all([click(alice, 'join'), click(bob, 'join')]);
    const list = await click(carol, 'list');
    const joined = [alice, bob].filter(id => list.includes(id));
    assert.equal(joined.length, 1);
    assert.match(edits.at(-1).content, /Full.*1 \/ 1 joined/);
    assert.match(edits.at(-1).content, /Anyone in this channel/);
    assert.ok(edits.at(-1).components[0].toJSON().components[0].disabled);
    await click(joined[0], 'leave');
    assert.match(edits.at(-1).content, /Open.*0 \/ 1 joined/);
    assert.ok(!edits.at(-1).components[0].toJSON().components[0].disabled);
    await click(carol, 'join');
    const updated = await click(staff, 'list');
    assert.ok(updated.includes(carol));
    assert.ok(!updated.includes(joined[0]));
});

test('only staff can close and reopen signups and members may leave while closed', async () => {
    const { post, click } = fixture();
    await post();
    await click(bob, 'close');
    await click(alice, 'join');
    assert.ok((await click(staff, 'list')).includes(alice));
    await click(staff, 'close');
    await click(bob, 'open');
    await click(bob, 'join');
    await click(alice, 'leave');
    const closed = await click(staff, 'list');
    assert.ok(!closed.includes(alice) && !closed.includes(bob));
    await click(staff, 'open');
    await click(bob, 'join');
    assert.ok((await click(staff, 'list')).includes(bob));
});

test('a security lock and a mismatched channel prevent changes', async () => {
    const { post, click, client, edits } = fixture();
    await post();
    const before = edits.length;
    client.isSecurityLocked = id => id === guildId;
    await click(alice, 'join');
    client.isSecurityLocked = () => false;
    await click(bob, 'join', { channelId: '310000000000000010' });
    assert.equal(edits.length, before);
    const list = await click(staff, 'list');
    assert.ok(!list.includes(alice) && !list.includes(bob));
});

test('a failed initial write leaves no working orphan signup post', async t => {
    const { post, client, sent, message } = fixture();
    t.mock.method(client.db, 'set', async () => false);
    await assert.rejects(post());
    assert.ok(!sent.length || message.deleted);
});

test('posting refuses locked servers and degraded storage before sending to Discord', async () => {
    const { client, sent, post } = fixture();
    client.isSecurityLocked = id => id === guildId;
    await assert.rejects(post());
    client.isSecurityLocked = () => false;
    client.db.isDegraded = () => true;
    await assert.rejects(post());
    assert.equal(sent.length, 0);
});

test('failed joins leave both the saved list and visible controls unchanged', async t => {
    const { post, click, client, edits } = fixture();
    await post();
    await click(alice, 'join');
    const before = edits.length;
    const write = t.mock.method(client.db, 'set', async () => false);
    await click(bob, 'join');
    write.mock.restore();
    assert.equal(edits.length, before);
    const list = await click(staff, 'list');
    assert.ok(list.includes(alice) && !list.includes(bob));
});

test('withdrawing a member across a server frees their spot and preserves other volunteers', async () => {
    const { post, click, client, message } = fixture();
    await post('staff', 2);
    await click(alice, 'join');
    await click(bob, 'join');
    let refreshed;
    message.channel.messages.edit = async (id, update) => { refreshed = { id, update }; };
    assert.equal(await withdrawVideoSignups(client, guildId, alice), 1);
    assert.equal(refreshed.id, messageId);
    assert.match(refreshed.update.content, /Open.*1 \/ 2 joined/);
    assert.equal(await withdrawVideoSignups(client, guildId, alice), 0);
    await click(carol, 'join');
    const list = await click(staff, 'list');
    assert.ok(!list.includes(alice) && list.includes(bob) && list.includes(carol));
});

test('a transient post edit failure preserves the signup and View List repairs its count', async t => {
    const { post, click, message, edits } = fixture();
    await post('public', 1);
    message.content = edits[0].content;
    const edit = t.mock.method(message, 'edit', async () => { throw new Error('Offline'); });
    assert.match(await click(alice, 'join'), /couldn’t be refreshed/);
    edit.mock.restore();
    assert.ok((await click(bob, 'list')).includes(alice));
    assert.match(edits.at(-1).content, /Full.*1 \/ 1 joined/);
});
