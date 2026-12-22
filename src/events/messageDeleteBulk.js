import { Events } from 'discord.js';
import { cleanupDeletedVideoSignup } from './messageDelete.js';

export default {
  name: Events.MessageBulkDelete,
  once: false,

  async execute(messages) {
    // Discord emits one bulk event instead of individual messageDelete events.
    for (const message of messages.values()) {
      await cleanupDeletedVideoSignup(message);
    }
  },
};
