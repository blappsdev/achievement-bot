import { format } from "node:util";
import { getPool } from "./db.js";

// What the admin panel shows about the running bot: recent log lines, how the
// background loops are doing, Steam API use, and a history of what happened.
// Everything here is best effort: a failure never breaks the bot itself.

export const startedAt = Date.now();

// ---- Log lines --------------------------------------------------------------

export type LogLevel = "info" | "warn" | "error";
export interface LogLine {
  at: number;
  level: LogLevel;
  text: string;
}

const MAX_LOG_LINES = 3_000;
export const logLines: LogLine[] = [];
let logCounter = 0;
export const logTotals: Record<LogLevel, number> = { info: 0, warn: 0, error: 0 };

// Keeps a copy of everything written to the console. Docker still gets it all.
export function captureConsole(): void {
  const levels: [keyof Console & ("log" | "info" | "warn" | "error"), LogLevel][] = [
    ["log", "info"],
    ["info", "info"],
    ["warn", "warn"],
    ["error", "error"],
  ];
  for (const [method, level] of levels) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      logLines.push({ at: Date.now(), level, text: format(...args) });
      logCounter++;
      logTotals[level]++;
      if (logLines.length > MAX_LOG_LINES) {
        logLines.splice(0, logLines.length - MAX_LOG_LINES);
      }
      original(...args);
    };
  }
}

export const logCount = () => logCounter;

// ---- Background loops -------------------------------------------------------

export interface LoopState {
  runs: number;
  failures: number;
  running: boolean;
  lastStart?: number;
  lastEnd?: number;
  lastMs?: number;
  lastError?: string;
  everyMs: number;
}

export const loops = new Map<string, LoopState>();

export function loopRegistered(name: string, everyMs: number): void {
  loops.set(name, { runs: 0, failures: 0, running: false, everyMs });
}

export function loopStarted(name: string): void {
  const loop = loops.get(name);
  if (loop) {
    loop.running = true;
    loop.lastStart = Date.now();
  }
}

export function loopFinished(name: string, error?: unknown): void {
  const loop = loops.get(name);
  if (!loop) {
    return;
  }
  loop.running = false;
  loop.runs++;
  loop.lastEnd = Date.now();
  loop.lastMs = loop.lastEnd - (loop.lastStart ?? loop.lastEnd);
  if (error) {
    loop.failures++;
    loop.lastError = error instanceof Error ? error.message : String(error);
  }
}

// ---- Steam API use ----------------------------------------------------------

export interface SteamCount {
  calls: number;
  errors: number;
  rateLimited: number;
  totalMs: number;
}

const blank = (): SteamCount => ({ calls: 0, errors: 0, rateLimited: 0, totalMs: 0 });
// Since the bot started, per method.
export const steamSinceStart = new Map<string, SteamCount>();
// Not yet written to the database, per method.
const steamUnsaved = new Map<string, SteamCount>();
let lastRateLimit: number | undefined;

export const lastSteamRateLimit = () => lastRateLimit;

// status 0 means the request never got an answer.
export function recordSteamCall(method: string, status: number, ms: number): void {
  for (const map of [steamSinceStart, steamUnsaved]) {
    const count = map.get(method) ?? blank();
    count.calls++;
    count.totalMs += ms;
    if (status === 429) {
      count.rateLimited++;
    }
    if (status === 0 || status >= 400) {
      count.errors++;
    }
    map.set(method, count);
  }
  if (status === 429) {
    lastRateLimit = Date.now();
  }
}

async function saveSteamUse(): Promise<void> {
  if (!tablesReady || steamUnsaved.size === 0) {
    return;
  }
  const rows = [...steamUnsaved];
  steamUnsaved.clear();
  for (const [method, c] of rows) {
    await getPool().query(
      `INSERT INTO steam_usage (day, method, calls, errors, rate_limited) VALUES (current_date, $1, $2, $3, $4)
       ON CONFLICT (day, method) DO UPDATE SET calls = steam_usage.calls + excluded.calls,
         errors = steam_usage.errors + excluded.errors, rate_limited = steam_usage.rate_limited + excluded.rate_limited`,
      [method, c.calls, c.errors, c.rateLimited],
    );
  }
}

// ---- Event history ----------------------------------------------------------

export type EventKind =
  | "command"
  | "link"
  | "add"
  | "remove"
  | "unlink"
  | "scan"
  | "alert"
  | "celebrate"
  | "welcome"
  | "admin"
  | "login";

export const EVENT_KINDS: EventKind[] = [
  "command",
  "link",
  "add",
  "remove",
  "unlink",
  "scan",
  "alert",
  "celebrate",
  "welcome",
  "admin",
  "login",
];

// Kept this long, and deleted with the rest of someone's data when they unlink.
const EVENT_DAYS = 30;
let tablesReady = false;

export async function ensureTelemetryTables(): Promise<void> {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS bot_event (
      id bigserial PRIMARY KEY,
      at timestamptz NOT NULL DEFAULT now(),
      kind text NOT NULL,
      discord_user_id text,
      guild_id text,
      detail jsonb NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS bot_event_at ON bot_event (at);
    CREATE INDEX IF NOT EXISTS bot_event_user ON bot_event (discord_user_id);
    CREATE TABLE IF NOT EXISTS steam_usage (
      day date NOT NULL,
      method text NOT NULL,
      calls integer NOT NULL DEFAULT 0,
      errors integer NOT NULL DEFAULT 0,
      rate_limited integer NOT NULL DEFAULT 0,
      PRIMARY KEY (day, method)
    );
  `);
  // Usage counts aren't tied to anyone (Developer Policy: only aggregated or
  // de-identified data for improving the app), including older rows.
  await getPool().query(
    "UPDATE bot_event SET discord_user_id = NULL WHERE kind IN ('command', 'welcome') AND discord_user_id IS NOT NULL",
  );
  tablesReady = true;
}

export function recordEvent(
  kind: EventKind,
  fields: { user?: string; guild?: string | null; detail?: Record<string, unknown> } = {},
): void {
  if (!tablesReady) {
    return;
  }
  getPool()
    .query("INSERT INTO bot_event (kind, discord_user_id, guild_id, detail) VALUES ($1, $2, $3, $4)", [
      kind,
      fields.user ?? null,
      fields.guild ?? null,
      JSON.stringify(fields.detail ?? {}),
    ])
    .catch((err) => console.error(`[telemetry] event not saved: ${err instanceof Error ? err.message : err}`));
}

export async function forgetUser(discordUserId: string): Promise<void> {
  if (tablesReady) {
    await getPool().query("DELETE FROM bot_event WHERE discord_user_id = $1", [discordUserId]);
  }
}

export function startTelemetry(): void {
  const save = () =>
    saveSteamUse().catch((err) =>
      console.error(`[telemetry] steam use not saved: ${err instanceof Error ? err.message : err}`),
    );
  setInterval(save, 60_000).unref();
  const prune = () =>
    getPool()
      .query("DELETE FROM bot_event WHERE at < now() - make_interval(days => $1)", [EVENT_DAYS])
      .catch(() => {});
  void prune();
  setInterval(prune, 6 * 60 * 60_000).unref();
  process.once("SIGTERM", () => {
    void save().finally(() => process.exit(0));
  });
}
