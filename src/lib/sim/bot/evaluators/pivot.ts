// `pivot` evaluator — the bot's SWITCHING brain, both DEFENSIVE and OFFENSIVE.
// The damage model never switches (a switch deals 0) and scores pivot MOVES by
// their chip alone, so without this the bot sits a doomed mon in and never clicks
// Parting Shot / U-turn to bring a check in. Both branches share one THREAT MODEL
// (threat.ts) and one KO-FIRST discipline.
//
//  • Capability 1 — DEFENSIVE SAFE SWITCH. Using the per-turn threat model, when
//    the active faces a super-effective or lethal hit it can't answer AND a bench
//    mon comes in safely (resists / immune, and isn't itself KO'd), value the
//    switch by the damage/KO AVOIDED × how safe the incoming mon is. This pairs
//    with the protect evaluator (which scores blocking that same KO), so the
//    "Protect this turn, switch to the safe pivot next" line emerges naturally.
//    KO-FIRST: never switch when the active can take a KO / win its exchange.
//    Anti-thrash: a small flat SWITCH_COST + reliance on lookahead keep it from
//    switching on a loop or into an equally-bad matchup.
//
//  • Capability 2 — PIVOT MOVES (Parting Shot / U-turn / Volt Switch / Flip Turn;
//    roles.ts PIVOT). Value them by the SAME safe-switch-in momentum (the best
//    teammate this pivot could bring vs the current threat) PLUS, for Parting
//    Shot, the -Atk/-SpA debuff it lands. Floored (finish-style) so a genuinely
//    good pivot beats a weak non-KO chip, but capped below the KO floor (100) and
//    suppressed when our side already secures a KO — a real KO always wins.

import type { Pokemon, Side } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { aliveFoes, bestDamageOn, hpPct, safeStat } from '../util';
import { isPivotMove } from '../roles';
import { selfSideCanKO, lateGameFactor, setupPivotInValue } from '../setup-payoff';
import { safeSwitchValue, hasStrongOffense, worstThreat, incomingSafety } from './threat';
import { TUNING } from '../policy';

/** Mild flat cost on ANY switch (anti-thrash): keeps the bot from switching for
 *  no reason, and lets a genuinely good safe-switch value clear it comfortably. */
const SWITCH_COST = -6;

/** Below the damage KO floor (100) — a real KO ALWAYS outscores a pivot. */
const PIVOT_CAP = 88;
/** A genuinely good pivot (real check brought in, or a real debuff landed) must
 *  clear a weak non-KO chip attack; the cap keeps it under the KO floor. */
const PIVOT_FLOOR = 42;

/** ESCAPE-A-DEAD-END momentum. When the active's own attacks are ALL resisted /
 *  weak chip (no super-effective or near-KO payoff — see `hasStrongOffense`), a
 *  pivot MOVE that brings in a teammate who BOTH survives the switch AND actually
 *  threatens a current foe (a real answer / a better matchup) is the stronger line
 *  than throwing another resisted chip. This is the "resisted Hydro Pump into
 *  Archaludon → Volt Switch to the check" call. Fully gated: 0 the moment the
 *  active threatens a foe well, the incoming would be KO'd on entry, or no bench
 *  mon meaningfully answers the foe — and KO-FIRST is handled before this runs. */
const ESCAPE_VALUE = 34;
/** How hard the incoming must hit a foe to count as a real answer: 0 credit at a
 *  weak ≤{@link ESCAPE_ANSWER_MIN}% chip, full at a ≥{@link ESCAPE_ANSWER_MAX}% hit. */
const ESCAPE_ANSWER_MIN = 35;
const ESCAPE_ANSWER_MAX = 80;
/** Survivability floor: even a check that gets chunked on the way in (but LIVES)
 *  is worth pivoting to, so safety only scales the credit within [FLOOR..1]. */
const ESCAPE_SURVIVE_FLOOR = 0.4;
/** Safety credited when NO live foe can even damage the active (nothing to dodge). */
const ESCAPE_NO_THREAT_SAFETY = 0.7;

/** Momentum from ESCAPING a dead-end matchup with a pivot move (see block comment).
 *  Per bench mon: it must not be KO'd on entry, and its value = how hard it answers
 *  the foe (`answerFactor`) × how safely it lands (`survive`). Max over the bench,
 *  scaled by {@link ESCAPE_VALUE}. Returns 0 when we still threaten a foe or no
 *  teammate is a live answer. */
function escapeMomentum(self: Pokemon, bench: Pokemon[], foe: Side): number {
  // Gate: if we still threaten a foe well (SE / near-KO), staying in is right.
  if (hasStrongOffense(self, foe)) return 0;
  const foes = aliveFoes(foe);
  if (!foes.length) return 0;
  const threat = worstThreat(self, foe);
  let best = 0;
  for (const b of bench) {
    const incHp = hpPct(b);
    if (incHp <= 0) continue;
    // Never pivot a teammate INTO a KO as it comes in.
    if (foes.some((f) => bestDamageOn(f, b) >= incHp)) continue;
    // Does it bring a BETTER MATCHUP — can it actually threaten a live foe?
    const answer = Math.max(0, ...foes.map((f) => bestDamageOn(b, f)));
    if (answer <= ESCAPE_ANSWER_MIN) continue;
    const answerFactor = Math.min(1, (answer - ESCAPE_ANSWER_MIN) / (ESCAPE_ANSWER_MAX - ESCAPE_ANSWER_MIN));
    // How safely it lands: resists/takes-little ⇒ higher; a living-but-chunked
    // check still clears the survive FLOOR. No incoming threat ⇒ a fixed midling.
    const safety = threat ? incomingSafety(b, threat, foe).safety : ESCAPE_NO_THREAT_SAFETY;
    const survive = ESCAPE_SURVIVE_FLOOR + (1 - ESCAPE_SURVIVE_FLOOR) * safety;
    best = Math.max(best, answerFactor * survive);
  }
  return ESCAPE_VALUE * best;
}

/** Abilities that block the Parting Shot debuff (stat-drop immunity or, for Good
 *  as Gold, all foe status moves). */
const DEBUFF_BLOCK = new Set(['clearbody', 'whitesmoke', 'fullmetalbody', 'goodasgold']);
/** Abilities that PUNISH a stat drop with a +2 boost — lowering their stats
 *  backfires (Defiant → +2 Atk, Competitive → +2 SpA). Classic Parting-Shot /
 *  Intimidate trap: never hand a Kingambit +2 Attack. */
const DEFIANT_PUNISH = new Set(['defiant', 'competitive']);

/** Score a pivot MOVE (Parting Shot / U-turn / …): momentum + Parting Shot debuff. */
function scorePivotMove(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
  const bench = ctx.me.pokemon.filter((p) => p !== self && !p.isActive && p.hp > 0 && !p.fainted);
  if (!bench.length) return { score: -8, reason: 'pivot move but no teammate to bring in' };

  // KO-FIRST: if our side already secures a KO this turn, take it — momentum can
  // wait. Token score so the damage evaluator's KO (>=100) wins cleanly.
  if (selfSideCanKO(self, ctx.me, ctx.foe)) return { score: 10, reason: 'pivot available (a KO is — take the KO)' };

  // (a) momentum: the best safe switch-in this pivot could bring vs the CURRENT
  //     opposing active threat (shared with Capability 1), OR — once speed control
  //     is up — bringing the benched PAYOFF in to cash it (Parting Shot → Blastoise
  //     under Trick Room). The KO-first guard above already deferred a KO, so this
  //     only fires when momentum is the right call.
  let momentum = 0;
  let bestName = '';
  for (const b of bench) {
    const v = Math.max(
      safeSwitchValue(self, b, ctx.foe).value,
      setupPivotInValue(self, b, ctx.me, ctx.foe, ctx.battle),
    );
    if (v > momentum) { momentum = v; bestName = b.species.name; }
  }

  // (a2) ESCAPE a dead-end matchup: even with no incoming SE/lethal threat to
  //      dodge and no held speed control to cash, if the active's attacks are all
  //      resisted/weak chip (no offensive payoff staying in) and a teammate comes
  //      in at least neutrally, the pivot is worth it for the momentum + better
  //      matchup. Gated + capped (see `escapeMomentum`) so it never fires when we
  //      threaten a foe well and never overpowers a real attack or a KO.
  const escape = escapeMomentum(self, bench, ctx.foe);
  if (escape > momentum) { momentum = escape; if (!bestName) bestName = 'a better matchup'; }

  // (b) Parting Shot debuff: -Atk/-SpA on the target — big defensive utility that
  //     scores 0 damage today, so it must be priced here explicitly. (Parting
  //     Shot lands the drop via an onHit handler, not move.boosts, so match by id.)
  let debuff = 0;
  let debuffed = '';
  if (action.moveId === 'partingshot') {
    const tgt = action.targetFoe != null ? ctx.foe.active[action.targetFoe] : aliveFoes(ctx.foe)[0];
    if (tgt && tgt.hp > 0) {
      if (DEBUFF_BLOCK.has(tgt.ability)) {
        // Clear Body / White Smoke / Full Metal Body / Good as Gold block BOTH
        // drops, so Parting Shot FAILS and the user does NOT switch out — a wasted
        // turn with no pivot. Don't use it.
        return { score: -18, reason: `Parting Shot fails vs ${tgt.name}'s ability (no drop, no switch out)` };
      }
      if (DEFIANT_PUNISH.has(tgt.ability)) {
        // Defiant / Competitive turn the -Atk/-SpA into a +2 boost for the target
        // (handing e.g. Kingambit +2 Attack). The pivot still happens, but the
        // "debuff" is actively harmful, so make it a strong penalty.
        debuff = -40;
        debuffed = `${tgt.name} (${tgt.ability} backfire — do not lower its stats)`;
      } else {
        debuff = 16 + Math.min(22, Math.max(safeStat(tgt, 'atk'), safeStat(tgt, 'spa')) / 8);
        debuffed = tgt.name;
      }
    }
  }

  let raw = momentum + debuff;
  if (raw <= 0) return { score: 0, reason: '' }; // no payoff — let the chip (damage eval) stand alone
  // Floor a genuinely good pivot above a weak chip; cap under the KO floor + late-game damp.
  if (momentum >= 18 || debuff >= 18) raw = Math.max(raw, PIVOT_FLOOR);
  const value = Math.min(raw * lateGameFactor(ctx.me), PIVOT_CAP) * TUNING.pivot;

  const bits: string[] = [];
  if (bestName) bits.push(`pivots into ${bestName} (checks the threat)`);
  if (debuffed) bits.push(`-Atk/-SpA on ${debuffed}`);
  return { score: value, reason: bits.join(', ') || 'pivot for momentum' };
}

export const pivotEvaluator: Evaluator = {
  name: 'pivot',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    // --- Capability 1: defensive SAFE SWITCH -------------------------------
    if (action.kind === 'switch' && action.switchTo != null) {
      const incoming = ctx.me.pokemon[action.switchTo - 1];
      if (!incoming || incoming.fainted || incoming.hp <= 0) return { score: 0, reason: '' };
      const { value } = safeSwitchValue(self, incoming, ctx.foe);
      // Bring the benched PAYOFF in to cash speed control we already hold (pivot the
      // slow Trick-Room nuke in once TR is up). KO-first: only when our side has no KO
      // to take this turn — a permanent KO beats a positional swap.
      const setupIn = selfSideCanKO(self, ctx.me, ctx.foe)
        ? 0 : setupPivotInValue(self, incoming, ctx.me, ctx.foe, ctx.battle);
      const total = value * TUNING.safeSwitch + setupIn;
      if (total <= 0) return { score: SWITCH_COST, reason: '' }; // mild bias against pointless switches
      const why = setupIn > value * TUNING.safeSwitch
        ? `pivots payoff ${incoming.species.name} in to cash our speed control`
        : `safe switch ${self.name} -> ${incoming.species.name} (dodges the hit, comes in resisting)`;
      return { score: total + SWITCH_COST, reason: why };
    }

    // --- Capability 2: pivot MOVES (momentum + Parting Shot debuff) ---------
    if (action.kind === 'move' && action.moveId && isPivotMove(action.moveId)) {
      return scorePivotMove(ctx, action, self);
    }

    return { score: 0, reason: '' };
  },
};
