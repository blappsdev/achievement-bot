import {
  ActionRowBuilder,
  ApplicationIntegrationType,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  type Client,
  EmbedBuilder,
  Events,
  InteractionContextType,
  MessageFlags,
  ModalBuilder,
  type ModalSubmitInteraction,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { ALERT_PREFIX, buildPreview, renderAlertPage } from "./alert.js";
import { getOwnedGames, getProfile, resolveSteamId } from "./steam.js";
import { getLink, listGames, removeLink, scanLibrary, setLink } from "./tracker.js";

const PAGE_PREFIX = "perfect";
const LINK_BUTTON = "link";
const LINK_MODAL = "linkmodal";
const LINK_INPUT = "steam";
const PAGE_SIZE = 20;
const PERFECT_COLOR = 0x66c0f4;
const PRIVATE_HELP =
  "Steam isn't sharing that profile's games. In [privacy settings](https://steamcommunity.com/my/edit/settings), set **My profile** and **Game details** to **Public**, then run `/link` again.";

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Steam profile and watch every game you have at 100%")
    .addStringOption((option) =>
      option.setName("steam").setDescription("Profile link, custom URL name or SteamID64").setRequired(true),
    ),
  new SlashCommandBuilder().setName("perfect").setDescription("List your 100% games, and the ones that lost it"),
  new SlashCommandBuilder().setName("unlink").setDescription("Stop all alerts and delete your data from the bot"),
  // Local testing only: DMs a sample alert.
  ...(process.env.ACHIEVEMENT_PREVIEW === "1"
    ? [new SlashCommandBuilder().setName("preview").setDescription("DM me a sample alert")]
    : []),
].map((command) =>
  command
    // Works in servers and as a personal install.
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
    .toJSON(),
);

export function buildWelcomeMessage() {
  const embed = new EmbedBuilder()
    .setColor(PERFECT_COLOR)
    .setTitle("👋 Thanks for adding me!")
    .setDescription(
      "I'll message you when a Steam game you have at 100% adds new achievements.\n\nLink your Steam profile to start. Your profile and its **Game details** need to be public.",
    );
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(LINK_BUTTON).setLabel("Link Steam").setEmoji("🔗").setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setLabel("Steam privacy settings")
      .setStyle(ButtonStyle.Link)
      .setURL("https://steamcommunity.com/my/edit/settings"),
  );
  return { embeds: [embed], components: [row] };
}

function buildLinkModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(LINK_MODAL)
    .setTitle("Link your Steam profile")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId(LINK_INPUT)
          .setLabel("Profile link, custom URL name or SteamID64")
          .setPlaceholder("https://steamcommunity.com/id/yourname")
          .setStyle(TextInputStyle.Short)
          .setMaxLength(200)
          .setRequired(true),
      ),
    );
}

async function handleLink(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
  input: string,
): Promise<void> {
  const steamId = await resolveSteamId(input);
  const profile = steamId ? await getProfile(steamId) : undefined;
  if (!profile) {
    await interaction.editReply(
      "I can't find that Steam profile. Paste its full link, like `https://steamcommunity.com/id/yourname`.",
    );
    return;
  }
  if (!(await getOwnedGames(profile.steamId))) {
    await interaction.editReply(PRIVATE_HELP);
    return;
  }
  await setLink(interaction.user.id, profile);
  await interaction.editReply(
    `🔗 Linked to **${profile.name}**. Looking for your 100% games, this can take a few minutes…`,
  );

  // Sent now so closed DMs surface here, not when an alert goes missing.
  const canDm = await interaction.user
    .send(
      `👋 You're linked to **${profile.name}** on Steam. I'll message you here if a game you have at 100% adds achievements.`,
    )
    .then(() => true)
    .catch(() => false);
  const dmWarning = canDm
    ? ""
    : "\n\n⚠️ I couldn't DM you, so alerts won't arrive. Allow DMs from a server we share, then run `/link` again.";

  let status;
  try {
    await scanLibrary({ discordUserId: interaction.user.id, steamId: profile.steamId, name: profile.name });
    const count = (await listGames(interaction.user.id)).filter((g) => !g.lostAt).length;
    status = `Watching **${count} game${count === 1 ? "" : "s"}** at 100%. New ones are picked up automatically. See them with \`/perfect\`.`;
  } catch (err) {
    console.error(`[scan] first scan of ${profile.steamId}: ${err instanceof Error ? err.message : err}`);
    status = "Steam had trouble partway through, so I'll finish looking for your 100% games in a few hours.";
  }
  await interaction.editReply(`🔗 Linked to **${profile.name}**. ${status}${dmWarning}`);
}

async function renderGames(discordUserId: string, requestedPage: number) {
  const link = await getLink(discordUserId);
  if (!link) {
    return { content: "Link your Steam profile first with `/link`.", embeds: [], components: [] };
  }
  const games = await listGames(discordUserId);
  const lost = games.filter((g) => g.lostAt).length;
  const pageCount = Math.max(1, Math.ceil(games.length / PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), pageCount - 1);
  const lines = games.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((g) => {
    const url = `https://steamcommunity.com/profiles/${link.steamId}/stats/${g.appId}/achievements`;
    const name = `[${g.name.replace(/[[\]]/g, "").slice(0, 80)}](${url})`;
    return g.lostAt
      ? `💔 ${name} · lost <t:${Math.floor(g.lostAt.getTime() / 1000)}:R>`
      : `🏆 ${name} · ${g.total}`;
  });
  const embed = new EmbedBuilder()
    .setColor(PERFECT_COLOR)
    .setAuthor({ name: "🏆 Steam · Your 100% games" })
    .setTitle(link.name)
    .setDescription(lines.join("\n") || "No 100% games found yet. I look again every 6 hours.")
    .setFooter({ text: `Page ${page + 1}/${pageCount} · ${games.length - lost} at 100% · ${lost} lost` });
  const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${PAGE_PREFIX}:${page - 1}`)
      .setEmoji("◀️")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 0),
    new ButtonBuilder()
      .setCustomId(`${PAGE_PREFIX}:${page + 1}`)
      .setEmoji("▶️")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pageCount - 1),
  );
  return { content: "", embeds: [embed], components: pageCount > 1 ? [nav] : [] };
}

async function previewSteamId(discordUserId: string): Promise<string> {
  return (await getLink(discordUserId))?.steamId ?? "76561197960435530";
}

async function handlePreview(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.user.send(await buildPreview(await previewSteamId(interaction.user.id)));
  await interaction.editReply("Sent you a sample alert.");
}

async function handleAlertPage(interaction: ButtonInteraction): Promise<void> {
  const { customId, user } = interaction;
  const message = await renderAlertPage(customId, user.id, await previewSteamId(user.id));
  if (message) {
    await interaction.editReply(message);
  } else {
    await interaction.followUp({ content: "That alert is from a profile you've unlinked.", flags: MessageFlags.Ephemeral });
  }
}

async function handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  switch (interaction.commandName) {
    case "link":
      return handleLink(interaction, interaction.options.getString("steam", true));
    case "perfect":
      await interaction.editReply(await renderGames(interaction.user.id, 0));
      return;
    case "unlink":
      await interaction.editReply(
        (await removeLink(interaction.user.id))
          ? "Unlinked. Your data is deleted and you won't get any more alerts."
          : "You don't have a Steam profile linked.",
      );
      return;
    case "preview":
      return handlePreview(interaction);
  }
}

export function registerCommands(client: Client): void {
  client.once(Events.ClientReady, async (ready) => {
    try {
      await ready.application.commands.set(COMMANDS);
      console.log(`[commands] registered ${COMMANDS.length}`);
    } catch (err) {
      console.error(`[commands] registration failed: ${err instanceof Error ? err.message : err}`);
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    const isPage = interaction.isButton() && interaction.customId.startsWith(`${PAGE_PREFIX}:`);
    const isAlertPage = interaction.isButton() && interaction.customId.startsWith(`${ALERT_PREFIX}:`);
    const isLinkButton = interaction.isButton() && interaction.customId === LINK_BUTTON;
    const isLinkModal = interaction.isModalSubmit() && interaction.customId === LINK_MODAL;
    if (!interaction.isChatInputCommand() && !isPage && !isAlertPage && !isLinkButton && !isLinkModal) {
      return;
    }
    try {
      if (isLinkButton) {
        // A modal has to be the first response, so no defer here.
        await interaction.showModal(buildLinkModal());
        return;
      }
      if (isLinkModal) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await handleLink(interaction, interaction.fields.getTextInputValue(LINK_INPUT));
        return;
      }
      if (isAlertPage) {
        await interaction.deferUpdate();
        await handleAlertPage(interaction);
        return;
      }
      // Acknowledged first: Discord drops interactions after 3 seconds.
      if (interaction.isChatInputCommand()) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await handleCommand(interaction);
      } else {
        await interaction.deferUpdate();
        const page = Number(interaction.customId.split(":")[1]) || 0;
        await interaction.editReply(await renderGames(interaction.user.id, page));
      }
    } catch (err) {
      console.error(`[commands] interaction failed: ${err instanceof Error ? err.message : err}`);
      if (interaction.deferred) {
        await interaction
          .followUp({ content: "Something went wrong. Try again in a bit.", flags: MessageFlags.Ephemeral })
          .catch(() => {});
      }
    }
  });
}
