import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, DiscordAPIError } from "discord.js";
import { buildAlert, buildCelebration, type FinishedGame } from "./alert.js";
import { getPool } from "./db.js";
import { withScanSlot } from "./limits.js";
import { withNews } from "./news.js";
import { lostTargets, perfectTargets, postInServer } from "./servers.js";
import {
  findCompleteCandidates,
  type GameAchievement,
  getGameAchievements,
  getFriends,
  getGameName,
  getOwnedGames,
  getPlayerAchievements,
  getRecentGames,
  isHidden,
  isRateLimit,
  type OwnedGame,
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
// A game whose achievements Steam won't show (marked private in the player's
// library) is skipped for this long instead of being asked about, and logged,
// on every scan.
const HIDDEN_RETRY_MS = 24 * 60 * 60_000;
const hiddenUntil = new Map<string, number>();
const hiddenKey = (steamId: string, appId: number) => `${steamId}:${appId}`;
function isKnownHidden(steamId: string, appId: number): boolean {
  const until = hiddenUntil.get(hiddenKey(steamId, appId));
  if (until !== undefined && until <= Date.now()) {
    hiddenUntil.delete(hiddenKey(steamId, appId));
    return false;
  }
  return until !== undefined;
}
function markHidden(steamId: string, appId: number, where: string): void {
  hiddenUntil.set(hiddenKey(steamId, appId), Date.now() + HIDDEN_RETRY_MS);
  console.log(`[${where}] ${steamId} app ${appId}: achievements hidden by the player, skipping for a day`);
}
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
  // Added with /add while the player's game details were private, so Steam
  // never confirmed it.
  unverified: boolean;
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
    ALTER TABLE steam_link DROP COLUMN IF EXISTS discord_name;
    ALTER TABLE steam_link DROP COLUMN IF EXISTS discord_global_name;
    ALTER TABLE steam_link DROP COLUMN IF EXISTS discord_avatar;
    -- Alerts by DM only for people who turned them on. Everyone linked before
    -- the button existed was told at /link that alerts come by DM.
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS dm_alerts boolean NOT NULL DEFAULT true;
    CREATE TABLE IF NOT EXISTS perfect_game (
      discord_user_id text NOT NULL REFERENCES steam_link ON DELETE CASCADE,
      app_id integer NOT NULL,
      name text NOT NULL,
      achievements text[] NOT NULL,
      lost_at timestamptz,
      PRIMARY KEY (discord_user_id, app_id)
    );
    CREATE INDEX IF NOT EXISTS perfect_game_app ON perfect_game (app_id) WHERE lost_at IS NULL;
    -- When friends' libraries were searched for games borrowed through Steam
    -- Families. That costs many calls, so it's done once per account; after
    -- it, borrowed games are caught in recently played while they're played.
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS borrowed_at timestamptz;
    -- Game details private as of the last full scan: only /add finds games.
    ALTER TABLE steam_link ADD COLUMN IF NOT EXISTS games_private boolean NOT NULL DEFAULT false;
    -- Taken on the player's word (see TrackedGame.unverified). achievements
    -- is then the game's whole list when it was added.
    ALTER TABLE perfect_game ADD COLUMN IF NOT EXISTS unverified boolean NOT NULL DEFAULT false;
    -- Taken out with /remove. Remembered so the scans don't add them back.
    CREATE TABLE IF NOT EXISTS removed_game (
      discord_user_id text NOT NULL REFERENCES steam_link ON DELETE CASCADE,
      app_id integer NOT NULL,
      PRIMARY KEY (discord_user_id, app_id)
    );
  `);
  // First scans the last shutdown cut off. Due right away, not in six hours.
  await getPool().query("UPDATE steam_link SET scanned_at = NULL WHERE NOT fully_scanned");
}

// fullyScanned is false until the whole library has been looked through once.
export async function getLink(
  discordUserId: string,
): Promise<(SteamLink & { fullyScanned: boolean; gamesPrivate: boolean }) | undefined> {
  const { rows } = await getPool().query("SELECT * FROM steam_link WHERE discord_user_id = $1", [discordUserId]);
  return (
    rows[0] && {
      discordUserId,
      steamId: rows[0].steam_id,
      name: rows[0].name,
      fullyScanned: rows[0].fully_scanned,
      gamesPrivate: rows[0].games_private,
    }
  );
}

// Whether alerts may go to this person's DMs. Only ever true after they
// pressed the button (or linked before it existed); undefined when not linked.
export async function getDmAlerts(discordUserId: string): Promise<boolean | undefined> {
  const { rows } = await getPool().query("SELECT dm_alerts FROM steam_link WHERE discord_user_id = $1", [discordUserId]);
  return rows[0]?.dm_alerts;
}

export async function setDmAlerts(discordUserId: string, on: boolean): Promise<boolean> {
  const result = await getPool().query("UPDATE steam_link SET dm_alerts = $2 WHERE discord_user_id = $1", [discordUserId, on]);
  return (result.rowCount ?? 0) > 0;
}

export async function setLink(discordUserId: string, profile: SteamProfile): Promise<void> {
  const pool = getPool();
  // Switching accounts keeps the DM choice; a first link starts with DMs off.
  const dmAlerts = (await getDmAlerts(discordUserId)) ?? false;
  // A different account starts from scratch; relinking the same one keeps its games.
  await pool.query("DELETE FROM steam_link WHERE discord_user_id = $1 AND steam_id <> $2", [
    discordUserId,
    profile.steamId,
  ]);
  await pool.query(
    `INSERT INTO steam_link (discord_user_id, steam_id, name, scanned_at, linked_at, dm_alerts) VALUES ($1, $2, $3, now(), now(), $4)
     ON CONFLICT (discord_user_id) DO UPDATE SET name = excluded.name, scanned_at = now(), fully_scanned = false`,
    [discordUserId, profile.steamId, profile.name, dmAlerts],
  );
}

export async function setGamesPrivate(discordUserId: string, gamesPrivate: boolean): Promise<void> {
  await getPool().query("UPDATE steam_link SET games_private = $2 WHERE discord_user_id = $1", [
    discordUserId,
    gamesPrivate,
  ]);
}

export async function removeLink(discordUserId: string): Promise<boolean> {
  const result = await getPool().query("DELETE FROM steam_link WHERE discord_user_id = $1", [discordUserId]);
  await forgetUser(discordUserId);
  return (result.rowCount ?? 0) > 0;
}

// Borrowed games are looked for in at most this many friends' libraries (most
// people have far fewer friends).
const MAX_FRIENDS = 250;

// Games the player might be borrowing through Steam Families. Steam keeps a
// family's libraries to itself, but a family can only invite friends, so the
// lender's games are among the friends' public libraries. Playtime is the
// owner's, not the player's, so it's left at 0. A private or failing friend
// is skipped, never fatal to the scan.
async function getBorrowableGames(steamId: string, own: OwnedGame[]): Promise<OwnedGame[]> {
  const seen = new Set(own.map((g) => g.appId));
  const borrowable: OwnedGame[] = [];
  for (const friend of (await getFriends(steamId)).slice(0, MAX_FRIENDS)) {
    try {
      for (const game of (await getOwnedGames(friend)) ?? []) {
        if (!seen.has(game.appId)) {
          seen.add(game.appId);
          borrowable.push({ ...game, minutes: 0 });
        }
      }
    } catch (err) {
      if (isRateLimit(err)) {
        throw err;
      }
      console.warn(`[scan] friend library ${friend}: ${err instanceof Error ? err.message : err}`);
    }
    await pace();
  }
  return borrowable;
}

// The owned games plus recently played ones that aren't owned: borrowed games
// show up there. Recently played failing never fails the scan.
async function withRecentGames(steamId: string, own: OwnedGame[]): Promise<OwnedGame[]> {
  const owned = new Set(own.map((g) => g.appId));
  try {
    const recent = (await getRecentGames(steamId)) ?? [];
    return [...own, ...recent.filter((g) => !owned.has(g.appId))];
  } catch (err) {
    if (isRateLimit(err)) {
      throw err;
    }
    console.warn(`[scan] recently played ${steamId}: ${err instanceof Error ? err.message : err}`);
    return [...own];
  }
}

// Whether friends' libraries still have to be searched for this account.
async function friendsUnsearched(link: SteamLink): Promise<boolean> {
  const { rows } = await getPool().query(
    "SELECT 1 FROM steam_link WHERE discord_user_id = $1 AND steam_id = $2 AND borrowed_at IS NULL",
    [link.discordUserId, link.steamId],
  );
  return rows.length > 0;
}

// Games that lost their 100% first, then alphabetical.
export async function listGames(discordUserId: string): Promise<TrackedGame[]> {
  const { rows } = await getPool().query(
    `SELECT app_id, name, cardinality(achievements) AS total, lost_at, unverified FROM perfect_game
     WHERE discord_user_id = $1 ORDER BY lost_at DESC NULLS LAST, lower(name)`,
    [discordUserId],
  );
  return rows.map((r) => ({
    appId: r.app_id,
    name: r.name,
    total: r.total,
    lostAt: r.lost_at,
    unverified: r.unverified,
  }));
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
    if (!recentOnly) {
      await setGamesPrivate(link.discordUserId, !shared);
    }
    if (shared && !recentOnly) {
      // No message about it: /link's reply says so, and /perfect stops
      // saying "still looking" once this is set.
      await getPool().query(
        `UPDATE steam_link SET fully_scanned = true
         WHERE discord_user_id = $1 AND steam_id = $2 AND NOT fully_scanned`,
        [link.discordUserId, link.steamId],
      );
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

async function runScan(link: SteamLink, recentOnly: boolean, finished: FinishedGame[]): Promise<boolean> {
  const pool = getPool();
  const own = await (recentOnly ? getRecentGames : getOwnedGames)(link.steamId);
  if (!own) {
    return false;
  }
  // Steam lists borrowed games (Steam Families) only among those played in the
  // last two weeks, so every full scan adds those, with the player's own
  // playtime. Full scans run every few hours, well inside that window.
  const games = recentOnly ? own : await withRecentGames(link.steamId, own);
  // Borrowed games finished before linking won't be played again, so the first
  // full scan also looks through friends' libraries, once. They sort last at 0
  // minutes. If Steam ever closes the bulk check, its fallback only looks at
  // played games, so those are skipped until it's back.
  const withBorrowed = !recentOnly && (await friendsUnsearched(link));
  if (withBorrowed) {
    games.push(...(await getBorrowableGames(link.steamId, games)));
  }
  const { rows } = await pool.query("SELECT app_id, lost_at FROM perfect_game WHERE discord_user_id = $1", [
    link.discordUserId,
  ]);
  const tracked = new Set(rows.filter((r) => !r.lost_at).map((r) => r.app_id as number));
  const lost = new Set(rows.filter((r) => r.lost_at).map((r) => r.app_id as number));
  const removed = await pool.query("SELECT app_id FROM removed_game WHERE discord_user_id = $1", [link.discordUserId]);
  const unwanted = new Set(removed.rows.map((r) => r.app_id as number));
  const candidates = await findCompleteCandidates(
    link.steamId,
    games
      .filter((g) => !tracked.has(g.appId) && !unwanted.has(g.appId) && !isKnownHidden(link.steamId, g.appId))
      .sort((a, b) => b.minutes - a.minutes)
      .slice(0, MAX_LIBRARY),
  );

  for (const game of candidates.slice(0, Math.max(0, MAX_TRACKED - tracked.size))) {
    try {
      const progress = await getPlayerAchievements(link.steamId, game.appId);
      if (progress && (await isComplete(progress, game.appId))) {
        if (await saveGame(link, game, unlockedIds(progress), false)) {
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
      if (isHidden(err)) {
        markHidden(link.steamId, game.appId, "scan");
      } else {
        console.error(`[scan] ${link.steamId} app ${game.appId}: ${err instanceof Error ? err.message : err}`);
      }
    }
    await pace();
  }
  if (withBorrowed) {
    await pool.query("UPDATE steam_link SET borrowed_at = now() WHERE discord_user_id = $1 AND steam_id = $2", [
      link.discordUserId,
      link.steamId,
    ]);
  }
  return true;
}

// Records a 100% game, or one that's at 100% again. Selecting from steam_link
// drops the row if the user unlinked or switched accounts meanwhile. Nothing
// changes if the game is already tracked, so a game is never celebrated twice.
// Returns whether it was saved.
async function saveGame(
  link: SteamLink,
  game: { appId: number; name: string },
  achievements: string[],
  unverified: boolean,
): Promise<boolean> {
  const saved = await getPool().query(
    `INSERT INTO perfect_game (discord_user_id, app_id, name, achievements, unverified)
     SELECT discord_user_id, $3, $4, $5, $6 FROM steam_link WHERE discord_user_id = $1 AND steam_id = $2
     ON CONFLICT (discord_user_id, app_id)
     DO UPDATE SET name = excluded.name, achievements = excluded.achievements, unverified = excluded.unverified,
       lost_at = NULL
     WHERE perfect_game.lost_at IS NOT NULL`,
    [link.discordUserId, link.steamId, game.appId, game.name, achievements, unverified],
  );
  return (saved.rowCount ?? 0) > 0;
}

export type AddResult =
  | { kind: "added"; name: string; achievements: number; unverified: boolean }
  | { kind: "incomplete"; name: string; unlocked: number; total: number }
  | { kind: "not-played"; name: string }
  | { kind: "no-achievements"; name: string }
  | { kind: "already"; name: string }
  | { kind: "full" }
  | { kind: "unknown" };

// /add: a game the scans missed. Steam has to confirm the 100% when it can.
// When it can't (game details private, or just this game hidden), the player
// is taken at their word and alerted when the game adds achievements.
export async function addGame(link: SteamLink, appId: number, client: Client): Promise<AddResult> {
  const [storeName, current] = await Promise.all([getGameName(appId), getGameAchievements(appId)]);
  if (current.length === 0) {
    return storeName ? { kind: "no-achievements", name: storeName } : { kind: "unknown" };
  }
  // Delisted games have achievements but no store page.
  const name = storeName ?? `App ${appId}`;
  const { rows } = await getPool().query(
    "SELECT app_id, lost_at FROM perfect_game WHERE discord_user_id = $1",
    [link.discordUserId],
  );
  if (rows.some((r) => r.app_id === appId && !r.lost_at)) {
    return { kind: "already", name };
  }
  if (rows.filter((r) => !r.lost_at).length >= MAX_TRACKED) {
    return { kind: "full" };
  }
  const regained = rows.some((r) => r.app_id === appId);

  let progress;
  try {
    progress = await getPlayerAchievements(link.steamId, appId);
  } catch (err) {
    if (!isHidden(err)) {
      throw err;
    }
    // Steam gives the same refusal for some games the player doesn't have,
    // so it's only taken as hidden if the game is theirs to hide.
    if (!(await canHide(link.steamId, appId))) {
      return { kind: "not-played", name };
    }
    const saved = await saveGame(link, { appId, name }, current.map((a) => a.id), true);
    await forgetRemoval(link.discordUserId, appId);
    recordEvent("add", { user: link.discordUserId, detail: { appId, game: name, unverified: true } });
    return saved ? { kind: "added", name, achievements: current.length, unverified: true } : { kind: "already", name };
  }
  if (!progress) {
    return { kind: "not-played", name };
  }
  if (!(await isComplete(progress, appId))) {
    return { kind: "incomplete", name, unlocked: current.length - getLocked(progress, current).length, total: current.length };
  }
  const unlocked = unlockedIds(progress);
  if (!(await saveGame(link, { appId, name }, unlocked, false))) {
    return { kind: "already", name };
  }
  recordEvent("add", { user: link.discordUserId, detail: { appId, game: name, unverified: false } });
  // Putting back a removed game isn't news: it may have been posted already.
  if (!(await forgetRemoval(link.discordUserId, appId))) {
    await celebrate(client, link, [
      {
        appId,
        name,
        minutes: 0,
        achievements: unlocked.length,
        finishedAt: new Date(Math.max(...progress.values()) * 1000),
        regained,
      },
    ]);
  }
  return { kind: "added", name, achievements: unlocked.length, unverified: false };
}

// /remove: stops watching one game, lost or not, until it's added again.
// Returns its name, or undefined if it wasn't on their list.
export async function removeGame(discordUserId: string, appId: number): Promise<string | undefined> {
  const { rows } = await getPool().query(
    `WITH gone AS (
       DELETE FROM perfect_game WHERE discord_user_id = $1 AND app_id = $2 RETURNING discord_user_id, app_id, name
     ), remembered AS (
       INSERT INTO removed_game (discord_user_id, app_id) SELECT discord_user_id, app_id FROM gone ON CONFLICT DO NOTHING
     )
     SELECT name FROM gone`,
    [discordUserId, appId],
  );
  if (rows[0]) {
    recordEvent("remove", { user: discordUserId, detail: { appId, game: rows[0].name } });
  }
  return rows[0]?.name;
}

// Returns whether the game had been removed.
async function forgetRemoval(discordUserId: string, appId: number): Promise<boolean> {
  const result = await getPool().query("DELETE FROM removed_game WHERE discord_user_id = $1 AND app_id = $2", [
    discordUserId,
    appId,
  ]);
  return (result.rowCount ?? 0) > 0;
}

// Whether Steam hiding this game's achievements is the player's doing: all
// their game details are private, or the game is in their library or was
// played lately (borrowed games only show there) but marked private.
async function canHide(steamId: string, appId: number): Promise<boolean> {
  const owned = await getOwnedGames(steamId);
  if (!owned || owned.some((g) => g.appId === appId)) {
    return true;
  }
  return ((await getRecentGames(steamId)) ?? []).some((g) => g.appId === appId);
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
      const message = withNews(await buildCelebration(link.discordUserId, link.steamId, game, count));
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

// Alerts that go by DM are collected during a check and sent at the end, one
// message per person however many of their games changed, and spaced out so
// the bot never sends a burst of DMs.
interface DmAlert {
  appId: number;
  game: string;
  added: number;
  unlocked: number;
  message: Awaited<ReturnType<typeof buildAlert>>;
}
type DmQueue = Map<string, DmAlert[]>;
const DM_GAP_MS = 2_000;
const MAX_EMBEDS = 10;

interface PerfectRow {
  discord_user_id: string;
  steam_id: string;
  name: string;
  achievements: string[];
  unverified: boolean;
}

// One request per distinct game, however many users have it. Only when a game
// lists something a player's record lacks do we look at that player.
export async function checkGames(client: Client): Promise<void> {
  const { rows } = await getPool().query("SELECT DISTINCT app_id FROM perfect_game WHERE lost_at IS NULL");
  const dms: DmQueue = new Map();
  try {
    for (const { app_id: appId } of rows as { app_id: number }[]) {
      try {
        await checkGameInto(client, appId, dms);
      } catch (err) {
        console.error(`[check] app ${appId}: ${err instanceof Error ? err.message : err}`);
        if (isRateLimit(err)) {
          return;
        }
      }
      await pace();
    }
  } finally {
    await sendDmAlerts(client, dms);
  }
}

export async function checkGame(client: Client, appId: number): Promise<void> {
  const dms: DmQueue = new Map();
  try {
    await checkGameInto(client, appId, dms);
  } finally {
    await sendDmAlerts(client, dms);
  }
}

async function checkGameInto(client: Client, appId: number, dms: DmQueue): Promise<void> {
  const current = await getGameAchievements(appId);
  if (current.length === 0) {
    // Every watched game has achievements, so this is Steam misbehaving.
    console.warn(`[check] app ${appId}: Steam returned no achievements`);
    return;
  }
  const { rows } = await getPool().query(
    `SELECT g.discord_user_id, l.steam_id, g.name, g.achievements, g.unverified
     FROM perfect_game g JOIN steam_link l USING (discord_user_id)
     WHERE g.app_id = $1 AND g.lost_at IS NULL`,
    [appId],
  );
  for (const row of rows as PerfectRow[]) {
    const known = new Set(row.achievements);
    if (current.every((a) => known.has(a.id)) || isKnownHidden(row.steam_id, appId)) {
      continue;
    }
    try {
      if (row.unverified) {
        // Steam won't show this player's achievements, so everything new
        // counts as locked. No request to Steam, so no pause either.
        const added = current.filter((a) => !known.has(a.id)).length;
        await sendAlert(client, appId, row, current.length - added, added, dms);
        continue;
      }
      await checkPlayer(client, appId, row, current, dms);
    } catch (err) {
      if (isRateLimit(err)) {
        throw err;
      }
      // Private profile, Steam or Discord trouble: the record is unchanged,
      // so the next check tries again.
      if (isHidden(err)) {
        markHidden(row.steam_id, appId, "check");
      } else {
        console.error(`[check] ${row.steam_id} app ${appId}: ${err instanceof Error ? err.message : err}`);
      }
    }
    await pace();
  }
}

async function checkPlayer(
  client: Client,
  appId: number,
  row: PerfectRow,
  current: GameAchievement[],
  dms: DmQueue,
): Promise<void> {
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

  await sendAlert(client, appId, row, unlocked.length, locked.length, dms);
}

// Posts the alert in the player's servers, or queues it for their DMs.
async function sendAlert(
  client: Client,
  appId: number,
  row: PerfectRow,
  unlocked: number,
  added: number,
  dms: DmQueue,
): Promise<void> {
  const alert = await buildAlert(appId, row.name, row.steam_id, unlocked, added, row.unverified);
  let posted = false;
  for (const target of await lostTargets(row.discord_user_id)) {
    const ping = {
      ...withNews(alert),
      content: `<@${row.discord_user_id}>`,
      allowedMentions: { users: [row.discord_user_id] },
    };
    posted = (await postInServer(client, target, row.discord_user_id, ping)) || posted;
  }
  if (posted) {
    await markLost(row.discord_user_id, appId, "channel", row.name, added, unlocked);
    return;
  }
  // Also when every channel failed: an alert should never just disappear.
  const queued = dms.get(row.discord_user_id) ?? [];
  queued.push({ appId, game: row.name, added, unlocked, message: alert });
  dms.set(row.discord_user_id, queued);
}

async function markLost(discordUserId: string, appId: number, delivered: string, game: string, added: number, unlocked: number) {
  recordEvent("alert", { user: discordUserId, detail: { appId, game, added, unlocked, delivered } });
  await getPool().query("UPDATE perfect_game SET lost_at = now() WHERE discord_user_id = $1 AND app_id = $2", [
    discordUserId,
    appId,
  ]);
}

export const STOP_DM_BUTTON = "dm-alerts:off";

async function sendDmAlerts(client: Client, dms: DmQueue): Promise<void> {
  let first = true;
  for (const [discordUserId, alerts] of dms) {
    try {
      const allowed = await getDmAlerts(discordUserId);
      if (allowed === undefined) {
        continue; // unlinked meanwhile
      }
      if (!allowed) {
        // They chose no DMs: the game shows as lost in /perfect instead.
        for (const a of alerts) await markLost(discordUserId, a.appId, "perfect", a.game, a.added, a.unlocked);
        continue;
      }
      if (!first) {
        await new Promise((resolve) => setTimeout(resolve, DM_GAP_MS));
      }
      first = false;
      const shown = alerts.slice(0, MAX_EMBEDS);
      const more = alerts.length - shown.length;
      const stop = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(STOP_DM_BUTTON).setLabel("Stop DM alerts").setStyle(ButtonStyle.Secondary),
      );
      const message =
        alerts.length === 1
          ? { ...alerts[0].message, components: [...alerts[0].message.components, stop] }
          : {
              content: `${alerts.length} of your 100% games just added achievements.${more > 0 ? ` The other ${more} are in \`/perfect\`.` : ""}`,
              embeds: shown.flatMap((a) => a.message.embeds),
              components: [stop],
            };
      let delivered = "dm";
      try {
        const user = await client.users.fetch(discordUserId);
        await user.send(withNews(message));
      } catch (err) {
        if (!(err instanceof DiscordAPIError) || !UNDELIVERABLE.includes(Number(err.code))) {
          // Discord trouble: nothing is marked, so the next check tries again.
          console.error(`[check] DM to ${discordUserId}: ${err instanceof Error ? err.message : err}`);
          continue;
        }
        delivered = "undeliverable";
        console.error(`[check] can't DM ${discordUserId}: ${err.message}`);
      }
      for (const a of alerts) await markLost(discordUserId, a.appId, delivered, a.game, a.added, a.unlocked);
    } catch (err) {
      console.error(`[check] alerts for ${discordUserId}: ${err instanceof Error ? err.message : err}`);
    }
  }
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
