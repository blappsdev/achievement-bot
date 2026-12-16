import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { getArtwork, getGameAchievements } from "./steam.js";

const ALERT_COLOR = 0xe5484d;
const PREVIEW_APP = 620;

function progressBar(unlocked: number, total: number): string {
  // Never drawn full: there's always something missing in an alert.
  const filled = Math.min(11, Math.floor((unlocked / total) * 12));
  return "▰".repeat(filled) + "▱".repeat(12 - filled);
}

// `added` is how many new achievements the player doesn't have yet.
export async function buildAlert(appId: number, gameName: string, steamId: string, unlocked: number, added: number) {
  const total = unlocked + added;
  const banner = (await getArtwork([appId])).get(appId)?.banner;
  const embed = new EmbedBuilder()
    .setColor(ALERT_COLOR)
    .setAuthor({ name: "💔 Steam · 100% lost" })
    .setTitle(gameName.slice(0, 256))
    .setURL(`https://store.steampowered.com/app/${appId}`)
    .setDescription(
      `**${added} new achievement${added === 1 ? "" : "s"}** just got added, so you're not at 100% anymore.`,
    )
    .addFields({
      name: "Your progress",
      value: `${progressBar(unlocked, total)}  **${Math.floor((unlocked / total) * 100)}%**\n🏆 ${unlocked} unlocked  ·  🔒 ${added} to go`,
    })
    .setTimestamp(new Date());
  if (banner) {
    embed.setImage(banner);
  }
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel("My achievements")
      .setEmoji("🏆")
      .setURL(`https://steamcommunity.com/profiles/${steamId}/stats/${appId}/achievements`),
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel("Guides")
      .setEmoji("📖")
      .setURL(`https://steamcommunity.com/app/${appId}/guides/`),
  );
  return { embeds: [embed], components: [row] };
}

export async function buildPreview(steamId: string) {
  const total = (await getGameAchievements(PREVIEW_APP)).length;
  return buildAlert(PREVIEW_APP, "Portal 2", steamId, total - 8, 8);
}
