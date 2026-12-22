import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, ComponentType, MessageFlags, MessagePayload, ModalSubmitFields, PermissionFlagsBits } from 'discord.js';
import embedbuilder from '../src/commands/Tools/embedbuilder.js';

const photo = {
    id: '456', name: 'photo.png', contentType: 'image/png', size: 68, width: 1, height: 1,
    url: 'https://cdn.discordapp.com/attachments/123/456/photo.png?ex=6789abcd',
};
const icon = {
    ...photo, id: '457', name: 'icon.png',
    url: 'https://cdn.discordapp.com/attachments/123/457/icon.png?ex=6789abcd',
};

// Build the submitted fields from the actual serialized modal so a missing
// label or incorrect component type fails just as it would in discord.js.
function submittedFields(modal, values) {
    return new ModalSubmitFields(modal.components.map(({ component }) => {
        const { custom_id: customId, type } = component;
        const value = values[customId];
        const field = { type, customId };
        if (type === ComponentType.FileUpload && value) field.attachments = new Collection([[value.id, value]]);
        if (type === ComponentType.TextInput) field.value = value ?? '';
        if (type === ComponentType.StringSelect) field.values = value ?? [];
        return { type: ComponentType.Label, component: field };
    }));
}

async function openBuilder() {
    const user = { id: 'owner' };
    const message = { id: 'dashboard' };
    let preview, collect, buttonFilter, postFilter, chooseChannel;
    const channel = {
        createMessageComponentCollector({ componentType, filter }) {
            if (componentType === ComponentType.ChannelSelect) {
                postFilter = filter;
                return { on(event, handler) { if (event === 'collect') chooseChannel = handler; } };
            }
            assert.equal(componentType, ComponentType.Button);
            buttonFilter = filter;
            return { on(event, handler) { if (event === 'collect') collect = handler; } };
        },
    };
    await embedbuilder.execute({
        id: 'builder', user, channel, client: {}, guild: { members: { me: {} } }, guildId: 'guild', deferred: true,
        async fetchReply() { return message; },
        async editReply({ embeds }) { preview = embeds[0].toJSON(); return message; },
    });
    const button = { user, message, id: 'button', customId: 'eb_main_set_images' };
    assert.ok(buttonFilter(button));
    assert.ok(!buttonFilter({ ...button, message: { id: 'another-dashboard' } }));

    async function submit(values) {
        let modal, modalFilter, submitted, reply;
        await collect({
            ...button,
            async showModal(builder) { modal = builder.toJSON(); this.replied = true; },
            async awaitModalSubmit({ filter }) {
                modalFilter = filter;
                submitted = {
                    id: 'submission', user, message, customId: modal.custom_id,
                    fields: submittedFields(modal, values), attachmentSizeLimit: 10 * 1024 * 1024,
                    async deferUpdate() { this.deferred = true; },
                    async reply(payload) { reply = payload; this.replied = true; },
                };
                return filter(submitted) ? submitted : null;
            },
        });
        assert.ok(submitted && modalFilter(submitted));
        assert.ok(!modalFilter({ ...submitted, user: { id: 'other' } }));
        assert.ok(!modalFilter({ ...submitted, customId: 'other-modal' }));
        assert.equal(Boolean(submitted.deferred), !reply);
        const inputs = Object.fromEntries(modal.components.map(({ component }) => [component.custom_id, component]));
        return { inputs, preview, reply };
    }
    async function click(customId) {
        await collect({ ...button, customId, async deferUpdate() {} });
        return preview;
    }
    async function post(canAttach = true) {
        let picker, payload, response;
        await collect({
            ...button, customId: 'eb_main_post_embed', async deferUpdate() {},
            async followUp({ components }) { picker = components[0].toJSON().components[0]; },
        });
        const destination = {
            permissionsFor: () => ({ has: flag => canAttach || flag !== PermissionFlagsBits.AttachFiles }),
            async send(options) {
                payload = MessagePayload.create({ client: { options: {} } }, options).resolveBody();
                await payload.resolveFiles();
            },
        };
        const selection = {
            user, customId: picker.custom_id, channels: new Collection([['channel', destination]]),
            async deferUpdate() {}, async followUp(message) { response = message; },
        };
        assert.ok(postFilter(selection));
        assert.ok(!postFilter({ ...selection, customId: 'other-picker' }));
        await chooseChannel(selection);
        return { payload, response };
    }
    return { submit, click, post };
}

test('Set Images opens one optional upload and URL field per image and previews both uploads', async () => {
    const { submit } = await openBuilder();
    const { inputs, preview } = await submit({
        image_upload: photo, thumbnail_upload: icon, image_url: 'https://example.org/ignored.png',
    });
    assert.equal(inputs.clear_images, undefined);
    for (const slot of ['image', 'thumbnail']) {
        const upload = inputs[slot + '_upload'];
        assert.equal(upload.type, ComponentType.FileUpload);
        assert.equal(upload.required, false);
        assert.equal(upload.min_values, 0);
        assert.equal(upload.max_values, 1);
        assert.ok(upload.file_types.includes('.png'));
        assert.equal(inputs[slot + '_url'].type, ComponentType.TextInput);
        assert.equal(inputs[slot + '_url'].required, false);
    }
    assert.equal(preview.image.url, photo.url);
    assert.equal(preview.thumbnail.url, icon.url);
});

test('invalid image fields reply privately and leave both saved images unchanged', async () => {
    const { submit, click } = await openBuilder();
    await submit({ image_upload: photo, thumbnail_upload: icon });
    for (const values of [
        { image_url: 'https://example.org/changed.png', thumbnail_url: 'invalid' },
        { image_upload: { ...photo, contentType: 'text/plain', name: 'notes.txt' }, thumbnail_upload: photo },
        { image_upload: { ...photo, size: 11 * 1024 * 1024 } },
        { image_upload: { ...photo, url: 'https://example.org/attachments/123/photo.png' } },
        { image_upload: icon, thumbnail_upload: { ...photo, size: 11 * 1024 * 1024 } },
    ]) {
        const { reply } = await submit(values);
        assert.equal(reply?.flags, MessageFlags.Ephemeral);
        // Force a fresh render to catch a partial state change hidden by an unchanged preview.
        const preview = await click('eb_main_toggle_timestamp');
        assert.equal(preview.image.url, photo.url);
        assert.equal(preview.thumbnail.url, icon.url);
    }
});

test('posting an image-only embed reattaches both files and never downloads typed links', async t => {
    const { submit, post } = await openBuilder();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png));
    await submit({ image_upload: photo, thumbnail_upload: { ...icon, name: photo.name } });
    const denied = await post(false);
    assert.match(denied.response.content, /Attach Files/);
    assert.equal(denied.payload, undefined);
    assert.equal(fetch.mock.callCount(), 0);
    const { payload } = await post();
    assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [photo.url, icon.url]);
    const [embed] = payload.body.embeds;
    assert.equal(embed.description, undefined);
    assert.equal(embed.image.url, 'attachment://image.png');
    assert.equal(embed.thumbnail.url, 'attachment://thumbnail.png');
    assert.deepEqual(payload.files.map(file => file.name), ['image.png', 'thumbnail.png']);
    assert.deepEqual(payload.files[0].data, png);
    await submit({ image_url: 'https://example.org/banner.jpg', clear_images: ['thumbnail'] });
    const linked = await post(false);
    assert.equal(linked.payload.body.embeds[0].image.url, 'https://example.org/banner.jpg');
    assert.equal(linked.payload.files.length, 0);
    assert.equal(fetch.mock.callCount(), 2);
});

test('expired or mislabeled uploads fail privately without sending a broken embed', async t => {
    const { submit, post } = await openBuilder();
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    await submit({ image_upload: photo });
    for (let attempt = 0; attempt < 2; attempt++) {
        const { payload, response } = await post();
        assert.equal(payload, undefined);
        assert.equal(response.flags, MessageFlags.Ephemeral);
        assert.match(response.content, /Unable to post/);
        fetch.mock.mockImplementation(async () => new Response(Buffer.alloc(photo.size)));
    }
});

test('URLs and files mix, blanks preserve existing images, and removal and reset clear them', async () => {
    const { submit, click } = await openBuilder();
    const mixed = { image_url: 'https://example.org/banner.png', thumbnail_upload: icon };
    await submit(mixed);
    const { inputs, preview } = await submit({});
    assert.equal(preview.image.url, mixed.image_url);
    assert.equal(preview.thumbnail.url, icon.url);
    assert.equal(inputs.clear_images.type, ComponentType.StringSelect);
    assert.equal(inputs.clear_images.required, false);
    assert.equal(inputs.clear_images.max_values, 2);
    assert.deepEqual(inputs.clear_images.options.map(option => option.value).sort(), ['image', 'thumbnail']);
    const cleared = await submit({ clear_images: ['image'] });
    assert.equal(cleared.preview.image, undefined);
    assert.equal(cleared.preview.thumbnail.url, icon.url);
    const restored = await submit(mixed);
    assert.deepEqual(restored.inputs.clear_images.options.map(option => option.value), ['thumbnail']);
    const both = await submit({ clear_images: ['image', 'thumbnail'] });
    assert.equal(both.preview.image, undefined);
    assert.equal(both.preview.thumbnail, undefined);
    await submit({ image_upload: photo, thumbnail_upload: icon });
    const reset = await click('eb_main_reset_all');
    assert.equal(reset.image, undefined);
    assert.equal(reset.thumbnail, undefined);
});
