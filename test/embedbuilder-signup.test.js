import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, ComponentType, MessageFlags, ModalSubmitFields, PermissionsBitField } from 'discord.js';
import builder from '../src/commands/Tools/embedbuilder.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getVideoSignupKey } from '../src/utils/database/keys.js';

const user = { id: 'owner' };
const member = { user };
const guildId = '123456789012345678';
const messageId = '123456789012345679';

async function draft() {
    const client = { db: new MemoryStorage() };
    const handlers = new Map();
    const posted = [];
    let dashboard, next = 0;
    const channel = {
        createMessageComponentCollector({ componentType, filter }) {
            return { on(event, fn) {
                if (event === 'collect') handlers.set(componentType, item => {
                    assert.ok(filter(item));
                    return fn(item);
                });
            } };
        },
    };
    const root = {
        id: 'builder', client, user, member, channel, guildId, guild: { members: { me: {} } }, deferred: true,
        async editReply(payload) { dashboard = payload; },
    };
    await builder.execute(root);
    const button = (action, methods = {}) => handlers.get(ComponentType.Button)({
        id: String(++next), user, customId: 'eb_main_' + action, async deferUpdate() {}, ...methods,
    });
    async function submit(visibility, limit = '', wait = null) {
        let modal, response;
        await button('video_signups', {
            async showModal(builder) { modal = builder.toJSON(); },
            async awaitModalSubmit({ filter }) {
                const customId = modal.custom_id;
                assert.ok(filter({ customId, user }));
                assert.ok(!filter({ customId, user: { id: 'other' } }));
                assert.ok(!filter({ customId: 'other', user }));
                if (wait) await wait();
                const fields = new ModalSubmitFields(modal.components.map(({ type, component }) => ({
                    type, component: {
                        type: component.type, customId: component.custom_id,
                        value: component.type === ComponentType.RadioGroup ? visibility : limit,
                    },
                })));
                return {
                    user, customId, fields, async deferUpdate() {},
                    async reply(value) { response = value; }, async followUp(value) { response = value; },
                };
            },
        });
        return { modal, response };
    }
    async function picker() {
        let menu;
        await button('post_embed', { async followUp(payload) { menu = payload; } });
        const handler = handlers.get(ComponentType.ChannelSelect);
        const customId = menu.components[0].toJSON().components[0].custom_id;
        return async (manage = true, send = true) => {
            let response;
            const destination = {
                guildId, id: '123456789012345680',
                permissionsFor: who => new PermissionsBitField(who !== member ? ['Administrator']
                    : ['ViewChannel', ...(manage ? ['ManageMessages'] : []), ...(send ? ['SendMessages'] : [])]),
                async send(payload) {
                    const post = { payload };
                    posted.push(post);
                    return {
                        id: messageId, async edit(panel) { post.panel = panel; }, async delete() { posted.pop(); },
                    };
                },
            };
            await handler({
                user, member, customId, channels: new Collection([[destination.id, destination]]),
                async deferUpdate() {}, async followUp(payload) { response = payload; },
            });
            return response;
        };
    }
    return {
        button, submit, picker, posted, root,
        chooseColor: value => handlers.get(ComponentType.StringSelect)({
            customId: 'eb_color_pick', values: [value], user, async deferUpdate() {},
        }),
        preview: () => dashboard.embeds[0].toJSON(),
        summary: () => dashboard.embeds[1].toJSON().description,
        buttons: () => dashboard.components.flatMap(row => row.toJSON().components),
        saved: () => client.db.get(getVideoSignupKey(guildId, messageId)),
    };
}

test('one click previews the buttons and sends active controls with the first public message', async () => {
    const d = await draft();
    const [toggle, settings, edit] = d.buttons();
    assert.equal(toggle.label, 'Add Join Button');
    assert.equal(toggle.emoji.name, '🎬');
    assert.equal(settings.label, 'Video Signups');
    assert.equal(edit.label, 'Edit Existing');
    await d.button('toggle_join');
    const preview = d.buttons().filter(b => b.custom_id.startsWith('eb_preview_'));
    assert.deepEqual(preview.map(b => b.label), ['Join Video', 'Leave', 'View List', 'Close Signups']);
    assert.ok(preview.every(b => b.disabled && b.emoji.name));
    assert.match(d.summary(), /Staff only.*Unlimited/);
    await (await d.picker())();
    assert.equal(d.posted.length, 1);
    assert.equal(d.posted[0].panel, undefined);
    const buttons = d.posted[0].payload.components[0].toJSON().components;
    assert.deepEqual(buttons.map(b => b.custom_id), ['join', 'leave', 'list', 'close'].map(id => 'video_signup:' + id));
    assert.equal(buttons[0].emoji.name, '🎬');
    assert.ok(buttons.every(b => !b.disabled));
    assert.equal((await d.saved()).visibility, 'staff');
    await d.button('toggle_join');
    assert.equal(d.buttons()[0].label, 'Add Join Button');
    assert.ok(!d.buttons().some(b => b.custom_id.startsWith('eb_preview_')));
});

test('video signups start off, validate capacity and post a staff-only signup without extra content', async () => {
    const d = await draft();
    assert.equal(d.buttons().find(b => b.custom_id === 'eb_main_video_signups').label, 'Video Signups');
    assert.match(d.summary(), /Video Signups.*Off/);
    const { modal } = await d.submit('staff', '9');
    const [visibility, limit] = modal.components.map(row => row.component);
    assert.deepEqual(visibility.options.map(option => option.value), ['off', 'staff', 'public']);
    assert.equal(visibility.options.find(option => option.default).value, 'staff');
    assert.equal(limit.required, false);
    assert.equal(d.preview().title, 'Video Signups');
    for (const input of ['0', '-1', '1.5', '1e2', '1000']) {
        const invalid = await d.submit('public', input);
        assert.equal(invalid.response.flags, MessageFlags.Ephemeral);
        assert.match(invalid.response.content, /999/);
        assert.equal(invalid.modal.components[1].component.value, '9');
    }
    assert.match(d.summary(), /Staff only.*9/);
    assert.match((await (await d.picker())(false)).content, /Manage Messages/);
    assert.match((await (await d.picker())(true, false)).content, /Send Messages/);
    assert.equal(d.posted.length, 0);
    await (await d.picker())();
    assert.equal(d.posted[0].payload.embeds[0].toJSON().title, 'Video Signups');
    assert.equal((await d.saved()).visibility, 'staff');
    assert.equal((await d.saved()).capacity, 9);
});

test('public unlimited signups preserve the image and chosen color, Off leaves a plain embed', async () => {
    const d = await draft();
    await d.button('set_color', { async followUp() {} });
    await d.chooseColor('#57F287');
    await d.button('set_images', {
        async showModal() {},
        async awaitModalSubmit() {
            return { async deferUpdate() {}, fields: {
                fields: new Map(), getUploadedFiles: () => null,
                getTextInputValue: name => name === 'image_url' ? 'https://example.org/image.png' : '',
            } };
        },
    });
    await d.submit('public');
    assert.match(d.summary(), /Everyone.*Unlimited/);
    await (await d.picker())();
    assert.equal((await d.saved()).visibility, 'public');
    assert.equal((await d.saved()).capacity, null);
    const posted = d.posted[0].payload.embeds[0].toJSON();
    assert.equal(posted.image.url, 'https://example.org/image.png');
    assert.equal(posted.color, 0x57F287);
    await d.submit('off');
    await (await d.picker())(false);
    assert.equal(d.posted[1].panel, undefined);
    assert.equal(d.posted[1].payload.embeds[0].toJSON().title, undefined);
});

test('reset, newer settings and a failed preview cannot publish a stale signup list', async () => {
    const d = await draft();
    await d.submit('public', '999');
    const oldPicker = await d.picker();
    await d.submit('staff', '1');
    assert.match((await oldPicker()).content, /changed/);
    assert.equal(d.posted.length, 0);
    const original = d.root.editReply;
    d.root.editReply = async () => { throw new Error('preview unavailable'); };
    assert.equal((await d.submit('public')).response.flags, MessageFlags.Ephemeral);
    d.root.editReply = original;
    await d.button('toggle_timestamp');
    assert.match(d.summary(), /Staff only.*1/);
    const stale = await d.submit('public', '2', () => d.button('reset_all'));
    assert.equal(stale.response.flags, MessageFlags.Ephemeral);
    assert.match(d.summary(), /Video Signups.*Off/);
    assert.equal(d.preview().title, undefined);
});
