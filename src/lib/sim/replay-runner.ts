// Deterministic replay runner — the pure core of the visual replay.
//
// A `BattleRecipe` (replay-types.ts) captures everything needed to reproduce a
// battle: the format, the EXACT PRNG seed, both teams (in engine p1/p2 order),
// and every `makeChoices` argument each side committed (team preview + each
// turn, in order). Re-running the seeded engine with those pre-recorded choices
// reproduces the identical battle — no bot, no randomness of our own.
//
// This is what `/simulate?replay=<id>` will feed to the renderer, so we return
// the COMPLETE, uncompacted protocol log (`battle.log`) — every line the visual
// renderer needs — plus the engine winner.
//
// Browser-safe: only imports @pkmn/sim. Pure and deterministic.

import { Battle, Teams } from '@pkmn/sim';
import type { BattleRecipe } from './replay-types';

export interface ReplayResult {
  /** The COMPLETE, uncompacted @pkmn/sim protocol log for the replayed battle. */
  log: string[];
  /** Engine winner in recipe terms: 'p1' | 'p2' | 'draw'. */
  result: string;
}

// Default engine-side names, matching the Arena capture (`playGame` sets p1='A',
// p2='B'). Using the same names makes the replayed `|player|…` lines — and hence
// the whole protocol log — byte-identical to the original game. A recipe may
// override via `p1Name`/`p2Name` (e.g. a /simulate "You" vs "Bot" game).
const DEFAULT_P1_NAME = 'A';
const DEFAULT_P2_NAME = 'B';

/**
 * Faithfully re-play a battle from its recipe. Constructs a fresh seeded
 * `Battle`, sets both teams, and feeds the pre-recorded `makeChoices` args in
 * order until the battle ends or the choices run out. Deterministic: the same
 * recipe always yields the same log + result.
 *
 * Never throws — a malformed/exhausted/invalid choice stream stops the replay
 * cleanly and returns whatever protocol log was produced so far.
 */
export function runRecipe(recipe: BattleRecipe): ReplayResult {
  const p1Name = recipe?.p1Name || DEFAULT_P1_NAME;
  const p2Name = recipe?.p2Name || DEFAULT_P2_NAME;

  let bt: Battle;
  try {
    bt = new Battle({
      formatid: recipe.format as never,
      strictChoices: false,
      seed: recipe.seed as never,
    });
    bt.setPlayer('p1', { name: p1Name, team: Teams.unpack(Teams.pack(recipe.teams[0])) });
    bt.setPlayer('p2', { name: p2Name, team: Teams.unpack(Teams.pack(recipe.teams[1])) });
  } catch {
    // Couldn't even construct the battle — nothing to replay.
    return { log: [], result: 'draw' };
  }

  const logOf = () => ((bt as unknown as { log: string[] }).log || []).slice();
  const p1Choices = recipe?.choices?.p1 ?? [];
  const p2Choices = recipe?.choices?.p2 ?? [];
  const steps = Math.max(p1Choices.length, p2Choices.length);

  try {
    for (let i = 0; i < steps && !bt.ended; i++) {
      // A side that didn't act that step recorded '' — pass it through so the
      // engine advances exactly as it did live.
      const a = p1Choices[i] ?? '';
      const b = p2Choices[i] ?? '';
      bt.makeChoices(a, b);
    }
  } catch {
    // Malformed / out-of-sync choice — stop cleanly with the log so far.
    return { log: logOf(), result: winnerOf(bt, p1Name, p2Name) };
  }

  return { log: logOf(), result: winnerOf(bt, p1Name, p2Name) };
}

/** Map the engine's winner NAME back to the recipe's 'p1' | 'p2' | 'draw'. */
function winnerOf(bt: Battle, p1Name: string, p2Name: string): string {
  const w = bt.winner;
  if (w && w === p1Name) return 'p1';
  if (w && w === p2Name) return 'p2';
  return 'draw';
}
