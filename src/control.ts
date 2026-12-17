import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { ActivityType, type Client, type PresenceStatusData, Routes, type TextChannel, type User } from "discord.js";
import { getPool } from "./db.js";
import { scanQueue } from "./limits.js";
import { buildChannelIntro, missingPermissions, removeServer } from "./servers.js";
import { findCompleteCandidates, getArtwork, getGameAchievements, getOwnedGames, getProfile, resolveSteamId } from "./steam.js";
import {
  type LogLevel,
  lastSteamRateLimit,
  logCount,
  logLines,
  logTotals,
  loops,
  startedAt,
  steamSinceStart,
} from "./telemetry.js";
import { checkGame, getLink, rememberDiscordUser, removeLink, runLoop, scanLibrary } from "./tracker.js";

// A small JSON API for an admin panel that runs as its own service. It only
// starts when CONTROL_TOKEN is set, and should only be reachable on a private
// network: every request needs that token.

const MAX_BODY_BYTES = 64 * 1024;
const BROADCAST_GAP_MS = 1100;

type Json = Record<string, unknown>;
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest();

function authorized(req: IncomingMessage, token: string): boolean {
  const given = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
  return timingSafeEqual(digest(given), digest(token));
}

function readJson(req: IncomingMessage): Promise<Json> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "too large"));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json);
      } catch {
        reject(new HttpError(400, "bad json"));
      }
    });
    req.on("error", reject);
  });
}

const text = (v: unknown, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const snowflake = (v: unknown) => {
  if (typeof v !== "string" || !/^\d{15,21}$/.test(v)) {
    throw new HttpError(400, "bad id");
  }
  return v;
};
const appIdOf = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new HttpError(400, "bad app id");
  }
  return n;
};

// ---- Discord lookups, cached ------------------------------------------------

const people = new Map<string, { user?: User; at: number }>();
const PEOPLE_TTL_MS = 30 * 60_000;
// A failed lookup (Discord hiccup, bot still connecting) is tried again soon.
const MISSING_TTL_MS = 60_000;
const LOOKUPS_AT_ONCE = 5;

async function lookupUsers(client: Client, ids: string[]): Promise<Json> {
  const out: Json = {};
  const queue = [...new Set(ids)].slice(0, 200);
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      let entry = people.get(id);
      if (!entry || Date.now() - entry.at > (entry.user ? PEOPLE_TTL_MS : MISSING_TTL_MS)) {
        const user = client.users.cache.get(id) ?? (await client.users.fetch(id).catch(() => undefined));
        entry = { user, at: Date.now() };
        people.set(id, entry);
        if (user) await rememberDiscordUser(user);
      }
      if (entry.user) {
        out[id] = { username: entry.user.username, globalName: entry.user.globalName, avatar: entry.user.displayAvatarURL({ size: 64 }) };
      }
    }
  };
  await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, worker));
  return out;
}

let appInfo: { at: number; data: Json } | undefined;
async function getAppInfo(client: Client): Promise<Json> {
  if (!appInfo || Date.now() - appInfo.at > 10 * 60_000) {
    const app = (await client.rest.get(Routes.currentApplication()).catch(() => ({}))) as Json;
    appInfo = {
      at: Date.now(),
      data: { name: app.name, guilds: app.approximate_guild_count, userInstalls: app.approximate_user_install_count },
    };
  }
  return appInfo.data;
}

const guildSummary = (client: Client) =>
  [...client.guilds.cache.values()].map((g) => ({
    id: g.id,
    name: g.name,
    memberCount: g.memberCount,
    joinedAt: g.joinedAt?.toISOString(),
    createdAt: g.createdAt.toISOString(),
    ownerId: g.ownerId,
    icon: g.iconURL({ size: 64 }),
  }));

// ---- Broadcast --------------------------------------------------------------

interface Broadcast {
  running: boolean;
  total: number;
  sent: number;
  failed: number;
  startedAt: number;
}
let broadcast: Broadcast | undefined;

function background(what: string, task: () => Promise<unknown>): void {
  task().catch((err) => console.error(`[control] ${what} failed: ${err instanceof Error ? err.message : err}`));
}

// ---- Routes -----------------------------------------------------------------

async function status(client: Client): Promise<Json> {
  const mem = process.memoryUsage();
  const pool = getPool();
  const presence = client.user?.presence;
  return {
    now: Date.now(),
    startedAt,
    gitSha: process.env.GIT_SHA ?? "unknown",
    process: {
      node: process.version,
      pid: process.pid,
      platform: `${process.platform} ${process.arch}`,
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      load: loadavg(),
      cpus: cpus().length,
      memTotal: totalmem(),
      memFree: freemem(),
    },
    discord: {
      ready: client.isReady(),
      ping: client.ws.ping,
      status: client.ws.status,
      tag: client.user?.tag,
      guilds: client.guilds.cache.size,
      usersCached: client.users.cache.size,
    },
    presence: { status: presence?.status, text: presence?.activities[0]?.state ?? presence?.activities[0]?.name ?? "" },
    loops: [...loops].map(([name, l]) => ({ name, ...l })),
    scanQueue: scanQueue(),
    steam: {
      sinceStart: [...steamSinceStart].map(([method, c]) => ({ method, ...c })),
      lastRateLimit: lastSteamRateLimit(),
    },
    logs: { ...logTotals, kept: logLines.length, total: logCount() },
    pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    broadcast,
    env: Object.fromEntries(
      ["DISCORD_BOT_TOKEN", "STEAM_API_KEY", "DATABASE_URL", "PORT", "CONTROL_TOKEN"].map((k) => [k, Boolean(process.env[k])]),
    ),
  };
}

async function guildDetail(client: Client, id: string): Promise<Json> {
  const guild = client.guilds.cache.get(id);
  if (!guild) {
    return { inGuild: false };
  }
  const row = (await getPool().query("SELECT channel_id FROM server_channel WHERE guild_id = $1", [id])).rows[0];
  let channel: Json | null = null;
  if (row) {
    const found = (await guild.channels.fetch(row.channel_id).catch(() => null)) as TextChannel | null;
    channel = { id: row.channel_id, name: found?.name ?? null, missing: found ? missingPermissions(found) : ["channel is gone"] };
  }
  const owner = await lookupUsers(client, [guild.ownerId]);
  return {
    inGuild: true,
    guild: guildSummary(client).find((g) => g.id === id),
    owner: owner[guild.ownerId] ?? null,
    channel,
  };
}

async function lookup(q: string): Promise<Json> {
  const steamId = await resolveSteamId(q).catch(() => undefined);
  const profile = steamId ? await getProfile(steamId).catch(() => undefined) : undefined;
  if (!profile) {
    return { found: false };
  }
  const owned = await getOwnedGames(profile.steamId).catch(() => undefined);
  const candidates = owned ? await findCompleteCandidates(profile.steamId, owned).catch(() => []) : [];
  return {
    found: true,
    steamId: profile.steamId,
    name: profile.name,
    public: Boolean(owned),
    owned: owned?.length ?? null,
    played: owned?.filter((g) => g.minutes > 0).length ?? null,
    candidates: candidates.map((c) => ({ appId: c.appId, name: c.name })),
  };
}

async function act(client: Client, name: string, body: Json): Promise<Json> {
  switch (name) {
    case "scan":
    case "recent": {
      const link = await getLink(snowflake(body.user));
      if (!link) throw new HttpError(404, "That user isn't linked.");
      background(name, () => scanLibrary(link, client, name === "recent"));
      return { message: name === "scan" ? "Library scan started. Refresh in a minute to see what it found." : "Checking their recently played games." };
    }
    case "dm": {
      const content = text(body.text);
      if (!content) throw new HttpError(400, "Write something first.");
      const user = await client.users.fetch(snowflake(body.user));
      await user.send({ content });
      return { message: "DM sent." };
    }
    case "forget": {
      await getPool().query("DELETE FROM perfect_game WHERE discord_user_id = $1 AND app_id = $2", [snowflake(body.user), appIdOf(body.appId)]);
      return { message: "Game forgotten. The next scan adds it back if it's at 100%." };
    }
    case "unlink": {
      const removed = await removeLink(snowflake(body.user));
      return { message: removed ? "Unlinked. Their data is deleted." : "They weren't linked.", removed };
    }
    case "check-game": {
      const appId = appIdOf(body.appId);
      background(name, () => checkGame(client, appId));
      return { message: "Checking. Anyone missing new achievements gets their alert." };
    }
    case "intro": {
      const id = snowflake(body.guild);
      const row = (await getPool().query("SELECT channel_id FROM server_channel WHERE guild_id = $1", [id])).rows[0];
      const guild = client.guilds.cache.get(id);
      const channel = row && guild ? await guild.channels.fetch(row.channel_id).catch(() => null) : null;
      if (!channel?.isTextBased()) throw new HttpError(404, "No channel to post in.");
      await channel.send(buildChannelIntro());
      return { message: "Intro posted." };
    }
    case "channel-off": {
      const removed = await removeServer(snowflake(body.guild));
      return { message: removed ? "Channel turned off." : "No channel was set." };
    }
    case "leave": {
      const guild = client.guilds.cache.get(snowflake(body.guild));
      if (!guild) throw new HttpError(404, "The bot isn't in that server.");
      await guild.leave();
      return { message: `Left ${guild.name}.` };
    }
    case "loop": {
      const loop = text(body.name, 20);
      if (!["check", "scan", "recent"].includes(loop) || !runLoop(loop)) throw new HttpError(404, "That loop isn't running.");
      return { message: `Started the ${loop} loop.` };
    }
    case "rescan-all": {
      const result = await getPool().query("UPDATE steam_link SET scanned_at = NULL");
      runLoop("scan");
      return { message: `Rescanning ${result.rowCount ?? 0} libraries, two at a time.` };
    }
    case "presence": {
      const status = text(body.status, 20) as PresenceStatusData;
      if (!["online", "idle", "dnd", "invisible"].includes(status)) throw new HttpError(400, "Unknown status.");
      const state = text(body.text, 128);
      client.user?.setPresence({ status, activities: state ? [{ name: "Custom Status", state, type: ActivityType.Custom }] : [] });
      return { message: "Status updated." };
    }
    case "broadcast": {
      const content = text(body.text);
      if (!content) throw new HttpError(400, "Write something first.");
      if (broadcast?.running) throw new HttpError(409, "One is already being sent.");
      const ids = (await getPool().query("SELECT discord_user_id FROM steam_link")).rows.map((r) => r.discord_user_id as string);
      const job: Broadcast = { running: true, total: ids.length, sent: 0, failed: 0, startedAt: Date.now() };
      broadcast = job;
      background("broadcast", async () => {
        for (const id of ids) {
          try {
            await (await client.users.fetch(id)).send({ content });
            job.sent++;
          } catch {
            job.failed++;
          }
          await new Promise((r) => setTimeout(r, BROADCAST_GAP_MS));
        }
        job.running = false;
        console.log(`[control] broadcast done: ${job.sent} sent, ${job.failed} failed`);
      });
      return { message: `Sending to ${ids.length} people, about one a second.` };
    }
    default:
      throw new HttpError(404, "Unknown action.");
  }
}

async function handle(client: Client, req: IncomingMessage, url: URL): Promise<Json | Json[]> {
  const path = url.pathname;
  if (req.method === "GET") {
    if (path === "/status") return status(client);
    if (path === "/app") return getAppInfo(client);
    if (path === "/guilds") return guildSummary(client);
    let m = /^\/guilds\/(\d+)$/.exec(path);
    if (m) return guildDetail(client, m[1]);
    if (path === "/logs") {
      const level = url.searchParams.get("level") as LogLevel | "warn+" | null;
      const search = (url.searchParams.get("q") ?? "").toLowerCase();
      const n = Math.min(3000, Number(url.searchParams.get("n")) || 500);
      return {
        lines: logLines
          .filter((l) => (!level || (level === "warn+" ? l.level !== "info" : l.level === level)) && (!search || l.text.toLowerCase().includes(search)))
          .slice(-n),
      };
    }
    if (path === "/lookup") return lookup(text(url.searchParams.get("q"), 200));
    m = /^\/games\/(\d+)$/.exec(path);
    if (m) {
      const appId = appIdOf(m[1]);
      const [current, art] = await Promise.all([getGameAchievements(appId).catch(() => []), getArtwork([appId])]);
      return { achievements: current.length, ...art.get(appId) };
    }
  }
  if (req.method === "POST") {
    const body = await readJson(req);
    if (path === "/users") return lookupUsers(client, Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : []);
    if (path === "/artwork") {
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100) : [];
      return Object.fromEntries(await getArtwork(ids));
    }
    const m = /^\/actions\/([a-z-]+)$/.exec(path);
    if (m) {
      const result = await act(client, m[1], body);
      console.log(`[control] ${m[1]} ${JSON.stringify({ ...body, text: body.text ? `(${String(body.text).length} chars)` : undefined })}`);
      return result;
    }
  }
  throw new HttpError(404, "not found");
}

// Fills in names for people who linked before names were kept, slowly, so
// Discord's rate limits are never close.
async function backfillNames(client: Client): Promise<void> {
  const { rows } = await getPool().query<{ discord_user_id: string }>(
    "SELECT discord_user_id FROM steam_link WHERE discord_name IS NULL",
  );
  let saved = 0;
  for (const { discord_user_id: id } of rows) {
    const user = await client.users.fetch(id).catch(() => undefined);
    if (user) {
      await rememberDiscordUser(user);
      saved++;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (rows.length) console.log(`[control] saved Discord names for ${saved} of ${rows.length} users`);
}

export function startControlServer(client: Client): void {
  const token = process.env.CONTROL_TOKEN;
  if (!token || token.length < 32) {
    if (token) console.error("[control] CONTROL_TOKEN must be at least 32 characters; control API off");
    return;
  }
  setTimeout(() => {
    backfillNames(client).catch((err) => console.error(`[control] name backfill: ${err instanceof Error ? err.message : err}`));
  }, 30_000);
  const port = Number(process.env.CONTROL_PORT) || 4300;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reply = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (!authorized(req, token)) {
      reply(401, { error: "unauthorized" });
      return;
    }
    try {
      reply(200, await handle(client, req, new URL(req.url ?? "/", "http://control.local")));
    } catch (err) {
      if (err instanceof HttpError) {
        reply(err.status, { error: err.message });
      } else {
        console.error(`[control] ${req.method} ${req.url}: ${err instanceof Error ? err.message : err}`);
        reply(500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });
  server.on("error", (err) => console.error(`[control] ${err.message}`));
  server.listen(port, () => console.log(`[control] listening on ${port}`));
}
