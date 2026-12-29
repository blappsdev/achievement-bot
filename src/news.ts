import { EmbedBuilder } from "discord.js";

// One line about a new feature, at the bottom of server posts and alert DMs the
// bot sends anyway; never a message of its own. It disappears by itself after
// `until`. For the next feature, change both.
const NEWS = {
  text: "🆕 Missing a 100% game? Add it with /add",
  until: new Date("2027-02-01T00:00:00Z"),
};

// Goes on the last embed, so a DM about several games has it once. Returns a
// copy, because the same alert can go to several places.
export function withNews<T extends { embeds: EmbedBuilder[] }>(message: T, now = new Date()): T {
  if (now >= NEWS.until) {
    return message;
  }
  const embeds = message.embeds.map((embed, i) =>
    i === message.embeds.length - 1 ? EmbedBuilder.from(embed).setFooter({ text: NEWS.text }) : embed,
  );
  return { ...message, embeds };
}
