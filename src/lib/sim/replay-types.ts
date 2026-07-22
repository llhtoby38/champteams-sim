// Battle replay recipe — the COMPACT, deterministic description of a battle.
//
// Simulate/Arena battles are fully deterministic given (teams + PRNG seed +
// both sides' per-turn choices), so we never persist the full turn-by-turn log.
// We store just this recipe; the client re-runs the engine from it to reproduce
// the battle exactly. Keep this file types-only (no engine imports) so both the
// sim and the API layer can depend on it cheaply.

import type { PokemonSet as SimSet } from '@pkmn/sim';

/** Bump when the recipe shape changes in a backwards-incompatible way. Stored
 *  as `v` on every recipe so old replays can be rejected/migrated. */
export const REPLAY_SCHEMA_VERSION = 1;

/** Which surface produced the replay. */
export type ReplaySource = 'arena' | 'simulate';

/**
 * Showdown PRNG seed. Modern sim uses a `sodium`/string seed; older gens use a
 * 4-tuple of numbers. Accept either so recipes round-trip whatever the engine
 * handed us.
 */
export type ReplaySeed = string | number[];

/**
 * The full, self-contained recipe for one battle. `teams[0]` = p1, `teams[1]` =
 * p2 (each 1–6 engine-ready sets). `choices` holds each side's ordered per-turn
 * Showdown choice strings (e.g. "move 1 2, switch 3"); replaying them against
 * the seeded engine reproduces the battle.
 */
export interface BattleRecipe {
  /** Schema version — must equal REPLAY_SCHEMA_VERSION. */
  v: number;
  /** Format id the battle was run under (e.g. "gen9championsvgc2026regmb"). */
  format: string;
  source: ReplaySource;
  seed: ReplaySeed;
  /** [p1 team, p2 team]. Each team is 1–6 engine sets. */
  teams: [SimSet[], SimSet[]];
  /** Ordered choice strings per side, one entry per turn committed. */
  choices: { p1: string[]; p2: string[] };
  /** Human-readable outcome, e.g. "p1", "p2", "tie", "You win", "Bot wins". */
  result: string;
  /** Optional display names for each side (fall back to a default in meta). */
  p1Name?: string;
  p2Name?: string;
}

/**
 * The denormalised, shareable metadata for a stored replay — everything a
 * preview card / share page needs without re-parsing the recipe. Mirrors the
 * `battle_replays` columns (minus `user_id`, which is never exposed).
 */
export interface ReplayMeta {
  id: string;
  format: string;
  source: ReplaySource;
  result: string;
  p1Name: string;
  p2Name: string;
  p1Species: string[];
  p2Species: string[];
  createdAt: string;
}

/** Species display names for one team (prefers `species`, falls back to `name`). */
function teamSpecies(team: SimSet[] | undefined): string[] {
  if (!Array.isArray(team)) return [];
  return team
    .map((s) => (s?.species || s?.name || '').trim())
    .filter((n): n is string => n.length > 0);
}

/** Derive the p1/p2 species arrays used for replay preview cards. */
export function recipeSpecies(recipe: BattleRecipe): { p1: string[]; p2: string[] } {
  return {
    p1: teamSpecies(recipe.teams?.[0]),
    p2: teamSpecies(recipe.teams?.[1]),
  };
}
