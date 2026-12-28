// The follow list as kept in this browser (F-21). There is no account and no
// copy on the server: clearing the site's data clears the list.

/** One followed aircraft. */
export interface Followed {
  /** ICAO 24-bit address, six lowercase hex digits: the key of the list. */
  icao24: string;
  /** The last callsign seen; the address in capitals before that. */
  callsign: string;
}

export type FollowStorage = Pick<Storage, "getItem" | "setItem">;

export const FOLLOW_KEY = "skykaren.followed";
/** The server accepts no more in one request either. */
export const MAX_FOLLOWED = 5;

const ADDRESS = /^[0-9a-f]{6}$/;

/** What is stored, without anything that is not valid. */
export function readFollowed(storage: FollowStorage | undefined): Followed[] {
  let stored: unknown;
  try {
    stored = JSON.parse(storage?.getItem(FOLLOW_KEY) ?? "[]");
  } catch {
    // Damaged, or storage is blocked.
  }
  if (!Array.isArray(stored)) return [];
  const list = new Map<string, Followed>();
  for (const entry of stored as unknown[]) {
    const { icao24, callsign } = (entry ?? {}) as Record<string, unknown>;
    if (typeof icao24 !== "string" || !ADDRESS.test(icao24)) continue;
    if (list.has(icao24)) continue;
    const named =
      typeof callsign === "string" && callsign && callsign.length <= 8;
    list.set(icao24, {
      icao24,
      callsign: named ? callsign : icao24.toUpperCase(),
    });
    if (list.size === MAX_FOLLOWED) break;
  }
  return [...list.values()];
}

export function writeFollowed(
  storage: FollowStorage | undefined,
  list: readonly Followed[],
): void {
  try {
    storage?.setItem(FOLLOW_KEY, JSON.stringify(list));
  } catch {
    // Kept until the page reloads.
  }
}
