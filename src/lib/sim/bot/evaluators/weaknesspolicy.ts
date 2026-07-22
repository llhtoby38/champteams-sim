// `weaknessPolicy` evaluator — avoid arming a Weakness Policy. A super-effective
// hit that DOESN'T KO hands the holder +2 Atk / +2 SpA. Penalize that case (but
// not if the hit KOs — a dead Pokémon never gets the boost).

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { estimateDamagePct } from './damage';
import { foeTargetsOf, hpPct } from '../util';

const SPREAD = new Set(['allAdjacent', 'allAdjacentFoes']);

export const weaknessPolicyEvaluator: Evaluator = {
  name: 'weaknessPolicy',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || !action.moveId) return { score: 0, reason: '' };
    const move = self.battle.dex.moves.get(action.moveId);
    if (!move || move.category === 'Status' || !move.basePower) return { score: 0, reason: '' };
    const spread = SPREAD.has(move.target);

    let penalty = 0;
    for (const t of foeTargetsOf(ctx.foe, action, move)) {
      if (t.item !== 'weaknesspolicy') continue;
      if (self.battle.dex.getEffectiveness(move.type, t.getTypes()) <= 0) continue; // not SE
      const dmg = estimateDamagePct(self, t, action.moveId!, spread);
      if (dmg < hpPct(t)) penalty -= 30; // SE but survives -> WP armed
    }
    return penalty ? { score: penalty, reason: 'would arm Weakness Policy' } : { score: 0, reason: '' };
  },
};
