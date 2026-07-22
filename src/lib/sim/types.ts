// Core types for Simulate Mode — the client-side VGC battle bot.
// See docs/SIMULATE-MODE.md for the architecture.

import type { Battle, Side, Pokemon } from '@pkmn/sim';

export type PlayerId = 'p1' | 'p2';
/** Difficulty ladder (weakest -> strongest). Only `champion` reads the player's
 *  locked move; each tier below loses rules and/or lookahead. */
export type Difficulty = 'pokeball' | 'greatball' | 'ultraball' | 'masterball' | 'champion';

/**
 * A single legal action for ONE active slot, expressed as a Showdown choice
 * fragment (e.g. "move 1 2", "move 4", "switch 3", "move 2 1 mega").
 * The bot enumerates these per slot, then combines slots into joint choices.
 */
export interface SlotAction {
  /** Which active slot this is for (0 = left, 1 = right). */
  slot: number;
  kind: 'move' | 'switch' | 'pass';
  /** Showdown choice fragment for this slot, e.g. "move 1 2" or "switch 3". */
  choice: string;
  // --- descriptive fields used by evaluators (so they don't re-parse) ---
  moveId?: string;
  moveName?: string;
  /** Resolved target: foe slot index (0/1), ally slot index, or null for spread/self. */
  targetFoe?: number | null;
  targetAlly?: number | null;
  mega?: boolean;
  /** For switches: the bench Pokemon index being switched in. */
  switchTo?: number;
  /** Remaining / max PP (for move buttons). */
  pp?: number;
  maxpp?: number;
}

/** A complete choice for the side this turn — one SlotAction per active slot. */
export interface JointAction {
  slots: SlotAction[];
  /** Combined Showdown choice string, e.g. "move 1 2, switch 3". */
  choice: string;
}

export interface EvalResult {
  score: number;
  reason: string;
}

/** Shared, read-only view the evaluators score against. */
export interface BotContext {
  battle: Battle;
  me: Side;
  foe: Side;
  difficulty: Difficulty;
  /** The opponent's locked-in choice this turn, if the difficulty grants it (impossible). */
  foeChoice?: JointAction | null;
}

/** An evaluator scores how good a single slot action is in the current context. */
export interface Evaluator {
  name: string;
  /** Higher = better. Reasons are surfaced in the battle log / debug. */
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult;
}

/** A joint evaluator scores the WHOLE turn's action (both slots together) —
 *  for cross-slot reasoning the per-slot evaluators can't see: focus-firing one
 *  foe, not double-protecting, spreading damage when both foes are KO-able. */
export interface JointEvaluator {
  name: string;
  evaluate(ctx: BotContext, action: JointAction): EvalResult;
}

export interface DifficultyConfig {
  /** Which per-slot evaluators are active. */
  evaluators: string[];
  /** Which joint (whole-turn) evaluators are active. */
  jointEvaluators: string[];
  /** Engine lookahead depth in turns (0 = static scoring). */
  lookahead: number;
  /**
   * Softmax sampling temperature over the scored candidate actions. `0` =
   * deterministic (always the best-scored action); larger = looser / more
   * human (frequently sub-optimal). Scores are normalized by their spread
   * before the softmax, so a given temperature behaves consistently regardless
   * of the raw score magnitudes. This is the primary difficulty knob for the
   * probabilistic ladder (Poké Ball … Master Ball); Champion uses `0`.
   */
  temperature: number;
  /**
   * Legacy hard random floor: probability of picking a random (non-best) action
   * outright. Superseded by `temperature` on the softmax tiers (set to 0 there);
   * kept for configs that want a flat random component independent of scores.
   */
  epsilon: number;
  /** Whether the bot may read the user's locked choice before committing. */
  perfectInfo: boolean;
}
