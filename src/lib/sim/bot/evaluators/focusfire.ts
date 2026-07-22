// `focusFire` joint evaluator — cross-slot positioning the per-slot evaluators
// can't see: gang up to secure a KO neither attacker lands alone, spread out
// when both foes are already KO-able, and don't waste a turn double-protecting.

import type { Pokemon } from '@pkmn/sim';
import { toID } from '@pkmn/sim';
import type { JointEvaluator, EvalResult, BotContext, JointAction, SlotAction } from '../../types';
import { estimateDamagePct, } from './damage';
import { isProtectMove, isImmuneTo, hpPct, bestDamageOn } from '../util';
import { worstThreat } from './threat';
import { isWinCondition } from '../wincon';
import { TUNING } from '../policy';

const REDIRECT_MOVES = new Set(['followme', 'ragepowder']);

/** Value a REDIRECT (Follow Me / Rage Powder) when the partner is free to act
 *  behind it — the AIMED, positive half of the redirection rule. Two good cases:
 *   (a) the incoming hit is super-effective / lethal on the ally but the
 *       REDIRECTOR eats it far better (immune / resists / takes much less), so it
 *       trades the hit onto the sturdier body;
 *   (b) it guards a WIN-CONDITION (or setup) partner that ACTS behind it, buying
 *       that piece a safe turn to spread damage / set up.
 *  Capped below the KO anchor. Returns 0 when the redirect isn't specially good
 *  (the flat "redirection is fine" value is still supplied per-slot by support.ts). */
function redirectValue(ctx: BotContext, action: JointAction): EvalResult {
  const me = ctx.me;
  let value = 0;
  const bits: string[] = [];
  for (const rs of action.slots) {
    if (!rs.moveId || !REDIRECT_MOVES.has(toID(rs.moveId))) continue;
    const redirector = me.active[rs.slot];
    if (!redirector || redirector.hp <= 0) continue;
    for (let i = 0; i < me.active.length; i++) {
      const ally = me.active[i];
      if (!ally || ally.hp <= 0 || ally === redirector) continue;
      const t = worstThreat(ally, ctx.foe);
      if (!t || (!t.isKO && !t.superEffective)) continue;
      // (a) the redirector is the sturdier body for this hit.
      const dex = redirector.battle.dex;
      const redirectorSafer = isImmuneTo(redirector, t.moveType)
        || dex.getEffectiveness(t.moveType, redirector.getTypes()) < 0
        || bestDamageOn(t.attacker, redirector) < t.pct * 0.6;
      if (redirectorSafer) { value += TUNING.winconRedirect * 0.6; bits.push(`draws ${t.moveType} off ${ally.name}`); }
      // (b) it frees a win-condition partner that ACTS behind the redirect.
      const allyAction = action.slots.find((s) => s.slot === i);
      const allyActs = !!allyAction && allyAction.kind === 'move' && !isProtectMove(allyAction.moveId);
      if (allyActs && isWinCondition(ally)) { value += TUNING.winconRedirect; bits.push(`frees win condition ${ally.name}`); }
    }
  }
  if (value <= 0) return { score: 0, reason: '' };
  return { score: Math.min(value, TUNING.winconRedirect * 1.8), reason: bits.join(', ') };
}

function singleTargetDmg(ctx: BotContext, a: SlotAction): { foe: Pokemon; pct: number } | null {
  if (a.kind !== 'move' || !a.moveId || a.targetFoe == null) return null;
  const self = ctx.me.active[a.slot];
  const foe = ctx.foe.active[a.targetFoe];
  if (!self || !foe || foe.hp <= 0) return null;
  const move = self.battle.dex.moves.get(a.moveId);
  if (!move || move.category === 'Status' || !move.basePower) return null;
  if (isImmuneTo(foe, move.type)) return { foe, pct: 0 };
  return { foe, pct: estimateDamagePct(self, foe, a.moveId, false) };
}

/** An `allAdjacent` spread move (Earthquake, Discharge, Surf, Bulldoze...) also
 *  hits your OWN ally. Return the penalty for that self-damage — heavy if it KOs
 *  the ally — UNLESS the ally is immune to the move's type (Flying / Levitate /
 *  Air Balloon / immune typing) or is Protecting this turn. The foe-damage value
 *  is scored separately by `damage`, so summed with this the bot only clicks a
 *  self-hitting spread when the foe payoff outweighs hurting its partner (a double
 *  KO worth sacrificing a chipped ally still goes through). */
function spreadSelfDamage(ctx: BotContext, action: JointAction): { penalty: number; reason: string } {
  let penalty = 0;
  const bits: string[] = [];
  for (const s of action.slots) {
    if (s.kind !== 'move' || !s.moveId) continue;
    const user = ctx.me.active[s.slot];
    if (!user || user.hp <= 0) continue;
    const move = user.battle.dex.moves.get(s.moveId);
    if (!move || move.target !== 'allAdjacent' || move.category === 'Status' || !move.basePower) continue;
    // How much of the FOE payoff this `allAdjacent` spread throws away to immunity
    // (a Levitate / Flying / Air Balloon foe): if as many foes are immune as are
    // hit, the move barely pressures the opposing side while still hurting our own.
    let foesHit = 0;
    let foesImmune = 0;
    for (const f of ctx.foe.active) {
      if (!f || f.hp <= 0) continue;
      if (isImmuneTo(f, move.type)) foesImmune++;
      else foesHit++;
    }
    for (let i = 0; i < ctx.me.active.length; i++) {
      if (i === s.slot) continue;
      const ally = ctx.me.active[i];
      if (!ally || ally.hp <= 0) continue;
      if (isImmuneTo(ally, move.type)) continue; // Flying / Levitate / immune typing => safe
      const allyAction = action.slots.find((a) => a.slot === i);
      if (allyAction && isProtectMove(allyAction.moveId)) continue; // ally Protecting => safe
      const dmg = estimateDamagePct(user, ally, s.moveId, false);
      if (dmg <= 0) continue;
      if (dmg >= hpPct(ally)) { penalty += 75; bits.push(`KOs own ${ally.name}`); }
      else { penalty += Math.min(45, dmg * 0.55); bits.push(`hits own ${ally.name} ${Math.round(dmg)}%`); }
      // Self-hitting spread whose foe value is gutted by an immune foe (Earthquake
      // into a Levitator + your own ally): you damage your partner to hit no more
      // foes than a foe-only spread (Rock Slide) would — near-worthless. Extra dock
      // so the foe-sparing spread wins when the landed foe damage is comparable.
      if (foesImmune > 0 && foesHit <= foesImmune) { penalty += 40; bits.push(`spread wasted into immune foe`); }
    }
  }
  return { penalty, reason: bits.join(', ') };
}

export const focusFireEvaluator: JointEvaluator = {
  name: 'focusFire',
  evaluate(ctx: BotContext, action: JointAction): EvalResult {
    const protects = action.slots.filter((s) => isProtectMove(s.moveId)).length;
    if (protects >= 2) return { score: -24, reason: 'double Protect wastes the turn' };

    // Self-hitting spread (Earthquake etc.): penalize damaging/KOing your own ally
    // unless the ally is immune or Protecting. Summed with `damage`'s foe value,
    // so a genuine double-KO still goes through but a pointless self-KO doesn't.
    const selfDmg = spreadSelfDamage(ctx, action);
    if (selfDmg.penalty > 0) return { score: -selfDmg.penalty, reason: selfDmg.reason };

    // Fake Out freezes ONE foe so the PARTNER can act freely — attack or set up.
    // If the partner Protects with nothing actually threatening it, that enabling
    // value is wasted (it should pressure behind the Fake Out). If the partner IS
    // under a real (SE / lethal) threat, Protecting is a legit defensive turn, so
    // only penalize the no-threat "both slots do nothing productive" case.
    const fakeOut = action.slots.some((s) => s.moveId && toID(s.moveId) === 'fakeout');
    if (fakeOut && protects >= 1) {
      const idleProtect = action.slots.some((s) => {
        if (!isProtectMove(s.moveId)) return false;
        const p = ctx.me.active[s.slot];
        if (!p || p.hp <= 0) return false;
        const t = worstThreat(p, ctx.foe);
        return !t || (!t.isKO && !t.superEffective);
      });
      if (idleProtect) return { score: -16, reason: 'Fake Out frees the partner, but it Protects with no threat — pressure behind it instead' };
    }

    // Redirection (Follow Me / Rage Powder) only pays off when the PARTNER is
    // free to act behind it — attack or set up safely. If the partner is
    // Protecting, the redirect is guarding a Pokemon that's doing nothing, so
    // the whole turn is wasted (the partner should attack behind the redirect
    // instead). Penalize on par with the double-Protect case. Otherwise, credit a
    // GOOD redirect: one that trades a hit onto the sturdier body or frees the win
    // condition to act (redirectValue).
    const redirects = action.slots.filter((s) => s.moveId && REDIRECT_MOVES.has(toID(s.moveId))).length;
    if (redirects >= 1) {
      if (protects >= 1) return { score: -22, reason: 'redirection wasted — partner is Protecting, not acting behind it' };
      return redirectValue(ctx, action);
    }

    const hits = action.slots.map((s) => singleTargetDmg(ctx, s)).filter((x): x is { foe: Pokemon; pct: number } => !!x);
    if (hits.length < 2) return { score: 0, reason: '' };

    const [a, b] = hits;
    if (a.foe === b.foe) {
      // Both into one foe — only worth it if it takes BOTH to kill.
      const need = hpPct(a.foe);
      const combined = a.pct + b.pct;
      if (a.pct >= need || b.pct >= need) return { score: -18, reason: 'overkill — one hit already KOs, spread instead' };
      if (combined >= need) return { score: 48, reason: `focus-fire KOs ${a.foe.name}` };
      return { score: 6, reason: 'focus-fire pressure' };
    }

    // Different foes — reward when each meaningfully threatens its target.
    const bothKO = a.pct >= hpPct(a.foe) && b.pct >= hpPct(b.foe);
    if (bothKO) return { score: 40, reason: 'double KO — one on each foe' };
    return { score: 8, reason: 'spreads pressure across both foes' };
  },
};
