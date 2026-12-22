import { recordSteamCall } from "./telemetry.js";

// Steam Web API calls. Everything here reads public profile data with the
// bot's own key, so users never log in or hand over credentials.

const API = "https://api.steampowered.com";
const REQUEST_TIMEOUT_MS = 20_000;
const PROGRESS_BATCH = 100;
// Between consecutive requests in a long loop, to stay clear of rate limits.
const PACE_MS = 200;

export class SteamError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SteamProfile {
  steamId: string;
  name: string;
}

export interface OwnedGame {
  appId: number;
  name: string;
  minutes: number;
}

export interface GameAchievement {
  // Lowercased, so ids from different endpoints always match.
  id: string;
}

export const pace = () => new Promise<void>((resolve) => setTimeout(resolve, PACE_MS));

export function isRateLimit(err: unknown): boolean {
  return err instanceof SteamError && err.status === 429;
}

// Steam won't show this player's achievements for this game: their game
// details are private, or just this game is marked private in their library.
export function isHidden(err: unknown): boolean {
  return err instanceof SteamError && err.status === 403;
}

function apiKey(): string {
  const key = process.env.STEAM_API_KEY;
  if (!key) {
    throw new Error("STEAM_API_KEY environment variable is not set");
  }
  return key;
}

async function request<T>(
  method: string,
  params: Record<string, string>,
  options: { keyless?: boolean } = {},
): Promise<T> {
  const query = new URLSearchParams(options.keyless ? params : { key: apiKey(), ...params });
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${API}/${method}/?${query}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    recordSteamCall(method, 0, Date.now() - started);
    throw err;
  }
  recordSteamCall(method, res.status, Date.now() - started);
  if (!res.ok) {
    // Never include the URL: it carries the API key. Steam's own reason, when
    // it gives one, says more than the status.
    const reason = await errorReason(res);
    throw new SteamError(res.status, `${method} returned HTTP ${res.status}${reason ? ` (${reason})` : ""}`);
  }
  return (await res.json()) as T;
}

async function errorReason(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { playerstats?: { error?: unknown }; error?: unknown };
    const reason = body.playerstats?.error ?? body.error;
    return typeof reason === "string" ? reason.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

// Accepts a profile URL, a custom URL name or a SteamID64.
export async function resolveSteamId(input: string): Promise<string | undefined> {
  const text = input.trim();
  const url = /steamcommunity\.com\/(?:id|profiles)\/([^/?#\s]+)/i.exec(text);
  const value = url ? url[1] : text;
  if (/^7656\d{13}$/.test(value)) {
    return value;
  }
  if (!/^[\w-]{2,64}$/.test(value)) {
    return undefined;
  }
  const { response } = await request<{ response: { success: number; steamid?: string } }>(
    "ISteamUser/ResolveVanityURL/v1",
    { vanityurl: value },
  );
  return response.success === 1 ? response.steamid : undefined;
}

export async function getProfile(steamId: string): Promise<SteamProfile | undefined> {
  const { response } = await request<{ response: { players: { steamid: string; personaname: string }[] } }>(
    "ISteamUser/GetPlayerSummaries/v2",
    { steamids: steamId },
  );
  const player = response.players[0];
  return player && { steamId: player.steamid, name: player.personaname };
}

interface RawGame {
  appid: number;
  name?: string;
  playtime_forever?: number;
}

const toOwnedGame = (g: RawGame): OwnedGame => ({
  appId: g.appid,
  name: g.name ?? `App ${g.appid}`,
  minutes: g.playtime_forever ?? 0,
});

// Undefined when the profile's game details aren't public: Steam answers with
// an empty object then, not an error.
export async function getOwnedGames(steamId: string): Promise<OwnedGame[] | undefined> {
  const { response } = await request<{
    response: { game_count?: number; games?: RawGame[] };
  }>("IPlayerService/GetOwnedGames/v1", {
    steamid: steamId,
    include_appinfo: "true",
    include_played_free_games: "true",
    skip_unvetted_apps: "false",
  });
  if (response.game_count === undefined) {
    return undefined;
  }
  return (response.games ?? []).map(toOwnedGame);
}

// SteamID64s of the player's friends. Empty when the friend list is private:
// Steam answers 401 then.
export async function getFriends(steamId: string): Promise<string[]> {
  try {
    const { friendslist } = await request<{ friendslist?: { friends?: { steamid: string }[] } }>(
      "ISteamUser/GetFriendList/v1",
      { steamid: steamId, relationship: "friend" },
    );
    return (friendslist?.friends ?? []).map((f) => f.steamid);
  } catch (err) {
    if (err instanceof SteamError && (err.status === 401 || err.status === 403)) {
      return [];
    }
    throw err;
  }
}

// Games played in the last two weeks. Much cheaper than the whole library, and
// a game has to be played to be finished. Undefined when the profile is private.
export async function getRecentGames(steamId: string): Promise<OwnedGame[] | undefined> {
  const { response } = await request<{ response: { total_count?: number; games?: RawGame[] } }>(
    "IPlayerService/GetRecentlyPlayedGames/v1",
    { steamid: steamId },
  );
  return response.total_count === undefined ? undefined : (response.games ?? []).map(toOwnedGame);
}

// Games that look 100% complete, checked in bulk. Each one still has to be
// confirmed with getPlayerAchievements, which also gives the achievement ids.
export async function findCompleteCandidates(steamId: string, games: OwnedGame[]): Promise<OwnedGame[]> {
  const complete = new Set<number>();
  for (let i = 0; i < games.length; i += PROGRESS_BATCH) {
    const params: Record<string, string> = { steamid: steamId, max_achievements: "10000" };
    games.slice(i, i + PROGRESS_BATCH).forEach((g, n) => {
      params[`appids[${n}]`] = String(g.appId);
    });
    try {
      const { response } = await request<{
        response: { games?: { appid: number; total_achievements?: number; achievements?: unknown[] }[] };
      }>("IPlayerService/GetTopAchievementsForGames/v1", params);
      // Despite the name, it lists every achievement the player has unlocked.
      for (const g of response.games ?? []) {
        const total = g.total_achievements ?? 0;
        if (total > 0 && (g.achievements?.length ?? 0) >= total) {
          complete.add(g.appid);
        }
      }
    } catch (err) {
      // This endpoint is undocumented. If Steam closes it, fall back to
      // checking every played game one by one, which is slower but documented.
      if (err instanceof SteamError && [400, 401, 403, 404, 405].includes(err.status)) {
        console.warn(`[steam] ${err.message}; checking played games one by one`);
        return games.filter((g) => g.minutes > 0);
      }
      throw err;
    }
    await pace();
  }
  return games.filter((g) => complete.has(g.appId));
}

// The player's live state, achievement id -> when it was unlocked (unix
// seconds), or 0 while it's locked. Undefined when the game has no achievements. Throws a 403 SteamError when game details are private.
export async function getPlayerAchievements(steamId: string, appId: number): Promise<Map<string, number> | undefined> {
  let body;
  try {
    body = await request<{
      playerstats: { success: boolean; achievements?: { apiname: string; achieved: number; unlocktime?: number }[] };
    }>("ISteamUserStats/GetPlayerAchievements/v1", { steamid: steamId, appid: String(appId) });
  } catch (err) {
    if (err instanceof SteamError && err.status === 400) {
      return undefined; // "Requested app has no stats"
    }
    throw err;
  }
  const achievements = body.playerstats.achievements;
  if (!body.playerstats.success || !achievements?.length) {
    return undefined;
  }
  return new Map(achievements.map((a) => [a.apiname.toLowerCase(), a.achieved === 1 ? a.unlocktime || 1 : 0]));
}

// The game's current achievement list, without retired ("archived") ones.
// Public, no key needed. Empty when the game has none, and also when
// `language` is left out, so it has to stay.
export async function getGameAchievements(appId: number): Promise<GameAchievement[]> {
  const { response } = await request<{
    response: {
      achievements?: {
        internal_name: string;
        archived?: boolean;
      }[];
    };
  }>("IPlayerService/GetGameAchievements/v1", { appid: String(appId), language: "english" }, { keyless: true });
  return (response.achievements ?? [])
    .filter((a) => !a.archived)
    .map((a) => ({
      id: a.internal_name.toLowerCase(),
    }));
}

// Store artwork for up to a page of games. Newer games have a hash in the
// address, so it has to be looked up. Messages go out without pictures if the
// store doesn't answer.
export async function getArtwork(appIds: number[]): Promise<Map<number, { banner?: string; cover?: string }>> {
  const artwork = new Map<number, { banner?: string; cover?: string }>();
  if (appIds.length === 0) {
    return artwork;
  }
  try {
    const { response } = await request<{
      response: {
        store_items?: {
          appid?: number;
          assets?: { asset_url_format?: string; header?: string; library_capsule?: string };
        }[];
      };
    }>(
      "IStoreBrowseService/GetItems/v1",
      {
        input_json: JSON.stringify({
          ids: appIds.map((appid) => ({ appid })),
          context: { language: "english", country_code: "US" },
          data_request: { include_assets: true },
        }),
      },
      { keyless: true },
    );
    for (const { appid, assets } of response.store_items ?? []) {
      const format = assets?.asset_url_format;
      if (!appid || !format) {
        continue;
      }
      const url = (file?: string) =>
        file && `https://shared.akamai.steamstatic.com/store_item_assets/${format.replace("${FILENAME}", file)}`;
      artwork.set(appid, { banner: url(assets.header), cover: url(assets.library_capsule) });
    }
  } catch (err) {
    console.warn(`[steam] no artwork: ${err instanceof Error ? err.message : err}`);
  }
  return artwork;
}

export interface StoreGame {
  appId: number;
  name: string;
}

const STORE = "https://store.steampowered.com";
// /add's autocomplete asks on every keystroke, so answers are kept a while.
const SEARCH_CACHE_MS = 10 * 60_000;
const SEARCH_CACHE_MAX = 500;
const searchCache = new Map<string, { at: number; games: StoreGame[] }>();

// Games on the Steam store matching `term`, an exact name first, then the
// store's order. Delisted games
// aren't there; /add takes an app id or store link for those.
export async function searchGames(term: string): Promise<StoreGame[]> {
  const key = term.trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_MS) {
    return cached.games;
  }
  const method = "storesearch";
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${STORE}/api/storesearch/?${new URLSearchParams({ term: key, l: "english", cc: "US" })}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    recordSteamCall(method, 0, Date.now() - started);
    throw err;
  }
  recordSteamCall(method, res.status, Date.now() - started);
  if (!res.ok) {
    throw new SteamError(res.status, `${method} returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as { items?: { type?: string; id?: number; name?: string }[] };
  const games = (body.items ?? [])
    .filter((i) => i.type === "app" && i.id && i.name)
    .map((i) => ({ appId: i.id!, name: i.name! }))
    // The store can rank a game's DLC above the game itself.
    .sort((a, b) => Number(b.name.toLowerCase() === key) - Number(a.name.toLowerCase() === key));
  if (searchCache.size >= SEARCH_CACHE_MAX) {
    searchCache.clear();
  }
  searchCache.set(key, { at: Date.now(), games });
  return games;
}

// The game's store name. Undefined when the store doesn't know the app id.
export async function getGameName(appId: number): Promise<string | undefined> {
  const { response } = await request<{ response: { store_items?: { success?: number; name?: string }[] } }>(
    "IStoreBrowseService/GetItems/v1",
    { input_json: JSON.stringify({ ids: [{ appid: appId }], context: { language: "english", country_code: "US" } }) },
    { keyless: true },
  );
  const item = response.store_items?.[0];
  return item?.success === 1 ? item.name : undefined;
}
