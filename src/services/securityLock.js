import { Client, Events, MessageFlags } from 'discord.js';
import { Mutex } from '../utils/mutex.js';
import { withInteractionColors } from './embedColors.js';
import { logger } from '../utils/logger.js';

const lockKey = 'security:locked_guilds';

export function isOwnerCommand(interaction) {
    return interaction.isChatInputCommand?.() && interaction.commandName === 'polymath'
        && interaction.options.getSubcommandGroup(false) === 'security';
}

export class ProtectedClient extends Client {
    lockedGuilds = new Set();

    async restoreLocks() {
        const ids = await this.db.getSecurityLocks();
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^\d{17,20}$/.test(id))) {
            throw new Error('Invalid security lock data');
        }
        this.lockedGuilds = new Set(ids);
    }

    isSecurityLocked(guildId) {
        return this.lockedGuilds?.has(guildId) ?? false;
    }

    async setSecurityLock(guildId, enabled) {
        return Mutex.runExclusive(lockKey, async () => {
            // Apply the lock immediately. A failed write must never unlock a guild.
            if (enabled) {
                this.lockedGuilds.add(guildId);
                try {
                    await this.riffy?.players.get(guildId)?.destroy();
                } catch {
                    logger.warn('Unable to disconnect voice during lockdown', { guildId });
                }
            }
            const next = new Set(this.lockedGuilds);
            if (!enabled) next.delete(guildId);
            if (!await this.db.set(lockKey, [...next])) throw new Error('Failed to save security lock');
            this.lockedGuilds = next;
        });
    }

    // Collectors subscribe directly to the client. Stop interactions here, before
    // they can reach a button or modal left open from before the lock.
    emit(event, ...args) {
        if (event === Events.InteractionCreate) {
            const interaction = args[0];
            if (this.isSecurityLocked(interaction.guildId) && !isOwnerCommand(interaction)) {
                const reply = interaction.isAutocomplete()
                    ? interaction.respond([])
                    : interaction.reply({
                        content: 'Polymath is locked by the server owner.',
                        flags: MessageFlags.Ephemeral,
                    });
                void reply.catch(() => {});
                return true;
            }
            return withInteractionColors(interaction, () => super.emit(event, ...args));
        }
        return super.emit(event, ...args);
    }
}
