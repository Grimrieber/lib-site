import type { Character, GuildAchievement } from "./types";

/**
 * Who actually earned it.
 *
 * Blizzard copies account-wide achievements onto every alt, so one player's win
 * arrives once per roster character. The original on the character that earned
 * it keeps its exact second; the copies are floored to the minute. Real example
 * (one Resilient 16, earned on the hunter):
 *
 *   hunter   02:14:08   <- earned here
 *   druid    02:14:00   <- copy
 *   paladin  02:14:00   <- copy
 *
 * Matching exact timestamps therefore never pairs a copy with its original.
 */
const MINUTE = 60_000;
const minuteOf = (ts: number) => Math.floor(ts / MINUTE);
const isExact = (ts: number) => ts % MINUTE !== 0;

const SIGNATURE_SIZE = 128;
/** Below this many copied achievements there is too little to compare. */
const MIN_SIGNATURE = 20;
/** Measured across the live roster (2026-12-30): alts of one account overlap by
 *  0.38-0.94, different players by at most 0.08. */
const SAME_ACCOUNT_OVERLAP = 0.2;

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  }
  // Final mix: the sketch keeps the SMALLEST hashes, so they must be uniform.
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Compact account fingerprint: a bottom-k sketch of the minute-floored
 * (account-wide) entries in a character's full achievement history. Achievement
 * POINTS were used for this before, but they differ between alts of one account.
 */
export function accountSignature(
  earned: { id: number; timestamp: number }[],
): number[] {
  const hashes = new Set<number>();
  for (const e of earned) {
    if (!isExact(e.timestamp)) hashes.add(hash(`${e.id}:${e.timestamp}`));
  }
  return [...hashes].sort((a, b) => a - b).slice(0, SIGNATURE_SIZE);
}

export function sameAccount(a: number[], b: number[]): boolean {
  if (a.length < MIN_SIGNATURE || b.length < MIN_SIGNATURE) return false;
  const inA = new Set(a);
  const inB = new Set(b);
  const sample = [...new Set([...a, ...b])]
    .sort((x, y) => x - y)
    .slice(0, SIGNATURE_SIZE);
  const shared = sample.filter((h) => inA.has(h) && inB.has(h)).length;
  return shared / sample.length >= SAME_ACCOUNT_OVERLAP;
}

export type CreditEntry = {
  character: Pick<
    Character,
    "name" | "realmSlug" | "class" | "mythicPlusScore" | "claimedOwner"
  >;
  /** What the feed may show for this character (BNet's latest ~10). */
  recentEarned: { id: number; name: string; timestamp: number }[];
  /** Everything earned in the feed window, uncapped. An original scrolls out of
   *  its owner's latest 10 while the copy is still in an idle alt's 10, so
   *  crediting from the capped list would hand the win to the alt. */
  earnedInWindow: { id: number; timestamp: number }[];
  signature: number[];
};

/** One entry per player per achievement, credited to the character that earned
 *  it, newest first. */
export function creditAchievements(
  entries: CreditEntry[],
  cutoff: number,
): GuildAchievement[] {
  const account = entries.map((_, i) => i);
  const rootOf = (i: number): number =>
    account[i] === i ? i : (account[i] = rootOf(account[i]));
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const owner = entries[i].character.claimedOwner;
      if (
        (owner && owner === entries[j].character.claimedOwner) ||
        sameAccount(entries[i].signature, entries[j].signature)
      ) {
        account[rootOf(j)] = rootOf(i);
      }
    }
  }
  const membersOf = new Map<number, number[]>();
  entries.forEach((_, i) => {
    const root = rootOf(i);
    membersOf.set(root, [...(membersOf.get(root) ?? []), i]);
  });

  const out = new Map<string, GuildAchievement>();
  entries.forEach((entry, i) => {
    const root = rootOf(i);
    for (const a of entry.recentEarned) {
      if (a.timestamp < cutoff) continue;
      const minute = minuteOf(a.timestamp);
      const key = `${root}:${a.id}:${minute}`;
      if (out.has(key)) continue;

      const holders: { i: number; timestamp: number; rank: number }[] = [];
      for (const m of membersOf.get(root)!) {
        const sameMinute = entries[m].earnedInWindow.filter(
          (e) => minuteOf(e.timestamp) === minute,
        );
        const own =
          sameMinute.find((e) => e.id === a.id) ?? (m === i ? a : undefined);
        if (!own) continue;
        // 2: the original. 1: a copy everywhere (rating achievements like
        // Keystone Myth have no original), but this character demonstrably
        // earned something else in that same minute. 0: no evidence.
        const rank = isExact(own.timestamp)
          ? 2
          : sameMinute.some((e) => isExact(e.timestamp))
            ? 1
            : 0;
        holders.push({ i: m, timestamp: own.timestamp, rank });
      }
      holders.sort(
        (x, y) =>
          y.rank - x.rank ||
          (entries[y.i].character.mythicPlusScore ?? 0) -
            (entries[x.i].character.mythicPlusScore ?? 0),
      );
      const best = holders[0];
      const c = entries[best.i].character;
      out.set(key, {
        id: a.id,
        name: a.name,
        timestamp: best.timestamp,
        character: { name: c.name, realmSlug: c.realmSlug, class: c.class },
      });
    }
  });
  return [...out.values()].sort((a, b) => b.timestamp - a.timestamp);
}
