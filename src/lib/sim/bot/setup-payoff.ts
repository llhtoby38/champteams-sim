// Payoff models for DELAYED-value moves — speed control (Tailwind / Trick Room)
// and screens (Reflect / Light Screen / Aurora Veil). Static evaluation only sees
// IMMEDIATE value, so these moves get under-clicked: their worth is FORWARD (a
// Tailwind = several turns of doubled Speed) and CONDITIONAL on whether your team
// can actually cash it in. These helpers turn "flat number" into "how much does
// this state help MY live mons vs the CURRENT foes", and are shared by:
//   • support.ts  — value the ACT of SETTING the move (state not up yet)
//   • policy.ts   — credit the STATE in evaluatePosition so lookahead sees payoff
// All deterministic (no RNG), dependency-light.

import type { Pokemon, Side } from '@pkmn/sim';
import { toID } from '@pkmn/sim';
import { aliveFoes, spe, bestDamageOn, isImmuneTo, hpPct } from './util';
import { estimateDamagePct } from './evaluators/damage';
import { hasPivotRole } from './roles';

/** % damage below which an attacker isn't "meaningfully" pressuring a foe — a
 *  speed flip only matters if the newly-faster mon actually threatens it. */
const MEANINGFUL_DMG = 28;

// ---------------------------------------------------------------------------
// WEATHER — payoff of rain / sun (and, for completeness, sand / snow). Weather
// is GLOBAL (not per-side): the benefit accrues to whichever side has the
// abusers, so payoff is "how much do OUR live mons gain from this weather".
// Mirrors the Tailwind/Trick Room model: Swift-Swim-style speed doubling that
// flips a slower attacker faster + rain-boosted Water / sun-boosted Fire offense
// + mitigation of the foe's boosted-opposing type.
// ---------------------------------------------------------------------------

export type WeatherCat = 'rain' | 'sun' | 'sand' | 'snow';

/** Abilities that DOUBLE Speed under their weather (the classic weather-abuse
 *  speed engine). `getStat('spe')` reflects the ×2 only while that weather is
 *  ACTIVE; when the weather is NOT up yet (the SET-payoff case) it returns the
 *  base Speed, so that path multiplies by 2 itself. */
const SPEED_ABILITY: Record<string, WeatherCat> = {
  swiftswim: 'rain', chlorophyll: 'sun', sandrush: 'sand', slushrush: 'snow',
};

/** The move type each weather BOOSTS ×1.5 (offense). Sand/Snow boost no type. */
const BOOST_TYPE: Partial<Record<WeatherCat, string>> = { rain: 'Water', sun: 'Fire' };

/** The move type each weather HALVES — the foe's threat we mitigate by setting it. */
const OPP_TYPE: Partial<Record<WeatherCat, string>> = { rain: 'Fire', sun: 'Water' };

/** Normalize a move.weather / field-weather id to a weather category (or null). */
export function weatherCategory(w: string | null | undefined): WeatherCat | null {
  const id = toID(w ?? '');
  if (id === 'raindance' || id === 'primordialsea') return 'rain';
  if (id === 'sunnyday' || id === 'desolateland') return 'sun';
  if (id === 'sandstorm') return 'sand';
  if (id === 'snow' || id === 'snowscape' || id === 'hail') return 'snow';
  return null;
}

/** Best UN-boosted % damage `attacker` can land on `defender` with a move of a
 *  specific type — used to price the offense a weather would boost before it's up. */
function bestTypeDamageOn(attacker: Pokemon, defender: Pokemon, type: string): number {
  let best = 0;
  for (const ms of attacker.moveSlots) {
    const move = attacker.battle.dex.moves.get(ms.id);
    if (!move || move.category === 'Status' || !move.basePower || move.type !== type) continue;
    if (isImmuneTo(defender, move.type)) continue;
    const spread = move.target === 'allAdjacent' || move.target === 'allAdjacentFoes';
    best = Math.max(best, estimateDamagePct(attacker, defender, ms.id, spread));
  }
  return best;
}

/** Our live active Pokémon. */
export const liveActives = (side: Side): Pokemon[] =>
  side.active.filter((p): p is Pokemon => !!p && p.hp > 0);

const aliveCount = (side: Side): number => side.pokemon.filter((p) => p.hp > 0).length;

/** Late-game damping for SETTING setup: with few of OUR mons left there's less
 *  time to cash a delayed payoff, so setup is worth gently less. */
export function lateGameFactor(me: Side): number {
  const n = aliveCount(me);
  return n >= 4 ? 1 : n === 3 ? 0.85 : n === 2 ? 0.62 : 0.4;
}

/** Per-attacker value of flipping it ahead of a foe it can meaningfully hit:
 *  a floor for the flip itself (the tempo of simply moving first) + a slope on
 *  how hard it hits (20..60). The floor matters — even a 30% hitter that now
 *  moves FIRST and pressures/KOs is worth setting speed control for. */
const flipValue = (dmg: number): number => 20 + Math.min(40, dmg * 0.5);

/** Does our side (optionally led by `actor`) currently KO a live foe? Used for
 *  the KO-first rule: a permanent KO must never lose to delayed setup. */
export function selfSideCanKO(actor: Pokemon | null | undefined, me: Side, foe: Side): boolean {
  const foes = aliveFoes(foe);
  const mons = actor ? [actor, ...liveActives(me).filter((m) => m !== actor)] : liveActives(me);
  return mons.some((m) => foes.some((f) => bestDamageOn(m, f) >= (f.maxhp ? (f.hp / f.maxhp) * 100 : 0)));
}

/** getStat that never throws (some pinch/booster abilities read a null active
 *  move during out-of-turn probing); falls back to the stored stat. Works for
 *  BENCH mons too — needed to judge speed control for the whole team. */
function statSafe(p: Pokemon, stat: 'atk' | 'spa' | 'spe'): number {
  try { return p.getStat(stat); } catch { return p.storedStats[stat]; }
}

/** A mon's offensive stat (better of Atk / SpA) — the gate for "is this a real
 *  payoff worth setting / bringing in under speed control", not incidental bulk. */
const offenseOf = (p: Pokemon): number => Math.max(statSafe(p, 'atk'), statSafe(p, 'spa'));

/** Min offense for a BENCHED mon to count as the speed-control payoff. High enough
 *  that only a real attacker (the slow nuke you set Trick Room to bring in, the fast
 *  sweeper that wants Tailwind) pulls the setter toward setting it — not a slow
 *  support piece. */
const BENCH_PAYOFF_OFFENSE = 95;

/** A benched payoff needs a turn to pivot in before it cashes the speed control, so
 *  its contribution to SETTING the move is discounted vs an active beneficiary. */
const BENCH_SETUP_DISCOUNT = 0.7;

/** Our live BENCHED attackers strong enough to be the payoff speed control exists
 *  for (the slow nuke that pivots in under Trick Room; the sweeper that wants
 *  Tailwind). Excludes the actives — callers already sum those. */
function benchPayoffs(me: Side): Pokemon[] {
  return me.pokemon.filter((p) => p.hp > 0 && !p.isActive && !p.fainted && offenseOf(p) >= BENCH_PAYOFF_OFFENSE);
}

/** Would speed control help ANY of our live mons — i.e. do we have a live
 *  ATTACKER (active or benched) that is currently outsped by (or tied with) a
 *  live foe? Tailwind speeds such a mon up; Trick Room flips it ahead. This is
 *  the broad "is speed control worth a turn at all" gate a DEDICATED setter
 *  needs: it fires for a slow bench sweeper that will switch in, and for an
 *  active partner the per-active flip payoff skips (foe >2× its Speed, or it
 *  hits below the meaningful-damage threshold). It is FALSE only when our whole
 *  team already outspeeds every live foe — then speed control is redundant. */
export function hasOutspedAttacker(me: Side, foe: Side): boolean {
  const foes = aliveFoes(foe);
  if (!foes.length) return false;
  let fastestFoe = 0;
  for (const f of foes) fastestFoe = Math.max(fastestFoe, statSafe(f, 'spe'));
  for (const p of me.pokemon) {
    if (p.hp <= 0) continue;
    const off = Math.max(statSafe(p, 'atk'), statSafe(p, 'spa'));
    if (off >= 90 && statSafe(p, 'spe') <= fastestFoe) return true; // a real attacker gets outsped
  }
  return false;
}

// ---------------------------------------------------------------------------
// SETTING payoff — state is NOT up yet, so spe() is the un-modified Speed.
// ---------------------------------------------------------------------------

/** Value of SETTING Tailwind: how many of our live attackers it flips from
 *  *slower than a foe they can meaningfully damage* to *faster* (they'd move
 *  first and pressure/KO), weighted by each such attacker's offensive threat.
 *  Big when we're fast hard-hitters getting outsped; ~0 when we're already
 *  faster or our mons are weak/passive. */
export function tailwindSetPayoff(me: Side, foe: Side): number {
  const foes = aliveFoes(foe);
  const tailwindFlip = (m: Pokemon): number => {
    const myS = spe(m);
    let best = 0;
    for (const f of foes) {
      const fS = spe(f);
      if (myS <= fS && myS * 2 > fS) {            // slower now, faster with Tailwind
        const dmg = bestDamageOn(m, f);
        if (dmg >= MEANINGFUL_DMG) best = Math.max(best, flipValue(dmg));
      }
    }
    return best;
  };
  let value = 0;
  for (const m of liveActives(me)) value += tailwindFlip(m);
  // The payoff is often BENCHED — you set Tailwind to bring the sweeper it speeds up
  // in next turn. Credit those (discounted, they need a turn to pivot in) so a
  // dedicated setter values the move for its whole team, not just what's on the field.
  for (const m of benchPayoffs(me)) value += tailwindFlip(m) * BENCH_SETUP_DISCOUNT;
  return value;
}

/** Value of SETTING Trick Room — the inverse: how many of our SLOW, hard-hitting
 *  mons become effectively faster than the foes once Speed is reversed. */
export function trickroomSetPayoff(me: Side, foe: Side): number {
  const foes = aliveFoes(foe);
  const trFlip = (m: Pokemon): number => {
    const myS = spe(m);
    let best = 0;
    for (const f of foes) {
      if (myS < spe(f)) {                          // slower now ⇒ faster under TR
        const dmg = bestDamageOn(m, f);
        if (dmg >= MEANINGFUL_DMG) best = Math.max(best, flipValue(dmg));
      }
    }
    return best;
  };
  let value = 0;
  for (const m of liveActives(me)) value += trFlip(m);
  // The Trick Room payoff is almost always a BENCHED slow nuke (Blastoise behind a
  // fast lead) you set TR to pivot in. Credit those (discounted, they need a turn to
  // come in) so the enabler reliably sets TR for the sweeper waiting in the back —
  // the exact "set TR, then pivot the payoff in" plan the bot must execute.
  for (const m of benchPayoffs(me)) value += trFlip(m) * BENCH_SETUP_DISCOUNT;
  return value;
}

/** Value of SETTING a screen — by how much incoming damage it blunts. Reflect
 *  blunts physical, Light Screen special, Aurora Veil both. Scales with the
 *  foes' offensive threat in that category, plus a bonus when a fragile BENCH
 *  mon can pivot in safely behind it (screens set up a future safe switch), and
 *  a further bonus when the SETTER itself is a pivot (Parting Shot / U-turn) — it
 *  can screen this turn and bring that fragile teammate in behind the screen next
 *  turn (the screen-then-Parting-Shot line), so the screen directly protects the
 *  incoming pivot. `setter` is optional (callers that don't know it get the plain
 *  fragile-bench credit). */
export function screenSetPayoff(
  me: Side,
  foe: Side,
  kind: 'reflect' | 'lightscreen' | 'auroraveil',
  setter?: Pokemon,
): number {
  const foes = aliveFoes(foe);
  if (!foes.length) return 0;
  let threat = 0;
  for (const f of foes) {
    const s = kind === 'reflect' ? statSafe(f, 'atk')
      : kind === 'lightscreen' ? statSafe(f, 'spa')
        : Math.max(statSafe(f, 'atk'), statSafe(f, 'spa'));
    threat = Math.max(threat, s);
  }
  // ~0 at a weak (95) attacking stat, up to ~48 at a monstrous (191) one.
  let value = Math.max(0, Math.min(48, (threat - 95) * 0.5));
  if (value <= 0) return 0;
  // A fragile benched mon gains a safe pivot behind the screen — real extra value.
  const fragileBench = me.pokemon.some(
    (p) => p.hp > 0 && !p.isActive && (p.getStat('def') + p.getStat('spd')) <= 210,
  );
  if (fragileBench) {
    value += 14;
    // Screen-then-pivot: the setter can execute the pivot line to protect the
    // incoming teammate behind the screen it just set.
    if (setter && hasPivotRole(setter)) value += 8;
  }
  return value;
}

/** Extra value of a weather-boosted attack: a floor for unlocking the boost + a
 *  slope on how hard the (un-boosted) move already hits — a Water move that
 *  already dents becomes a KO under rain. Same shape/scale as `flipValue`. */
const boostValue = (dmg: number): number => 15 + Math.min(40, dmg * 0.5);

/** Value of SETTING a weather (it is NOT up yet, so spe() is un-modified). Sums,
 *  per live active mon, the best of: (a) a Swift-Swim/Chlorophyll-style ×2 Speed
 *  flip from *slower than a foe it can hit* to *faster*; (b) its rain-boosted
 *  Water / sun-boosted Fire offense. Then adds mitigation of the foe's
 *  boosted-opposing threat (rain halves foe Fire, sun halves foe Water). Big for
 *  a real rain/sun team, ~0 when nothing on our side abuses it. */
export function weatherSetPayoff(me: Side, foe: Side, cat: WeatherCat): number {
  const foes = aliveFoes(foe);
  if (!foes.length) return 0;
  const boostType = BOOST_TYPE[cat];
  let value = 0;
  for (const m of liveActives(me)) {
    let best = 0;
    // (a) weather Speed doubling flips a slower attacker ahead of a foe it hits.
    if (SPEED_ABILITY[m.ability] === cat) {
      const myS = spe(m);
      for (const f of foes) {
        const fS = spe(f);
        if (myS <= fS && myS * 2 > fS) {          // slower now, faster with the ×2
          const dmg = bestDamageOn(m, f);
          if (dmg >= MEANINGFUL_DMG) best = Math.max(best, flipValue(dmg));
        }
      }
    }
    // (b) rain-boosted Water / sun-boosted Fire STAB or coverage.
    if (boostType) {
      for (const f of foes) {
        const base = bestTypeDamageOn(m, f, boostType);
        if (base >= MEANINGFUL_DMG) best = Math.max(best, boostValue(base));
      }
    }
    value += best;
  }
  // (c) mitigation: our foes' boosted-opposing offense is halved by our weather.
  const oppType = OPP_TYPE[cat];
  if (oppType) {
    for (const f of foes) {
      let threat = 0;
      for (const m of liveActives(me)) threat = Math.max(threat, bestTypeDamageOn(f, m, oppType));
      if (threat >= MEANINGFUL_DMG) value += Math.min(20, threat * 0.15);
    }
  }
  return value;
}

/** Broad gate a DEDICATED weather setter needs — does ANY of our live mons
 *  (active OR benched) abuse `cat`? True if it has the matching Speed ability or
 *  a damaging move of the boosted type (rain→Water, sun→Fire). Lets a fast setter
 *  with only bench abusers still floor the score (the active-only payoff above
 *  misses them), and is FALSE for a weather nothing on our team gains from. */
export function teamBenefitsFromWeather(me: Side, cat: WeatherCat): boolean {
  const boostType = BOOST_TYPE[cat];
  for (const p of me.pokemon) {
    if (p.hp <= 0) continue;
    if (SPEED_ABILITY[p.ability] === cat) return true;
    if (boostType && p.moveSlots.some((ms) => {
      const mv = p.battle.dex.moves.get(ms.id);
      return !!mv && mv.category !== 'Status' && !!mv.basePower && mv.type === boostType;
    })) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// PIVOT-THE-PAYOFF-IN — the second half of a setup plan. Once speed control is UP
// (Trick Room / Tailwind / weather), the enabler/disruptor should bring the BENCHED
// payoff in to cash it: set TR with a fast lead, then pivot the slow nuke in and
// sweep. Static evaluation never switches a healthy mon for a positional reason, so
// the payoff rots on the bench while the state ticks away (the exact failure this
// closes). This prices "bring `incoming` in because the state we hold favours it".
// ---------------------------------------------------------------------------

/** Value of pivoting `incoming` (a benched payoff) IN — over the current `active` —
 *  to cash speed control WE ALREADY HOLD. Positive only when: `incoming` is a real
 *  attacker the held state (Trick Room / our Tailwind / our weather's Speed ability)
 *  makes move first on a foe it threatens, the current `active` gets NOTHING from
 *  that same state (so we're swapping a non-beneficiary for the payoff, not thrashing
 *  two beneficiaries), and `incoming` isn't KO'd on the way in. Capped below the KO
 *  floor (via flipValue ≤ 60). `battle`/`me` typed structurally so it stays
 *  browser-safe and dependency-light. */
export function setupPivotInValue(
  active: Pokemon,
  incoming: Pokemon | null | undefined,
  me: Side,
  foe: Side,
  battle: { field: { pseudoWeather: Record<string, unknown>; effectiveWeather: () => string } },
): number {
  if (!incoming || incoming.hp <= 0 || incoming.fainted) return 0;
  if (offenseOf(incoming) < BENCH_PAYOFF_OFFENSE) return 0;
  const foes = aliveFoes(foe);
  if (!foes.length) return 0;
  // Never pivot a mon INTO a KO as it comes in.
  const incHp = hpPct(incoming);
  for (const f of foes) if (bestDamageOn(f, incoming) >= incHp) return 0;

  const trUp = !!battle.field.pseudoWeather['trickroom'];
  const twUp = !!me.sideConditions['tailwind'];
  const wcat = weatherCategory(battle.field.effectiveWeather());
  if (!trUp && !twUp && !wcat) return 0;

  // Best hit % a mon lands on a foe it now moves FIRST on, given the held state.
  // TR: slower Speed acts first. Tailwind: spe() is already ×2, so it "made it
  // faster" iff it's faster now but would be ≤ the foe at half. Weather: the mon's
  // Swift-Swim-style ×2 (already in spe()) now outspeeds.
  const stateFlipDmg = (m: Pokemon): number => {
    let best = 0;
    for (const f of foes) {
      const d = bestDamageOn(m, f);
      if (d < MEANINGFUL_DMG) continue;
      const ms = spe(m), fs = spe(f);
      const flips = (trUp && ms < fs) ||
        (twUp && ms > fs && ms / 2 <= fs) ||
        (!!wcat && SPEED_ABILITY[m.ability] === wcat && ms > fs);
      if (flips) best = Math.max(best, d);
    }
    return best;
  };

  const inB = stateFlipDmg(incoming);
  // Weather OFFENSE abuser: even with NO Speed ability, a mon with a big
  // rain-boosted Water / sun-boosted Fire hit is worth pivoting in once the
  // weather is up — this is the Archaludon-under-rain case the speed-flip check
  // above misses (it only rewards Swift Swim-style abusers). Priced like the
  // set-payoff boost so it stays on the same scale as the flip value.
  const boostType = wcat ? BOOST_TYPE[wcat] : undefined;
  const weatherOffense = (m: Pokemon): number => {
    if (!boostType) return 0;
    let best = 0;
    for (const f of foes) {
      const base = bestTypeDamageOn(m, f, boostType);
      if (base >= MEANINGFUL_DMG) best = Math.max(best, boostValue(base));
    }
    return best;
  };
  const inW = weatherOffense(incoming);
  if (inB <= 0 && inW <= 0) return 0;
  // Keep the active in if IT already cashes the state (speed flip OR weather
  // offense) — don't swap one beneficiary for another.
  if (stateFlipDmg(active) > 0 || weatherOffense(active) > 0) return 0;
  return Math.max(inB > 0 ? flipValue(inB) : 0, inW);
}

// ---------------------------------------------------------------------------
// POSITION credit — state IS up. Used in evaluatePosition so lookahead rewards
// having set these. spe() here already includes the state's modifier.
// ---------------------------------------------------------------------------

/** Per-attacker flip weight (0.5..1.3): a floor for the flip + a slope on how
 *  hard it hits, so a strong flip is worth more than a marginal one. */
const flipWeight = (dmg: number): number => 0.5 + Math.min(0.8, dmg / 120);

/** Summed flip weight of our attackers that outspeed a foe they threaten under
 *  the given speed regime — the shared engine behind both position credits. */
function speedFlipWeight(me: Side, foe: Side, mode: 'tailwind' | 'trickroom'): number {
  const foes = aliveFoes(foe);
  let w = 0;
  for (const m of liveActives(me)) {
    const real = mode === 'tailwind' ? spe(m) / 2 : spe(m);       // TW: spe() is already ×2
    let best = 0;
    for (const f of foes) {
      const fS = spe(f);
      const flips = mode === 'tailwind' ? (real <= fS && real * 2 > fS) : (real < fS);
      if (flips) { const d = bestDamageOn(m, f); if (d >= MEANINGFUL_DMG) best = Math.max(best, flipWeight(d)); }
    }
    w += best;
  }
  return Math.min(w, 2);                                          // cap the summed weight
}

/** Position credit for a side already holding Tailwind: a [0.4..1.6] multiplier
 *  (caller scales by TUNING.tailwind) of how many of our attackers actually
 *  outspeed foes they threaten BECAUSE of it, × turns remaining. A Tailwind that
 *  changes no speed order keeps only the small floor. */
export function tailwindPositionMult(me: Side, foe: Side): number {
  const cond = me.sideConditions['tailwind'] as { duration?: number } | undefined;
  if (!cond) return 0;
  // A freshly-set Tailwind decrements to 3 by end of turn — treat 3+ as full,
  // decaying as it runs out (2/3, 1/3).
  const turns = Math.min(1, (cond.duration ?? 1) / 3);
  return turns * Math.min(1.6, 0.4 + speedFlipWeight(me, foe, 'tailwind'));
}

/** Position credit for active Trick Room: signed (caller scales by
 *  TUNING.trickroom) = our slow-hitter benefit − the foe's, × turns remaining.
 *  Positive = TR favours `me` (our slow mons now move first on foes we threaten);
 *  negative = it favours the foe (so setting it into a faster-than-us board is a
 *  penalty). */
export function trickroomPositionMult(
  battle: { field: { pseudoWeather: Record<string, { duration?: number } | undefined> } },
  me: Side,
  foe: Side,
): number {
  const tr = battle.field.pseudoWeather['trickroom'];
  if (!tr) return 0;
  const turns = Math.min(1, (tr.duration ?? 1) / 4);             // fresh TR (4 after decrement) = full
  return turns * (speedFlipWeight(me, foe, 'trickroom') - speedFlipWeight(foe, me, 'trickroom'));
}

/** Foe offensive threat in a damage category, mapped to a screen's worth
 *  (~0 at a weak 95 attacking stat, up to ~48 at a monstrous one). */
function foeCategoryThreat(foe: Side, cat: 'atk' | 'spa'): number {
  let threat = 0;
  for (const f of aliveFoes(foe)) threat = Math.max(threat, f.getStat(cat));
  return Math.max(0, Math.min(48, (threat - 95) * 0.5));
}

/** Position credit for a side's active screens, scaled by how hard the CURRENT
 *  foes hit in the category each screen blunts (caller scales by TUNING.screen).
 *  Reflect ← physical threat, Light Screen ← special, Aurora Veil ← both. */
export function screenPositionValue(me: Side, foe: Side): number {
  const sc = me.sideConditions;
  let v = 0;
  if (sc['reflect']) v += foeCategoryThreat(foe, 'atk');
  if (sc['lightscreen']) v += foeCategoryThreat(foe, 'spa');
  if (sc['auroraveil']) v += foeCategoryThreat(foe, 'atk') + foeCategoryThreat(foe, 'spa');
  return v;
}

/** Position credit for the CURRENT weather: the summed flip weight of OUR mons
 *  whose weather Speed ability (Swift Swim etc.) now outspeeds a foe they
 *  threaten. Only the SPEED benefit — the offensive boost (rain Water / sun Fire)
 *  is already priced into weather-aware damage, so crediting it again in
 *  evaluatePosition would double-count. Caller does ours − theirs (weather is
 *  global). Returns 0 when weather is down/suppressed or nobody abuses it. */
export function weatherSpeedValue(
  battle: { field: { effectiveWeather: () => string } },
  me: Side,
  foe: Side,
): number {
  const cat = weatherCategory(battle.field.effectiveWeather());
  if (!cat) return 0;
  const foes = aliveFoes(foe);
  let w = 0;
  for (const m of liveActives(me)) {
    if (SPEED_ABILITY[m.ability] !== cat) continue;
    // Weather is UP, so getStat('spe') ALREADY includes the ability's ×2 (same as
    // Tailwind's spe() — see speedFlipWeight). Compare it directly to the foe.
    const eff = spe(m);
    let best = 0;
    for (const f of foes) {
      if (eff > spe(f)) { const d = bestDamageOn(m, f); if (d >= MEANINGFUL_DMG) best = Math.max(best, flipWeight(d)); }
    }
    w += best;
  }
  return Math.min(w, 2);                           // cap, matching speedFlipWeight
}
