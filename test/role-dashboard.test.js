import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, ComponentType, MessageFlags, PermissionsBitField } from 'discord.js';
import panels from '../src/commands/Reaction_roles/reactroles.js';
import { getReactionRoleKey } from '../src/utils/database/keys.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';

const guildId = '100000000000000001';
const channelId = '100000000000000002';
const messageId = '100000000000000003';
const first = '100000000000000004';
const second = '100000000000000005';
const key = getReactionRoleKey(guildId, messageId);

async function fixture() {
    const permissions = new PermissionsBitField(['Administrator']);
    const guild = { id: guildId, ownerId: 'admin', roles: { everyone: {}, cache: new Map() },
        members: { me: { permissions, roles: { highest: { comparePositionTo: () => 1 } } } } };
    for (const [id, name] of [[first, 'News'], [second, 'Videos']]) {
        guild.roles.cache.set(id, { guild, id, name, permissions: new PermissionsBitField() });
    }
    const client = { db: new MemoryStorage() };
    client.db.getGuildRoleConfig = async () => ({});
    // A panel predating dashboard customization stores its text only on the Discord message.
    await client.db.set(key, { guildId, channelId, messageId, roles: [first, second], emojis: { [first]: '📰' } });
    const handlers = new Map();
    let dashboard;
    const message = {
        id: messageId, guild, attachments: new Collection(),
        embeds: [{ title: 'Existing panel', description: 'Choose your notifications' }],
        components: [{ type: 3, custom_id: 'reaction_roles' }],
        async edit(payload) {
            this.embeds = payload.embeds.map(embed => embed.toJSON());
            this.components = payload.components.map(row => row.toJSON());
            return this;
        },
    };
    const channel = {
        id: channelId, permissionsFor: () => permissions,
        messages: { fetch: async () => message },
        createMessageComponentCollector({ componentType, filter }) {
            return { on(event, handler) {
                if (event === 'collect') handlers.set(componentType, { filter, handler });
            } };
        },
    };
    message.channel = channel;
    guild.channels = { cache: new Map([[channelId, channel]]), fetch: async () => channel };
    const base = { client, guild, guildId, channel, user: { id: 'admin' }, member: { id: 'admin', permissions } };
    async function open() {
        await panels.execute({
            ...base, id: 'open', deferred: true, fetchReply: async () => ({ id: 'dashboard' }),
            options: { getSubcommand: () => 'dashboard', getString: () => messageId },
            async editReply({ components }) {
                dashboard = components.flatMap(row => row.toJSON().components);
            },
        });
    }
    await open();
    async function edit(action, inputs = {}, values = []) {
        const customId = 'rr_' + action + '_' + guildId;
        const control = dashboard.find(item => item.custom_id === customId);
        assert.ok(control, 'Missing dashboard control ' + customId);
        const { handler, filter } = handlers.get(control.type);
        let modal, result;
        const reply = {
            async deferReply({ flags }) { assert.equal(flags, MessageFlags.Ephemeral); },
            async editReply(payload) { result = payload.content ?? payload; },
        };
        const click = {
            ...base, ...reply, id: 'action', message: { id: 'dashboard' }, customId, values,
            async showModal(builder) { modal = builder.toJSON(); },
            async awaitModalSubmit({ filter }) {
                const submitted = { ...base, ...reply, customId: modal.custom_id, fields: {
                    fields: new Collection(), getUploadedFiles: () => null,
                    getTextInputValue: id => inputs[id] ?? '', getStringSelectValues: () => [second],
                } };
                assert.ok(filter(submitted));
                return submitted;
            },
        };
        assert.ok(filter(click));
        assert.ok(!filter({ ...click, message: { id: 'other' } }));
        assert.ok(!filter({ ...click, user: { id: 'other' } }));
        await handler(click);
        return { modal, result };
    }
    return { edit, open, message, saved: () => client.db.get(key), dashboard: () => dashboard,
        menu: () => message.components[0].components[0] };
}

test('existing dashboard updates one post and keeps emoji, order, text, media and settings after reopening', async () => {
    const { edit, open, message, saved, dashboard, menu } = await fixture();
    const { modal } = await edit('edit_text', {
        panel_title: 'Events', panel_description: 'Opt in here', panel_color: '#123456',
        panel_heading: 'Updates', panel_footer: 'Your own choices',
    });
    assert.equal(modal.components[0].components[0].value, 'Existing panel');
    await edit('images', { image_url: 'https://example.org/events.png', thumbnail_url: 'https://example.org/logo.jpg' });
    await edit('role', { emoji: '🎬', label: 'Clips', description: 'New uploads', position: '1' }, [second]);
    await edit('menu', { placeholder: 'Pick one', limit: '1' });
    assert.deepEqual(menu().options.map(option => option.value), [second, first]);
    assert.deepEqual(menu().options.map(option => option.emoji.name), ['🎬', '📰']);
    assert.equal(menu().options[0].label, 'Clips');
    assert.equal(menu().options[0].description, 'New uploads');
    assert.equal(menu().max_values, 1);
    assert.equal(menu().min_values, 0);
    await edit('pause');
    assert.equal(menu().disabled, true);
    await open();
    assert.equal(dashboard().find(c => c.custom_id.startsWith('rr_role_')).options[0].emoji.name, '🎬');
    await edit('resume');
    assert.equal(menu().placeholder, 'Pick one');
    assert.equal(menu().disabled, false);
    const embed = message.embeds[0];
    assert.equal(embed.title, 'Events');
    assert.equal(embed.fields[0].name, 'Updates');
    assert.equal(embed.fields[0].value, '🎬 <@&' + second + '>\n📰 <@&' + first + '>');
    assert.equal(embed.footer.text, 'Your own choices');
    assert.equal(embed.image.url, 'https://example.org/events.png');
    assert.equal(embed.thumbnail.url, 'https://example.org/logo.jpg');
    assert.equal(embed.color, 0x123456);
    assert.equal((await saved()).messageId, messageId);
    await edit('opts', {}, ['remove_role']);
    const current = await saved();
    for (const map of ['emojis', 'roleLabels', 'roleDescriptions']) assert.equal(current[map][second], undefined);
    assert.equal(menu().options[0].emoji.name, '📰');
});

test('invalid limits never change the post, and clearing a limit restores multiple selections', async () => {
    const { edit, saved, menu } = await fixture();
    await edit('menu', { limit: '1' });
    for (const limit of ['0', '1x', '26']) {
        assert.match((await edit('menu', { limit })).result, /whole number/);
        assert.equal(menu().max_values, 1);
    }
    await edit('menu', { limit: '12' });
    assert.equal((await saved()).maxSelections, 12);
    assert.equal(menu().max_values, 2);
    await edit('menu');
    assert.equal((await saved()).maxSelections, null);
    assert.equal(menu().max_values, 2);
});
