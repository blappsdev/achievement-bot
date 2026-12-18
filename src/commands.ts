import {
  ActionRowBuilder,
  ApplicationIntegrationType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  EmbedBuilder,
  Events,
  InteractionContextType,
  MessageFlags,
  ModalBuilder,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  type TextChannel,
  TextInputStyle,
} from "discord.js";
import { buildPreview, type PreviewKind } from "./alert.js";
import { claimLink, claimPreview, scansAreFull, startLinkCooldown } from "./limits.js";
import { PERFECT_PREFIX, renderPerfect } from "./perfect.js";
import {
  buildChannelIntro,
  getServerChannel,
  lostTargets,
  missingPermissions,
  perfectTargets,
  postInServer,
  removeServer,
  renderShare,
  SHARE_PREFIX,
  setServerChannel,
} from "./servers.js";
import { getOwnedGames, getProfile, resolveSteamId } from "./steam.js";
import { recordEvent } from "./telemetry.js";
import { getDmAlerts, listGames, removeLink, scanLibrary, STOP_DM_BUTTON, setDmAlerts, setLink } from "./tracker.js";

const LINK_BUTTON = "link";
const DM_ON_BUTTON = "dm-alerts:on";
const LINK_MODAL = "linkmodal";
const LINK_INPUT = "steam";
const PERFECT_COLOR = 0x66c0f4;
const PRIVATE_HELP =
  "Steam isn't sharing that profile's games. In [privacy settings](https://steamcommunity.com/my/edit/settings), set **My profile** and **Game details** to **Public**, then run `/link` again.";

const PERSONAL_COMMANDS = [
  new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Steam profile and watch every game you have at 100%")
    .addStringOption((option) =>
      option.setName("steam").setDescription("Profile link, custom URL name or SteamID64").setRequired(true),
    ),
  new SlashCommandBuilder().setName("perfect").setDescription("List your 100% games, and the ones that lost it"),
  new SlashCommandBuilder().setName("unlink").setDescription("Stop all alerts and delete your data from the bot"),
  new SlashCommandBuilder().setName("alerts").setDescription("Turn alerts in your DMs on or off"),
  new SlashCommandBuilder().setName("help").setDescription("How PanicPunch works and how to set it up"),
  new SlashCommandBuilder()
    .setName("preview")
    .setDescription("See a sample of what I send")
    .addStringOption((option) =>
      option
        .setName("message")
        .setDescription("Which one to see")
        .setRequired(true)
        .addChoices({ name: "💔 Lost 100%", value: "lost" }, { name: "🎉 New 100%", value: "perfect" }),
    ),
].map((command) =>
  command
    // Works in servers and as a personal install.
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
    .toJSON(),
);

// Only where the bot itself is in the server, since it has to post there.
const SERVER_COMMANDS = [
  new SlashCommandBuilder().setName("share").setDescription("Choose what I post about you in this server"),
  new SlashCommandBuilder()
    .setName("channel")
    .setDescription("Pick where achievement posts go in this server")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Post in this channel")
        .addChannelOption((option) =>
          option
            .setName("channel")
            .setDescription("Where to post")
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) => sub.setName("off").setDescription("Stop all achievement posts in this server")),
].map((command) =>
  command
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .toJSON(),
);

export const COMMANDS = [...PERSONAL_COMMANDS, ...SERVER_COMMANDS];

// Shown by /help, only to the person who asked. The bot never DMs anyone
// who hasn't turned DM alerts on.
export function buildHelpMessage() {
  const embed = new EmbedBuilder()
    .setColor(PERFECT_COLOR)
    .setTitle("👋 How PanicPunch works")
    .setDescription(
      [
        "I tell you when a Steam game you have at 100% adds new achievements, so you know you've lost your 100%.",
        "",
        "**1.** Run `/link` here or in any chat, with your Steam profile link. Your profile and its **Game details** need to be public.",
        "**2.** Choose where alerts go: press **DM me alerts** after linking (change it any time with `/alerts`), or use `/share` in a server that has me.",
        "**3.** See your 100% games, and any that lost it, with `/perfect`.",
        "",
        "`/unlink` deletes everything I have about you.",
      ].join("\n"),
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

// The only way DMs get turned on: a clearly labelled button the person presses.
function dmOnRow() {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(DM_ON_BUTTON)
      .setLabel("DM me when a 100% game adds achievements")
      .setEmoji("🔔")
      .setStyle(ButtonStyle.Primary),
  );
}

function dmOffRow() {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(STOP_DM_BUTTON).setLabel("Stop DM alerts").setStyle(ButtonStyle.Secondary),
  );
}

async function renderAlerts(discordUserId: string) {
  const on = await getDmAlerts(discordUserId);
  if (on === undefined) {
    return { content: "Link your Steam profile with `/link` first.", components: [] };
  }
  return on
    ? { content: "🔔 DM alerts are **on**. I'll DM you when a game you have at 100% adds achievements.", components: [dmOffRow()] }
    : {
        content:
          "🔕 DM alerts are **off**. Lost games still show up in `/perfect`, and in servers where you use `/share`.",
        components: [dmOnRow()],
      };
}

// Pressed by the person themselves, so the one confirmation DM is asked for.
async function handleDmButton(interaction: ButtonInteraction): Promise<void> {
  const on = interaction.customId === DM_ON_BUTTON;
  if (!(await setDmAlerts(interaction.user.id, on))) {
    await interaction.editReply("Link your Steam profile with `/link` first.");
    return;
  }
  if (!on) {
    await interaction.editReply("🔕 DM alerts are off. Turn them back on any time with `/alerts`.");
    return;
  }
  const sent = await interaction.user
    .send("🔔 DM alerts are on. I'll message you here when a game you have at 100% adds achievements. Turn them off any time with `/alerts`.")
    .then(() => true)
    .catch(() => false);
  if (!sent) {
    await setDmAlerts(interaction.user.id, false);
  }
  await interaction.editReply(
    sent
      ? "🔔 Done. I sent you a DM to check it works."
      : "⚠️ I couldn't DM you, so DM alerts stay off. Allow DMs from apps (or from a server we share), then press the button again.",
  );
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
  const wait = claimLink(interaction.user.id);
  if (wait > 0) {
    await interaction.editReply(`You just did that. Try again in ${wait > 60 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`}.`);
    return;
  }
  if (scansAreFull()) {
    await interaction.editReply("Lots of people are linking right now. Try again in a few minutes.");
    return;
  }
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
  startLinkCooldown(interaction.user.id);
  await setLink(interaction.user.id, profile);
  recordEvent("link", { user: interaction.user.id, guild: interaction.guildId, detail: { steamId: profile.steamId, name: profile.name } });
  const dmOn = (await getDmAlerts(interaction.user.id)) === true;
  const dmLine = dmOn
    ? "\n\n🔔 Alerts come to your DMs. Change that with `/alerts`."
    : "\n\nWhere should alerts go? Press the button to get them in your DMs, or use `/share` in a server that has me.";
  const components = dmOn ? [] : [dmOnRow()];
  await interaction.editReply({
    content: `🔗 Linked to **${profile.name}**. Looking for your 100% games, this can take a few minutes…${dmLine}`,
    components,
  });

  let status;
  try {
    await scanLibrary(
      { discordUserId: interaction.user.id, steamId: profile.steamId, name: profile.name },
      interaction.client,
    );
    const count = (await listGames(interaction.user.id)).filter((g) => !g.lostAt).length;
    status = `Watching **${count} game${count === 1 ? "" : "s"}** at 100%. New ones are picked up automatically. See them with \`/perfect\`.`;
  } catch (err) {
    console.error(`[scan] first scan of ${profile.steamId}: ${err instanceof Error ? err.message : err}`);
    status = "Steam had trouble partway through, so I'll finish looking for your 100% games in a few hours.";
  }
  const channelId = interaction.guildId ? await getServerChannel(interaction.guildId) : undefined;
  const shareHint = channelId ? `\n\nWant posts in <#${channelId}> too? Use \`/share\`.` : "";
  // The button may have been pressed meanwhile.
  const dmNow = (await getDmAlerts(interaction.user.id)) === true;
  await interaction.editReply({
    content: `🔗 Linked to **${profile.name}**. ${status}${shareHint}${dmNow ? "\n\n🔔 Alerts come to your DMs. Change that with `/alerts`." : dmLine}`,
    components: dmNow ? [] : components,
  });
}

async function handleChannel(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = interaction.guildId!;
  if (interaction.options.getSubcommand() === "off") {
    await interaction.editReply(
      (await removeServer(guildId))
        ? "Done. I won't post in this server anymore, and everyone's `/share` choices here are deleted. Alerts go to DMs again."
        : "No channel is set in this server.",
    );
    return;
  }
  const { id } = interaction.options.getChannel("channel", true);
  const channel = (await interaction.guild?.channels.fetch(id).catch(() => null)) as TextChannel | null | undefined;
  if (!channel) {
    await interaction.editReply("I can't see that channel. Give me the **View Channel** permission there and try again.");
    return;
  }
  const missing = missingPermissions(channel);
  if (missing.length > 0) {
    await interaction.editReply(`I can't post in <#${id}> yet. I'm missing: **${missing.join("**, **")}**.`);
    return;
  }
  const changed = (await getServerChannel(guildId)) !== id;
  await setServerChannel(guildId, id);
  if (changed) {
    await channel.send(buildChannelIntro());
  }
  await interaction.editReply(`Achievement posts go to <#${id}> now. Members choose what to share with \`/share\`.`);
}

async function handlePreview(interaction: ChatInputCommandInteraction): Promise<void> {
  const { id } = interaction.user;
  const kind: PreviewKind = interaction.options.getString("message", true) === "perfect" ? "perfect" : "lost";
  const wait = claimPreview(id, kind);
  if (wait > 0) {
    await interaction.editReply(`You just did that. Try again in ${wait} seconds.`);
    return;
  }
  const sample = await buildPreview(kind, id);
  // Goes where a real one would, but only in the server it was asked from.
  const targets = await (kind === "lost" ? lostTargets(id) : perfectTargets(id, new Date()));
  const target = targets.find((t) => t.guildId === interaction.guildId);
  if (target) {
    const post = kind === "lost" ? { ...sample, content: `<@${id}>`, allowedMentions: { users: [id] } } : sample;
    if (await postInServer(interaction.client, target, id, post, kind === "perfect" ? "🎉" : undefined)) {
      await interaction.editReply(`Posted a sample in <#${target.channelId}>, where the real ones go.`);
      return;
    }
  }
  const sent = await interaction.user
    .send(sample)
    .then(() => true)
    .catch(() => false);
  const reason = target ? `I couldn't post in <#${target.channelId}>, so I` : "I";
  await interaction.editReply(
    sent
      ? `${reason} sent you a sample in DMs.${
          kind === "perfect" && !target ? " Real ones are only posted in servers where you turn them on with `/share`." : ""
        }`
      : "I couldn't DM you. Allow DMs from a server we share, then try again.",
  );
}

async function handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  switch (interaction.commandName) {
    case "link":
      return handleLink(interaction, interaction.options.getString("steam", true));
    case "perfect":
      await interaction.editReply(await renderPerfect(interaction.user.id));
      return;
    case "unlink":
      await interaction.editReply(
        (await removeLink(interaction.user.id).then((removed) => {
          // Not tied to them: their history is gone with the rest of their data.
          if (removed) recordEvent("unlink");
          return removed;
        }))
          ? "Unlinked. Your data is deleted and you won't get any more alerts."
          : "You don't have a Steam profile linked.",
      );
      return;
    case "share":
      await interaction.editReply(await renderShare(interaction.guildId!, interaction.user.id));
      return;
    case "alerts":
      await interaction.editReply(await renderAlerts(interaction.user.id));
      return;
    case "help":
      await interaction.editReply(buildHelpMessage());
      return;
    case "channel":
      return handleChannel(interaction);
    case "preview":
      return handlePreview(interaction);
  }
}

// Usage counts for the admin panel, not tied to anyone. Never allowed to
// break the command itself.
function recordCommand(interaction: ChatInputCommandInteraction): void {
  try {
    recordEvent("command", {
      guild: interaction.guildId,
      detail: {
        name: interaction.commandName,
        sub: interaction.options.getSubcommand(false) ?? undefined,
        install: interaction.authorizingIntegrationOwners?.[ApplicationIntegrationType.GuildInstall] ? "server" : "user",
        where: interaction.guildId ? "server" : "dm",
      },
    });
  } catch {
    // Nothing worth failing over.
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

  // Fires when the bot is removed, not during Discord outages.
  client.on(Events.GuildDelete, (guild) => {
    removeServer(guild.id).catch((err) => {
      console.error(`[servers] cleanup of ${guild.id} failed: ${err instanceof Error ? err.message : err}`);
    });
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    const isPage = interaction.isButton() && interaction.customId.startsWith(`${PERFECT_PREFIX}:`);
    const isShare =
      interaction.isButton() && interaction.guildId !== null && interaction.customId.startsWith(`${SHARE_PREFIX}:`);
    const isLinkButton = interaction.isButton() && interaction.customId === LINK_BUTTON;
    const isLinkModal = interaction.isModalSubmit() && interaction.customId === LINK_MODAL;
    const isDmButton =
      interaction.isButton() && (interaction.customId === DM_ON_BUTTON || interaction.customId === STOP_DM_BUTTON);
    if (!interaction.isChatInputCommand() && !isPage && !isShare && !isLinkButton && !isLinkModal && !isDmButton) {
      return;
    }
    try {
      if (isDmButton) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await handleDmButton(interaction);
        return;
      }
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
      // Acknowledged first: Discord drops interactions after 3 seconds.
      if (interaction.isChatInputCommand()) {
        recordCommand(interaction);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await handleCommand(interaction);
      } else {
        await interaction.deferUpdate();
        await interaction.editReply(
          isShare
            ? await renderShare(interaction.guildId!, interaction.user.id, interaction.customId)
            : await renderPerfect(interaction.user.id, interaction.customId),
        );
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
