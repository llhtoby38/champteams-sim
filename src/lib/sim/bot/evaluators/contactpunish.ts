// `contactPunish` evaluator — small penalty for making CONTACT with a target
// that punishes it (Rocky Helmet, Rough Skin / Iron Barbs, Flame Body / Static).
// Modest so it only tips ties toward a non-contact move / different target — a
// guaranteed KO (~+100) still goes through.

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { foeTargetsOf } from '../util';

// Guaranteed chip on contact.
const CHIP_ABILITY = new Set(['roughskin', 'ironbarbs']);
const CHIP_ITEM = new Set(['rockyhelmet']);
// Status-on-contact (chance, but can be crippling).
const STATUS_ABILITY = new Set(['flamebody', 'static', 'poisonpoint', 'effectspore', 'cottondown', 'gooey', 'tanglinghair']);

export const contactPunishEvaluator: Evaluator = {
  name: 'contactPunish',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || !action.moveId) return { score: 0, reason: '' };
    const move = self.battle.dex.moves.get(action.moveId);
    if (!move || !move.flags?.contact) return { score: 0, reason: '' };
    if (self.item === 'protectivepads') return { score: 0, reason: '' };

    // Kept small on purpose: a tie-breaker toward a non-contact move, never
    // enough to pass up real damage or a KO.
    let penalty = 0;
    for (const t of foeTargetsOf(ctx.foe, action, move)) {
      if (CHIP_ABILITY.has(t.ability) || CHIP_ITEM.has(t.item)) penalty -= 7;
      else if (STATUS_ABILITY.has(t.ability)) penalty -= 5;
    }
    return penalty ? { score: penalty, reason: 'contact into a punisher' } : { score: 0, reason: '' };
  },
};
