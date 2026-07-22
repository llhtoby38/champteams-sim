// `protect` evaluator — Protect is the backbone of VGC. Value it to dodge an
// incoming KO, to stall out Trick Room / Tailwind, or to scout — but punish
// using it twice in a row (Showdown's consecutive-protect fail chance).

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { isProtectMove, foeCanKO, hpPct } from '../util';

export const protectEvaluator: Evaluator = {
  name: 'protect',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || !isProtectMove(action.moveId)) return { score: 0, reason: '' };

    // Just protected last turn? It'll very likely fail — strongly discourage.
    if (self.volatiles['stall']) return { score: -70, reason: 'Protect would likely fail (used last turn)' };

    let score = 8; // a little baseline value (scout / safe)
    const reasons: string[] = [];

    // Dodging a kill is the headline use.
    const ko = foeCanKO(self, ctx.foe);
    if (ko.can) { score += 65; reasons.push(`blocks ${ko.by?.name}'s KO`); }
    else if (ko.pct >= 55) { score += 22; reasons.push('blocks heavy damage'); }

    // Stall speed control the opponent set, so it ticks away for free.
    const tr = ctx.battle.field.pseudoWeather['trickroom'];
    const myTailwind = ctx.me.sideConditions['tailwind'];
    const foeTailwind = ctx.foe.sideConditions['tailwind'];
    if (tr || foeTailwind) { score += 14; reasons.push('stalls their speed control'); }
    if (myTailwind) { score -= 6; } // our own tempo — usually want to press, not stall

    // Low HP + can't do much back -> protecting buys a turn.
    if (hpPct(self) <= 35 && !ko.can) { score += 6; }

    return { score, reason: reasons.join(', ') || 'Protect' };
  },
};
