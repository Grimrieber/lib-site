/**
 * Snapshot-pipeline incremental caches (Upstash Redis).
 *
 * Two heavy per-character parses run on the hourly/twice-daily crons, both
 * gated here so unchanged characters are reused instead of re-fetched+re-parsed:
 *
 *   1. enrichRoster — the ~10-15 MB RIO profile per char (hourly, ~359 chars).
 *      Gate signal: RIO `character.last_crawled_at` from the bulk guild
 *      response. Unchanged stamp ⇒ RIO hasn't re-crawled ⇒ profile identical.
 *
 *   2. getRosterEnrichmentsLive — the ~2.67 MB BNet achievements blob per char
 *      (twice daily, ~64 chars) → tier badges, season titles, recent-cheevo
 *      feed. Gate signal: the character's BNet profile stamp (last login).
 *      Unchanged points ⇒ no new achievement ⇒ all derived data identical.
 *
 * Both caches share one generic, chunked, concurrent, FAIL-SAFE core: if Upstash
 * isn't configured or any op throws, load returns an empty map (→ everything is
 * a miss → full fetch, the pre-cache behaviour) and save is a no-op. A Redis
 * outage can never break a snapshot.
 */

import { getRedis } from "@/lib/announce-store";

// Idle chars that fall off the roster shouldn't pile up forever. 14 days
// comfortably exceeds any normal idle gap; a longer-idle char gets one cold
// re-fetch when its key expires.
const TTL_SECONDS = 14 * 24 * 60 * 60;
// Keep each Upstash round-trip bounded so one giant request can't trip a
// size/time limit; chunks run concurrently, so this isn't a latency cost.
const CHUNK = 24;

// ----------------------------------------------------------------------------
// Generic core — chunked + concurrent mget/mset, fail-safe.
// ----------------------------------------------------------------------------

function chunk<T>(arr: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += CHUNK) out.push(arr.slice(i, i + CHUNK));
  return out;
}

/** Read keys into a map, dropping anything that fails `valid`. Absent/invalid
 *  keys are simply missing → caller fetches them fresh. Empty map on any error. */
async function loadKeyed<V>(
  keys: string[],
  valid: (v: unknown) => v is V,
): Promise<Map<string, V>> {
  const out = new Map<string, V>();
  if (keys.length === 0) return out;
  const redis = getRedis();
  if (!redis) return out;
  try {
    const chunks = chunk(keys);
    const results = await Promise.all(
      chunks.map((c) => redis.mget<(V | null)[]>(...c)),
    );
    results.forEach((values, ci) => {
      values.forEach((v, j) => {
        if (valid(v)) out.set(chunks[ci][j], v);
      });
    });
  } catch (err) {
    console.warn("[snapshot-cache] load failed; fetching all fresh:", err);
    return new Map();
  }
  return out;
}

/** Persist key/value pairs with the shared TTL. Best-effort; never throws. */
async function saveKeyed<V>(
  entries: { key: string; value: V }[],
): Promise<void> {
  if (entries.length === 0) return;
  const redis = getRedis();
  if (!redis) return;
  try {
    await Promise.all(
      chunk(entries).map((group) => {
        const pipe = redis.pipeline();
        for (const e of group) pipe.set(e.key, e.value, { ex: TTL_SECONDS });
        return pipe.exec();
      }),
    );
  } catch (err) {
    console.warn("[snapshot-cache] save failed (non-fatal):", err);
  }
}

// ----------------------------------------------------------------------------
// (1) enrichRoster cache — keyed by RIO last_crawled_at.
// ----------------------------------------------------------------------------

export type CachedEnrichment<T> = {
  /** RIO `character.last_crawled_at` when this was cached. Reuse requires an
   *  exact match against the live value. */
  lastCrawledAt: string;
  /** ISO timestamp when this entry was written. Lets enrichRoster cap how long
   *  it will reuse an ACTIVE character's cache before forcing a fresh fetch —
   *  RIO updates run lists without bumping last_crawled_at, so stamp-equality
   *  alone froze active players' data. Absent on pre-existing entries → treated
   *  as stale (one forced re-fetch). */
  cachedAt?: string;
  /** Opaque shaped enrichment (an EnrichedCharacter, from raiderio.ts). */
  enriched: T;
};

// Bump the version token when the shaped EnrichedCharacter changes shape or
// meaning, so a deploy invalidates every stale entry at once instead of waiting
// for RIO to re-crawl each character (its `last_crawled_at` stamp doesn't move
// on a deploy). v2: M+ score is parsed by shapeSeasonScores — the current
// season stays authoritative at 0 and a prior season's final is carried
// explicitly via mythicPlusScoreCarriedFrom. v3: the carry-forward was removed
// entirely - the M+ score is now the current season's, including 0. v2 entries
// hold last season's finals, and RIO's crawl stamp does not move on a deploy,
// so without this bump 80 of 85 members would keep serving S1 scores.
export function enrichCacheKey(realmSlug: string, name: string): string {
  return `lib:enrich:v3:${realmSlug}:${name.toLowerCase()}`;
}

export function loadEnrichmentCache<T>(
  keys: string[],
): Promise<Map<string, CachedEnrichment<T>>> {
  return loadKeyed<CachedEnrichment<T>>(
    keys,
    (v): v is CachedEnrichment<T> =>
      !!v && typeof v === "object" && "lastCrawledAt" in v,
  );
}

export function saveEnrichmentCache<T>(
  entries: { key: string; value: CachedEnrichment<T> }[],
): Promise<void> {
  return saveKeyed(entries);
}

// ----------------------------------------------------------------------------
// (2) achievements/tier-data cache — keyed by the BNet profile stamp.
// ----------------------------------------------------------------------------

/**
 * Freshness for both achievement caches: the BNet profile stamp (last login +
 * points, see getCharacterProfileStamp). These gated on achievement points
 * alone until 2026-12-30, which froze a hunter's feed at Resilient 14 after he
 * earned 15, 16 and Keystone Myth: all worth ZERO points.
 */
export type AchCacheStamp = {
  stamp: string;
  /** Epoch ms of the read. */
  cachedAt: number;
};

/** The profile and achievements documents are not published atomically, so a
 *  read taken right after a login may pair the new stamp with the old list.
 *  Such an entry is not trusted; it gets re-read once things have settled. */
const PROFILE_SETTLE_MS = 6 * 3600 * 1000;

export function isAchCacheFresh(
  hit: AchCacheStamp,
  profile: { stamp: string; lastLogin: number },
): boolean {
  return (
    hit.stamp === profile.stamp &&
    hit.cachedAt >= profile.lastLogin + PROFILE_SETTLE_MS
  );
}

export type CachedTier<T> = AchCacheStamp & {
  /** Opaque tier data (a CharacterTierData, from battlenet.ts). */
  tier: T;
};

export function tierCacheKey(realmSlug: string, name: string): string {
  // v2: CharacterTierData.notableRecent (notable-only) was replaced by
  // recentEarned (every recent achievement). Bumping the key version cold-
  // misses all v1 entries so they re-fetch into the new shape on the next run,
  // instead of feeding stale objects that lack `recentEarned` to the feed.
  //
  // v3: tier badges are now matched against the CURRENT tier's final boss
  // instead of a 270-day recency window. This cache is gated on the
  // character's achievement POINTS - which do not move when our matching
  // logic changes - so v2 entries would have kept serving Season 1 AOTC/CE
  // indefinitely. Any change to how the cached shape is DERIVED needs this
  // bump, not just a change to its fields.
  //
  // v4: every live entry was provably stale. Both Umbral Champion holders had
  // the achievement on BNet while their cached tier data still read
  // `seasonTitles: []`, because the accolade is worth 0 points and the gate
  // above can only see points. Titles no longer come from here, but the
  // entries themselves are wrong, so flush them once rather than leave known-
  // bad data serving the feed until some unrelated achievement happens to
  // bump someone's points.
  //
  // v5: gate moved from points to the BNet profile stamp, and the shape gained
  // earnedInWindow + accountSignature.
  return `lib:tier:v5:${realmSlug}:${name.toLowerCase()}`;
}

export function loadTierCache<T>(
  keys: string[],
): Promise<Map<string, CachedTier<T>>> {
  return loadKeyed<CachedTier<T>>(
    keys,
    (v): v is CachedTier<T> =>
      !!v && typeof v === "object" && typeof (v as CachedTier<T>).stamp === "string",
  );
}

export function saveTierCache<T>(
  entries: { key: string; value: CachedTier<T> }[],
): Promise<void> {
  return saveKeyed(entries);
}

// ----------------------------------------------------------------------------
// (3) character-page achievements-SUMMARY cache — keyed by the profile stamp.
// ----------------------------------------------------------------------------
//
// The character page's Achievements tab needs the BNet ~2.67MB achievements
// blob shaped into a small summary (totals + recent + top categories). That
// blob exceeds Next's 2MB fetch-cache limit, so it re-fetches + re-parses on
// every ISR regeneration. Same gate as the tier cache (isAchCacheFresh):
// profile unmoved ⇒ no new achievement ⇒ serve the cached object. Separate key from the tier
// cache so the snapshot-enrichments path is untouched.

export type CachedAchSummary<T> = AchCacheStamp & {
  /** Opaque achievements summary (an AchievementSummary, from battlenet.ts). */
  summary: T;
};

export function achSummaryCacheKey(realmSlug: string, name: string): string {
  return `lib:achsum:v2:${realmSlug}:${name.toLowerCase()}`;
}

export function loadAchSummaryCache<T>(
  keys: string[],
): Promise<Map<string, CachedAchSummary<T>>> {
  return loadKeyed<CachedAchSummary<T>>(
    keys,
    (v): v is CachedAchSummary<T> =>
      !!v &&
      typeof v === "object" &&
      typeof (v as CachedAchSummary<T>).stamp === "string",
  );
}

export function saveAchSummaryCache<T>(
  entries: { key: string; value: CachedAchSummary<T> }[],
): Promise<void> {
  return saveKeyed(entries);
}

// ----------------------------------------------------------------------------
// (4) character-page CharacterCore cache — keyed by RIO last_crawled_at.
// ----------------------------------------------------------------------------
//
// The /character/[realm]/[name] hero path fetches + parses each character's
// full RIO profile (gear, 15 seasons, ranks, raid, runs) on EVERY ISR
// regeneration — no per-char skip, unlike the snapshot pipeline. That parse is
// the site's top Active-CPU line (volume × ~0.5s). Cache the shaped
// `CharacterCore` here, gated on the SAME `last_crawled_at` the snapshot
// already records (read from the enrich cache — no extra profile fetch needed
// to learn the gate). Unchanged crawl stamp ⇒ RIO data unchanged ⇒ reuse the
// shaped core, skipping the fetch+parse entirely. Idle chars (the bulk of
// crawler-driven regenerations) collapse to a cheap Upstash read.

export type CachedCore<T> = {
  /** RIO `last_crawled_at` (from the enrich cache) when this core was shaped. */
  lastCrawledAt: string;
  /** Opaque shaped CharacterCore (from raiderio.ts). */
  core: T;
};

// Bump the version token when the shaped CharacterCore changes shape, so a
// deploy invalidates every stale cached core at once instead of waiting for
// each character to be re-crawled. v2: raidProgression folds in concurrent
// secondary raids (per-difficulty totals + raidCount). v4: mythicPlusScore is
// pinned to the current season with an explicit mythicPlusScoreCarriedFrom
// marker (was silently falling through to last season's final at a rollover).
// v5: carry-forward removed - the score is the current season's, 0 included.
export function coreCacheKey(realmSlug: string, name: string): string {
  return `lib:charcore:v5:${realmSlug}:${name.toLowerCase()}`;
}

export function loadCoreCache<T>(
  keys: string[],
): Promise<Map<string, CachedCore<T>>> {
  return loadKeyed<CachedCore<T>>(
    keys,
    (v): v is CachedCore<T> =>
      !!v &&
      typeof v === "object" &&
      typeof (v as CachedCore<T>).lastCrawledAt === "string" &&
      "core" in (v as object),
  );
}

export function saveCoreCache<T>(
  entries: { key: string; value: CachedCore<T> }[],
): Promise<void> {
  return saveKeyed(entries);
}

// ----------------------------------------------------------------------------
// (5) guild crawl-stamps map — one key, {realmSlug:nameLc -> last_crawled_at}.
// ----------------------------------------------------------------------------
//
// enrichRoster processes the FULL ~359-member raider-rank list every run just to
// find the ~66 active (the activity filter needs each char's enriched
// score/kills/lastRunAt). This map lets it skip the ~293 who were inactive AND
// whose RIO crawl stamp is unchanged since last run — they can't have become
// active, so there's no need to even LOAD their cached object. One small GET +
// SET per run replaces ~293 heavy cache loads. Fails safe (empty → process all).
//
// IMPORTANT: a member's stamp here means "the last crawl stamp at which we
// SUCCESSFULLY evaluated them" — not merely "last seen." enrichRoster only
// records a stamp on a confirmed evaluation (cache-reuse hit or a profileOk
// fresh fetch); a member whose profile fetch failed (a transient RIO drop)
// stays ABSENT and gets re-processed next run. Recording last-seen instead
// froze out members evaluated during a drop (score read as 0 → failed the
// filter → skipped forever as "unchanged"). v2 flushes those poisoned v1
// entries — the first run after the bump re-evaluates everyone (mostly cheap
// cache reuses) and rebuilds the map from confirmed evaluations only.

const CRAWL_STAMPS_KEY = "lib:crawlstamps:v2";

export async function loadCrawlStamps(): Promise<Record<string, string>> {
  const redis = getRedis();
  if (!redis) return {};
  try {
    const v = await redis.get<Record<string, string>>(CRAWL_STAMPS_KEY);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch (err) {
    console.warn("[snapshot-cache] crawl-stamps load failed:", err);
    return {};
  }
}

export async function saveCrawlStamps(
  stamps: Record<string, string>,
): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(CRAWL_STAMPS_KEY, stamps, { ex: TTL_SECONDS });
  } catch (err) {
    console.warn("[snapshot-cache] crawl-stamps save failed (non-fatal):", err);
  }
}

// ----------------------------------------------------------------------------

/**
 * True during the weekly M+ reset window, when RIO's weekly run buckets shift
 * and the `last_crawled_at` gate alone could serve a stale bucket for an idle
 * char. US reset is Tue 08:00 PT — 15:00 UTC (PDT) / 16:00 UTC (PST). Forcing a
 * full refresh across Tue 15:00–17:59 UTC lands a fresh fetch under both
 * offsets. (Only the enrichRoster cache needs this; the tier cache is gated on
 * achievement_points, which has no weekly component.)
 */
export function isWeeklyResetWindow(now: Date = new Date()): boolean {
  return now.getUTCDay() === 2 && now.getUTCHours() >= 15 && now.getUTCHours() <= 17;
}
