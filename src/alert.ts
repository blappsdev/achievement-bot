import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, EmbedBuilder } from "discord.js";
import { getPool } from "./db.js";
import { type GameAchievement, getGameAchievements, getHeaderImage } from "./steam.js";

export const ALERT_PREFIX = "lost";
const PREVIEW_ID = "preview";
const PREVIEW_APP = 620;
// One embed for the game plus these; more than a few gets long in a DM.
const PER_PAGE = 3;
const GAME_COLOR = 0xe5484d;
const ACHIEVEMENT_COLOR = 0xf5a524;

interface Alert {
  // Goes in the page buttons, so old alerts still work after a restart.
  id: string;
  appId: number;
  gameName: string;
  steamId: string;
  image?: string;
  unlocked: number;
  achievements: GameAchievement[];
  sentAt: Date;
}

export async function ensureAlertTable(): Promise<void> {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS lost_alert (
      id serial PRIMARY KEY,
      discord_user_id text NOT NULL REFERENCES steam_link ON DELETE CASCADE,
      steam_id text NOT NULL,
      app_id integer NOT NULL,
      name text NOT NULL,
      image text,
      unlocked integer NOT NULL,
      achievements text[] NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function progressBar(unlocked: number, total: number): string {
  // Never drawn full: there's always something missing in an alert.
  const filled = Math.min(11, Math.floor((unlocked / total) * 12));
  return "▰".repeat(filled) + "▱".repeat(12 - filled);
}

function renderAlert(alert: Alert, requestedPage: number) {
  const { appId, unlocked, achievements } = alert;
  const total = unlocked + achievements.length;
  const pageCount = Math.max(1, Math.ceil(achievements.length / PER_PAGE));
  const page = Math.min(Math.max(0, requestedPage), pageCount - 1);
  const count = achievements.length;

  const game = new EmbedBuilder()
    .setColor(GAME_COLOR)
    .setAuthor({ name: "💔 Steam · 100% lost" })
    .setTitle(truncate(alert.gameName, 256))
    .setURL(`https://store.steampowered.com/app/${appId}`)
    .setDescription(
      `**${count} new achievement${count === 1 ? "" : "s"}** just got added, so you're not at 100% anymore.`,
    )
    .addFields({
      name: "Your progress",
      value: `${progressBar(unlocked, total)}  **${Math.floor((unlocked / total) * 100)}%**\n🏆 ${unlocked} unlocked  ·  🔒 ${count} to go`,
    })
    .setTimestamp(alert.sentAt);
  if (alert.image) {
    game.setImage(alert.image);
  }

  const cards = achievements.slice(page * PER_PAGE, (page + 1) * PER_PAGE).map((a, i) => {
    const embed = new EmbedBuilder()
      .setColor(ACHIEVEMENT_COLOR)
      .setTitle(`🔒 ${truncate(a.name, 200)}`)
      .setDescription(truncate(a.description, 1000) || "*Hidden achievement. Steam doesn't say how to get it.*")
      .setFooter({
        text: [
          `${page * PER_PAGE + i + 1} of ${count}`,
          a.percent !== undefined ? `${a.percent}% of players have it` : undefined,
        ]
          .filter(Boolean)
          .join("  ·  "),
      });
    return a.icon ? embed.setThumbnail(a.icon) : embed;
  });

  const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ALERT_PREFIX}:${alert.id}:${page - 1}`)
      .setEmoji("◀️")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(page === 0),
    new ButtonBuilder()
      .setCustomId(`${ALERT_PREFIX}:label`)
      .setLabel(`${page + 1} / ${pageCount}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`${ALERT_PREFIX}:${alert.id}:${page + 1}`)
      .setEmoji("▶️")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(page >= pageCount - 1),
  );
  const links = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel("My achievements")
      .setEmoji("🏆")
      .setURL(`https://steamcommunity.com/profiles/${alert.steamId}/stats/${appId}/achievements`),
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel("Guides")
      .setEmoji("📖")
      .setURL(`https://steamcommunity.com/app/${appId}/guides/`),
  );
  return { embeds: [game, ...cards], components: pageCount > 1 ? [nav, links] : [links] };
}

export async function sendAlert(
  client: Client,
  discordUserId: string,
  steamId: string,
  appId: number,
  gameName: string,
  unlocked: number,
  achievements: GameAchievement[],
): Promise<void> {
  const pool = getPool();
  const image = await getHeaderImage(appId);
  const { rows } = await pool.query(
    `INSERT INTO lost_alert (discord_user_id, steam_id, app_id, name, image, unlocked, achievements)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at`,
    [discordUserId, steamId, appId, gameName, image ?? null, unlocked, achievements.map((a) => a.id)],
  );
  const id = String(rows[0].id);
  try {
    const user = await client.users.fetch(discordUserId);
    await user.send(
      renderAlert({ id, appId, gameName, steamId, image, unlocked, achievements, sentAt: rows[0].created_at }, 0),
    );
  } catch (err) {
    await pool.query("DELETE FROM lost_alert WHERE id = $1", [id]);
    throw err;
  }
}

async function loadPreview(steamId: string): Promise<Alert> {
  const all = await getGameAchievements(PREVIEW_APP);
  const achievements = all.slice(-8);
  return {
    id: PREVIEW_ID,
    appId: PREVIEW_APP,
    gameName: "Portal 2",
    steamId,
    image: await getHeaderImage(PREVIEW_APP),
    unlocked: all.length - achievements.length,
    achievements,
    sentAt: new Date(),
  };
}

export async function buildPreview(steamId: string) {
  return renderAlert(await loadPreview(steamId), 0);
}

// Re-renders an alert for its page buttons. Undefined when it's gone, which
// happens after unlinking.
export async function renderAlertPage(customId: string, discordUserId: string, previewSteamId: string) {
  const [, id, page] = customId.split(":");
  if (id === PREVIEW_ID) {
    return renderAlert(await loadPreview(previewSteamId), Number(page) || 0);
  }
  const { rows } = await getPool().query("SELECT * FROM lost_alert WHERE id = $1 AND discord_user_id = $2", [
    Number(id) || 0,
    discordUserId,
  ]);
  const row = rows[0];
  if (!row) {
    return undefined;
  }
  const byId = new Map((await getGameAchievements(row.app_id)).map((a) => [a.id, a]));
  return renderAlert(
    {
      id,
      appId: row.app_id,
      gameName: row.name,
      steamId: row.steam_id,
      image: row.image ?? undefined,
      unlocked: row.unlocked,
      // Kept even if the game has since dropped one, so pages don't shift.
      achievements: (row.achievements as string[]).map((a) => byId.get(a) ?? { id: a, name: a, description: "No longer in the game." }),
      sentAt: row.created_at,
    },
    Number(page) || 0,
  );
}
