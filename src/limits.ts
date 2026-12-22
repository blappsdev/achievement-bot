// Keeps one person from using up the Steam key everyone shares. Held in
// memory: a restart just resets the waits.

const LINK_RETRY_MS = 10_000;
const LINK_COOLDOWN_MS = 5 * 60_000;
const PREVIEW_COOLDOWN_MS = 60_000;
const ADD_COOLDOWN_MS = 5_000;
const MAX_SCANS = 2;
const MAX_WAITING = 20;

const linkAllowedAt = new Map<string, number>();

// Claims a /link attempt. Returns the seconds to wait if it's too soon. Typos
// only cost a short wait; startLinkCooldown sets the long one.
export function claimLink(discordUserId: string): number {
  const now = Date.now();
  const allowedAt = linkAllowedAt.get(discordUserId) ?? 0;
  if (allowedAt > now) {
    return Math.ceil((allowedAt - now) / 1000);
  }
  for (const [id, at] of linkAllowedAt) {
    if (at <= now) {
      linkAllowedAt.delete(id);
    }
  }
  linkAllowedAt.set(discordUserId, now + LINK_RETRY_MS);
  return 0;
}

export function startLinkCooldown(discordUserId: string): void {
  linkAllowedAt.set(discordUserId, Date.now() + LINK_COOLDOWN_MS);
}

const addAllowedAt = new Map<string, number>();

// Claims an /add, a few Steam requests each. Returns the seconds to wait if
// it's too soon.
export function claimAdd(discordUserId: string): number {
  const now = Date.now();
  for (const [id, at] of addAllowedAt) {
    if (at <= now) {
      addAllowedAt.delete(id);
    }
  }
  const allowedAt = addAllowedAt.get(discordUserId);
  if (allowedAt) {
    return Math.ceil((allowedAt - now) / 1000);
  }
  addAllowedAt.set(discordUserId, now + ADD_COOLDOWN_MS);
  return 0;
}

const previewAllowedAt = new Map<string, number>();

// Claims a /preview, one wait per kind so both can be tried in a row. Returns
// the seconds to wait if it's too soon.
export function claimPreview(discordUserId: string, kind: string): number {
  const key = `${discordUserId}:${kind}`;
  const now = Date.now();
  for (const [id, at] of previewAllowedAt) {
    if (at <= now) {
      previewAllowedAt.delete(id);
    }
  }
  const allowedAt = previewAllowedAt.get(key);
  if (allowedAt) {
    return Math.ceil((allowedAt - now) / 1000);
  }
  previewAllowedAt.set(key, now + PREVIEW_COOLDOWN_MS);
  return 0;
}

let running = 0;
const waiting: (() => void)[] = [];

export const scanQueue = () => ({ running, waiting: waiting.length, max: MAX_SCANS, maxWaiting: MAX_WAITING });

export function scansAreFull(): boolean {
  return waiting.length >= MAX_WAITING;
}

// Library scans are the expensive part, so only a couple run at once.
export async function withScanSlot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_SCANS) {
    // The finishing scan hands its slot over, so `running` stays as it is.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      running--;
    }
  }
}
