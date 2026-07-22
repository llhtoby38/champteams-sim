// `immunity` evaluator — heavily penalize attacking into a target that's immune
// (type chart, absorbing ability like Levitate/Flash Fire, or Air Balloon).
// Without this the bot will happily Earthquake a Levitator for zero effect.

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { isImmuneTo, foeTargetsOf } from '../util';

export const immunityEvaluator: Evaluator = {
  name: 'immunity',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || !action.moveId) return { score: 0, reason: '' };
    const move = self.battle.dex.moves.get(action.moveId);
    if (!move || move.category === 'Status' || !move.basePower) return { score: 0, reason: '' };

    const targets = foeTargetsOf(ctx.foe, action, move);
    if (!targets.length) return { score: 0, reason: '' };

    const immune = targets.filter((t) => isImmuneTo(t, move.type));
    if (!immune.length) return { score: 0, reason: '' };

    // Every target it would hit is immune → the move does literally nothing.
    if (immune.length === targets.length) return { score: -120, reason: `${move.name} is absorbed (immune)` };

    // A SPREAD move with SOME (not all) targets immune is partly wasted — e.g.
    // Earthquake into a Levitator + a grounded foe only really hits one of two.
    // Dock per immune target so the bot prefers a spread that hits everything
    // (Rock Slide vs Earthquake) when the landed damage is otherwise comparable.
    // Single-target moves can never reach here (one target ⇒ allImmune above).
    return { score: -30 * immune.length, reason: `${move.name} wasted on immune ${immune.map((t) => t.name).join(', ')}` };
  },
};
