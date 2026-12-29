# achievement-bot

A Discord bot that tells you when a Steam game you have at 100% adds new achievements, so you know you've lost your 100%. Anyone can use it: each person links their own Steam profile.

After adding it, type `/link` in any chat: commands work in DMs, group chats and servers, and only you see the replies.

[Add it to Discord](https://discord.com/oauth2/authorize?client_id=1582826463919341630) or [join the support server](https://discord.gg/q7Xn47UC44).

![A lost 100% alert and a new 100% post](docs/messages.png)
![The /perfect list and the /share settings](docs/perfect-and-share.png)

## Commands

- `/link steam:` takes a profile link, a custom URL name or a SteamID64. It finds every game you have at 100% and starts watching them. Running it again with another profile replaces the first one. The reply has a **DM me when a 100% game adds achievements** button: alerts only come by DM if you press it.
- `/add game:` adds a 100% game the bot missed. It suggests games from the Steam store as you type, and also takes a store link or app id (for delisted games). If Steam shows your achievements, the game is only added once it confirms you have them all. If it doesn't (your **Game details** are private, or the game is hidden in your library), the bot takes your word for it and alerts you when the game adds achievements. It can't see you unlock the new ones either, so the reply, the alert and `/perfect` all say to run `/add` again once you have them. `/perfect` marks those games "added by you". If you type a name that isn't exactly one game's, it asks which one you mean. Works once every 5 seconds.
- `/remove game:` takes one game off your list, suggesting from the games on it, and stops watching it. The scans don't add it back; `/add` does.
- `/alerts` turns DM alerts on or off. Every alert DM also has a **Stop DM alerts** button.
- `/help` explains how to set it up.
- `/support` links to Ko-fi, for anyone who wants to leave a tip. `/help` has a button for it too. It's never on alerts or posts.
- `/perfect` shows your 100% games with their cover art and playtime, five to a page. Tabs sort them by name, achievement count or playtime, or show the ones that lost their 100%. **Add a game** does the same as `/add`, but asks which game you mean instead of suggesting as you type.
- `/unlink` stops the alerts and deletes your data.
- `/share` chooses what the bot posts about you in the server you're in. Both options are off until you turn them on:
  - get pinged in the channel when a game loses its 100%, instead of (or without) a DM
  - post your new 100% games so everyone can celebrate
- `/channel set` and `/channel off` pick the channel for those posts, or stop them. They need the Manage Server permission.
- `/preview` shows a sample of either message: a lost 100% or a new one. It's posted in the server's channel if you turned that message on there with `/share`, and sent as a DM otherwise. Each works once a minute.

Your Steam profile has to be public. With **Game details** public too, the bot finds your 100% games itself. With them private, `/link` still works, but only the games you add with `/add` are watched. Steam data is public, so the bot doesn't check that a linked profile is yours.

## How it works

- **Finding 100% games**: on `/link`, and every 6 hours after that, the bot reads your library and records the games you've completed. This never sends a lost alert, so games that lost their 100% before you linked aren't reported.
- **Games borrowed through Steam Families**: Steam never lists them in your library, only among the games you played in the last two weeks, so every 6-hour scan also looks there. Borrowed games you finished before linking won't come up there again, so the first scan also looks through your friends' public libraries once (a family can only invite friends). That catches them if your friend list is public and the family member who owns the game has public **Game details**.
- **Spotting new achievements**: every hour it fetches the achievement list of each watched game, once per game however many people have it. If the list has something you didn't have unlocked, it checks your own progress. You only get an alert if a new achievement is really locked for you. For a game added on your word, Steam won't show your progress, so any achievement added since counts as locked, and the game stays lost until you `/add` it again.
- **First scan**: the `/link` reply shows when the bot has looked through your whole library, and `/perfect` says so until it has. If a restart cuts the scan off, it starts again right away.
- **One alert per loss**: after the alert, the game shows as lost and isn't checked again until you get back to 100%, which the next 6-hour scan picks up. With DM alerts off and nothing shared in a server, lost games just show up in `/perfect`.
- **DMs**: the bot only DMs people who pressed the button, and only when their own games change: no welcome message, and news about the bot is never a DM of its own (see **New features**). Games that change in the same hourly check come as one DM, and DMs to different people are spaced out. This follows Discord's Developer Policy, which needs explicit permission to message someone.
- **Posting in servers**: `/share` and `/channel` only work where the bot itself is in the server, because it posts there. If it can't post a lost 100% (the channel is gone, or you left the server), you get a DM instead if you turned those on.
- **New features**: for a few weeks after one ships, server posts and alert DMs have a line about it at the bottom (`news.ts`), which goes away by itself on a set date.
- **Celebrating**: if you share your new 100% games, the bot checks what you played recently every 30 minutes, so posts don't wait for the 6-hour scan. Games you finished before turning it on are never posted, and one scan posts at most five.
- **Retired achievements** that can no longer be earned don't count against your 100%.
- **Game details going private or public**: each 6-hour scan notes which it is. Once they're private, only games added with `/add` come in; once public again, the scans find the rest.
- If Steam or Discord fails, nothing changes and the next check tries again.

`GetTopAchievementsForGames`, `GetGameAchievements` and `GetItems` (game artwork) aren't in Valve's documentation. If the first stops working, the scan falls back to checking played games one at a time. The hourly check has no fallback for the second. Without the third, messages just have no game art.

## Limits

Everyone shares one Steam API key (100,000 requests a day), so the bot limits what one person can use: `/link` works once every 5 minutes and `/add` once every 5 seconds, two libraries are scanned at a time, and it looks at up to 10,000 games and watches up to 2,000 per person, most played first.

## Setup

Copy `.env.example` to `.env` and fill it in:

| Variable | Description |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Bot token from the Discord Developer Portal. Invite the bot with the `bot` and `applications.commands` scopes. To post in a channel it needs View Channel, Send Messages and Embed Links there; Add Reactions and Read Message History let it add a 🎉. |
| `STEAM_API_KEY` | From [steamcommunity.com/dev/apikey](https://steamcommunity.com/dev/apikey). One key serves every user. |
| `DATABASE_URL` | Postgres connection string. The bot creates its tables on startup. |

```bash
npm install
npm run dev                                            # needs a reachable DATABASE_URL
docker compose -f docker-compose.local.yml up --build  # or: bot + throwaway Postgres
```

To let people add the bot to their own account, enable **User Install** under Installation in the Developer Portal. They don't need to share a server with it to get DMs. Pressing the DM button sends one DM straight away and warns if it can't.

### Install counts

Discord reports when someone adds the bot over HTTP. The bot only counts these (it doesn't message anyone), so this needs a public HTTPS address that forwards `/discord/events` to the bot's port 4100 (change it with `PORT`). Without one, everything else still works.

With Caddy, on the same Docker network:

```
panicpunch.example.com {
	reverse_proxy /discord/events achievement-bot:4100
}
```

Then, on the app's **Webhooks** page in the Developer Portal, set the endpoint to `https://panicpunch.example.com/discord/events`, turn events on and pick **Application Authorized**. The bot has to be running when you save, because Discord checks the address.

## Deployment

Pushing to `main` builds `ghcr.io/blappsdev/achievement-bot` (tagged `latest` and the short SHA) with GitHub Actions. `docker-compose.snippet.yml` is an example service block for a server. Give the bot its own database and a Postgres login that can only open that database.

## Layout

```
src/
  index.ts     entrypoint: env check, DB check, wires commands and the tracker
  bot.ts       Discord client, Gateway connection/reconnect logging
  db.ts        Postgres pool
  steam.ts     Steam Web API calls
  tracker.ts   tables, library scan, hourly check
  alert.ts     the "100% lost" and "100% complete" messages
  servers.ts   server channel, /share choices, posting in servers
  commands.ts  slash commands, /help, /support, and the DM alert buttons
  perfect.ts   the /perfect pages
  link.ts      the Link Steam button, and the reply for people who haven't linked
  news.ts      the line about a new feature on posts and alert DMs
  format.ts    number and playtime formatting
  limits.ts    /link and /add cooldowns, and the scan queue
  webhook.ts   receives Discord's "app added" events and counts them
```
