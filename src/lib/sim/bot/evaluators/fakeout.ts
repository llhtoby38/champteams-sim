// `fakeOut` evaluator — Fake Out gives a free flinch the turn its user is fresh
// out. Worth a lot in VGC: it denies a foe its action (stops a setup / KO / Trick
// Room) and, crucially, buys the PARTNER a free turn to KO or set up. Only
// flinches on the user's first MOVE action after switching in — the engine gates
// it on `activeMoveActions`, not turns-on-field, so a mon that already moved once
// (even if it has only been out a single extra turn) can no longer Fake Out.
//
// KO-FIRST GUARANTEE (see `myCanKO` below): a flinch only DELAYS a foe, while a
// KO removes it permanently. So whenever THIS attacker can outright KO a live foe
// with a damaging move, we drop Fake Out's tempo bonus to a token value — that
// lets the damage evaluator's KO score (>=100) win cleanly. Fake Out therefore
// NEVER outscores a genuine KO, but DOES outscore a non-KO chip move when the
// flinched foe is a real threat.

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { spe, safeStat, bestDamageOn, aliveFoes, hpPct } from '../util';
import { isPriorityBlocked } from './damage';

export const fakeOutEvaluator: Evaluator = {
  name: 'fakeOut',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || action.moveId !== 'fakeout') return { score: 0, reason: '' };
    // Fake Out only flinches on the user's first move action after switching in.
    // The engine fails it once `activeMoveActions > 1`, and that counter is bumped
    // to 1 by this very move — so at choice time a mon that has ALREADY taken a
    // move action (activeMoveActions >= 1) can no longer Fake Out. `activeTurns`
    // does not track this (it counts every turn on the field, even flinched ones).
    if ((self.activeMoveActions ?? 0) >= 1) return { score: -20, reason: 'Fake Out no longer flinches' };
    const target = action.targetFoe != null ? ctx.foe.active[action.targetFoe] : null;
    if (!target || target.hp <= 0) return { score: 0, reason: '' };
    // Fake Out is +3 priority, so Queenly Majesty / Dazzling / Armor Tail on the
    // target's side blocks it entirely (it does nothing). Never value a blocked
    // Fake Out — the engine fails it and the turn is wasted.
    if (isPriorityBlocked(self, target, 'fakeout')) return { score: -20, reason: 'Fake Out blocked (Queenly Majesty / Dazzling)' };

    // --- KO-first guarantee ------------------------------------------------
    // If this attacker can outright KO a live foe with a damaging move THIS turn,
    // the flinch is strictly worse than removing that threat for good. Suppress
    // the tempo bonus to a token value so the KO attack (scored 100+ by `damage`)
    // dominates. (If Fake Out itself is the KO move, `damage` already scores it
    // 100+, so this token value simply rides along.) Encodes "never throw away a
    // genuine KO for a flinch" independent of the exact score scales.
    const canKO = aliveFoes(ctx.foe).some((f) => bestDamageOn(self, f) >= hpPct(f));
    if (canKO) return { score: 12, reason: 'Fake Out available (but a KO is — take the KO)' };

    // --- Base flinch value: deny the target its action ---------------------
    // Scales with the target's raw offensive threat — a flinch is worth more
    // against a hard-hitting foe. Capped low enough that the situational bonuses
    // below can never push Fake Out to the KO floor (100).
    const threat = Math.max(safeStat(target, 'atk'), safeStat(target, 'spa')) + spe(target);
    let score = 50 + Math.min(18, threat / 30); // ~50–68 base
    const reasons = [`Fake Out flinches ${target.name}`];

    // --- The textbook Fake Out: a faster foe about to land a big hit -------
    // If the target outspeeds our user AND could hit one of our actives hard,
    // denying that action this turn is premium tempo (an even/pressure spot).
    const faster = spe(target) >= spe(self);
    const targetHitsUsHard = ctx.me.active.some((m) => !!m && m.hp > 0 && bestDamageOn(target, m) >= 55);
    if (faster && targetHitsUsHard) { score += 12; reasons.push('denies a faster threat'); }
    else if (targetHitsUsHard) { score += 6; }

    // --- Team tempo: Fake Out to free up the partner -----------------------
    // The best Fake Outs buy the PARTNER a clean turn: it KOs a foe or sets up /
    // speed-controls while the flinched foe does nothing. Reward that explicitly.
    const partner = ctx.me.active.find((m): m is Pokemon => !!m && m.hp > 0 && m !== self);
    if (partner) {
      const partnerCanKO = aliveFoes(ctx.foe).some((f) => bestDamageOn(partner, f) >= hpPct(f));
      const partnerSetsUp = partner.moveSlots.some((ms) => {
        const mv = self.battle.dex.moves.get(ms.id);
        if (!mv || mv.category !== 'Status') return false;
        const b = mv.boosts;
        return mv.sideCondition === 'tailwind' || mv.pseudoWeather === 'trickroom' ||
          (!!b && ((b.atk ?? 0) > 0 || (b.spa ?? 0) > 0 || (b.spe ?? 0) > 0));
      });
      if (partnerCanKO) { score += 15; reasons.push('frees partner to KO'); }
      else if (partnerSetsUp) { score += 10; reasons.push('covers partner setup'); }
    }

    // Hard cap so a flinch can NEVER reach the damage KO floor (100). Belt-and-
    // suspenders on top of the `canKO` suppression above.
    score = Math.min(score, 88);
    return { score, reason: reasons.join(', ') };
  },
};
