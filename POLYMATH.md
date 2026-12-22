# Polymath · The Crimson Court

The fork keeps the existing slash commands. Use `/help` for the new menu. The new staff tools share one `/polymath` command to fit [Discord's global command limit](https://docs.discord.com/developers/interactions/application-commands). Each action checks the caller's permissions. The theme applies to bot messages and status. The profile and banner stay under your control.

## Railway

Keep your existing bot service and database. Review the following [service variables](https://docs.railway.com/guides/variables) before the first deployment. Store credentials in Railway and keep them out of Git, Discord and screenshots.

| Setting | What to check |
| --- | --- |
| `DISCORD_TOKEN`, `CLIENT_ID` | Keep the existing bot token and application ID. |
| `DATABASE_URL` or `POSTGRES_URL` | Reference the existing PostgreSQL database. If both are set, `POSTGRES_URL` wins. No new tables are required. |
| `SUPPORT_SERVER_URL` | Optional Discord invite. The support button otherwise links to the fork. |
| `POSTGRES_CA_CERT` | If PostgreSQL uses a private certificate authority, provide its trusted PEM certificate. The database hostname must match the certificate. |
| `PROTECTED_ROLE_IDS` | Comma-separated Discord role IDs. Include staff and any other roles that the bot should leave alone. An invalid ID pauses changes covered by the role policy. |
| `LAVALINK_HOST`, `LAVALINK_PORT`, `LAVALINK_PASSWORD`, `LAVALINK_SECURE` | Choose a trusted music server. Use a hostname without a scheme. External hosts require TLS. An existing `LAVALINK_NODES` JSON array overrides these values. Leave `LAVALINK_NODES_FILE` unset unless you supply a trusted file. Without a valid configuration music stays disabled. |
| `YOUTUBE_API_KEY` | YouTube Data API v3 key for live detection. Public upload checks work without one. |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | Set both for Twitch streams and videos. Use Twitch app credentials, separate from Discord's application ID. |
| `ALERTS_WEBHOOK_SECRET` | Only for a trusted event relay. Use 32–256 random printable ASCII characters without spaces. One secret covers all subscribed servers. TikTok requires this integration. |
| `CORS_ORIGIN` | Leave empty for server-to-server requests. For browser access list exact HTTPS origins separated by commas. Wildcards are ignored. |
| `LOG_MESSAGE_CONTENT`, `LOG_TO_FILE` | Both default to false. The first enables short, redacted excerpts of edited and deleted messages in Discord audit logs. The second enables rotating application logs on disk. Neither clears existing logs. |

Use one running bot instance so polling, security locks, moderation counters and case writes stay coordinated. The Dockerfile runs Node 26 as a non-root user. On startup the bot restores locks from PostgreSQL before connecting to Discord. Production startup stops if storage or lock restoration fails. Use `/ready` for deployment readiness. Use `/health` only to check the web process. These endpoints no longer display internal metrics. The service does not need a public domain for Discord or outbound polling.

**Before deploying**, confirm PostgreSQL accepts verified TLS. The bot applies its own [PostgreSQL TLS settings](https://node-postgres.com/features/ssl) and ignores SSL parameters in the URL. If a private service cannot support verified TLS, `POSTGRES_SSL=false` is accepted only for a private `.railway.internal` hostname, loopback or the local Compose database. This turns off PostgreSQL TLS. Prefer a matching hostname and trusted CA. Never use the public database proxy for unencrypted traffic.

For local Compose, set a unique `POSTGRES_PASSWORD` in the ignored environment file. Use the existing database password if the volume already contains data. The web port binds only to loopback. If using the local music profile, configure `LAVALINK_HOST=lavalink`, port 2333 and a unique shared password.

## Discord setup

1. In the Developer Portal, open Polymath → Bot → Privileged Gateway Intents. Enable Server Members Intent and Message Content Intent for member events and message processing.
2. In Server Settings → Roles, place Polymath above the roles and members it should manage. Give it Manage Roles for role changes, and only the moderation permissions you intend to use. Ban Members, Kick Members, Manage Messages and Moderate Members control different actions.
3. Give it View Channel, Send Messages, Embed Links and Read Message History in panel and logging channels. For music, allow View Channel, Connect and Speak in the voice channel.
4. Run `/logging channel` with **Audit** and a private staff channel. In `/logging dashboard`, enable logging and the moderation, member and role events you want.
5. Check `/polymath guard status` for settings and audit destination. New configurations default to **Log only** for both options. Previously saved values still apply. Set `botalerts` to true in `/polymath guard setup` for a summary of sensitive permissions when a bot joins.

### Emergency controls

Only the Discord server owner can use `/polymath security lock`, `/polymath security status` and `/polymath security unlock`. The owner can recover even if the Community command category is disabled inside the bot. Keep the owner able to run slash commands in Discord.

Locking pauses new commands, buttons and forms, automatic role assignments, creator announcements and automatic guard enforcement in this server. It requests a voice disconnect. Audit logs and unrelated scheduled jobs may continue. The lock does not change Discord permissions, freeze the server itself, cancel requests already sent, or undo completed actions. If a lock cannot be saved, it lasts only for the current process. Restore database access and repeat the lock before restarting. A failed unlock keeps the lock active.

### Protection and staff commands

- `/massban` and `/masskick` are slash-only. The caller needs Manage Server and the corresponding native permission. Specify a reason and up to five distinct current members. Confirm the private preview within 30 seconds. Both actions share a limit of one confirmed batch per server per minute. A restart resets this cooldown. A configured moderator role or bot-owner ID alone cannot authorize moderation commands with declared Discord permissions.
- The role policy protects configured moderator and administrator roles, designated IDs and roles with sensitive permissions. Automatic assignments, level rewards and self-service role panels also block roles that open a private channel. Authorized staff can still give ordinary private roles manually. The policy leaves existing memberships in place.
- For an existing verification panel, use `/verification dashboard` → **Change Verified Role** and select the role again. For a new panel, use `/verification setup`. Polymath needs **Manage Roles** and a role above the verified role.
- If the role opens channels hidden from @everyone, a server administrator must review the list. Select **Approve Member Access** only if every channel and category shown is intended for anyone who presses **Verify** or runs `/verify`. Cancel if a staff or restricted channel appears. Adding another private channel to the role requires a new review before Polymath can assign it again.

- `/polymath guard setup` changes only supplied settings. Defaults flag 6 messages from one account in 5 seconds, 5 distinct user or role mentions in one message, or 8 distinct eligible joins in 30 seconds. Staff, the owner and bots are exempt. Counters reset at restart.
- **Delete** removes flagged messages. **Timeout** applies a five-minute timeout to eligible arrivals at or above the join threshold whose accounts are under 24 hours old. Earlier arrivals are left alone. These modes require Manage Messages and Moderate Members respectively. Guard configuration requires Manage Server.
- `/polymath guard identify` shows the account age and [Discord bot flag](https://docs.discord.com/developers/resources/user). A standard account can still be automated. Join logs label bots separately.
- Existing `/ban`, `/kick`, `/timeout`, `/warn` and `/cases` remain available. Use `/polymath role give` or `/polymath role take` with a member, role and optional reason. The caller needs Manage Roles. Both the caller and bot must outrank the target and role. Managed, staff and other sensitive roles are blocked.

### Embed colors

With **Manage Server**, run `/polymath colors set` and pick a preset or enter six hex digits with or without `#`. The bot shows a private preview and saves the change for this server. Use the optional **target** field to search for a command, category or automated feature.

| To change | Example |
| --- | --- |
| Server default | `/polymath colors set color:#980C30` |
| Reaction-role panels | `/polymath colors set color:purple target:reactroles` |
| Music category | `/polymath colors set color:teal target:music` |
| One command | `/polymath colors set color:#336699 target:queue` |
| Welcome messages | `/polymath colors set color:gold target:welcome` |

Use `/polymath colors show` to list overrides or add a target to preview its color. Run `/polymath colors reset target:queue` to inherit the music color again. Reset without a target removes only the server default. Choose `target:all` to clear all theme settings for this server.

Changes apply when the bot sends or updates an embed. A command override takes priority over its category, then the server default, then the original colors. A server default also recolors status messages, including errors. Explicit panel colors, colors chosen in `/embedbuilder` and `/hexcolor` samples keep their chosen shade.

### Images in the embed builder

Run `/embedbuilder` and click **Set Images**. Drag a PNG, JPEG, GIF or WebP into **Large image** or **Thumbnail**, or click the box to browse. You can fill both boxes at once, use image URLs instead, or mix a file and a link. An upload takes priority over a link for the same box.

Submit to preview your changes. Blank fields keep the current images. Use **Remove existing images** to clear either one. **Post Embed** also works with just an image. Polymath needs **Attach Files** in the destination channel to publish uploads and keep them attached to the post.

### Emoji role panels

An administrator can run `/reactroles setup` with a channel, title, description, `role1` and `emoji1`. Add up to five pairs at creation. Use a single emoji like 🩸 or a local name like `:moon:`. Blank emoji fields default to 🦇.

To color just one panel, supply the optional `color` field during setup. For an existing post, open `/reactroles dashboard`, select the panel and choose **Edit Text & Color**. Enter a hex color or leave it blank to inherit the current theme. Submitting the form updates that post immediately.

Open `/reactroles dashboard` as an administrator and select an existing panel. Each server can have five panels with up to 25 roles each. Saving changes updates the original post in place.

- Pick a role in the first dropdown to edit its emoji, label, description and position. Position 1 goes first. Each role’s emoji appears in the public list, the dropdown and the member’s private confirmation. Leave the label blank to follow the Discord role name.
- Use **Add or remove a role** to change which roles the panel offers. Removing an option leaves existing memberships intact.
- **Edit Text & Color** also controls the role list heading and footer. A blank footer restores the automatic selection instructions.
- **Set Images** accepts uploads and URLs for a large image and thumbnail. Uploaded files stay with the post across edits. If the post is deleted, upload those files again after reposting.
- **Menu Settings** changes the dropdown prompt and the maximum number of choices. Enter 1 for single selection, 2–25 for a limit, or leave the limit blank to allow all. Members select every role they want to keep, or clear the menu to remove their selections. A new limit applies when members next use the panel.
- **Pause** disables the menu without changing anyone’s roles. **Resume** reopens it.

### Music

Join voice, then use `/play` with a link or a title. Choose YouTube, SoundCloud or Spotify from **source** for a title search. A link determines its own service. Use `/queue`, `/nowplaying` and `/music` for playback controls.

Use a [Lavalink 4.2 or newer node with DAVE support](https://github.com/lavalink-devs/Lavalink/releases/tag/4.2.0). Check for [YouTube source support](https://github.com/lavalink-devs/youtube-source), SoundCloud and [LavaSrc](https://github.com/topi314/LavaSrc) with Spotify enabled. Configure search credentials and playable sources on the node. Spotify metadata is used to match audio elsewhere, so a match may be missing or differ from the original. Public node capabilities can change.

### Creator announcements

With **Manage Server**, use `/polymath alerts set` and select a platform, creator and channel. New subscriptions default to all available events with pings off. To edit an alert, select the same creator and supply only the options you want to change. Check `/polymath alerts list` for channels, pings and delivery status. Use `/polymath alerts remove` to stop following a creator. Each server can follow up to 20 creators.

| Alert | Choose a role | Or choose a broadcast or turn pings off |
| --- | --- | --- |
| Streams | `live_role` | `live_ping` → @here, @everyone or Off |
| Videos | `video_role` | `video_ping` → @here, @everyone or Off |

Each event has one audience. For example, select **Stream Alerts** in `live_role` and **@here** in `video_ping`. Choosing **Off** clears the previous role or broadcast for that event. Use `events` to change which announcements get posted.

Both you and Polymath need permission to send messages and mention the chosen audience in the destination. Polymath also needs **Embed Links**. If a role disappears or Polymath loses permission to mention it, announcements continue without a ping.

#### Testing an alert

Run `/polymath alerts test` and choose **YouTube** or **Twitch** and **Live stream** or **Video**. The default private sample works without a creator or provider credentials. Choose a saved creator to preview its filter, channel and ping. Tests leave event history unchanged.

| Mode | What happens |
| --- | --- |
| Private sample | Shows only you a sample. Nobody gets pinged. |
| Post sample without pings | Posts a labeled test in the selected channel or the creator’s saved channel. |
| Post sample and actually ping the saved audience | **Sends a real ping** for an enabled event in the saved channel. You cannot override the destination. |
| Check YouTube or Twitch privately | Looks up the creator and shows a matching event or explains why none was found. YouTube checks the recent feed and skips the scheduled live search. |

You can save YouTube and Twitch alerts before configuring credentials. Check the delivery status before relying on them. Inactive alerts start working when the required credentials or relay are available.

#### Provider setup

| Platform | Creator field | Delivery |
| --- | --- | --- |
| YouTube | 24-character channel ID starting with `UC` | [Public feed](https://developers.google.com/youtube/v3/guides/push_notifications) for uploads. An API key distinguishes upcoming, live and recorded videos. Without a key, a live feed item can appear as an upload. |
| Twitch | Channel login | [Helix](https://dev.twitch.tv/docs/api/reference/) for active streams and newly published public videos. |
| TikTok | Username | A trusted relay must send events. [TikTok's listed webhook events](https://developers.tiktok.com/docs/en/webhooks-events) omit general live starts. |

Polling runs about every three minutes. A separate YouTube live search rotates through one creator every 18 minutes to limit quota use. Brief streams can be missed. Polling skips uploads published before subscription and may announce a stream already in progress. The bot remembers the last 100 event IDs per subscription.

### Optional relay

The relay needs a reachable HTTPS address for the bot, a matching subscription, and the shared secret. It must detect the event and send the JSON below to `POST /hooks/alerts` with `Content-Type: application/json` and `Authorization: Bearer <secret>`. Setting the secret alone does not start TikTok monitoring.

```json
{
  "guildId": "123456789012345678",
  "platform": "tiktok",
  "creator": "example_creator",
  "kind": "live",
  "id": "1234567890123456789",
  "title": "Evening stream"
}
```

Use strings for IDs. For `video`, supply the actual video ID. For `live`, use a stable ID for that broadcast. Twitch and TikTok IDs are numeric and YouTube IDs have 11 characters. The title is optional plain text. The bot builds the link and uses the saved Discord channel. HTTP 204 covers delivery and duplicates. Check the payload for 400, authorization for 401, the subscription or disabled relay for 404, and bot readiness and posting permissions for 503.

## Local checks

Run `npm test` with the locked dependencies installed. The tests use simulated Discord, storage and provider responses. After deployment, verify a disposable role, a log-only rule, a track from each enabled music source and a creator announcement in a private test channel before using public destinations.
