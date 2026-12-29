import {
  ActionRowBuilder,
  ApplicationIntegrationType,
  type AutocompleteInteraction,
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
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
  TextInputBuilder,
  type TextChannel,
  TextInputStyle,
} from "discord.js";
import { buildPreview, type PreviewKind } from "./alert.js";
import { claimAdd, claimLink, claimPreview, scansAreFull, startLinkCooldown } from "./limits.js";
import { LINK_BUTTON, linkButton, linkFirst } from "./link.js";
import { ADD_BUTTON, PERFECT_PREFIX, renderPerfect } from "./perfect.js";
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
import { getOwnedGames, getProfile, resolveSteamId, searchGames } from "./steam.js";
import { recordEvent } from "./telemetry.js";
import {
  type AddResult,
  addGame,
  getDmAlerts,
  getLink,
  listGames,
  removeGame,
  removeLink,
  scanLibrary,
  STOP_DM_BUTTON,
  setDmAlerts,
  setGamesPrivate,
  setLink,
} from "./tracker.js";

const DM_ON_BUTTON = "dm-alerts:on";
const LINK_MODAL = "linkmodal";
const LINK_INPUT = "steam";
const ADD_MODAL = "addmodal";
const ADD_INPUT = "game";
const PICK_ADD = "pick:add";
const PICK_REMOVE = "pick:remove";
const PERFECT_COLOR = 0x66c0f4;
const KOFI_URL = "https://ko-fi.com/blapps";
const PRIVACY_SETTINGS = "https://steamcommunity.com/my/edit/settings";
const PRIVATE_LINKED = `Your **Game details** are private, so I can't look for your 100% games. Add them one at a time with \`/add\`: I'll take your word for it and tell you when one adds achievements. Or set Game details to **Public** in [privacy settings](${PRIVACY_SETTINGS}) and I'll find them myself in the next few hours.`;
// Discord shows at most this many suggestions.
const MAX_CHOICES = 25;

const PERSONAL_COMMANDS = [
  new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Steam profile and watch every game you have at 100%")
    .addStringOption((option) =>
      option.setName("steam").setDescription("Profile link, custom URL name or SteamID64").setRequired(true),
    ),
  new SlashCommandBuilder()
    .setName("add")
    .setDescription("Add a 100% game I missed")
    .addStringOption((option) =>
      option
        .setName("game")
        .setDescription("Its name, store link or app id")
        .setRequired(true)
        .setAutocomplete(true),
    ),
  new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Take one game off your list and stop watching it")
    .addStringOption((option) =>
      option
        .setName("game")
        .setDescription("Type its name and pick it from the list")
        .setRequired(true)
        .setMaxLength(200)
        .setAutocomplete(true),
    ),
  new SlashCommandBuilder().setName("perfect").setDescription("List your 100% games, and the ones that lost it"),
  new SlashCommandBuilder().setName("unlink").setDescription("Stop all alerts and delete your data from the bot"),
  new SlashCommandBuilder().setName("alerts").setDescription("Turn alerts in your DMs on or off"),
  new SlashCommandBuilder().setName("help").setDescription("How PanicPunch works and how to set it up"),
  new SlashCommandBuilder().setName("support").setDescription("Support PanicPunch on Ko-fi"),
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

function kofiButton(label: string) {
  return new ButtonBuilder().setLabel(label).setEmoji("☕").setStyle(ButtonStyle.Link).setURL(KOFI_URL);
}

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
        "**1.** Run `/link` here or in any chat, with your Steam profile link. With your **Game details** public, I find your 100% games myself.",
        "**2.** Choose where alerts go: press **DM me alerts** after linking (change it any time with `/alerts`), or use `/share` in a server that has me.",
        "**3.** See your 100% games, and any that lost it, with `/perfect`.",
        "**4.** Missing one? Add it with `/add`. With Game details private, that's how all your games get in: I take your word for it.",
        "",
        "Don't want one watched? Take it off with `/remove`. `/unlink` deletes everything I have about you.",
      ].join("\n"),
    );
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    linkButton(),
    new ButtonBuilder()
      .setLabel("Steam privacy settings")
      .setStyle(ButtonStyle.Link)
      .setURL(PRIVACY_SETTINGS),
    kofiButton("Support"),
  );
  return { embeds: [embed], components: [row] };
}

// Shown by /support, only to the person who asked. Never put on alerts or posts.
function buildSupportMessage() {
  const embed = new EmbedBuilder()
    .setColor(PERFECT_COLOR)
    .setTitle("☕ Support PanicPunch")
    .setDescription(
      "I'm free to use, and made by one person for fun. If you like having me around, you can leave a tip on Ko-fi. It goes toward hosting, new features and more projects like this. You don't need an account.",
    );
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(kofiButton("Tip on Ko-fi"));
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
  const gamesPublic = Boolean(await getOwnedGames(profile.steamId));
  startLinkCooldown(interaction.user.id);
  await setLink(interaction.user.id, profile);
  await setGamesPrivate(interaction.user.id, !gamesPublic);
  recordEvent("link", { user: interaction.user.id, guild: interaction.guildId, detail: { steamId: profile.steamId, name: profile.name } });
  const dmOn = (await getDmAlerts(interaction.user.id)) === true;
  const dmLine = dmOn
    ? "\n\n🔔 Alerts come to your DMs. Change that with `/alerts`."
    : "\n\nWhere should alerts go? Press the button to get them in your DMs, or use `/share` in a server that has me.";
  const components = dmOn ? [] : [dmOnRow()];
  if (!gamesPublic) {
    await interaction.editReply({ content: `🔗 Linked to **${profile.name}**. ${PRIVATE_LINKED}${dmLine}`, components });
    return;
  }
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
    status = `Watching **${count} game${count === 1 ? "" : "s"}** at 100%. New ones are picked up automatically. See them with \`/perfect\`. Missing one? Add it with \`/add\`.`;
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

interface GameChoice {
  appId: number;
  name: string;
}

// An app id (what a suggestion sends) or a store link.
function toAppId(input: string): number | undefined {
  const text = input.trim();
  const id = /store\.steampowered\.com\/app\/(\d+)/i.exec(text)?.[1] ?? /^\d{1,10}$/.exec(text)?.[0];
  return id ? Number(id) : undefined;
}

// Ignores case, spaces and symbols, so "nier automata" is "NieR:Automata™".
const plainName = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// The one game with this exact name, if there is exactly one.
function exactMatch(games: GameChoice[], input: string): GameChoice | undefined {
  const name = plainName(input);
  const same = name ? games.filter((g) => plainName(g.name) === name) : [];
  return same.length === 1 ? same[0] : undefined;
}

// Asked instead of guessing when a typed name isn't exactly one game's.
function whichOne(customId: string, games: GameChoice[]) {
  return {
    content: "I'm not sure which game you mean. Which one is it?",
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId)
          .setPlaceholder("Pick a game")
          .addOptions(games.slice(0, MAX_CHOICES).map((g) => ({ label: g.name.slice(0, 100), value: String(g.appId) }))),
      ),
    ],
  };
}

function formatAddResult(result: AddResult): string {
  switch (result.kind) {
    case "added":
      return result.unverified
        ? `🏆 Added **${result.name}**. Steam isn't showing me your achievements, so I'll count it as 100% and tell you when it adds achievements. I won't see you unlock the new ones, so after that, run \`/add\` again once you have them.`
        : `🏆 Added **${result.name}**: Steam shows all ${result.achievements} achievements unlocked. I'll tell you if it adds more.`;
    case "incomplete":
      return `You don't have 100% on **${result.name}** right now (${result.unlocked} of ${result.total} achievements), so it can't be added.`;
    case "not-played":
      return `Steam has no achievements of yours in **${result.name}**, so it can't be added.`;
    case "no-achievements":
      return `**${result.name}** has no Steam achievements, so there's nothing to watch.`;
    case "already":
      return `**${result.name}** is already one of your 100% games. See them with \`/perfect\`.`;
    case "full":
      return "You're already watching as many games as I can track for one person.";
    case "unknown":
      return "I can't find that game on Steam. Check the name, or paste its store link.";
  }
}

// Opened by /perfect's button. Modals can't suggest games as you type, so a
// name that isn't exact is answered with whichOne().
function buildAddModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(ADD_MODAL)
    .setTitle("Add a 100% game")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId(ADD_INPUT)
          .setLabel("Game name, store link or app id")
          .setPlaceholder("Hacknet")
          .setStyle(TextInputStyle.Short)
          .setMaxLength(200)
          .setRequired(true),
      ),
    );
}

async function handleAdd(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
  input: string,
): Promise<void> {
  const link = await getLink(interaction.user.id);
  if (!link) {
    await interaction.editReply(linkFirst());
    return;
  }
  const wait = claimAdd(interaction.user.id);
  if (wait > 0) {
    await interaction.editReply(`You just did that. Try again in ${wait} seconds.`);
    return;
  }
  let appId = toAppId(input);
  if (!appId) {
    const games = input.trim().length >= 2 ? await searchGames(input) : [];
    appId = exactMatch(games, input)?.appId;
    if (!appId && games.length > 0) {
      await interaction.editReply(whichOne(PICK_ADD, games));
      return;
    }
  }
  const result = appId ? await addGame(link, appId, interaction.client) : { kind: "unknown" as const };
  await interaction.editReply(formatAddResult(result));
}

const matching = (games: GameChoice[], input: string) =>
  games.filter((g) => plainName(g.name).includes(plainName(input)));

function formatRemoved(name: string | undefined): string {
  return name
    ? `🗑️ Removed **${name}**. I won't watch it or add it back by myself. Changed your mind? Use \`/add\`.`
    : "That game isn't on your list. See your games with `/perfect`.";
}

async function handleRemove(interaction: ChatInputCommandInteraction): Promise<void> {
  const { id } = interaction.user;
  if (!(await getLink(id))) {
    await interaction.editReply(linkFirst());
    return;
  }
  const input = interaction.options.getString("game", true);
  const games = await listGames(id);
  // Not every number is an app id: some games are called one.
  const typedId = toAppId(input);
  const appId = games.some((g) => g.appId === typedId) ? typedId : exactMatch(games, input)?.appId;
  const similar = appId || !plainName(input) ? [] : matching(games, input);
  if (similar.length > 0) {
    await interaction.editReply(whichOne(PICK_REMOVE, similar));
    return;
  }
  await interaction.editReply(formatRemoved(appId ? await removeGame(id, appId) : undefined));
}

// The answer to whichOne(), which it replaces. No cooldown: asking had one.
async function handlePick(interaction: StringSelectMenuInteraction): Promise<void> {
  const appId = Number(interaction.values[0]);
  let content;
  if (interaction.customId === PICK_REMOVE) {
    content = formatRemoved(await removeGame(interaction.user.id, appId));
  } else {
    const link = await getLink(interaction.user.id);
    if (!link) {
      await interaction.editReply(linkFirst());
      return;
    }
    content = formatAddResult(await addGame(link, appId, interaction.client));
  }
  await interaction.editReply({ content, components: [] });
}

// Suggestions from the store for /add, and from the person's own list for
// /remove. Never throws: no suggestions is fine.
async function handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const term = interaction.options.getFocused().trim();
  try {
    const games =
      interaction.commandName === "remove"
        ? matching(await listGames(interaction.user.id), term)
        : term.length >= 2
          ? await searchGames(term)
          : [];
    await interaction.respond(
      games.slice(0, MAX_CHOICES).map((g) => ({ name: g.name.slice(0, 100), value: String(g.appId) })),
    );
  } catch (err) {
    console.warn(`[commands] autocomplete: ${err instanceof Error ? err.message : err}`);
    await interaction.respond([]).catch(() => {});
  }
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
    case "add":
      return handleAdd(interaction, interaction.options.getString("game", true));
    case "remove":
      return handleRemove(interaction);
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
    case "support":
      await interaction.editReply(buildSupportMessage());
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
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
      return;
    }
    const isPage = interaction.isButton() && interaction.customId.startsWith(`${PERFECT_PREFIX}:`);
    const isShare =
      interaction.isButton() && interaction.guildId !== null && interaction.customId.startsWith(`${SHARE_PREFIX}:`);
    const isLinkButton = interaction.isButton() && interaction.customId === LINK_BUTTON;
    const isLinkModal = interaction.isModalSubmit() && interaction.customId === LINK_MODAL;
    const isAddButton = interaction.isButton() && interaction.customId === ADD_BUTTON;
    const isAddModal = interaction.isModalSubmit() && interaction.customId === ADD_MODAL;
    const isPick =
      interaction.isStringSelectMenu() && (interaction.customId === PICK_ADD || interaction.customId === PICK_REMOVE);
    const isDmButton =
      interaction.isButton() && (interaction.customId === DM_ON_BUTTON || interaction.customId === STOP_DM_BUTTON);
    if (
      !interaction.isChatInputCommand() &&
      !isPage &&
      !isShare &&
      !isLinkButton &&
      !isLinkModal &&
      !isAddButton &&
      !isAddModal &&
      !isPick &&
      !isDmButton
    ) {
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
      if (isPick) {
        await interaction.deferUpdate();
        await handlePick(interaction);
        return;
      }
      if (isAddButton) {
        await interaction.showModal(buildAddModal());
        return;
      }
      if (isAddModal) {
        // A new reply, so the /perfect list stays where it is.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await handleAdd(interaction, interaction.fields.getTextInputValue(ADD_INPUT));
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
