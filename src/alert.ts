import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { fmt, formatPlaytime } from "./format.js";
import { getArtwork, getGameAchievements } from "./steam.js";

const ALERT_COLOR = 0xe5484d;
const PERFECT_COLOR = 0xf5c542;
// Vampire Survivors, the game most likely to do this to you.
const PREVIEW_APP = 1794680;
const PREVIEW_ADDED = 250;

function progressBar(unlocked: number, total: number): string {
  // Never drawn full: there's always something missing in an alert.
  const filled = Math.min(11, Math.floor((unlocked / total) * 12));
  return "▰".repeat(filled) + "▱".repeat(12 - filled);
}

// For a game added on the player's word, the bot can't see when they've
// caught up, so they have to /add it again.
export const READD_HINT = "I can't see your achievements, so run `/add` again once you've unlocked them.";

// `added` is how many new achievements the player doesn't have yet.
// `unverified`: added with /add without Steam confirming it.
export async function buildAlert(
  appId: number,
  gameName: string,
  steamId: string,
  unlocked: number,
  added: number,
  unverified = false,
) {
  const total = unlocked + added;
  const banner = (await getArtwork([appId])).get(appId)?.banner;
  const embed = new EmbedBuilder()
    .setColor(ALERT_COLOR)
    .setAuthor({ name: "💔 Steam · 100% lost" })
    .setTitle(gameName.slice(0, 256))
    .setURL(`https://store.steampowered.com/app/${appId}`)
    .setDescription(
      `**${added} new achievement${added === 1 ? "" : "s"}** just got added, so you're not at 100% anymore.${unverified ? `\n\n${READD_HINT}` : ""}`,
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

export interface FinishedGame {
  appId: number;
  name: string;
  minutes: number;
  achievements: number;
  finishedAt: Date;
  // They had it at 100% before, then it added achievements.
  regained: boolean;
}

// Posted in a server. The name shows up as a mention, but the client's default
// allowedMentions keeps it from pinging.
export async function buildCelebration(discordUserId: string, steamId: string, game: FinishedGame, perfectCount: number) {
  const banner = (await getArtwork([game.appId])).get(game.appId)?.banner;
  const playtime = game.minutes ? `  ·  ⏱️ ${formatPlaytime(game.minutes)}` : "";
  const embed = new EmbedBuilder()
    .setColor(PERFECT_COLOR)
    .setAuthor({ name: "🏆 Steam · 100% complete" })
    .setTitle(game.name.slice(0, 256))
    .setURL(`https://store.steampowered.com/app/${game.appId}`)
    .setDescription(
      `⭐ **${fmt(game.achievements)}** achievement${game.achievements === 1 ? "" : "s"}${playtime}\n🏆 ${fmt(perfectCount)} perfect game${perfectCount === 1 ? "" : "s"} in total`,
    )
    .setTimestamp(game.finishedAt);
  if (banner) {
    embed.setImage(banner);
  }
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel("See the achievements")
      .setEmoji("🏆")
      .setURL(`https://steamcommunity.com/profiles/${steamId}/stats/${game.appId}/achievements`),
  );
  return {
    content: game.regained
      ? `🎉 <@${discordUserId}> got a game back to 100%!`
      : `🎉 <@${discordUserId}> just finished a game at 100%!`,
    embeds: [embed],
    components: [row],
  };
}

export type PreviewKind = "lost" | "perfect";

// Anyone can ask for this, linked or not, so the button uses Steam's /my/ link.
export async function buildPreview(kind: PreviewKind, discordUserId: string) {
  const name = "Vampire Survivors";
  const total = (await getGameAchievements(PREVIEW_APP)).length;
  const lost = kind === "lost";
  const message = lost
    ? { content: "", ...(await buildAlert(PREVIEW_APP, name, "", total - PREVIEW_ADDED, PREVIEW_ADDED)) }
    : await buildCelebration(
        discordUserId,
        "",
        { appId: PREVIEW_APP, name, minutes: 250 * 60, achievements: total, finishedAt: new Date(), regained: false },
        42,
      );
  const joke = lost
    ? `Yes, ${PREVIEW_ADDED} in one update. That makes ${total}, and they've probably added more while you were reading this.`
    : `All ${total} of them. Enjoy it quickly, the next update is probably tomorrow.`;
  const [embed] = message.embeds;
  embed
    .setAuthor({ name: `${embed.data.author?.name} (sample)` })
    .setDescription(`${embed.data.description}\n\n🧄 ${joke}`)
    .setFooter({ text: lost ? "This is a sample. You haven't lost anything." : "This is a sample, not a real 100%." });
  message.components[0].components[0].setURL(`https://steamcommunity.com/my/stats/${PREVIEW_APP}/achievements`);
  return message;
}
