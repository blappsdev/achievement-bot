import { EmbedBuilder } from "discord.js";

// One line about a new feature, at the bottom of posts the bot already makes
// in servers. Never on DMs: those are only about the person's own games. It
// disappears by itself after `until`. For the next feature, change both.
const NEWS = {
  text: "🆕 Missing a 100% game? Add it with /add",
  until: new Date("2027-02-01T00:00:00Z"),
};

// Returns a copy: a lost-100% message that can't be posted is sent as a DM.
export function withNews<T extends { embeds: EmbedBuilder[] }>(message: T, now = new Date()): T {
  if (now >= NEWS.until) {
    return message;
  }
  const embeds = message.embeds.map((embed, i) =>
    i === message.embeds.length - 1 ? EmbedBuilder.from(embed).setFooter({ text: NEWS.text }) : embed,
  );
  return { ...message, embeds };
}
