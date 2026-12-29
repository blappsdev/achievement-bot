import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { fmt, formatPlaytime } from "./format.js";
import { getArtwork, getOwnedGames } from "./steam.js";
import { getLink, listGames, type TrackedGame } from "./tracker.js";

export const PERFECT_PREFIX = "perfect";
export const ADD_BUTTON = "add-game";
const PER_PAGE = 5;
const PERFECT_COLOR = 0x66c0f4;
const GOLD = 0xf5c542;
const LOST_COLOR = 0xe5484d;

type View = "name" | "count" | "time" | "lost";

const VIEWS: { view: View; label: string; emoji: string; empty: string }[] = [
  { view: "name", label: "A–Z", emoji: "🔤", empty: "No 100% games found yet. I look again every 6 hours." },
  { view: "count", label: "Most achievements", emoji: "🔢", empty: "No 100% games found yet. I look again every 6 hours." },
  { view: "time", label: "Most played", emoji: "⏱️", empty: "No 100% games found yet. I look again every 6 hours." },
  { view: "lost", label: "Lost", emoji: "💔", empty: "Nothing lost. Every game you've finished is still at 100%." },
];

// listGames already sorts by most recently lost, then by name.
function pick(games: TrackedGame[], view: View, minutes: Map<number, number>): TrackedGame[] {
  if (view === "lost") {
    return games.filter((g) => g.lostAt);
  }
  const perfect = games.filter((g) => !g.lostAt);
  if (view === "count") {
    return perfect.sort((a, b) => b.total - a.total);
  }
  if (view === "time") {
    return perfect.sort((a, b) => (minutes.get(b.appId) ?? 0) - (minutes.get(a.appId) ?? 0));
  }
  return perfect;
}

const PLAYTIME_TTL_MS = 5 * 60_000;
const MAX_CACHED = 50;
const playtimes = new Map<string, { minutes: Map<number, number>; until: number }>();

// Kept for a few minutes, so flipping through pages doesn't ask Steam for the
// whole library each time. Empty if Steam doesn't answer or the
// profile went private; the list then just has no playtimes.
async function getPlaytimes(steamId: string): Promise<Map<number, number>> {
  const cached = playtimes.get(steamId);
  if (cached && cached.until > Date.now()) {
    return cached.minutes;
  }
  try {
    const minutes = new Map((await getOwnedGames(steamId))?.map((g) => [g.appId, g.minutes]));
    playtimes.delete(steamId);
    playtimes.set(steamId, { minutes, until: Date.now() + PLAYTIME_TTL_MS });
    if (playtimes.size > MAX_CACHED) {
      playtimes.delete(playtimes.keys().next().value!);
    }
    return minutes;
  } catch (err) {
    console.warn(`[perfect] no playtimes: ${err instanceof Error ? err.message : err}`);
    return new Map();
  }
}

// Custom ids carry the whole state: perfect:<view>:<page>:<button>. The last
// part only keeps ids unique when two buttons lead to the same page.
export async function renderPerfect(discordUserId: string, customId = "") {
  const link = await getLink(discordUserId);
  if (!link) {
    return { content: "Link your Steam profile first with `/link`.", embeds: [], components: [] };
  }
  const [, viewId, pageId] = customId.split(":");
  const { view, empty } = VIEWS.find((v) => v.view === viewId) ?? VIEWS[0];
  const [all, minutes] = await Promise.all([listGames(discordUserId), getPlaytimes(link.steamId)]);
  const perfect = all.filter((g) => !g.lostAt);
  const games = pick(all, view, minutes);
  const pageCount = Math.max(1, Math.ceil(games.length / PER_PAGE));
  const page = Math.min(Math.max(0, Number(pageId) || 0), pageCount - 1);
  const shown = games.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  const artwork = await getArtwork(shown.map((g) => g.appId));

  const summary = new EmbedBuilder()
    .setColor(PERFECT_COLOR)
    .setAuthor({ name: "🏆 Steam · Perfect games" })
    .setTitle(link.name)
    .setURL(`https://steamcommunity.com/profiles/${link.steamId}`)
    .addFields(
      { name: "Perfect games", value: `🏆 **${fmt(perfect.length)}**`, inline: true },
      { name: "Achievements", value: `⭐ **${fmt(perfect.reduce((sum, g) => sum + g.total, 0))}**`, inline: true },
      {
        name: "Playtime",
        value: minutes.size
          ? `⏱️ **${formatPlaytime(perfect.reduce((sum, g) => sum + (minutes.get(g.appId) ?? 0), 0))}**`
          : "—",
        inline: true,
      },
    );
  if (link.gamesPrivate) {
    summary.setDescription(
      "🔒 Your Steam **Game details** are private, so I only watch the games you add with `/add`.",
    );
  } else if (!link.fullyScanned) {
    summary.setDescription("🔎 I'm still looking through your library, so more games will show up here.");
  } else if (shown.length === 0) {
    summary.setDescription(empty);
  }

  const cards = shown.map((g) => {
    const played = minutes.get(g.appId);
    const playtime = played ? `  ·  ⏱️ ${formatPlaytime(played)}` : "";
    const embed = new EmbedBuilder()
      .setColor(g.lostAt ? LOST_COLOR : GOLD)
      .setTitle(g.name.slice(0, 256))
      .setURL(`https://steamcommunity.com/profiles/${link.steamId}/stats/${g.appId}/achievements`)
      .setDescription(
        g.lostAt
          ? `💔 Lost 100% <t:${Math.floor(g.lostAt.getTime() / 1000)}:R>${playtime}${g.unverified ? "\n✋ Run `/add` again once you have the new ones." : ""}`
          : `🏆 **${fmt(g.total)}** achievement${g.total === 1 ? "" : "s"}${playtime}${g.unverified ? "  ·  ✋ added by you" : ""}`,
      );
    const art = artwork.get(g.appId);
    const thumbnail = art?.cover ?? art?.banner;
    return thumbnail ? embed.setThumbnail(thumbnail) : embed;
  });

  const go = (action: string, emoji: string, target: number, disabled: boolean) =>
    new ButtonBuilder()
      .setCustomId(`${PERFECT_PREFIX}:${view}:${target}:${action}`)
      .setEmoji(emoji)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled);
  const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(
    go("first", "⏮️", 0, page === 0),
    go("prev", "◀️", page - 1, page === 0),
    new ButtonBuilder()
      .setCustomId(`${PERFECT_PREFIX}:label`)
      .setLabel(`${page + 1} / ${pageCount}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    go("next", "▶️", page + 1, page >= pageCount - 1),
    go("last", "⏭️", pageCount - 1, page >= pageCount - 1),
  );
  const tabs = new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...VIEWS.map((v) =>
      new ButtonBuilder()
        .setCustomId(`${PERFECT_PREFIX}:${v.view}:0:tab`)
        .setLabel(v.view === "lost" ? `Lost (${fmt(all.length - perfect.length)})` : v.label)
        .setEmoji(v.emoji)
        .setStyle(v.view === view ? ButtonStyle.Success : ButtonStyle.Secondary)
        .setDisabled(v.view === view),
    ),
    new ButtonBuilder().setCustomId(ADD_BUTTON).setLabel("Add a game").setEmoji("➕").setStyle(ButtonStyle.Primary),
  );
  return { content: "", embeds: [summary, ...cards], components: pageCount > 1 ? [nav, tabs] : [tabs] };
}
