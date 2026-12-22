import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder, Events, InteractionWebhook, MessagePayload } from 'discord.js';
import { ProtectedClient } from '../src/services/securityLock.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import {
    getEmbedColors, preserveEmbedColor, restoreEmbedColors, setEmbedColor, targetEmbed, withCommandColors,
} from '../src/services/embedColors.js';

async function makeClient(t, db = new MemoryStorage()) {
    const client = new ProtectedClient({ intents: [] });
    t.after(() => client.destroy());
    client.db = db;
    client.commands = new Map([
        ['help', { category: 'Core' }], ['ping', { category: 'Core' }],
        ['queue', { category: 'Music' }], ['embedbuilder', { category: 'Tools' }],
    ]);
    await restoreEmbedColors(client);
    return client;
}

function serialize(target, ...embeds) {
    return MessagePayload.create(target, { embeds }).resolveBody().body.embeds;
}

test('saved settings restore per server, including simultaneous writes and black', async t => {
    const client = await makeClient(t);
    await Promise.all([
        setEmbedColor(client, 'one', 'default', 0),
        setEmbedColor(client, 'one', 'help', 0x123456),
        setEmbedColor(client, 'two', 'default', 0xffffff),
    ]);
    const restarted = await makeClient(t, client.db);
    assert.deepEqual(getEmbedColors(restarted, 'one'), { default: 0, help: 0x123456 });
    const original = { title: 'Original', color: 123 };
    const send = guildId => serialize({ client: restarted, guildId }, original)[0].color;
    assert.equal(send('one'), 0);
    assert.equal(send('two'), 0xffffff);
    assert.equal(send('three'), 123);
    assert.equal(original.color, 123);
    await setEmbedColor(restarted, 'one', 'all', null);
    assert.equal(send('one'), 123);
    assert.equal(send('two'), 0xffffff);
});

test('slash commands, prefix commands and delayed webhook edits retain the correct color', async t => {
    const client = await makeClient(t);
    await setEmbedColor(client, 'one', 'core', 0x123456);
    await setEmbedColor(client, 'one', 'help', 0x112233);
    await setEmbedColor(client, 'two', 'default', 0x445566);
    const webhook = new InteractionWebhook(client, '123', 'offline');
    const embed = new EmbedBuilder().setTitle('Hello').setColor(123);
    const channel = { client, guildId: 'one' };
    client.once(Events.InteractionCreate, () => {
        assert.equal(serialize(channel, embed)[0].color, 0x112233);
    });
    client.emit(Events.InteractionCreate, { client, guildId: 'one', commandName: 'help', webhook });
    await Promise.all([
        withCommandColors('one', 'ping', async () => {
            await Promise.resolve();
            assert.equal(serialize(channel, embed)[0].color, 0x123456);
        }),
        withCommandColors('two', 'help', async () => {
            await Promise.resolve();
            assert.equal(serialize({ client, guildId: 'two' }, embed)[0].color, 0x445566);
            assert.equal(serialize(webhook, embed)[0].color, 0x112233);
        }),
    ]);
    assert.equal(embed.toJSON().color, 123);
});

test('automatic sends, explicit choices and theme defaults can share one Discord payload', async t => {
    const client = await makeClient(t);
    await setEmbedColor(client, 'one', 'default', 1);
    await setEmbedColor(client, 'one', 'logging', 2);
    await setEmbedColor(client, 'one', 'birthday', 3);
    await setEmbedColor(client, 'one', 'queue', 4);
    await setEmbedColor(client, 'one', 'music', 5);
    const embeds = withCommandColors('one', 'queue', () => serialize({ client, channel: { guildId: 'one' } },
        targetEmbed(new EmbedBuilder().setTitle('Log'), 'logging'),
        targetEmbed({ title: 'Birthday', color: 123 }, 'birthday'),
        preserveEmbedColor(new EmbedBuilder().setTitle('My color').setColor(0)),
        targetEmbed({ title: 'Queue' }, 'music'),
        targetEmbed({ title: 'Welcome' }, 'welcome'),
    ));
    assert.deepEqual(embeds.map(embed => embed.color), [2, 3, 0, 4, 1]);
    const dm = serialize({ client }, targetEmbed({ title: 'DM' }, 'verification', 'one'));
    assert.deepEqual(dm, [{ title: 'DM', color: 1 }]);
});
