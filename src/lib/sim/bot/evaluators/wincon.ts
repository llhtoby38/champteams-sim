// `winCon` JOINT evaluator — win-condition-aware, cross-slot positioning the
// per-slot evaluators can't see. The team's key attacker (its WIN CONDITION, from
// wincon.ts) wins games, so every teammate's per-turn job is to ENABLE and PROTECT
// it. Three rules, all deterministic, all KO-FIRST and capped BELOW the ~100 KO
// anchor so a guaranteed KO always wins:
//
//   2. TARGET PRIORITY — when an attacker KOs a foe that THREATENS our win
//      condition, reward removing THAT foe (Talonflame Brave-Birds the Sneasler
//      threatening Gardevoir rather than hitting something else). KO-first: the
//      bonus rides on an action that already KOs, so it only re-ranks KOs.
//   3A. PROTECT A THREATENED WIN CONDITION — value the win condition Protecting
//      WHILE its partner deals with the danger (partner attacks, not protects).
//   4. HELPING HAND — value the ally's ×1.5 boost by the KO lines it NEWLY crosses
//      (single-target KO, or spread foes it couldn't KO before); ~0 otherwise.
//
// (The redirection half of the win-condition play — Follow Me to free the win
//  condition — lives in the focusFire joint evaluator alongside the redirect rules.)

import type { Pokemon } from '@pkmn/sim';
import { toID } from '@pkmn/sim';
import type { JointEvaluator, EvalResult, BotContext, JointAction, SlotAction } from '../../types';
import { aliveFoes, isProtectMove, isImmuneTo, hpPct } from '../util';
import { estimateDamagePct } from './damage';
import { worstThreat } from './threat';
import { isWinCondition, foeThreatensWinCon } from '../wincon';
import { TUNING } from '../policy';

const SPREAD_TARGETS = new Set(['allAdjacent', 'allAdjacentFoes']);

/** Foe(s) a slot's move would hit (spread = both, else the chosen single target). */
function movedTargets(ctx: BotContext, sa: SlotAction, move: { target?: string }): Pokemon[] {
  const spread = SPREAD_TARGETS.has(move.target ?? '');
  if (spread) return aliveFoes(ctx.foe);
  if (sa.targetFoe != null) { const t = ctx.foe.active[sa.targetFoe]; return t && t.hp > 0 ? [t] : []; }
  return [];
}

/** Overall cap on this evaluator's contribution — kept BELOW the KO anchor (100)
 *  so the win-condition heuristics re-rank comparable actions but never fabricate
 *  more value than a genuine KO. */
const WINCON_CAP = 96;

export const winConEvaluator: JointEvaluator = {
  name: 'winCon',
  evaluate(ctx: BotContext, action: JointAction): EvalResult {
    const me = ctx.me;
    const actives = me.active;
    const wcs = actives.filter((p): p is Pokemon => !!p && p.hp > 0 && isWinCondition(p));
    if (!wcs.length) return { score: 0, reason: '' };

    const slotFor = (idx: number) => action.slots.find((s) => s.slot === idx) ?? null;
    let score = 0;
    const reasons: string[] = [];

    // --- Rule 2: TARGET PRIORITY — KO the foe that threatens our win condition ---
    // Reward any of our slots whose move KOs a foe that (per threat.ts) threatens a
    // live win condition. Rides an action that already KOs, so it never promotes a
    // non-KO over a KO; each threatening foe is credited once.
    const rewardedFoes = new Set<Pokemon>();
    for (const sa of action.slots) {
      if (sa.kind !== 'move' || !sa.moveId) continue;
      const self = actives[sa.slot];
      if (!self || self.hp <= 0) continue;
      const mv = self.battle.dex.moves.get(sa.moveId);
      if (!mv || mv.category === 'Status' || !mv.basePower) continue;
      const spread = SPREAD_TARGETS.has(mv.target);
      for (const t of movedTargets(ctx, sa, mv)) {
        if (rewardedFoes.has(t) || isImmuneTo(t, mv.type)) continue;
        if (estimateDamagePct(self, t, sa.moveId, spread) < hpPct(t)) continue; // must be a KO
        if (wcs.some((wc) => foeThreatensWinCon(t, wc))) {
          rewardedFoes.add(t);
          score += TUNING.winconThreatKO;
          reasons.push(`KOs ${t.name} — the threat to our win condition`);
        }
      }
    }

    // --- Rule 3A: PROTECT a THREATENED win condition while the partner CLEARS the
    // threat. The partner must be dealing with THE danger — a damaging move onto
    // the exact foe threatening the WC (not merely "doing something"; a redirect or
    // an off-target attack does NOT count, so this never rewards a wasted turn).
    for (const wc of wcs) {
      const idx = actives.indexOf(wc);
      const wcAction = slotFor(idx);
      if (!wcAction || !isProtectMove(wcAction.moveId)) continue;
      const threat = worstThreat(wc, ctx.foe);
      if (!threat || (!threat.isKO && !threat.superEffective)) continue;
      const threatFoe = threat.attacker;
      const partnerClears = action.slots.some((s) => {
        if (s.slot === idx || s.kind !== 'move' || !s.moveId) return false;
        const self = actives[s.slot];
        if (!self || self.hp <= 0) return false;
        const mv = self.battle.dex.moves.get(s.moveId);
        if (!mv || mv.category === 'Status' || !mv.basePower || isImmuneTo(threatFoe, mv.type)) return false;
        if (SPREAD_TARGETS.has(mv.target)) return true;                 // spread hits the threat
        return s.targetFoe != null && ctx.foe.active[s.targetFoe] === threatFoe; // aimed at the threat
      });
      if (partnerClears) {
        score += TUNING.winconProtect * (threat.isKO ? 1 : 0.5);
        reasons.push(`protects threatened win condition ${wc.name} while the partner clears the threat`);
      }
    }

    // --- Rule 4: HELPING HAND — value the ×1.5 boost by KO lines it newly crosses -
    for (const sa of action.slots) {
      if (sa.moveId !== 'helpinghand' || sa.targetAlly == null) continue;
      const ally = actives[sa.targetAlly];
      if (!ally || ally.hp <= 0) continue;
      const allyAction = slotFor(sa.targetAlly);
      if (!allyAction || allyAction.kind !== 'move' || !allyAction.moveId) continue;
      const mv = ally.battle.dex.moves.get(allyAction.moveId);
      if (!mv || mv.category === 'Status' || !mv.basePower) continue;
      const spread = SPREAD_TARGETS.has(mv.target);
      let newKOs = 0;
      for (const t of movedTargets(ctx, allyAction, mv)) {
        if (isImmuneTo(t, mv.type)) continue;
        const base = estimateDamagePct(ally, t, allyAction.moveId, spread);
        const need = hpPct(t);
        if (base < need && base * 1.5 >= need) newKOs++; // ×1.5 NEWLY crosses the KO line
      }
      if (newKOs > 0) {
        // Especially valuable when it pushes the WIN CONDITION over a KO.
        const mult = isWinCondition(ally) ? 1.5 : 1;
        score += TUNING.helpingHand * newKOs * mult;
        reasons.push(`Helping Hand lets ${ally.name} newly KO ${newKOs} foe(s)`);
      }
    }

    if (score <= 0) return { score: 0, reason: '' };
    return { score: Math.min(score, WINCON_CAP), reason: reasons.join('; ') };
  },
};
