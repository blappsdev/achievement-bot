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
  played: boolean;
}

export interface GameAchievement {
  // Lowercased, so ids from different endpoints always match.
  id: string;
  name: string;
  description: string;
  icon?: string;
  // Share of players who have it, like "2.3".
  percent?: string;
}

export const pace = () => new Promise<void>((resolve) => setTimeout(resolve, PACE_MS));

export function isRateLimit(err: unknown): boolean {
  return err instanceof SteamError && err.status === 429;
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
  const res = await fetch(`${API}/${method}/?${query}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    // Never include the URL: it carries the API key.
    throw new SteamError(res.status, `${method} returned HTTP ${res.status}`);
  }
  return (await res.json()) as T;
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

// Undefined when the profile's game details aren't public: Steam answers with
// an empty object then, not an error.
export async function getOwnedGames(steamId: string): Promise<OwnedGame[] | undefined> {
  const { response } = await request<{
    response: { game_count?: number; games?: { appid: number; name?: string; playtime_forever?: number }[] };
  }>("IPlayerService/GetOwnedGames/v1", {
    steamid: steamId,
    include_appinfo: "true",
    include_played_free_games: "true",
    skip_unvetted_apps: "false",
  });
  if (response.game_count === undefined) {
    return undefined;
  }
  return (response.games ?? []).map((g) => ({
    appId: g.appid,
    name: g.name ?? `App ${g.appid}`,
    played: (g.playtime_forever ?? 0) > 0,
  }));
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
        return games.filter((g) => g.played);
      }
      throw err;
    }
    await pace();
  }
  return games.filter((g) => complete.has(g.appId));
}

// The player's live state, achievement id -> unlocked. Undefined when the game
// has no achievements. Throws a 403 SteamError when game details are private.
export async function getPlayerAchievements(steamId: string, appId: number): Promise<Map<string, boolean> | undefined> {
  let body;
  try {
    body = await request<{
      playerstats: { success: boolean; achievements?: { apiname: string; achieved: number }[] };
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
  return new Map(achievements.map((a) => [a.apiname.toLowerCase(), a.achieved === 1]));
}

// The game's current achievement list, without retired ("archived") ones.
// Public, no key needed. Empty when the game has none.
export async function getGameAchievements(appId: number): Promise<GameAchievement[]> {
  const { response } = await request<{
    response: {
      achievements?: {
        internal_name: string;
        localized_name?: string;
        localized_desc?: string;
        icon?: string;
        player_percent_unlocked?: string;
        archived?: boolean;
      }[];
    };
  }>("IPlayerService/GetGameAchievements/v1", { appid: String(appId), language: "english" }, { keyless: true });
  return (response.achievements ?? [])
    .filter((a) => !a.archived)
    .map((a) => ({
      id: a.internal_name.toLowerCase(),
      name: a.localized_name || a.internal_name,
      description: a.localized_desc ?? "",
      icon: a.icon
        ? `https://cdn.fastly.steamstatic.com/steamcommunity/public/images/apps/${appId}/${a.icon}`
        : undefined,
      percent: a.player_percent_unlocked,
    }));
}

// The store's banner for a game. Newer games have a hash in the address, so it
// has to be looked up. Alerts go out without it if the store doesn't answer.
export async function getHeaderImage(appId: number): Promise<string | undefined> {
  try {
    const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&filters=basic`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await res.json()) as Record<string, { data?: { header_image?: string } }> | null;
    return body?.[appId]?.data?.header_image;
  } catch {
    return undefined;
  }
}
