/**
 * ROLLOVER HARNESS - the states a season or expansion boundary creates,
 * replayed against the real code paths.
 *
 *   npm run test:rollover
 *
 * WHY THIS EXISTS
 *
 * The Midnight S1->S2 rollover was "fixed" three times before it worked. Each
 * fix was verified against data as it looked BEFORE the flip, and pre-flip data
 * structurally cannot produce the states that break things: every score
 * legitimately 0, last season's raids still listed in raid_progression, a
 * released raid with no kills, a descriptively-named slug. Every one of those
 * is a fixture below.
 *
 * These are pure-function tests on purpose - no network, no snapshot, no
 * Upstash - so they run in CI and fail loudly the moment a rollover assumption
 * regresses, instead of at 15:00 UTC on launch day.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { shapeSeasonScores, type RioSeasonEntry } from "../lib/season-scores.js";
import {
  raidBelongsToSeason,
  selectMainSeasons,
} from "../lib/season-context.js";
import { aggregateSeasonTiers } from "../lib/season.js";
import { detect, baselineFromSnapshot } from "../lib/announce-detect.js";
import type { GuildSnapshot } from "../lib/types.js";
import { isCurrentSeasonTitle } from "../lib/config.js";
import {
  currentSeasonResilient,
  rankResilientByLiveScore,
  reconcileResilient,
  resilientDisplayScore,
} from "../lib/resilient.js";
import {
  mergeSeasonTitleAwards,
  needsAccoladeScan,
} from "../lib/season-titles.js";
import { preferredRole } from "../lib/specs.js";
import {
  accountSignature,
  creditAchievements,
  sameAccount,
  type CreditEntry,
} from "../lib/achievement-credit.js";
import { isAchCacheFresh } from "../lib/enrichment-cache.js";
import {
  buildRivalryPost,
  compareRivals,
  rivalryExclusiveLines,
  rivalryDue,
  rivalryHeadline,
  rivalrySeedForWindow,
  rivalryStyleLines,
} from "../lib/moo-rivalry.js";
import type {
  Boss,
  CharacterSeasonTitle,
  SeasonTitleAward,
  RaidProgressionGroup,
  ResilientAchievement,
  TierState,
} from "../lib/types.js";

const seasonEntry = (
  season: string,
  all: number,
  roles: Partial<{ tank: number; healer: number; dps: number }> = {},
): RioSeasonEntry => ({
  season,
  scores: {
    all,
    tank: roles.tank ?? 0,
    healer: roles.healer ?? 0,
    dps: roles.dps ?? 0,
  },
  segments: { all: { score: all, color: all > 0 ? "#ff8000" : "#ffffff" } },
});

// ---------------------------------------------------------------------------
// M+ score parsing across a season boundary
// ---------------------------------------------------------------------------

test("day one of a new season reports the CURRENT season, not the last one", () => {
  // RIO returns `:current` first. On launch day it is a genuine 0, and 0 is
  // what we show - the boards rank this season's running, not last season's.
  const out = shapeSeasonScores([
    seasonEntry("season-mn-2", 0),
    seasonEntry("season-mn-1", 2483.6, { dps: 2483.6 }),
  ]);
  // The original bug filtered `score > 0` BEFORE taking index 0, which slid the
  // pointer onto season-mn-1 and republished last season's final as current.
  assert.equal(out.score, 0, "never falls back to a previous season");
  assert.equal(out.roleScores.dps, 0, "role scores come from the current season too");
});

test("a live current-season score is reported as-is", () => {
  const out = shapeSeasonScores([
    seasonEntry("season-mn-2", 412.3, { dps: 412.3 }),
    seasonEntry("season-mn-1", 2483.6, { dps: 2483.6 }),
  ]);
  assert.equal(out.score, 412.3);
  assert.equal(out.roleScores.dps, 412.3);
});

test("a new character in a new season reports 0", () => {
  const out = shapeSeasonScores([seasonEntry("season-mn-2", 0)]);
  assert.equal(out.score, 0);
});

test("current season stays in history at 0; unplayed seasons are dropped", () => {
  const out = shapeSeasonScores([
    seasonEntry("season-mn-2", 0),
    seasonEntry("season-mn-1", 2483.6),
    seasonEntry("season-df-1", 0),
  ]);
  const slugs = out.seasonScores.map((x) => x.slug);
  assert.ok(slugs.includes("season-mn-2"), "current season visible at 0");
  assert.ok(!slugs.includes("season-df-1"), "never-played season dropped");
});

test("the duplicate :current entry is de-duped keep-first", () => {
  // SEASON_FIELD asks for `:current` AND the explicit slug, so the current
  // season comes back twice.
  const out = shapeSeasonScores([
    seasonEntry("season-mn-2", 500),
    seasonEntry("season-mn-2", 500),
    seasonEntry("season-mn-1", 2483.6),
  ]);
  const mn2 = out.seasonScores.filter((x) => x.slug === "season-mn-2");
  assert.equal(mn2.length, 1);
});

test("a descriptively-named season is handled like any other", () => {
  // The raid side already broke on "the-venomous-abyss". Nothing here may
  // assume a season is named season-<abbrev>-<number>.
  const out = shapeSeasonScores([
    seasonEntry("season-the-shadow-war", 1500),
    seasonEntry("season-mn-2", 900),
  ]);
  assert.equal(out.score, 1500, "index 0 is authoritative whatever it is called");
});

test("an empty payload degrades to zero rather than throwing", () => {
  const out = shapeSeasonScores(undefined);
  assert.equal(out.score, 0);
  assert.deepEqual(out.seasonScores, []);
});

// ---------------------------------------------------------------------------
// Raid-to-season attribution
// ---------------------------------------------------------------------------

const SEASON_START = Date.parse("2026-08-18T15:00:00Z");

test("a raid opening a week BEFORE its season still belongs to it", () => {
  // MN Tier 1 opened 2026-03-17 for a season starting 2026-03-24. A naive
  // `>= seasonStart` files live content as history.
  const s1Start = Date.parse("2026-03-24T15:00:00Z");
  const tierOpen = Date.parse("2026-03-17T15:00:00Z");
  assert.equal(raidBelongsToSeason(tierOpen, s1Start), true);
});

test("last season raids are excluded from the current season", () => {
  assert.equal(
    raidBelongsToSeason(Date.parse("2026-03-17T15:00:00Z"), SEASON_START),
    false,
    "MN Tier 1 is not Season 2 content",
  );
  assert.equal(
    raidBelongsToSeason(Date.parse("2026-06-16T15:00:00Z"), SEASON_START),
    false,
    "a mid-S1 side raid is not Season 2 content either",
  );
});

test("this season raids are included", () => {
  assert.equal(raidBelongsToSeason(SEASON_START, SEASON_START), true);
});

test("missing dates fail OPEN, never hiding earned progress", () => {
  assert.equal(raidBelongsToSeason(null, SEASON_START), true);
  assert.equal(raidBelongsToSeason(SEASON_START, null), true);
  assert.equal(raidBelongsToSeason(NaN, SEASON_START), true);
});

// ---------------------------------------------------------------------------
// Season discovery
// ---------------------------------------------------------------------------

test("event/variant seasons are dropped, main seasons kept", () => {
  const kept = selectMainSeasons([
    "season-mn-2",
    "season-mn-1-break-the-meta",
    "season-mn-1",
    "season-tww-3-cutoffs",
    "season-tww-3-legion-remix",
    "season-tww-3",
  ]);
  assert.deepEqual(kept, ["season-mn-2", "season-mn-1", "season-tww-3"]);
});

test("a descriptively-named main season survives the variant filter", () => {
  const kept = selectMainSeasons([
    "season-the-shadow-war",
    "season-the-shadow-war-cutoffs",
    "season-mn-2",
  ]);
  assert.deepEqual(kept, ["season-the-shadow-war", "season-mn-2"]);
});

// ---------------------------------------------------------------------------
// Season aggregate across a tier rollover
// ---------------------------------------------------------------------------

const boss = (slug: string): Boss => ({ slug, name: slug }) as Boss;

const tier = (over: Partial<TierState>): TierState =>
  ({
    raidName: "The Venomous Abyss",
    difficulty: "Mythic",
    totalBosses: 8,
    killed: 0,
    bosses: ["a", "b", "c"].map(boss),
    killedSlugs: [],
    ...over,
  }) as TierState;

test("the aggregate keeps a per-raid breakdown so next boss is attributable", () => {
  const primary = tier({});
  const extra = {
    tierSlug: "tier-mn-1",
    tiers: [
      tier({
        raidName: "MN Tier 1",
        killed: 3,
        totalBosses: 9,
        bosses: ["x", "y", "z"].map(boss),
        killedSlugs: ["x", "y", "z"],
      }),
    ],
  } as RaidProgressionGroup;

  const [agg] = aggregateSeasonTiers([primary], [extra], "Midnight");
  assert.equal(agg.killed, 3, "kills sum");
  // Without the breakdown, "first un-killed boss" resolves to boss #1 of a raid
  // nobody entered while the kill count comes from a different raid entirely -
  // that is the fake-progging bug.
  assert.ok(agg.subRaids && agg.subRaids.length === 2, "per-raid segments kept");
  const owning = agg.subRaids!.find((sr) =>
    sr.bosses.some((b) => b.slug === "a"),
  );
  assert.equal(owning?.killed, 0, "the unentered raid reports its OWN 0 kills");
});

test("with no extra raids the aggregate is a passthrough", () => {
  const primary = tier({ killed: 2 });
  const [agg] = aggregateSeasonTiers([primary], [], "Midnight");
  assert.equal(agg.killed, 2);
  assert.equal(agg.totalBosses, 8, "no phantom bosses from a retired season");
});

// ---------------------------------------------------------------------------
// Resilient: a permanent milestone must survive a season boundary
// ---------------------------------------------------------------------------

const resilient = (
  name: string,
  level: number,
  earnedAt = "2026-06-22T00:00:00.000Z",
): ResilientAchievement =>
  ({
    runner: { name, realmSlug: "skullcrusher", class: "priest" },
    level,
    earnedAt,
    score: 3000,
  }) as ResilientAchievement;

test("a season flip with nothing recomputable keeps every standing record", () => {
  // The exact MN S1->S2 failure: run history resets, so nobody is idle and
  // nothing recomputes. The board went 32 -> 1 in one build.
  const priors = [
    resilient("Alpha", 21),
    resilient("Beta", 20),
    resilient("Gamma", 16),
  ];
  const out = reconcileResilient(priors, [], SEASON_START);
  assert.equal(out.length, 3, "no record is dropped for being unrecomputable");
  assert.deepEqual(
    out.map((e) => e.level).sort((a, b) => b - a),
    [21, 20, 16],
    "the 21 and 20 survive rather than leaving only the lowest",
  );
});

test("a record is NOT pruned when its owner falls off the active roster", () => {
  // The active roster is an activity filter. Scoping the store to it deleted
  // the permanent records of anyone who stopped playing for a month - it took
  // the restored board from 32 entries to 17 as the roster contracted.
  const out = reconcileResilient([resilient("WentQuiet", 21)], [], SEASON_START);
  assert.equal(out.length, 1);
});

test("this season's record stands alongside a bigger one from last season", () => {
  // Without per-season bucketing, a holder of last season's 21 who earns 12
  // this season keeps the 21, the season filter drops it as history, and they
  // never appear on this season's board at all.
  const priors = [resilient("Alpha", 21, "2026-08-04T00:00:00.000Z")];
  const fresh = [resilient("Alpha", 12, "2026-08-24T00:00:00.000Z")];
  const merged = reconcileResilient(priors, fresh, SEASON_START);
  assert.equal(merged.length, 2, "both seasons kept");
  const current = currentSeasonResilient(merged, SEASON_START);
  assert.deepEqual(current.map((e) => e.level), [12], "this season shows the 12");
});

test("a higher fresh tier raises this season's record", () => {
  const out = reconcileResilient(
    [resilient("Alpha", 12, "2026-08-20T00:00:00.000Z")],
    [resilient("Alpha", 16, "2026-08-24T00:00:00.000Z")],
    SEASON_START,
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].level, 16);
});

test("a lower fresh tier never demotes within a season", () => {
  const out = reconcileResilient(
    [resilient("Alpha", 16, "2026-08-20T00:00:00.000Z")],
    [resilient("Alpha", 8, "2026-08-24T00:00:00.000Z")],
    SEASON_START,
  );
  assert.equal(out[0].level, 16);
});

test("an equal tier keeps the ORIGINAL earnedAt", () => {
  // Otherwise the date drifts forward on every rebuild and the milestone
  // stops meaning "when they actually did it".
  const out = reconcileResilient(
    [resilient("Alpha", 21, "2026-08-20T00:00:00.000Z")],
    [resilient("Alpha", 21, "2026-08-24T00:00:00.000Z")],
    SEASON_START,
  );
  assert.equal(out[0].earnedAt, "2026-08-20T00:00:00.000Z");
});

test("a first-time earner with no prior record is added", () => {
  const out = reconcileResilient([], [resilient("Alpha", 12, "2026-08-24T00:00:00.000Z")], SEASON_START);
  assert.equal(out.length, 1);
  assert.equal(out[0].level, 12);
});

test("the Resilient board is scoped to the CURRENT season", () => {
  // Resilient is a per-season achievement against a per-season dungeon pool
  // ("Midnight Season 2: Resilient Keystone 12"). The stored list is cumulative
  // by design, so last season's keys must not sit on this season's board.
  const entries = [
    resilient("LastSeason", 21, "2026-08-04T00:00:00.000Z"),
    resilient("ThisSeason", 12, "2026-08-19T00:00:00.000Z"),
  ];
  const out = currentSeasonResilient(entries, SEASON_START);
  assert.deepEqual(out.map((e) => e.runner.name), ["ThisSeason"]);
});

test("an empty current-season board is correct, not a failure", () => {
  // Opening days of a season nobody has cleared the new pool yet. Showing
  // last season's 21 there is the bug; showing nothing is the truth.
  const out = currentSeasonResilient(
    [resilient("LastSeason", 21, "2026-08-04T00:00:00.000Z")],
    SEASON_START,
  );
  assert.equal(out.length, 0);
});

test("an unknown season boundary keeps every record rather than emptying", () => {
  const entries = [resilient("Alpha", 21, "2026-08-04T00:00:00.000Z")];
  assert.equal(currentSeasonResilient(entries, null).length, 1);
  assert.equal(currentSeasonResilient(entries, NaN).length, 1);
});

// ---------------------------------------------------------------------------
// Season titles across a boundary
// ---------------------------------------------------------------------------

test("the authoritative season number beats a descriptively-named slug", () => {
  // With only the slug to go on, `season-the-shadow-war` yields NaN and the
  // filter fails open - parading every past season's title holders as current.
  assert.equal(
    isCurrentSeasonTitle("Midnight Season 1", "Midnight", "season-the-shadow-war"),
    true,
    "slug-only really does fail open (documents the hazard)",
  );
  assert.equal(
    isCurrentSeasonTitle("Midnight Season 1", "Midnight", "season-the-shadow-war", 3),
    false,
    "with the real season number, last season's title is correctly excluded",
  );
});

test("the current season's own title still shows", () => {
  assert.equal(
    isCurrentSeasonTitle("Midnight Season 2", "Midnight", "season-mn-2", 2),
    true,
  );
});

test("a same-numbered title from another expansion is excluded", () => {
  assert.equal(
    isCurrentSeasonTitle("Dragonflight Season 2", "Midnight", "season-mn-2", 2),
    false,
  );
});

// ---------------------------------------------------------------------------
// Season rollover alert
// ---------------------------------------------------------------------------

const snapshotFor = (seasonSlug: string): GuildSnapshot =>
  ({
    source: "raiderio",
    fetchedAt: new Date().toISOString(),
    roster: [],
    tiers: [],
    rankings: [],
    resilient: [],
    seasonTitles: [],
    currentSeasonSlug: seasonSlug,
    seasonContext: { currentSeasonSlug: seasonSlug },
  }) as unknown as GuildSnapshot;

test("a season flip announces itself exactly once", () => {
  // The MN S1->S2 flip went unnoticed for a week. This is the alert.
  const base = baselineFromSnapshot(snapshotFor("season-mn-2"));
  const { events, nextBaseline } = detect(snapshotFor("season-mn-3"), base);
  const season = events.filter((e) => e.kind === "season");
  assert.equal(season.length, 1, "fires on the flip");
  assert.equal(nextBaseline.seasonSlug, "season-mn-3", "baseline advances");

  // Second run on the advanced baseline must be silent.
  const again = detect(snapshotFor("season-mn-3"), nextBaseline);
  assert.equal(
    again.events.filter((e) => e.kind === "season").length,
    0,
    "does not repeat every build",
  );
});

test("an unstamped baseline resets silently and does NOT announce", () => {
  // Baselines written before the seasonSlug field existed still need their
  // score marks reset, but that is a migration - announcing it would post a
  // "new season" notice on an ordinary deploy.
  const base = baselineFromSnapshot(snapshotFor("season-mn-2"));
  delete (base as { seasonSlug?: string }).seasonSlug;
  const { events } = detect(snapshotFor("season-mn-2"), base);
  assert.equal(events.filter((e) => e.kind === "season").length, 0);
});

test("a steady season announces nothing", () => {
  const base = baselineFromSnapshot(snapshotFor("season-mn-2"));
  const { events } = detect(snapshotFor("season-mn-2"), base);
  assert.equal(events.filter((e) => e.kind === "season").length, 0);
});

// ---------------------------------------------------------------------------
// Season accolades - the star that never showed up.
//
// Midnight S1 ended 2026-08-18. Blizzard granted "Umbral Champion: Midnight
// Season 1" on 2026-09-15, 28 days later and worth 0 achievement points, and
// it only reached the profile on the holder's next logout. Both incremental
// gates read "nothing changed" through all of that. These fixtures are those
// real dates and that real state.
// ---------------------------------------------------------------------------
const S1_END = Date.parse("2026-08-18T00:00:00Z"); // = S2 start
const GRANTED = Date.parse("2026-09-15T00:00:00Z");
const WINDOW = 60 * 24 * 60 * 60 * 1000;
const LAST_KEY = Date.parse("2026-09-14T00:00:00Z");

const champion = (earnedAt: number): SeasonTitleAward => ({
  runner: { name: "Totemtartt", realmSlug: "skullcrusher", class: "shaman" },
  title: "Umbral Champion",
  name: "Umbral Champion",
  season: "Midnight Season 1",
  achievementName: "Umbral Champion: Midnight Season 1",
  earnedAt,
  score: 3241.1,
  tier: "champion",
});

test("an idle top scorer is re-checked while the grant window is open", () => {
  // THE BUG: Totemtartt finished S1 top-1%, then stopped running keys. His
  // lastRunAt was frozen, so the gate skipped him every build and the accolade
  // was never read - while Anorxxorcist, who kept playing, picked his up.
  assert.equal(
    needsAccoladeScan({
      lastRunAt: LAST_KEY,
      priorLastRunAt: LAST_KEY, // unchanged: no new keys
      priorAward: undefined, // no accolade recorded yet
      seasonStartsAt: S1_END,
      windowMs: WINDOW,
      now: GRANTED,
    }),
    true,
  );
});

test("an idle top scorer is left alone once the window closes", () => {
  assert.equal(
    needsAccoladeScan({
      lastRunAt: LAST_KEY,
      priorLastRunAt: LAST_KEY,
      priorAward: undefined,
      seasonStartsAt: S1_END,
      windowMs: WINDOW,
      now: S1_END + WINDOW + 1,
    }),
    false,
    "the window is what bounds the cost - it must actually close",
  );
});

test("a holder already found this season is not re-scanned", () => {
  // Self-limiting: detection happens once, then they reuse like everyone else.
  assert.equal(
    needsAccoladeScan({
      lastRunAt: LAST_KEY,
      priorLastRunAt: LAST_KEY,
      priorAward: champion(GRANTED), // earned AFTER the flip
      seasonStartsAt: S1_END,
      windowMs: WINDOW,
      now: GRANTED + 3600_000,
    }),
    false,
  );
});

test("last season's accolade does not satisfy this season's grant watch", () => {
  assert.equal(
    needsAccoladeScan({
      lastRunAt: LAST_KEY,
      priorLastRunAt: LAST_KEY,
      priorAward: champion(S1_END - 86_400_000), // an OLDER season's star
      seasonStartsAt: S1_END,
      windowMs: WINDOW,
      now: GRANTED,
    }),
    true,
  );
});

test("a new key always forces a scan, window or not", () => {
  assert.equal(
    needsAccoladeScan({
      lastRunAt: LAST_KEY + 1,
      priorLastRunAt: LAST_KEY,
      priorAward: undefined,
      seasonStartsAt: S1_END,
      windowMs: WINDOW,
      now: S1_END + WINDOW * 4, // long past the window
    }),
    true,
  );
});

test("an unknown season boundary does not re-scan the whole board", () => {
  // Fails CLOSED: with no boundary there is no window to be inside, and the
  // alternative is every candidate re-fetching 2.67MB every single build.
  assert.equal(
    needsAccoladeScan({
      lastRunAt: LAST_KEY,
      priorLastRunAt: LAST_KEY,
      priorAward: undefined,
      seasonStartsAt: null,
      windowMs: WINDOW,
      now: GRANTED,
    }),
    false,
  );
});

test("the board supplies a star the points-gated cache never saw", () => {
  // The accolade is worth 0 points, so the cached tier data stayed empty. The
  // star has to come from the board instead.
  const stars = mergeSeasonTitleAwards(
    { name: "Totemtartt", realmSlug: "skullcrusher" },
    [], // what the poisoned cache served
    [champion(GRANTED)],
  );
  assert.equal(stars.length, 1);
  assert.equal(stars[0].name, "Umbral Champion");
  assert.equal(stars[0].tier, "champion");
});

test("merging the board keeps a holder's older seasons", () => {
  const career: CharacterSeasonTitle[] = [
    {
      title: "the Unbound Hero",
      name: "Unbound Hero",
      season: "The War Within Season Three",
      earnedAt: Date.parse("2026-02-01T00:00:00Z"),
      tier: "hero",
    },
  ];
  const stars = mergeSeasonTitleAwards(
    { name: "Totemtartt", realmSlug: "skullcrusher" },
    career,
    [champion(GRANTED)],
  );
  assert.equal(stars.length, 2, "a star collection accumulates, never replaces");
  assert.equal(stars[0].season, "Midnight Season 1", "newest first");
  assert.equal(stars[1].season, "The War Within Season Three");
});

test("the board does not duplicate a season the character already has", () => {
  const own: CharacterSeasonTitle[] = [
    {
      title: "Umbral Champion",
      name: "Umbral Champion",
      season: "Midnight Season 1",
      earnedAt: GRANTED,
      tier: "champion",
    },
  ];
  const stars = mergeSeasonTitleAwards(
    { name: "Totemtartt", realmSlug: "skullcrusher" },
    own,
    [champion(GRANTED)],
  );
  assert.equal(stars.length, 1);
});

test("one holder's accolade never lands on another character", () => {
  const stars = mergeSeasonTitleAwards(
    { name: "Grimrieber", realmSlug: "skullcrusher" },
    [],
    [champion(GRANTED)],
  );
  assert.equal(stars.length, 0);
});

// ---------------------------------------------------------------------------
// Manual role pins vs. the scores.
//
// ROSTER_PINS can force a role because at a season reset every role score is
// 0 and the score rule would call the whole guild DPS. But the pin used to win
// unconditionally and therefore never expired: Pandidin was pinned tank, went
// Mistweaver, and spent the season on the tank board at 1,817 while healing at
// 3,040. A pin has to survive the silence and yield to the evidence.
// ---------------------------------------------------------------------------
test("a role pin holds when a season reset has zeroed every score", () => {
  assert.equal(
    preferredRole({ roleScores: { tank: 0, healer: 0, dps: 0 }, roleOverride: "tank" }),
    "tank",
    "this is the case the pin exists for",
  );
});

test("a role pin yields once the character clearly plays something else", () => {
  // Pandidin's real numbers the day this was found.
  assert.equal(
    preferredRole({
      roleScores: { tank: 1817.3, healer: 3040.3, dps: 889.4 },
      roleOverride: "tank",
    }),
    "healer",
  );
});

test("a role pin survives someone off-roling a few keys", () => {
  // 5% over the pinned role is noise, not a reroll - the pin stands.
  assert.equal(
    preferredRole({
      roleScores: { tank: 3000, healer: 3150, dps: 0 },
      roleOverride: "tank",
    }),
    "tank",
  );
});

test("an unpinned character is bucketed by score alone", () => {
  assert.equal(
    preferredRole({ roleScores: { tank: 1817.3, healer: 3040.3, dps: 889.4 } }),
    "healer",
  );
  assert.equal(
    preferredRole({ roleScores: { tank: 3412.1, healer: 0, dps: 1346.9 } }),
    "tank",
  );
});

test("a still-accurate pin is untouched by the yield rule", () => {
  // The other three live pins, with their real scores.
  assert.equal(
    preferredRole({ roleScores: { tank: 3412.1, healer: 0, dps: 1346.9 }, roleOverride: "tank" }),
    "tank",
  );
  assert.equal(
    preferredRole({ roleScores: { tank: 624.9, healer: 2891.9, dps: 0 }, roleOverride: "healer" }),
    "healer",
  );
  assert.equal(
    preferredRole({ roleScores: { tank: 0, healer: 2870, dps: 0 }, roleOverride: "healer" }),
    "healer",
  );
});

// ---------------------------------------------------------------------------
// #only-moo rivalry: ZamboniBoob vs Churd on achievement points.
//
// Both traps below were found in the LIVE payloads, not imagined. Keeping them
// as tests because both produce a confidently WRONG post rather than an error.
// ---------------------------------------------------------------------------
const rival = (
  totalPoints: number,
  earned: { id: number; name: string; completedAt: number }[],
  categories: { id: number; name: string; points: number; quantity: number }[],
) => ({ totalPoints, totalEarned: earned.length, earned, categories });

test("a duplicate category NAME must not clobber the real points", () => {
  // Churd really carries "Quests" twice: id 96 with 3,640 points and id 15447
  // with 0. Keying by name let the zero win and reported him on 0 quest points
  // against Boob's 4,115 - a post that would have been plainly false in game.
  const r = compareRivals(
    rival(100, [], [{ id: 96, name: "Quests", points: 4115, quantity: 400 }]),
    rival(100, [
    ], [
      { id: 96, name: "Quests", points: 3640, quantity: 360 },
      { id: 15447, name: "Quests", points: 0, quantity: 0 },
    ]),
  );
  const quests = [...r.mineLeads, ...r.theirLeads].find((d) => d.name === "Quests");
  assert.ok(quests, "Quests should appear");
  assert.equal(quests.theirPoints, 3640, "must not read as 0");
  assert.equal(quests.delta, 475);
});

test("the gap reads correctly whichever way it points", () => {
  const base = (mine: number, theirs: number) =>
    compareRivals(rival(mine, [], []), rival(theirs, [], []));
  assert.equal(base(42535, 42885).pointsGap, 350, "positive = rival ahead");
  assert.equal(base(42885, 42535).pointsGap, -350, "negative = Boob ahead");
  assert.equal(base(100, 100).pointsGap, 0);
  // The headline has to survive all three - they are 350 apart and it WILL
  // flip. Assert the INVARIANT (never claims the wrong direction) rather than
  // exact wording, across every seeded variant, so the copy can be rewritten
  // without the test becoming a transcription of it.
  for (let seed = 0; seed < 24; seed++) {
    const behind = rivalryHeadline(base(42535, 42885), seed);
    assert.ok(!/AHEAD/i.test(behind), `seed ${seed} claims ahead while behind: ${behind}`);
    assert.ok(behind.includes("350"), `seed ${seed} lost the gap figure: ${behind}`);

    const ahead = rivalryHeadline(base(42885, 42535), seed);
    assert.ok(/ahead|leads|winning/i.test(ahead), `seed ${seed} does not read as ahead: ${ahead}`);
    assert.ok(!/behind|trails/i.test(ahead), `seed ${seed} claims behind while ahead: ${ahead}`);

    const level = rivalryHeadline(base(100, 100), seed);
    assert.ok(/level|tied/i.test(level), `seed ${seed} does not read as tied: ${level}`);
    assert.ok(!/behind|ahead/i.test(level), `seed ${seed} claims a lead while tied: ${level}`);
  }
});

test("exclusives are set-differenced by id, newest first", () => {
  const mk = (id: number, name: string, day: string) => ({
    id, name, completedAt: Date.parse(day),
  });
  const r = compareRivals(
    rival(100, [
      mk(1, "Shared", "2026-01-01"),
      mk(2, "I Found Pepe!", "2026-10-20"),
      mk(3, "Draenor Cuisine", "2026-10-19"),
    ], []),
    rival(100, [
      mk(1, "Shared", "2026-01-01"),
      mk(9, "Resilient Keystone 15", "2026-10-17"),
    ], []),
  );
  assert.deepEqual(r.mineOnly.map((e) => e.name), ["I Found Pepe!", "Draenor Cuisine"]);
  assert.deepEqual(r.theirOnly.map((e) => e.name), ["Resilient Keystone 15"]);
});

test("an undated achievement is not usable as an exclusive", () => {
  // getCharacterRivalAchievements drops undated rows, so an exclusive always
  // has a date to show. Guard the invariant the renderer relies on.
  const r = compareRivals(
    rival(100, [{ id: 5, name: "Dated", completedAt: Date.parse("2026-05-01") }], []),
    rival(100, [], []),
  );
  assert.ok(r.mineOnly.every((e) => Number.isFinite(e.completedAt)));
});

test("near-tie categories are dropped as noise", () => {
  const r = compareRivals(
    rival(100, [], [
      { id: 1, name: "Noise", points: 105, quantity: 1 },
      { id: 2, name: "Real", points: 900, quantity: 9 },
    ]),
    rival(100, [], [
      { id: 1, name: "Noise", points: 100, quantity: 1 },
      { id: 2, name: "Real", points: 100, quantity: 1 },
    ]),
  );
  assert.deepEqual(r.mineLeads.map((d) => d.name), ["Real"]);
});

test("a category only one of them has counts as a real lead", () => {
  const r = compareRivals(
    rival(100, [], [{ id: 7, name: "Blacksmithing", points: 300, quantity: 3 }]),
    rival(100, [], []),
  );
  assert.equal(r.mineLeads[0]?.name, "Blacksmithing");
  assert.equal(r.mineLeads[0]?.theirPoints, 0);
});

test("a failed fetch produces no post rather than a fake gap", () => {
  // If one side reads zero, the gap would be the other's entire career total.
  assert.deepEqual(buildRivalryPost(compareRivals(rival(0, [], []), rival(42885, [], []))), []);
  assert.deepEqual(buildRivalryPost(compareRivals(rival(42535, [], []), rival(0, [], []))), []);
});

test("rivalry copy rotates its SUBJECT, not just its wording", () => {
  // The first version always used mineLeads[0]/mineOnly[0], so every week was
  // "Expansion Features" and "I Found Pepe!" with different phrasing - exactly
  // the staleness the variant engine exists to prevent.
  const cat = (id: number, name: string, mine: number) => ({
    id, name, points: mine, quantity: 1,
  });
  const ach = (id: number, name: string, day: string) => ({
    id, name, completedAt: Date.parse(day),
  });
  const r = compareRivals(
    rival(42535,
      [ach(1, "Pepe", "2026-10-20"), ach(2, "Gorgrond", "2026-10-19"), ach(3, "Cuisine", "2026-10-18")],
      [cat(10, "Skyriding", 2640), cat(11, "Exploration", 6705), cat(12, "Quests", 4115)]),
    rival(42885,
      [ach(7, "Keystone 15", "2026-10-17"), ach(8, "Mythic Boss", "2026-10-04")],
      [cat(10, "Skyriding", 1640), cat(11, "Exploration", 5850), cat(12, "Quests", 3640)]),
  );
  const subjects = new Set<string>();
  const exclusives = new Set<string>();
  for (let seed = 0; seed < 12; seed++) {
    for (const line of rivalryStyleLines(r, seed)) {
      for (const c of ["Skyriding", "Exploration", "Quests"]) if (line.includes(c)) subjects.add(c);
    }
    for (const line of rivalryExclusiveLines(r, seed)) {
      for (const a of ["Pepe", "Gorgrond", "Cuisine"]) if (line.includes(a)) exclusives.add(a);
    }
  }
  assert.ok(subjects.size > 1, `only ever talks about ${[...subjects]}`);
  assert.ok(exclusives.size > 1, `only ever cites ${[...exclusives]}`);
});

test("an achievement name ending in punctuation gets no extra full stop", () => {
  const r = compareRivals(
    rival(100, [{ id: 1, name: "I Found Pepe!", completedAt: 1 }], []),
    rival(200, [{ id: 2, name: "Cursebreaker", completedAt: 1 }], []),
  );
  for (let seed = 0; seed < 12; seed++) {
    for (const line of rivalryExclusiveLines(r, seed)) {
      // The rule is about COLLISION: a name already ending in ! or ? must not
      // also get a period. "*Cursebreaker*." is correct and must stay allowed.
      assert.ok(
        !/[!?]\*?\s*\.$/.test(line),
        `double punctuation at seed ${seed}: ${line}`,
      );
      assert.ok(
        !/[!?]\*?\s*\.\s/.test(line),
        `mid-sentence double punctuation at seed ${seed}: ${line}`,
      );
    }
  }
});

test("every post ends up a complete, non-empty set of lines", () => {
  const r = compareRivals(
    rival(42535, [{ id: 1, name: "A", completedAt: 1 }], [{ id: 9, name: "Exploration", points: 900, quantity: 9 }]),
    rival(42885, [{ id: 2, name: "B", completedAt: 1 }], [{ id: 9, name: "Exploration", points: 100, quantity: 1 }]),
  );
  for (let seed = 0; seed < 12; seed++) {
    const post = buildRivalryPost(r, seed);
    assert.ok(post.length >= 4, `too thin at seed ${seed}`);
    for (const l of post) {
      assert.ok(l.trim().length > 0, `blank line at seed ${seed}`);
      assert.ok(!/undefined|NaN|\{gap\}|\{me\}|\{them\}/.test(l), `unsubstituted token at seed ${seed}: ${l}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Rivalry post gate. Daily, not twice-daily, and never the same window twice.
// Extracted from the route because a gate inside an async function is a gate
// nobody can test - which is how the season-accolade scan and the local
// refresh's stderr trap both shipped broken.
// ---------------------------------------------------------------------------
const RIV_HOUR = 23;
const dueAt = (iso: string) => ({ windowHour: new Date(iso).getUTCHours(), dueStamp: iso });

test("the rivalry posts in the evening window only, so it is daily", () => {
  // The cow posts at 15:00 AND 23:00 UTC. Firing in both would say the same
  // thing twice a day - their totals barely move in eight hours.
  assert.equal(
    rivalryDue({ ...dueAt("2026-10-22T23:00:00.000Z"), rivalryHour: RIV_HOUR, lastStamp: null }),
    true,
  );
  assert.equal(
    rivalryDue({ ...dueAt("2026-10-22T15:00:00.000Z"), rivalryHour: RIV_HOUR, lastStamp: null }),
    false,
    "must not also fire in the afternoon window",
  );
});

test("the same window cannot post twice", () => {
  const w = "2026-10-22T23:00:00.000Z";
  assert.equal(
    rivalryDue({ ...dueAt(w), rivalryHour: RIV_HOUR, lastStamp: w }),
    false,
    "a retried ping must not repost",
  );
  // Yesterday's stamp must NOT block today.
  assert.equal(
    rivalryDue({ ...dueAt(w), rivalryHour: RIV_HOUR, lastStamp: "2026-10-21T23:00:00.000Z" }),
    true,
  );
});

test("force bypasses both the hour and the dedup", () => {
  const w = "2026-10-22T15:00:00.000Z";
  assert.equal(
    rivalryDue({ ...dueAt(w), rivalryHour: RIV_HOUR, lastStamp: w, force: true }),
    true,
  );
});

test("no redis (lastStamp null) still posts rather than locking out", () => {
  // Upstash unreachable means no dedup state. The cow's own fallback bounds the
  // damage; refusing to post here would silently drop the feature during an
  // outage, which is worse than a possible duplicate.
  assert.equal(
    rivalryDue({ ...dueAt("2026-10-22T23:00:00.000Z"), rivalryHour: RIV_HOUR, lastStamp: null }),
    true,
  );
});

test("the seed is stable within a window and changes the next day", () => {
  const a = rivalrySeedForWindow(new Date("2026-10-22T23:00:00.000Z"));
  const b = rivalrySeedForWindow(new Date("2026-10-22T23:29:00.000Z"));
  const c = rivalrySeedForWindow(new Date("2026-10-23T23:00:00.000Z"));
  assert.equal(a, b, "a retry inside the window must render the same post");
  assert.notEqual(a, c, "tomorrow must rotate");
});

// ---------------------------------------------------------------------------
// Resilient celebration board: rank on the LIVE score, not the frozen one.
//
// ResilientAchievement.score is captured when the key is timed, so it is stale
// the moment the runner plays again. Ranking on it put Grimrieber 4th on
// 3,885.9 while he was actually on 3,891.8 - ahead of two of the three names
// displayed above him. Every other board on the site uses the live figure.
// ---------------------------------------------------------------------------
const res = (name: string, level: number, score: number, realmSlug = "skullcrusher") => ({
  runner: { name, realmSlug, class: "shaman" as const },
  level,
  score,
  earnedAt: "2026-11-08T18:47:32.000Z",
});

test("the board ranks on live score, not the score frozen at earning", () => {
  // The real numbers from the day this was reported.
  const board = [
    res("Totemtartt", 20, 3892.8),
    res("Anorxxorcist", 20, 3887.4),
    res("Sadewolf", 20, 3886.6, "eonar"),
    res("Grimrieber", 20, 3885.9),
  ];
  const liveNow: Record<string, number> = {
    Totemtartt: 3906.5, Anorxxorcist: 3888.1, Sadewolf: 3886.6, Grimrieber: 3891.8,
  };
  const top = rankResilientByLiveScore(board, (a) => liveNow[a.runner.name], 5);
  assert.deepEqual(
    top.map((a) => a.runner.name),
    ["Totemtartt", "Grimrieber", "Anorxxorcist", "Sadewolf"],
    "Grimrieber must sit 2nd on his live score, not 4th on his frozen one",
  );
});

test("level still outranks score", () => {
  // Resilient is a TIER achievement: a +20 beats a +17 whatever the scores are.
  const top = rankResilientByLiveScore(
    [res("Low", 17, 9999), res("High", 20, 1000)],
    (a) => (a.runner.name === "Low" ? 9999 : 1000),
    5,
  );
  assert.deepEqual(top.map((a) => a.runner.name), ["High", "Low"]);
});

test("a runner with no live score keeps their captured one", () => {
  // Left the guild / dropped off the roster. Sinking them to zero would erase a
  // real achievement; the stale number is still the best figure we hold.
  const top = rankResilientByLiveScore(
    [res("Gone", 20, 3900), res("Here", 20, 3800)],
    (a) => (a.runner.name === "Here" ? 3800 : undefined),
    5,
  );
  assert.deepEqual(top.map((a) => a.runner.name), ["Gone", "Here"]);
  assert.equal(resilientDisplayScore(top[0], () => undefined), 3900);
});

test("the board shows five, and equal scores order deterministically", () => {
  const many = [
    res("E", 20, 100), res("D", 20, 100), res("C", 20, 100),
    res("B", 20, 100), res("A", 20, 100), res("F", 20, 100),
  ];
  const once = rankResilientByLiveScore(many, () => 100, 5);
  const twice = rankResilientByLiveScore([...many].reverse(), () => 100, 5);
  assert.equal(once.length, 5, "top 5, not 3");
  assert.deepEqual(
    once.map((a) => a.runner.name),
    twice.map((a) => a.runner.name),
    "identical scores must not reorder between renders (the board would flicker)",
  );
});

test("same name on two realms is not conflated", () => {
  // The lookup is keyed realm+name; two realms can hold the same character name.
  const top = rankResilientByLiveScore(
    [res("Twin", 20, 1000, "eonar"), res("Twin", 20, 1000, "skullcrusher")],
    (a) => (a.runner.realmSlug === "eonar" ? 3000 : 2000),
    5,
  );
  assert.equal(top[0].runner.realmSlug, "eonar", "the higher-scoring realm wins");
});

// ---------------------------------------------------------------------------
// Achievement credit: real timestamps from 2026-12-28, one player's hunter,
// druid and paladin. The feed credited the two alts and not the hunter.
// ---------------------------------------------------------------------------

const at = (iso: string) => Date.parse(iso);
/** Minute-floored history, i.e. what an account's alts have in common. */
const accountHistory = (seed: number, n = 300) =>
  Array.from({ length: n }, (_, i) => ({
    id: i,
    timestamp: (20_000_000 + seed * 100_000 + i) * 60_000,
  }));
const creditEntry = (
  name: string,
  score: number,
  account: number,
  recent: [number, string][],
  scrolledOff: [number, string][] = [],
): CreditEntry => ({
  character: {
    name,
    realmSlug: "skullcrusher",
    class: "hunter",
    mythicPlusScore: score,
  },
  recentEarned: recent.map(([id, t]) => ({
    id,
    name: `ach ${id}`,
    timestamp: at(t),
  })),
  earnedInWindow: [...recent, ...scrolledOff].map(([id, t]) => ({
    id,
    timestamp: at(t),
  })),
  signature: accountSignature(accountHistory(account)),
});
const credited = (entries: CreditEntry[]) =>
  creditAchievements(entries, 0).map((a) => `${a.id} ${a.character.name}`);
const RES16_COPY: [number, string] = [62421, "2026-12-28T02:14:00Z"];
const RES16_REAL: [number, string] = [62421, "2026-12-28T02:14:08Z"];
const MYTH: [number, string] = [63690, "2026-12-28T02:14:00Z"];

test("account-wide copies collapse onto the character that earned them", () => {
  // Alt scores are higher on purpose: the exact second must win, not score.
  const got = credited([
    creditEntry("Druid", 9000, 1, [MYTH, RES16_COPY]),
    creditEntry("Paladin", 9000, 1, [MYTH, RES16_COPY]),
    creditEntry("Hunter", 3617, 1, [RES16_REAL, MYTH]),
  ]);
  assert.deepEqual(got.sort(), ["62421 Hunter", "63690 Hunter"]);
});

test("the earner keeps credit after it scrolls out of their latest 10", () => {
  assert.deepEqual(
    credited([
      creditEntry("Druid", 9000, 1, [RES16_COPY]),
      creditEntry("Hunter", 3617, 1, [], [RES16_REAL]),
    ]),
    ["62421 Hunter"],
  );
});

test("two players in the same key both keep their credit", () => {
  assert.deepEqual(
    credited([
      creditEntry("Hunter", 3617, 1, [RES16_REAL]),
      creditEntry("Druid", 3122, 1, [RES16_COPY]),
      creditEntry("Tank", 3700, 2, [RES16_REAL]),
    ]).sort(),
    ["62421 Hunter", "62421 Tank"],
  );
});

test("account signatures link partial overlap, not strangers", () => {
  const all = accountHistory(1);
  const alt = [...all.slice(0, 200), ...accountHistory(3, 100)];
  assert.ok(sameAccount(accountSignature(all), accountSignature(alt)));
  assert.ok(
    !sameAccount(accountSignature(all), accountSignature(accountHistory(2))),
  );
  assert.ok(!sameAccount([], []), "no history is not evidence of a match");
});

test("achievement cache re-reads on a new login even when points are flat", () => {
  const H = 3600_000;
  const hit = { stamp: "1000:21890", cachedAt: 1000 + 7 * H };
  assert.ok(isAchCacheFresh(hit, { stamp: "1000:21890", lastLogin: 1000 }));
  assert.ok(!isAchCacheFresh(hit, { stamp: "2000:21890", lastLogin: 2000 }));
  assert.ok(
    !isAchCacheFresh(
      { ...hit, cachedAt: 1000 + H },
      { stamp: "1000:21890", lastLogin: 1000 },
    ),
    "read too soon after login to trust",
  );
});
