// Shared, dependency-free scoring + keying helpers for the AI Arena benchmark.
// Pure functions only (no @pkmn/sim, no DB) so this module is safe to import on
// both the client (arena-client, simulate) and the server (the /api/arena/*
// routes). See docs/ROADMAP.md §7G.
//
// The Arena is a deterministic weekly BENCHMARK: the player's team is batch
// simulated against a fixed 10-team top-meta gauntlet and scored on an objective,
// reproducible DECISIVENESS metric (per-game `perf` ∈ [0,1]: a win is always > 0.5
// and a loss < 0.5, and within each the more dominant end-state — you healthy AND
// them wiped — scores higher). This spreads the top cluster that a raw win rate
// piled at 100 (a 5-0 crush now outscores a 5-0 squeaker) while staying monotonic.
// There is no manual score-raising.

/** One recorded game inside a matchup: whether the player won, which side the
 *  player was on (so the log can be read from that perspective), and the compact
 *  @pkmn/sim protocol log (humanized in the UI, not at capture time). */
export interface ArenaGameLog {
  /** Did the player team win this game? */
  won: boolean;
  /** Was the player p1 this game? (sides alternate to cancel first-mover bias) */
  playerIsP1: boolean;
  /** Compact protocol lines (|move|…, |-damage|…, |faint|…, |turn|N). */
  log: string[];
  /** How decisively THIS game was won, from the winner's side (undefined on a
   *  draw). `winnerMonsLeft` of `winnerMonsTotal` = winning side's mons still
   *  standing; `winnerHpPct` = that side's mean brought-mon HP% (0-100). Powers the
   *  "3/4 left · 62% HP" per-game readout and the matchup card's average. */
  winnerMonsLeft?: number;
  winnerMonsTotal?: number;
  winnerHpPct?: number;
}

/** One opponent matchup in a benchmarked Arena run. */
export interface ArenaMatchup {
  /** Stable id of the gauntlet opponent (ARENA_OPPONENTS[i].id). */
  opponentId: string;
  name: string;
  /** The matchup's DECISIVENESS score (0-100) = round(mean per-game `perf` ×100)
   *  from the batch sim — NOT a raw win rate. Historically named `aiWinPct`; it
   *  now measures how dominantly (not just whether) the team wins, so strong teams
   *  no longer all pile at 100. Drives {@link benchmarkScoreOf} + the displayed %. */
  aiWinPct: number;
  /** TRUE games the player team won in this matchup (deterministic sim). Drives the
   *  W-L record display and the favourable/even/weak verdict — both win-based and
   *  UNCHANGED by the decisiveness score. */
  wins?: number;
  /** Games that ended without a winner (stall / simultaneous faint). Shown as
   *  draws so they are not miscounted as losses in the W-L record. */
  draws?: number;
  /** Total games played in this matchup. */
  games?: number;
  /** The opponent's team (species + item) and archetype, captured at RUN time so
   *  the matchup record still renders its sprites + label after the weekly gauntlet
   *  regenerates. Without this, the opponent id would no longer resolve in the new
   *  gauntlet and the row would lose its sprites. Older runs lack it and fall back
   *  to a live lookup. */
  sets?: { species: string; item?: string }[];
  archetype?: string;
  /** Per-game protocol logs, present when the run captured them client-side.
   *  Lets the report replay each game turn-by-turn. */
  gameLogs?: ArenaGameLog[];
  /** @deprecated Legacy manual-claim fields — only read by the challenge route
   *  that a parallel agent is removing. Never set by the benchmark flow. */
  manuallyClaimed?: boolean;
  /** @deprecated Legacy manual-claim timestamp. See `manuallyClaimed`. */
  claimedAt?: string | null;
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n));

/**
 * Benchmark Score (0-100): the mean of the gauntlet's per-matchup DECISIVENESS
 * scores (`aiWinPct`), rounded. This is the single, objective, reproducible
 * headline rating for a team — `round(mean over matchups of the matchup
 * perf-score)`. Because each matchup score is decisiveness (not raw win rate), the
 * headline spreads the old 100-pile: dominating the gauntlet still tops out near
 * 100, but a team that only narrowly 5-0s lands lower, pulling the mean down.
 */
export function benchmarkScoreOf(matchups: ArenaMatchup[]): number {
  if (!matchups.length) return 0;
  const sum = matchups.reduce((a, m) => a + clampPct(m.aiWinPct), 0);
  return Math.round(sum / matchups.length);
}

// Arena weeks run WEDNESDAY→WEDNESDAY, cut off at 00:00 Japan time (JST, UTC+9),
// because Champions seasons roll over on Wednesday. Japan has no DST, so the JST
// offset is a constant +9h. The `weekOf` key is the date (JST) of the Wednesday
// that STARTS the current week, as `YYYY-MM-DD`.
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * The current Arena "week": the most recent Wednesday 00:00 JST, as a
 * `YYYY-MM-DD` string. All Arena scores are keyed by this so the leaderboard can
 * filter to "this week", and it rolls over every Wednesday at midnight Japan time.
 * (Legacy name — it is no longer an ISO Monday; kept to avoid churn across callers.)
 */
export function isoWeekMonday(d: Date = new Date()): string {
  // Shift into JST so getUTC* getters read the Japan wall-clock, then take the
  // Wednesday that opened this week. Wednesday = day 3 (0=Sun).
  const jst = new Date(d.getTime() + JST_OFFSET_MS);
  const daysSinceWed = (jst.getUTCDay() - 3 + 7) % 7;
  jst.setUTCDate(jst.getUTCDate() - daysSinceWed);
  return jst.toISOString().slice(0, 10);
}

/**
 * Stable content hash for a team (order-independent species list), used as the
 * upsert key for anonymous / sample teams and to reconcile a run with its saved
 * row. djb2 → base36. Not cryptographic — just a stable de-dup key.
 */
export function teamHash(species: string[]): string {
  const norm = species
    .map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean)
    .sort()
    .join(',');
  let h = 5381;
  for (let i = 0; i < norm.length; i++) h = ((h << 5) + h + norm.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** Slug for deriving/normalising an opponent id from its display name. */
export function opponentSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ─── Legacy (deprecated) ─────────────────────────────────────────────────────
// The manual "Challenge / claim a matchup" concept is removed from the Arena.
// These shims exist ONLY so the challenge route + battle-live challenge code
// (owned by a parallel agent and being deleted) keep compiling. Nothing in the
// benchmark flow uses them.

/** @deprecated Alias of {@link benchmarkScoreOf}. */
export function metaScoreOf(matchups: ArenaMatchup[]): number {
  return benchmarkScoreOf(matchups);
}

/** @deprecated Old Battle Arena Score (manual claims → 100%). Legacy only. */
export function battleArenaScoreOf(matchups: ArenaMatchup[]): number {
  if (!matchups.length) return 0;
  const sum = matchups.reduce((a, m) => a + (m.manuallyClaimed ? 100 : clampPct(m.aiWinPct)), 0);
  return Math.round(sum / matchups.length);
}

/** @deprecated Old claim-preserving merge. Legacy only. */
export function mergeMatchups(fresh: ArenaMatchup[], prior: ArenaMatchup[] | null | undefined): ArenaMatchup[] {
  if (!prior || !prior.length) return fresh;
  const priorById = new Map(prior.map((m) => [m.opponentId, m]));
  return fresh.map((m) => {
    const p = priorById.get(m.opponentId);
    if (p?.manuallyClaimed) return { ...m, manuallyClaimed: true, claimedAt: p.claimedAt ?? null };
    return m;
  });
}
