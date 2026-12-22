import { PermissionFlagsBits } from 'discord.js';
import { applyImages, downloadImage, imageModal, readImages } from '../../Tools/modules/embedImages.js';

export { imageModal as panelImagesModal };

const slots = ['image', 'thumbnail'];
const prefix = 'attachment://';

export async function preparePanelImages(submitted, current, message) {
    const { images, error } = readImages(submitted, current);
    if (error) return { error };

    // Discord drops existing attachments omitted from an edit's attachments list.
    // Remove only files previously used by this panel and no longer referenced.
    const existing = [...(message.attachments?.values() ?? [])];
    const retained = existing.filter(({ name }) => {
        const ref = prefix + name;
        return !slots.some(key => current[key] === ref) || slots.some(key => images[key] === ref);
    });
    const attachments = retained.map(({ id }) => ({ id }));
    const changes = {};
    const uploads = [];
    for (const key of slots) {
        const image = images[key];
        if (!image || typeof image === 'string') {
            changes[key] = image ?? null;
            continue;
        }
        let name = image.name;
        while (retained.some(file => file.name === name)) name = 'panel-' + name;
        changes[key] = prefix + name;
        uploads.push({ ...image, name });
    }

    if (uploads.length) {
        const me = message.guild?.members?.me ?? submitted.guild?.members?.me;
        if (!me || !message.channel?.permissionsFor(me)?.has(PermissionFlagsBits.AttachFiles)) {
            return { error: 'I need **Attach Files** in the panel channel to upload images.' };
        }
        if (uploads.length + retained.length > 10) {
            return { error: 'The panel already has too many attachments. Remove an image or use a URL.' };
        }
    }
    try {
        const files = await Promise.all(uploads.map(downloadImage));
        return { changes, attachments, files };
    } catch {
        return { error: 'I couldn’t read the uploaded image. Check the file format and upload it again.' };
    }
}

export function applyPanelImages(embed, panel, message, files = []) {
    const images = {};
    const existing = [...(message?.attachments?.values() ?? [])];
    for (const key of slots) {
        const ref = panel[key];
        if (!ref?.startsWith(prefix)) {
            images[key] = ref;
            continue;
        }
        const name = ref.slice(prefix.length);
        // New files use multipart references. Later edits reuse the current
        // message's CDN URL. A deleted panel has no file to link on repost.
        images[key] = files.some(file => file.name === name)
            ? ref
            : existing.find(file => file.name === name)?.url;
    }
    applyImages(embed, images);
    return embed;
}
