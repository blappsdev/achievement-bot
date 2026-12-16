import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Client,
  DiscordAPIError,
  EmbedBuilder,
  type MessageCreateOptions,
  PermissionFlagsBits,
  type TextChannel,
} from "discord.js";
import { getPool } from "./db.js";

// Posting in servers. An admin picks one channel, then each member decides
// with /share what the bot may post about them there.

export const SHARE_PREFIX = "share";
const SERVER_COLOR = 0x66c0f4;
const UNKNOWN_MEMBER = [10007, 10013];
const NEEDED = [
  { flag: PermissionFlagsBits.ViewChannel, label: "View Channel" },
  { flag: PermissionFlagsBits.SendMessages, label: "Send Messages" },
  { flag: PermissionFlagsBits.EmbedLinks, label: "Embed Links" },
];

export interface Share {
  // Ping me in the channel instead of sending a DM.
  lost: boolean;
  // Post my new 100% games.
  perfect: boolean;
}

export interface ShareTarget {
  guildId: string;
  channelId: string;
}

// Needs steam_link, so it runs after the tracker's tables exist. Unlinking,
// or turning the channel off, deletes the choices that depend on it.
export async function ensureServerTables(): Promise<void> {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS server_channel (
      guild_id text PRIMARY KEY,
      channel_id text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS server_share (
      guild_id text NOT NULL REFERENCES server_channel ON DELETE CASCADE,
      discord_user_id text NOT NULL REFERENCES steam_link ON DELETE CASCADE,
      lost boolean NOT NULL DEFAULT false,
      perfect_since timestamptz,
      PRIMARY KEY (guild_id, discord_user_id)
    );
    CREATE INDEX IF NOT EXISTS server_share_user ON server_share (discord_user_id);
  `);
}

export async function getServerChannel(guildId: string): Promise<string | undefined> {
  const { rows } = await getPool().query("SELECT channel_id FROM server_channel WHERE guild_id = $1", [guildId]);
  return rows[0]?.channel_id;
}

export async function setServerChannel(guildId: string, channelId: string): Promise<void> {
  await getPool().query(
    `INSERT INTO server_channel (guild_id, channel_id) VALUES ($1, $2)
     ON CONFLICT (guild_id) DO UPDATE SET channel_id = excluded.channel_id`,
    [guildId, channelId],
  );
}

export async function removeServer(guildId: string): Promise<boolean> {
  const result = await getPool().query("DELETE FROM server_channel WHERE guild_id = $1", [guildId]);
  return (result.rowCount ?? 0) > 0;
}

export function missingPermissions(channel: TextChannel): string[] {
  const mine = channel.permissionsFor(channel.client.user);
  return NEEDED.filter(({ flag }) => !mine?.has(flag)).map(({ label }) => label);
}

export function buildChannelIntro() {
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(SERVER_COLOR)
        .setTitle("🏆 Achievement posts will show up here")
        .setDescription(
          "Link your Steam profile with `/link`, then use `/share` to choose what I post about you:\n\n💔 a ping when one of your 100% games adds achievements\n🎉 a post when you finish a new game at 100%\n\nNothing is posted about you unless you turn it on.",
        ),
    ],
  };
}

async function getShare(guildId: string, discordUserId: string): Promise<Share> {
  const { rows } = await getPool().query(
    "SELECT lost, perfect_since FROM server_share WHERE guild_id = $1 AND discord_user_id = $2",
    [guildId, discordUserId],
  );
  return { lost: rows[0]?.lost ?? false, perfect: Boolean(rows[0]?.perfect_since) };
}

// perfect_since marks when celebrating was turned on, so games finished
// before that are never posted. Turning it on twice keeps the first time.
async function setShare(guildId: string, discordUserId: string, key: keyof Share, on: boolean): Promise<void> {
  const pool = getPool();
  if (key === "lost") {
    await pool.query(
      `INSERT INTO server_share (guild_id, discord_user_id, lost) VALUES ($1, $2, $3)
       ON CONFLICT (guild_id, discord_user_id) DO UPDATE SET lost = excluded.lost`,
      [guildId, discordUserId, on],
    );
  } else {
    await pool.query(
      `INSERT INTO server_share (guild_id, discord_user_id, perfect_since) VALUES ($1, $2, CASE WHEN $3 THEN now() END)
       ON CONFLICT (guild_id, discord_user_id)
       DO UPDATE SET perfect_since = CASE WHEN $3 THEN coalesce(server_share.perfect_since, now()) END`,
      [guildId, discordUserId, on],
    );
  }
}

// The /share panel. Buttons carry the state they switch to (share:lost:1), so
// pressing an old panel twice does the same thing twice, not the opposite.
export async function renderShare(guildId: string, discordUserId: string, customId = "") {
  const channelId = await getServerChannel(guildId);
  if (!channelId) {
    return {
      content: "This server has no channel for achievement posts yet. Someone who can manage the server can pick one with `/channel set`.",
      embeds: [],
      components: [],
    };
  }
  const linked = await getPool().query("SELECT 1 FROM steam_link WHERE discord_user_id = $1", [discordUserId]);
  if (linked.rowCount === 0) {
    return { content: "Link your Steam profile first with `/link`.", embeds: [], components: [] };
  }
  const [, key, on] = customId.split(":");
  if (key === "lost" || key === "perfect") {
    await setShare(guildId, discordUserId, key, on === "1");
  }
  const share = await getShare(guildId, discordUserId);

  const embed = new EmbedBuilder()
    .setColor(SERVER_COLOR)
    .setTitle("What I post about you in this server")
    .setDescription(`Posts go to <#${channelId}>, and everyone who can see it will see your Steam name and profile link.`)
    .addFields(
      {
        name: "💔 When a 100% game adds achievements",
        value: share.lost ? "I ping you in the channel instead of sending a DM." : "I send you a DM. Nothing is posted here.",
      },
      {
        name: "🎉 When you finish a new 100% game",
        value: share.perfect ? "I post it in the channel so everyone can celebrate." : "Nothing is posted.",
      },
    );
  const toggle = (id: keyof Share, isOn: boolean, turnOn: string, turnOff: string, emoji: string) =>
    new ButtonBuilder()
      .setCustomId(`${SHARE_PREFIX}:${id}:${isOn ? 0 : 1}`)
      .setLabel(isOn ? turnOff : turnOn)
      .setEmoji(emoji)
      .setStyle(isOn ? ButtonStyle.Secondary : ButtonStyle.Success);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    toggle("lost", share.lost, "Ping me here", "Use DMs instead", "💔"),
    toggle("perfect", share.perfect, "Post my new 100% games", "Stop posting 100% games", "🎉"),
  );
  return { content: "", embeds: [embed], components: [row] };
}

export async function lostTargets(discordUserId: string): Promise<ShareTarget[]> {
  const { rows } = await getPool().query(
    `SELECT guild_id, channel_id FROM server_share JOIN server_channel USING (guild_id)
     WHERE discord_user_id = $1 AND lost`,
    [discordUserId],
  );
  return rows.map((r) => ({ guildId: r.guild_id, channelId: r.channel_id }));
}

// Servers where this person was already celebrating when they finished a game.
export async function perfectTargets(discordUserId: string, finishedAt: Date): Promise<ShareTarget[]> {
  const { rows } = await getPool().query(
    `SELECT guild_id, channel_id FROM server_share JOIN server_channel USING (guild_id)
     WHERE discord_user_id = $1 AND perfect_since <= $2`,
    [discordUserId, finishedAt],
  );
  return rows.map((r) => ({ guildId: r.guild_id, channelId: r.channel_id }));
}

// False when it couldn't be posted, so the caller can fall back to a DM.
export async function postInServer(
  client: Client,
  target: ShareTarget,
  discordUserId: string,
  message: MessageCreateOptions,
  reaction?: string,
): Promise<boolean> {
  try {
    const guild = client.guilds.cache.get(target.guildId);
    if (!guild) {
      return false;
    }
    try {
      await guild.members.fetch({ user: discordUserId, force: true });
    } catch (err) {
      if (err instanceof DiscordAPIError && UNKNOWN_MEMBER.includes(Number(err.code))) {
        // They left, so stop posting about them there.
        await getPool().query("DELETE FROM server_share WHERE guild_id = $1 AND discord_user_id = $2", [
          target.guildId,
          discordUserId,
        ]);
        return false;
      }
      throw err;
    }
    const channel = await guild.channels.fetch(target.channelId);
    if (!channel?.isTextBased()) {
      return false;
    }
    const sent = await channel.send(message);
    if (reaction) {
      // Only decoration, and it needs its own permission.
      await sent.react(reaction).catch(() => {});
    }
    return true;
  } catch (err) {
    console.error(`[servers] can't post in ${target.guildId}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}
