// THREAT MODEL + SAFE SWITCH-IN — the shared engine behind the bot's switching
// brain (pivot.ts). Static damage scoring only sees the value of OUR move; it has
// no notion of what's about to hit US, so a doomed mon sits in and dies and a
// pivot that dodges a KO is invisible. These helpers price the INCOMING side:
//   • a per-turn THREAT MODEL for a mon — the worst hit each opposing active can
//     land on it next turn (max %, is-it-a-KO, is-it-super-effective, its type);
//   • the SAFE SWITCH-IN value — how much damage/KO we AVOID by pivoting a doomed
//     mon out for a bench mon that resists / is immune and isn't itself KO'd.
// Shared by Capability 1 (defensive switch) and Capability 2 (pivot-move
// momentum) in pivot.ts. All deterministic, weather-aware (rides estimateDamagePct
// / bestDamageOn), dependency-light.

import type { Pokemon, Side } from '@pkmn/sim';
import { aliveFoes, isImmuneTo, hpPct, bestDamageOn } from '../util';
import { estimateDamagePct } from './damage';

const SPREAD_TARGETS = new Set(['allAdjacent', 'allAdjacentFoes']);

export interface Threat {
  /** The opposing active that lands this hit. */
  attacker: Pokemon;
  /** Best % of the defender's MAX hp it deals with its best damaging move. */
  pct: number;
  /** Does that hit KO the defender at its CURRENT hp? */
  isKO: boolean;
  /** Is that best move super-effective on the defender? */
  superEffective: boolean;
  /** Type of that best move — the threat's main STAB / coverage we'd switch on. */
  moveType: string;
}

/** Best damaging move `attacker` has vs `defender`: its %, type and SE flag.
 *  Skips moves `defender` is immune to; weather-aware via estimateDamagePct. */
function bestMoveVs(attacker: Pokemon, defender: Pokemon): { pct: number; type: string; se: boolean } {
  let best = 0;
  let type = '';
  let se = false;
  const dex = attacker.battle.dex;
  for (const ms of attacker.moveSlots) {
    const move = dex.moves.get(ms.id);
    if (!move || move.category === 'Status' || !move.basePower) continue;
    if (isImmuneTo(defender, move.type)) continue;
    const spread = SPREAD_TARGETS.has(move.target);
    const pct = estimateDamagePct(attacker, defender, ms.id, spread);
    if (pct > best) {
      best = pct;
      type = move.type;
      se = dex.getEffectiveness(move.type, defender.getTypes()) > 0;
    }
  }
  return { pct: best, type, se };
}

/** The threat a SPECIFIC attacker poses to a SPECIFIC defender: its best hit's %,
 *  type, SE flag, and whether it KOs at current hp. Unlike `worstThreat` this is
 *  AIMED — used by the win-condition rules to ask "does THIS foe threaten our win
 *  condition?" so the bot can bias its KO onto that exact foe. */
export function attackerThreatOn(attacker: Pokemon, defender: Pokemon): Threat {
  const bm = bestMoveVs(attacker, defender);
  return { attacker, pct: bm.pct, isKO: bm.pct >= hpPct(defender), superEffective: bm.se, moveType: bm.type };
}

/** A near-KO hit is a real reason to stay in even off-type — this is the "the
 *  active still threatens the foe well" bar (task: don't pivot away from a mon we
 *  pressure). % of the foe's MAX hp. */
const STRONG_HIT = 50;

/** Does `active` have a real OFFENSIVE PAYOFF staying in against the current live
 *  foes — a SUPER-EFFECTIVE hit or a near-KO (>= {@link STRONG_HIT}% of a foe's
 *  max hp) on SOME foe? When FALSE, every attack it has is a resisted / neutral
 *  chip well short of a KO: staying in wastes the turn, so trading it for a pivot's
 *  momentum + a better matchup is the stronger line (the exact "resisted Hydro Pump
 *  vs Volt Switch" call). Used only to GATE the pivot-move escape bonus — it never
 *  suppresses a KO (the damage evaluator's KO floor already wins outright). */
export function hasStrongOffense(active: Pokemon, foe: Side, strongHit: number = STRONG_HIT): boolean {
  for (const f of aliveFoes(foe)) {
    const bm = bestMoveVs(active, f);
    if (bm.se || bm.pct >= strongHit) return true;
  }
  return false;
}

/** The worst incoming hit on `defender` from the live opposing actives — the
 *  per-turn THREAT MODEL. `null` when no live foe can damage it. */
export function worstThreat(defender: Pokemon, foe: Side): Threat | null {
  let worst: Threat | null = null;
  for (const f of aliveFoes(foe)) {
    const bm = bestMoveVs(f, defender);
    if (bm.pct <= 0) continue;
    if (!worst || bm.pct > worst.pct) {
      worst = { attacker: f, pct: bm.pct, isKO: bm.pct >= hpPct(defender), superEffective: bm.se, moveType: bm.type };
    }
  }
  return worst;
}

/** Safety of bringing `incoming` in on `threat`: a 0..1 factor (1 = immune /
 *  near-unscathed, 0 = gets KO'd) plus a validity flag. INVALID (and 0) when
 *  `incoming` is ITSELF KO'd by ANY live foe — never switch into an equally-dead
 *  matchup. The 0..1 factor rewards the classic type-based switch-in: immune to
 *  or resisting the threat's main move type on top of simply taking little. */
export function incomingSafety(incoming: Pokemon, threat: Threat, foe: Side): { safety: number; valid: boolean } {
  const incHp = hpPct(incoming);
  if (incHp <= 0) return { safety: 0, valid: false };
  // Never switch into a mon ANY live foe also KOs.
  for (const f of aliveFoes(foe)) if (bestDamageOn(f, incoming) >= incHp) return { safety: 0, valid: false };

  const takes = bestDamageOn(threat.attacker, incoming);
  const dex = incoming.battle.dex;
  let typeBonus = 0;
  if (isImmuneTo(incoming, threat.moveType)) typeBonus = 0.45;                                   // the textbook switch
  else if (dex.getEffectiveness(threat.moveType, incoming.getTypes()) < 0) typeBonus = 0.22;     // resists
  const base = 1 - Math.min(1, takes / incHp);
  return { safety: Math.max(0, Math.min(1, base * 0.78 + typeBonus)), valid: true };
}

/** Value of pivoting the active OUT and `incoming` IN to dodge its worst current
 *  threat. 0 unless the active faces a SUPER-EFFECTIVE or LETHAL hit it can't
 *  answer — KO-FIRST: if the active can KO the attacker back (win the exchange)
 *  or KO any live foe this turn, retreating is wrong, so value is 0. Otherwise:
 *  bigger avoided hit × safer incoming ⇒ higher value. Never rewards switching
 *  into a mon that's also KO'd (via incomingSafety). Deterministic; the shared
 *  core of both switching capabilities. */
export function safeSwitchValue(active: Pokemon, incoming: Pokemon, foe: Side): { value: number; threat: Threat | null } {
  const threat = worstThreat(active, foe);
  if (!threat) return { value: 0, threat: null };
  if (!threat.isKO && !threat.superEffective) return { value: 0, threat };
  // KO-first: kill it / win the exchange instead of retreating.
  if (bestDamageOn(active, threat.attacker) >= hpPct(threat.attacker)) return { value: 0, threat };
  if (aliveFoes(foe).some((f) => bestDamageOn(active, f) >= hpPct(f))) return { value: 0, threat };

  const { safety, valid } = incomingSafety(incoming, threat, foe);
  if (!valid || safety <= 0) return { value: 0, threat };
  // How bad is the hit we dodge? Dodging a KO is worth most (parity with Protect
  // blocking that same KO — switching to a wall is at least as good as stalling);
  // a big SE hit next. Kept below the damage KO floor (100) so a real KO wins.
  const dodged = threat.isKO
    ? 66 + Math.min(22, (threat.pct - 100) * 0.4)
    : 28 + Math.min(34, threat.pct * 0.4);
  return { value: dodged * safety, threat };
}
