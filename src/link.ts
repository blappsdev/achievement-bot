import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

export const LINK_BUTTON = "link";

// Opens a box for the profile, so nobody has to type /link.
export function linkButton() {
  return new ButtonBuilder().setCustomId(LINK_BUTTON).setLabel("Link Steam").setEmoji("🔗").setStyle(ButtonStyle.Primary);
}

// The answer to commands that need a linked profile when there isn't one.
export function linkFirst() {
  return {
    content: "Link your Steam profile first: press the button or use `/link`.",
    embeds: [],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(linkButton())],
  };
}
