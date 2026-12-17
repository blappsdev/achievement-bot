import { type Client, DiscordAPIError } from "discord.js";
import { buildAlert, buildCelebration, type FinishedGame } from "./alert.js";
import { getPool } from "./db.js";
import { withScanSlot } from "./limits.js";
import { lostTargets, perfectTargets, postInServer } from "./servers.js";
import {
  findCompleteCandidates,
  type GameAchievement,
  getGameAchievements,
  getOwnedGames,
  getPlayerAchievements,
  getRecentGames,
  isRateLimit,
  pace,
  type SteamProfile,
} from "./steam.js";
import { forgetUser, loopFinished, loopRegistered, loopStarted, recordEvent } from "./telemetry.js";

// How often every tracked game's achievement list is checked.
const CHECK_MS = 60 * 60_000;
// How often each library is rescanned for newly completed games.
const RESCAN_HOURS = 6;
const RESCAN_TICK_MS = 10 * 60_000;
// People who share their 100% games in a server get a quick look at what they
// played lately, so the post doesn't come hours late.
const RECENT_CHECK_MINUTES = 30;
// One person finishing lots of games at once shouldn't flood a channel.
const MAX_POSTS_PER_SCAN = 5;
// Ceilings per person, so one giant library can't use up the Steam key's daily
// requests. The most played games go first.
const MAX_LIBRARY = 10_000;
const MAX_TRACKED = 2_000;
// Unknown user, missing access, can't DM this user: retrying won't help.
const UNDELIVERABLE = [10013, 50001, 50007, 50278];

export interface SteamLink {
  discordUserId: string;
  steamId: string;
  name: string;
}

export interface TrackedGame {
  appId: number;
  name: string;
  total: number;
  lostAt: Date | null;
}

export async function ensureTables(): Promise<void> {
  // perfect_game.achievements is what the player had unlocked when we last
  // confirmed their 100%; anything outside it is new. lost_at is set once
  // they've been told, and cleared when they complete the game again.
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS steam_link (
      discord_user_id text PRIMARY KEY,
      steam_id text NOT NULL,
      name text NOT NULL,
      scanned_at timestamptz
    );
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS recent_at timestamptz;
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS linked_at timestamptz;
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS fully_scanned boolean NOT NULL DEFAULT false;
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS discord_name text;
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS discord_global_name text;
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS discord_avatar text;
    CREATE TABLE IF NOT EXISTS perfect_game (
      discord_user_id text NOT NULL REFERENCES steam_link ON DELETE CASCADE,
      app_id integer NOT NULL,
      name text NOT NULL,
      achievements text[] NOT NULL,
      lost_at timestamptz,
      PRIMARY KEY (discord_user_id, app_id)
    );
    CREATE INDEX IF NOT EXISTS perfect_game_app ON perfect_game (app_id) WHERE lost_at IS NULL;
  `);
  // First scans the last shutdown cut off. Due right away, not in six hours.
  await getPool().query("UPDATE steam_link SET scanned_at = NULL WHERE NOT fully_scanned");
}

// fullyScanned is false until the whole library has been looked through once.
export async function getLink(discordUserId: string): Promise<(SteamLink & { fullyScanned: boolean }) | undefined> {
  const { rows } = await getPool().query("SELECT * FROM steam_link WHERE discord_user_id = $1", [discordUserId]);
  return (
    rows[0] && {
      discordUserId,
      steamId: rows[0].steam_id,
      name: rows[0].name,
      fullyScanned: rows[0].fully_scanned,
    }
  );
}

// Keeps the linked user's Discord name and avatar for the admin panel, so it
// never has to ask Discord. Does nothing for people who aren't linked.
export async function rememberDiscordUser(user: {
  id: string;
  username: string;
  globalName: string | null;
  displayAvatarURL: (options?: { size?: number }) => string;
}): Promise<void> {
  try {
    await getPool().query(
      `UPDATE steam_link SET discord_name = $2, discord_global_name = $3, discord_avatar = $4
       WHERE discord_user_id = $1
         AND (discord_name, discord_global_name, discord_avatar) IS DISTINCT FROM ($2, $3, $4)`,
      [user.id, user.username, user.globalName, user.displayAvatarURL({ size: 64 })],
    );
  } catch (err) {
    console.error(`[link] saving Discord name: ${err instanceof Error ? err.message : err}`);
  }
}

export async function setLink(discordUserId: string, profile: SteamProfile): Promise<void> {
  const pool = getPool();
  // A different account starts from scratch; relinking the same one keeps its games.
  await pool.query("DELETE FROM steam_link WHERE discord_user_id = $1 AND steam_id <> $2", [
    discordUserId,
    profile.steamId,
  ]);
  await pool.query(
    `INSERT INTO steam_link (discord_user_id, steam_id, name, scanned_at, linked_at) VALUES ($1, $2, $3, now(), now())
     ON CONFLICT (discord_user_id) DO UPDATE SET name = excluded.name, scanned_at = now(), fully_scanned = false`,
    [discordUserId, profile.steamId, profile.name],
  );
}

export async function removeLink(discordUserId: string): Promise<boolean> {
  const result = await getPool().query("DELETE FROM steam_link WHERE discord_user_id = $1", [discordUserId]);
  await forgetUser(discordUserId);
  return (result.rowCount ?? 0) > 0;
}

// Games that lost their 100% first, then alphabetical.
export async function listGames(discordUserId: string): Promise<TrackedGame[]> {
  const { rows } = await getPool().query(
    `SELECT app_id, name, cardinality(achievements) AS total, lost_at FROM perfect_game
     WHERE discord_user_id = $1 ORDER BY lost_at DESC NULLS LAST, lower(name)`,
    [discordUserId],
  );
  return rows.map((r) => ({ appId: r.app_id, name: r.name, total: r.total, lostAt: r.lost_at }));
}

const unlockedIds = (progress: Map<string, number>) => [...progress].filter(([, at]) => at > 0).map(([id]) => id);

// Locked achievements that still exist in the game. Retired ones can't be
// earned, so they don't count against 100%.
function getLocked(progress: Map<string, number>, current: GameAchievement[]): GameAchievement[] {
  return current.filter((a) => progress.get(a.id) === 0);
}

// Finds games the player has at 100% that aren't tracked yet (or that they've
// completed again) and records them. With a client, the ones finished since
// the player turned celebrating on are posted in their servers. Returns false
// when the profile's game details are private.
export async function scanLibrary(link: SteamLink, client?: Client, recentOnly = false): Promise<boolean> {
  const finished: FinishedGame[] = [];
  let started = 0;
  try {
    const shared = await withScanSlot(() => {
      started = Date.now();
      return runScan(link, recentOnly, finished);
    });
    if (!recentOnly || finished.length > 0) {
      recordEvent("scan", {
        user: link.discordUserId,
        detail: { recentOnly, ms: Date.now() - started, found: finished.length, shared },
      });
    }
    if (shared && !recentOnly) {
      const first = await getPool().query(
        `UPDATE steam_link SET fully_scanned = true
         WHERE discord_user_id = $1 AND steam_id = $2 AND NOT fully_scanned`,
        [link.discordUserId, link.steamId],
      );
      if (client && first.rowCount) {
        await sendScanDone(client, link.discordUserId);
      }
    }
    return shared;
  } catch (err) {
    recordEvent("scan", {
      user: link.discordUserId,
      detail: { recentOnly, ms: started ? Date.now() - started : 0, found: finished.length, error: String(err) },
    });
    throw err;
  } finally {
    // Also after a scan that broke off: what it recorded won't be found again.
    if (client && finished.length > 0) {
      await celebrate(client, link, finished);
    }
  }
}

// Only after someone's first full scan. It can take a while, or finish after a
// restart, when the reply to /link can't be updated anymore.
async function sendScanDone(client: Client, discordUserId: string): Promise<void> {
  try {
    const count = (await listGames(discordUserId)).filter((g) => !g.lostAt).length;
    const user = await client.users.fetch(discordUserId);
    await user.send(
      count > 0
        ? `✅ I'm done looking through your library. I'm watching **${count} game${count === 1 ? "" : "s"}** you have at 100%. See them with \`/perfect\`.`
        : "✅ I'm done looking through your library. You don't have any games at 100% yet, but I'll pick up new ones automatically.",
    );
  } catch (err) {
    console.error(`[scan] can't DM ${discordUserId}: ${err instanceof Error ? err.message : err}`);
  }
}

async function runScan(link: SteamLink, recentOnly: boolean, finished: FinishedGame[]): Promise<boolean> {
  const pool = getPool();
  const games = await (recentOnly ? getRecentGames : getOwnedGames)(link.steamId);
  if (!games) {
    return false;
  }
  const { rows } = await pool.query("SELECT app_id, lost_at FROM perfect_game WHERE discord_user_id = $1", [
    link.discordUserId,
  ]);
  const tracked = new Set(rows.filter((r) => !r.lost_at).map((r) => r.app_id as number));
  const lost = new Set(rows.filter((r) => r.lost_at).map((r) => r.app_id as number));
  const candidates = await findCompleteCandidates(
    link.steamId,
    games
      .filter((g) => !tracked.has(g.appId))
      .sort((a, b) => b.minutes - a.minutes)
      .slice(0, MAX_LIBRARY),
  );

  for (const game of candidates.slice(0, Math.max(0, MAX_TRACKED - tracked.size))) {
    try {
      const progress = await getPlayerAchievements(link.steamId, game.appId);
      if (progress && (await isComplete(progress, game.appId))) {
        // Selecting from steam_link drops the row if the user unlinked or
        // switched accounts mid-scan. Nothing changes if another scan got here
        // first, so a game is never celebrated twice.
        const saved = await pool.query(
          `INSERT INTO perfect_game (discord_user_id, app_id, name, achievements)
           SELECT discord_user_id, $3, $4, $5 FROM steam_link WHERE discord_user_id = $1 AND steam_id = $2
           ON CONFLICT (discord_user_id, app_id)
           DO UPDATE SET name = excluded.name, achievements = excluded.achievements, lost_at = NULL
           WHERE perfect_game.lost_at IS NOT NULL`,
          [link.discordUserId, link.steamId, game.appId, game.name, unlockedIds(progress)],
        );
        if (saved.rowCount) {
          finished.push({
            ...game,
            achievements: unlockedIds(progress).length,
            finishedAt: new Date(Math.max(...progress.values()) * 1000),
            regained: lost.has(game.appId),
          });
        }
      }
    } catch (err) {
      if (isRateLimit(err)) {
        throw err;
      }
      console.error(`[scan] ${link.steamId} app ${game.appId}: ${err instanceof Error ? err.message : err}`);
    }
    await pace();
  }
  return true;
}

async function celebrate(client: Client, link: SteamLink, finished: FinishedGame[]): Promise<void> {
  const newestFirst = [...finished].sort((a, b) => b.finishedAt.getTime() - a.finishedAt.getTime());
  for (const game of newestFirst.slice(0, MAX_POSTS_PER_SCAN).reverse()) {
    try {
      const targets = await perfectTargets(link.discordUserId, game.finishedAt);
      if (targets.length === 0) {
        continue;
      }
      const count = (await listGames(link.discordUserId)).filter((g) => !g.lostAt).length;
      const message = await buildCelebration(link.discordUserId, link.steamId, game, count);
      for (const target of targets) {
        if (await postInServer(client, target, link.discordUserId, message, "🎉")) {
          recordEvent("celebrate", {
            user: link.discordUserId,
            guild: target.guildId,
            detail: { appId: game.appId, game: game.name, regained: game.regained },
          });
        }
      }
    } catch (err) {
      console.error(`[celebrate] ${link.steamId} app ${game.appId}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

async function isComplete(progress: Map<string, number>, appId: number): Promise<boolean> {
  if ([...progress.values()].every(Boolean)) {
    return true;
  }
  // Something is locked; that's only fine if all of it has been retired. An
  // empty list means Steam had no answer, so don't assume.
  const current = await getGameAchievements(appId);
  return current.length > 0 && getLocked(progress, current).length === 0;
}

interface PerfectRow {
  discord_user_id: string;
  steam_id: string;
  name: string;
  achievements: string[];
}

// One request per distinct game, however many users have it. Only when a game
// lists something a player's record lacks do we look at that player.
export async function checkGames(client: Client): Promise<void> {
  const { rows } = await getPool().query("SELECT DISTINCT app_id FROM perfect_game WHERE lost_at IS NULL");
  for (const { app_id: appId } of rows as { app_id: number }[]) {
    try {
      await checkGame(client, appId);
    } catch (err) {
      console.error(`[check] app ${appId}: ${err instanceof Error ? err.message : err}`);
      if (isRateLimit(err)) {
        return;
      }
    }
    await pace();
  }
}

export async function checkGame(client: Client, appId: number): Promise<void> {
  const current = await getGameAchievements(appId);
  if (current.length === 0) {
    // Every watched game has achievements, so this is Steam misbehaving.
    console.warn(`[check] app ${appId}: Steam returned no achievements`);
    return;
  }
  const { rows } = await getPool().query(
    `SELECT g.discord_user_id, l.steam_id, g.name, g.achievements
     FROM perfect_game g JOIN steam_link l USING (discord_user_id)
     WHERE g.app_id = $1 AND g.lost_at IS NULL`,
    [appId],
  );
  for (const row of rows as PerfectRow[]) {
    const known = new Set(row.achievements);
    if (current.every((a) => known.has(a.id))) {
      continue;
    }
    try {
      await checkPlayer(client, appId, row, current);
    } catch (err) {
      if (isRateLimit(err)) {
        throw err;
      }
      // Private profile, Steam or Discord trouble: the record is unchanged,
      // so the next check tries again.
      console.error(`[check] ${row.steam_id} app ${appId}: ${err instanceof Error ? err.message : err}`);
    }
    await pace();
  }
}

async function checkPlayer(client: Client, appId: number, row: PerfectRow, current: GameAchievement[]): Promise<void> {
  const progress = await getPlayerAchievements(row.steam_id, appId);
  if (!progress) {
    return;
  }
  const unlocked = unlockedIds(progress);
  const locked = getLocked(progress, current);
  if (locked.length === 0) {
    // Either they earned the new ones before we noticed, or Steam's player
    // data hasn't caught up; only unlocked ones are recorded, so the latter
    // is checked again next time.
    await getPool().query("UPDATE perfect_game SET achievements = $3 WHERE discord_user_id = $1 AND app_id = $2", [
      row.discord_user_id,
      appId,
      unlocked,
    ]);
    return;
  }

  const alert = await buildAlert(appId, row.name, row.steam_id, unlocked.length, locked.length);
  let posted = false;
  for (const target of await lostTargets(row.discord_user_id)) {
    const ping = {
      ...alert,
      content: `<@${row.discord_user_id}>`,
      allowedMentions: { users: [row.discord_user_id] },
    };
    posted = (await postInServer(client, target, row.discord_user_id, ping)) || posted;
  }
  let delivered = posted ? "channel" : "dm";
  try {
    // Also when every channel failed: an alert should never just disappear.
    if (!posted) {
      const user = await client.users.fetch(row.discord_user_id);
      await user.send(alert);
    }
  } catch (err) {
    if (!(err instanceof DiscordAPIError) || !UNDELIVERABLE.includes(Number(err.code))) {
      throw err;
    }
    delivered = "undeliverable";
    console.error(`[check] can't DM ${row.discord_user_id}: ${err.message}`);
  }
  recordEvent("alert", {
    user: row.discord_user_id,
    detail: { appId, game: row.name, added: locked.length, unlocked: unlocked.length, delivered },
  });
  await getPool().query("UPDATE perfect_game SET lost_at = now() WHERE discord_user_id = $1 AND app_id = $2", [
    row.discord_user_id,
    appId,
  ]);
}

async function rescanLibraries(client: Client): Promise<void> {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT discord_user_id, steam_id, name FROM steam_link
     WHERE scanned_at IS NULL OR scanned_at < now() - make_interval(hours => $1)
     ORDER BY scanned_at NULLS FIRST`,
    [RESCAN_HOURS],
  );
  for (const row of rows) {
    // Stamped first, so one broken profile can't be retried every tick.
    await pool.query("UPDATE steam_link SET scanned_at = now() WHERE discord_user_id = $1", [row.discord_user_id]);
    try {
      await scanLibrary({ discordUserId: row.discord_user_id, steamId: row.steam_id, name: row.name }, client);
    } catch (err) {
      console.error(`[scan] ${row.steam_id}: ${err instanceof Error ? err.message : err}`);
      if (isRateLimit(err)) {
        return;
      }
    }
  }
}

// Two requests per person, only for people who share their 100% games.
export async function checkRecentGames(client: Client): Promise<void> {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT discord_user_id, steam_id, name FROM steam_link l
     WHERE (recent_at IS NULL OR recent_at < now() - make_interval(mins => $1))
       AND EXISTS (SELECT 1 FROM server_share s WHERE s.discord_user_id = l.discord_user_id AND s.perfect_since IS NOT NULL)
     ORDER BY recent_at NULLS FIRST`,
    [RECENT_CHECK_MINUTES],
  );
  for (const row of rows) {
    await pool.query("UPDATE steam_link SET recent_at = now() WHERE discord_user_id = $1", [row.discord_user_id]);
    try {
      await scanLibrary({ discordUserId: row.discord_user_id, steamId: row.steam_id, name: row.name }, client, true);
    } catch (err) {
      console.error(`[recent] ${row.steam_id}: ${err instanceof Error ? err.message : err}`);
      if (isRateLimit(err)) {
        return;
      }
    }
  }
}

// So the admin panel can start a loop early. A run already going isn't doubled.
const runNow = new Map<string, () => Promise<void>>();
export function runLoop(name: string): boolean {
  const run = runNow.get(name);
  if (run) {
    void run();
  }
  return Boolean(run);
}

// Runs `task` now and then every `ms`, skipping a run while the last one is
// still going.
function every(ms: number, name: string, task: () => Promise<void>): void {
  let running = false;
  const run = async () => {
    if (running) {
      return;
    }
    running = true;
    loopStarted(name);
    let failure: unknown;
    try {
      await task();
    } catch (err) {
      failure = err;
      console.error(`[${name}] failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      running = false;
      loopFinished(name, failure);
    }
  };
  loopRegistered(name, ms);
  runNow.set(name, run);
  void run();
  setInterval(() => void run(), ms);
}

export function startTracker(client: Client): void {
  every(CHECK_MS, "check", () => checkGames(client));
  every(RESCAN_TICK_MS, "scan", () => rescanLibraries(client));
  every(RESCAN_TICK_MS, "recent", () => checkRecentGames(client));
}
