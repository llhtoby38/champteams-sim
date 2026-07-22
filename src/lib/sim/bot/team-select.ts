// Difficulty-aware bring-4 + lead selection for VGC "bring 6, pick 4".
//
// Lower tiers use a cheap greedy (or semi-random) top-4-by-score pick, so the
// ladder stays monotonic. CHAMPION runs a full combinatorial search: it
// enumerates every legal 4-mon bring from its six, scores each bring's matchup
// against the player's open six (KOs landed, OHKOs taken, speed control, Fake
// Out, redirection, a lead that pressures the player's likely lead), and brings
// the combination with the best overall matchup — then the optimal lead pair
// for that bring. This is the "perfect counter matchup" pick.

import type { Pokemon } from '@pkmn/sim';
import { toID } from '@pkmn/sim';
import type { Difficulty } from '../types';
import { bestDamageOn, spe, safeStat } from './util';
import { itemMegaFormeCtx, itemMegaForme, type MegaCtx } from './evaluators/damage';
import { offenseStat, hasSpreadDamage, hasSetupMove, isWinCondition } from './wincon';
import { Role, planRoles } from './roles';
import { weatherCategory, type WeatherCat } from './setup-payoff';

/** One of the bot's six, with the matchup facts we score brings against. */
interface Mon {
  pos: number; // 1-based team position (Showdown "team" order digit)
  p: Pokemon;
  ids: string[];
  bst: number;
  fakeout: boolean;
  redirect: boolean;
  speedControl: boolean;
  hasProtect: boolean;
  /** Mega-forme override for a stone-holder (types + scaled offense), else null —
   *  so this bring path scores the Mega, not the weak base form it enters battle in. */
  mega: MegaCtx | null;
}

function describe(p: Pokemon, i: number): Mon {
  const ids = p.moveSlots.map((m) => String(m.id));
  const has = (x: string) => ids.includes(x);
  const megaForme = itemMegaForme(p);
  const statsForQuality = megaForme ? megaForme.baseStats : (p.species.baseStats as Record<string, number>);
  const bst = Object.values(statsForQuality).reduce((a: number, b) => a + (b as number), 0);
  return {
    pos: i + 1,
    p,
    ids,
    bst,
    fakeout: has('fakeout'),
    redirect: has('followme') || has('ragepowder'),
    speedControl: has('trickroom') || has('tailwind') || has('icywind') || has('thunderwave') || has('electroweb'),
    hasProtect: has('protect') || has('spore') || has('willowisp') || has('thunderwave'),
    mega: itemMegaFormeCtx(p),
  };
}

/** Per-mon standalone value (the greedy score the old code used). */
function soloScore(m: Mon, foes: Pokemon[]): number {
  let off = 0;
  let def = 0;
  for (const f of foes) {
    const d = bestDamageOn(m.p, f, m.mega);
    off += d >= 100 ? 2 : d >= 55 ? 1 : 0; // can KO / dent
    if (bestDamageOn(f, m.p) >= 100) def -= 1.2; // gets OHKO'd back (base-form bulk)
  }
  let util = 0;
  if (m.fakeout) util += 2;
  if (m.redirect) util += 1.5;
  if (m.speedControl) util += 1.5;
  if (m.hasProtect) util += 0.6;
  return off + def + util + m.bst / 600;
}

/** True when this Pokémon holds a Mega stone (so it's built to Mega-Evolve). Only
 *  ONE Mega can activate per team per battle, so a mon carrying a stone is usually
 *  much weaker in its base form. */
function holdsMegaStone(p: Pokemon): boolean {
  try {
    const item = p.item ? p.battle.dex.items.get(p.item) : null;
    return !!(item && (item as { megaStone?: string }).megaStone);
  } catch { return false; }
}

/** Penalty for a bring that carries more than one Mega stone. Only one mon can
 *  Mega-Evolve, so every extra stone-holder is stuck in its (usually weak) base
 *  form all game — bringing both Charizard-Y and Floette makes no sense. Priced to
 *  break ties away from a double-Mega bring without overriding a decisive matchup
 *  edge that genuinely needs both mons. */
const MEGA_OVERLOAD_PENALTY = 9;
function megaOverloadPenalty(bring: { p: Pokemon }[]): number {
  let stones = 0;
  for (const m of bring) if (holdsMegaStone(m.p)) stones++;
  return stones > 1 ? -(stones - 1) * MEGA_OVERLOAD_PENALTY : 0;
}

/** k-combinations of an array. Small k (=4) from small n (<=6). */
function combinations<T>(arr: T[], k: number): T[][] {
  const out: T[][] = [];
  const n = arr.length;
  if (k >= n) return [arr.slice()];
  const idx = Array.from({ length: k }, (_, i) => i);
  while (true) {
    out.push(idx.map((i) => arr[i]));
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i--;
    if (i < 0) break;
    idx[i]++;
    for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1] + 1;
  }
  return out;
}

/** Ordered 2-permutations (lead pairs) of a bring, for lead-pair search. */
function orderedPairs<T>(arr: T[]): [T, T][] {
  const out: [T, T][] = [];
  for (let i = 0; i < arr.length; i++)
    for (let j = 0; j < arr.length; j++)
      if (i !== j) out.push([arr[i], arr[j]]);
  return out;
}

/**
 * Matchup value of a chosen 4-mon bring against the player's six. Higher is a
 * better counter: it rewards landing KOs on the player's team and having speed
 * control / Fake Out / redirection, and penalises brings that get OHKO'd back.
 *
 * `weights` (optional, parallel to `foes`) lets a counter-bring lean the whole
 * evaluation toward the foes it expects to actually face — the mons the opponent
 * brought last game get full weight, their bench a light one. Omitted (or all 1)
 * reproduces the canonical, unweighted matchup EXACTLY (game 1 / Champion path).
 */
function bringMatchup(bring: Mon[], foes: Pokemon[], weights?: number[]): number {
  let score = 0;
  const w = (i: number): number => (weights ? weights[i] : 1);

  // Offensive coverage: for each foe, the BEST answer we bring (can we KO it,
  // or at least dent it?). Broad coverage across the player's six is what wins.
  for (let fi = 0; fi < foes.length; fi++) {
    let best = 0;
    for (const m of bring) best = Math.max(best, bestDamageOn(m.p, foes[fi], m.mega));
    const v = best >= 100 ? 14 : best >= 80 ? 9 : best >= 55 ? 5 : best >= 35 ? 2 : 0;
    score += v * w(fi);
  }

  // Defensive resilience: how many of OUR brought mons get OHKO'd by the player.
  // A bring where most of the team survives the player's best hits is far safer.
  // (Bucketing each foe then taking the max is identical to bucketing the single
  // hardest hit when weights are uniform, so the canonical path is unchanged.)
  for (const m of bring) {
    let danger = 0;
    for (let fi = 0; fi < foes.length; fi++) {
      const incoming = bestDamageOn(foes[fi], m.p);
      const lvl = incoming >= 100 ? 9 : incoming >= 80 ? 3 : 0;
      danger = Math.max(danger, lvl * w(fi));
    }
    score -= danger;
    score += m.bst / 120; // raw quality of the mon we brought
  }

  // Team utility — every bring wants speed control, a Fake Out lead, and
  // redirection; count each once (having two Fake Outs is not twice as good).
  if (bring.some((m) => m.fakeout)) score += 8;
  if (bring.some((m) => m.speedControl)) score += 9;
  if (bring.some((m) => m.redirect)) score += 4;
  if (bring.some((m) => m.hasProtect)) score += 3;

  // Two Mega-stone holders waste one (only one Mega activates per battle). Now
  // that a stone-holder is valued at its strong Mega forme above, BOTH megas look
  // attractive, so without this penalty this path would bring both — the same
  // penalty planBring already applies keeps them apart.
  score += megaOverloadPenalty(bring);

  return score;
}

/**
 * Score a specific ordered LEAD pair (first two of the bring) against the
 * player's likely lead. A good lead pair pressures that lead: it can KO or
 * heavily dent it, isn't OHKO'd by it first, and brings a Fake Out /
 * speed-control turn-1 tempo edge.
 */
function leadPairValue(lead: [Mon, Mon], likelyFoeLead: Pokemon | null): number {
  let score = 0;
  for (const m of lead) {
    if (m.fakeout) score += 10; // Fake Out lead = free tempo turn 1
    if (m.speedControl) score += 9; // set Tailwind / TR / Icy Wind turn 1
    if (m.redirect) score += 3;
    if (likelyFoeLead) {
      const on = bestDamageOn(m.p, likelyFoeLead, m.mega);
      score += on >= 100 ? 8 : on >= 55 ? 4 : 0;
      const back = bestDamageOn(likelyFoeLead, m.p);
      if (back >= 100) score -= 6; // our lead gets OHKO'd by their lead
    }
    // Faster leads act first — real value in doubles.
    score += Math.min(4, spe(m.p) / 50);
  }
  // Don't lead two Fake Out users / two speed-setters redundantly.
  if (lead[0].fakeout && lead[1].fakeout) score -= 6;
  if (lead[0].speedControl && lead[1].speedControl) score -= 4;
  return score;
}

/** The player's likely lead = their strongest solo mon (mirrors their own pick). */
function likelyLead(foes: Pokemon[]): Pokemon | null {
  let best: Pokemon | null = null;
  let bestScore = -Infinity;
  for (const f of foes) {
    const ids = f.moveSlots.map((m) => String(m.id));
    const has = (x: string) => ids.includes(x);
    const bst = Object.values(f.species.baseStats).reduce((a: number, b) => a + (b as number), 0);
    const s = bst / 100 + (has('fakeout') ? 8 : 0) + spe(f) / 40;
    if (s > bestScore) { bestScore = s; best = f; }
  }
  return best;
}

/**
 * Choose the bot's bring-4 (as 1-based team positions, first two = leads).
 *
 * @param botMons  the bot's full six (Side.pokemon)
 * @param foeMons  the player's full six (open sheets)
 * @param difficulty  gates the search: only Champion runs the full combination
 *                    search; lower tiers stay greedy so the ladder is monotonic.
 * @param rng  for pokeball's light randomisation.
 * @param expectedFoeBring  the foe's bring (1-based team positions) from the
 *                    PREVIOUS game of a Bo3. When given, a deterministic
 *                    counter-bring search leans toward beating those exact mons
 *                    (they likely lean on them again), with their bench weighted
 *                    lightly — so games 2/3 adapt and vary their leads. Absent
 *                    (game 1) → the canonical best bring, unchanged.
 */
export function pickBring(
  botMons: Pokemon[],
  foeMons: Pokemon[],
  difficulty: Difficulty,
  bringCount: number,
  rng: () => number = Math.random,
  expectedFoeBring?: number[],
): number[] {
  const mons = botMons.map(describe);
  const foes = foeMons.filter((p) => !!p);

  // --- COUNTER-BRING (Bo3 adaptation) --------------------------------------
  // We know what the foe leaned on last game. Run the same combinatorial search
  // Champion uses, but weight the matchup toward the mons they actually brought
  // (full weight) over their bench (light weight), and expect them to lead again
  // with their previous lead. Pure function of the teams + that history — no rng,
  // fully reproducible. Runs for ANY difficulty once a bring history exists.
  if (expectedFoeBring && expectedFoeBring.length) {
    const BENCH_W = 0.25;
    const expected = new Set(expectedFoeBring);
    const foeLeadPos = expectedFoeBring[0];
    // Weights + the expected lead, aligned to the FILTERED `foes` array by walking
    // `foeMons` with its 1-based team position (robust to any null slot).
    const weights: number[] = [];
    let expectedLead: Pokemon | null = null;
    let k = 0;
    for (let i = 0; i < foeMons.length; i++) {
      const p = foeMons[i];
      if (!p) continue;
      const pos = i + 1;
      weights[k++] = expected.has(pos) ? 1 : BENCH_W;
      if (pos === foeLeadPos) expectedLead = p;
    }
    const likelyFoeLead = expectedLead ?? likelyLead(foes);

    const brings = combinations(mons, Math.min(bringCount, mons.length));
    let bestOrder: number[] = mons.slice(0, bringCount).map((m) => m.pos);
    let bestTotal = -Infinity;
    for (const bring of brings) {
      const matchup = bringMatchup(bring, foes, weights);
      let bestLeadVal = -Infinity;
      let bestLead: [Mon, Mon] | null = null;
      for (const pair of orderedPairs(bring)) {
        const v = leadPairValue(pair, likelyFoeLead);
        if (v > bestLeadVal) { bestLeadVal = v; bestLead = pair; }
      }
      const total = matchup + bestLeadVal;
      if (total > bestTotal && bestLead) {
        bestTotal = total;
        const back = bring.filter((m) => m !== bestLead![0] && m !== bestLead![1]);
        bestOrder = [bestLead[0].pos, bestLead[1].pos, ...back.map((m) => m.pos)];
      }
    }
    return bestOrder;
  }

  // --- CHAMPION: full combinatorial counter-matchup search ------------------
  if (difficulty === 'champion') {
    const likelyFoeLead = likelyLead(foes);
    const brings = combinations(mons, Math.min(bringCount, mons.length));
    let bestOrder: number[] = mons.slice(0, bringCount).map((m) => m.pos);
    let bestTotal = -Infinity;
    for (const bring of brings) {
      const matchup = bringMatchup(bring, foes);
      // Best lead ordering for this bring, then append the other two.
      let bestLeadVal = -Infinity;
      let bestLead: [Mon, Mon] | null = null;
      for (const pair of orderedPairs(bring)) {
        const v = leadPairValue(pair, likelyFoeLead);
        if (v > bestLeadVal) { bestLeadVal = v; bestLead = pair; }
      }
      const total = matchup + bestLeadVal;
      if (total > bestTotal && bestLead) {
        bestTotal = total;
        const back = bring.filter((m) => m !== bestLead![0] && m !== bestLead![1]);
        bestOrder = [bestLead[0].pos, bestLead[1].pos, ...back.map((m) => m.pos)];
      }
    }
    return bestOrder;
  }

  // --- Lower tiers: greedy top-4-by-solo-score (unchanged behaviour) ---------
  const scored = mons.map((m) => ({ m, score: soloScore(m, foes) }));

  // Poké Ball: brings a weaker, semi-random four (keeps the floor low).
  if (difficulty === 'pokeball') {
    const jittered = scored.map((s) => ({ ...s, j: s.score + (rng() - 0.5) * 6 }));
    jittered.sort((a, b) => b.j - a.j);
    const top = jittered.slice(0, bringCount);
    top.sort((a, b) => Number(b.m.fakeout || b.m.speedControl) - Number(a.m.fakeout || a.m.speedControl) || b.score - a.score);
    return top.map((s) => s.m.pos);
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, bringCount);
  // Lead pair: prefer the Fake Out user (or speed-control setter), then strongest.
  top.sort((a, b) => Number(b.m.fakeout || b.m.speedControl) - Number(a.m.fakeout || a.m.speedControl) || b.score - a.score);
  return top.map((s) => s.m.pos);
}

/**
 * Enumerate legal 4-mon brings of the bot's six, each already ordered with its
 * best heuristic lead pair (first two = leads). Returns 1-based team positions,
 * one array per subset (15 for the usual six-choose-four).
 *
 * This is the candidate set an OUTCOME-based selector plays out. It fixes a
 * sensible lead ordering per subset so the caller doesn't have to explode the
 * ordered lead permutations.
 *
 * `topK` (optional) is a SPEED prune for the outcome selector: instead of every
 * subset, rank them by the {@link bringMatchup} heuristic (best matchup vs the
 * foes first) and return only the top-K. The truly-best bring is almost always a
 * high-matchup one, so the selector plays out far fewer candidates while its pick
 * is essentially unchanged. The ranking is a stable sort of a deterministic
 * enumeration, so the returned order is fully deterministic. Omit `topK` (or pass
 * a value >= the subset count) to get ALL subsets in canonical combination order —
 * the original, unpruned behaviour.
 *
 * The top-K must be set high enough that a 5-mon subset's best bring stays inside
 * the 6-mon team's top-K, else the 6-mon team can score below its own subset (a
 * monotonicity violation). Measured: the pathological case (a weak 6th mon a subset
 * would drop, e.g. Mega Mawile + Araquanid) needs K >= 10; K=12 leaves a small
 * safety margin. A heuristic anchor for the "drop-weakest" bring does NOT help
 * enough — which mon the best subset drops is an OUTCOME property the heuristic
 * cannot predict — so the honest lever is simply a large-enough K.
 *
 * Pure heuristic, no rng, no sim — safe to call from anywhere.
 */
export function candidateBrings(
  botMons: Pokemon[],
  foeMons: Pokemon[],
  bringCount: number,
  topK?: number,
): number[][] {
  const mons = botMons.map(describe);
  const foes = foeMons.filter((p) => !!p);
  const likelyFoeLead = likelyLead(foes);
  const brings = combinations(mons, Math.min(bringCount, mons.length));
  const scored = brings.map((bring) => {
    // Sensible lead ordering for this subset (first two = best lead pair).
    let order: number[];
    if (bring.length < 2) {
      order = bring.map((m) => m.pos);
    } else {
      let bestLeadVal = -Infinity;
      let bestLead: [Mon, Mon] | null = null;
      for (const pair of orderedPairs(bring)) {
        const v = leadPairValue(pair, likelyFoeLead);
        if (v > bestLeadVal) { bestLeadVal = v; bestLead = pair; }
      }
      order = bestLead
        ? [bestLead[0].pos, bestLead[1].pos, ...bring.filter((m) => m !== bestLead![0] && m !== bestLead![1]).map((m) => m.pos)]
        : bring.map((m) => m.pos);
    }
    // Heuristic matchup value, used ONLY to rank for the top-K prune (never to
    // pick the final bring — that's the outcome playout's job).
    return { order, matchup: bringMatchup(bring, foes) };
  });

  if (topK == null || topK >= scored.length) return scored.map((s) => s.order);
  // Stable sort (V8) of a deterministic enumeration → deterministic top-K.
  scored.sort((a, b) => b.matchup - a.matchup);
  return scored.slice(0, topK).map((s) => s.order);
}

// ═══════════════════════════════════════════════════════════════════════════════
// GAME-PLAN BRING — matchup-aware, heuristic, NO per-candidate playouts.
//
// The organizing model (a VGC player reads the open sheet and forms a plan BEFORE
// the battle): a win condition is a PAYOFF plus a READINESS, and you lead whatever
// gets it online SAFELY.
//   • IMMEDIATE payoff (fast spread/coverage attacker) → lead the payoff + a Fake
//     Out / redirection partner; out-damage from turn 1.
//   • SETUP-GATED payoff (slow spread nuke that needs Trick Room / Tailwind, or a
//     setup sweeper that needs a boost) → lead the ENABLER + a DISRUPTOR
//     (Intimidate / Fake Out to stall) and keep the payoff in the BACK, pivoting it
//     in once the enabler resolves.
//   • DISRUPTION/STALL (no clear payoff) → Fake Out + Intimidate + pivots grind.
//
// Each candidate (lead pair + back 2) gets a scalar game-plan score = payoff-
// readiness fit + weighted MATCHUP terms (does a foe WALL the payoff? does it FEED
// it? do they lack any answer AND fold? speed; coverage; predicted foe bring). The
// best-scoring candidate is brought. Pure, deterministic, ~10x cheaper than the
// outcome playout (no games are simulated — only a precomputed damage matrix +
// arithmetic). Win-condition / role identification comes from wincon.ts + roles.ts
// (audit-corrected), so the plan reasons off the right tags.
// ═══════════════════════════════════════════════════════════════════════════════

// ── WEATHER-CORE detection (category-aware) ──────────────────────────────────
// A weather team's abusers do nothing until the weather is up: Swift Swim gives no
// speed, a rain-boosted Water move isn't boosted, Archaludon's Electro Shot stays a
// 2-turn charge instead of firing instantly. So the SETTER and the ABUSERS are one
// package — the bring must keep them together and lead the setter early. We tag each
// mon with the weather CATEGORY it sets / abuses so a setter is matched to the right
// abusers (a rain setter enables Swift Swim / Water / Electro Shot, not a sun mon).

/** Abilities that SET a specific weather. */
const SETTER_ABILITY_CAT: Record<string, WeatherCat> = {
  drizzle: 'rain', primordialsea: 'rain',
  drought: 'sun', desolateland: 'sun', orichalcumpulse: 'sun',
  sandstream: 'sand',
  snowwarning: 'snow',
};
/** Abilities that need a specific weather to pay off (the ×2-Speed engine). */
const ABUSER_ABILITY_CAT: Record<string, WeatherCat> = {
  swiftswim: 'rain', chlorophyll: 'sun', sandrush: 'sand', slushrush: 'snow',
};

/** The weather (if any) this mon SETS: a setter ability, or a weather-setting move
 *  (Rain Dance / Sunny Day / Sandstorm / Snowscape / Chilly Reception). */
function setsWeatherCat(p: Pokemon): WeatherCat | null {
  const cat = SETTER_ABILITY_CAT[toID(p.ability)];
  if (cat) return cat;
  for (const ms of p.moveSlots) {
    const id = String(ms.id);
    if (id === 'chillyreception') return 'snow';
    const c = weatherCategory(id);
    if (c) return c;
  }
  return null;
}

/** The weather (if any) this mon ABUSES — i.e. its kit is dead weight until that
 *  weather is up: a ×2-Speed ability, Electro Shot (instant only under rain), or a
 *  STAB attacker in a weather that boosts its type (rain→Water ×1.5, sun→Fire ×1.5). */
function abusesWeatherCat(p: Pokemon): WeatherCat | null {
  const cat = ABUSER_ABILITY_CAT[toID(p.ability)];
  if (cat) return cat;
  const hasDamaging = (type: string) => p.moveSlots.some((ms) => {
    const mv = p.battle.dex.moves.get(ms.id);
    return !!mv && mv.category !== 'Status' && !!mv.basePower && mv.type === type;
  });
  if (p.moveSlots.some((ms) => String(ms.id) === 'electroshot')) return 'rain';
  const types = p.species.types;
  if (types.includes('Water') && hasDamaging('Water')) return 'rain';
  if (types.includes('Fire') && hasDamaging('Fire')) return 'sun';
  return null;
}

/** Level-50 Speed at/under which a payoff is "slow" enough to want a speed-control
 *  enabler (Trick Room / Tailwind) rather than being led as an immediate threat. */
const SLOW_SPE = 80;
/** Weighted count of foes a payoff must OHKO for the "just lead it behind a shield"
 *  IMMEDIATE line to be viable even when the payoff is slow (the opponent folds to
 *  it and can't stop it — e.g. Blastoise's Water Spout double-KOing a sand team). */
const FEED_IMMEDIATE = 1.5;

/** Game-plan scoring weights. Grouped by the heuristic each belongs to; tuned so
 *  the payoff-readiness fit + matchup terms dominate the lead choice while coverage
 *  / resilience keep the SUBSET honest (no dead weight → monotone in team size). */
const PLAN_W = {
  // Subset-level matchup (weighted by the predicted foe bring)
  coverage: 1, resilience: 1, quality: 1 / 120,
  // Team utility present in the bring (counted once)
  fakeout: 8, speedControl: 9, redirect: 5, intimidate: 6, protect: 3, wall: 5,
  // Payoff plan (team-level, around the chosen plan-payoff)
  feedTeam: 11, wallTeam: 15, support: 9,
  // Weather-core synergy (only fires for a team that both SETS and ABUSES a weather):
  // reward bringing the setter WITH the abusers + leading the setter early; penalize
  // abusers with no setter in the bring (dead weight — no weather, no payoff).
  weatherCore: 12, weatherCorePerAbuser: 4, weatherSetterLead: 10,
  weatherOrphan: 14, weatherOrphanPerAbuser: 6,
  // Lead-fit (per ordered lead pair, by readiness mode)
  payoffLead: 26, payoffNotLead: 20, shieldPartner: 14, intimShield: 9, outdamage: 12,
  enablerLead: 24, enablerMissing: 18, disruptorLead: 12, payoffBack: 16, payoffLedUnsafe: 10,
  // Lead sanity
  passiveLead: 18, pressureLead: 4, ohkoedLead: 5, redundant: 6,
} as const;

interface PlanMon {
  pos: number;          // 1-based team position
  idx: number;          // 0-based index into botMons / the damage matrices
  p: Pokemon;
  offense: number;
  speed: number;
  bst: number;
  spread: boolean;      // carries a spread NUKE (immediate-capable payoff)
  sweeper: boolean;     // carries a setup move (setup-gated payoff)
  payoff: boolean;      // isWinCondition (audit-corrected)
  payoffScore: number;
  fakeout: boolean;
  redirect: boolean;
  intimidate: boolean;
  disruptor: boolean;   // DISRUPTOR role (Intimidate / Fake Out / Parting Shot / …)
  wall: boolean;        // DEFENSIVE_WALL role
  setsCat: WeatherCat | null;   // weather this mon SETS (setter ability / weather move)
  abusesCat: WeatherCat | null; // weather this mon ABUSES (dead weight without it)
  trickroom: boolean;
  tailwind: boolean;
  screen: boolean;
  speedControl: boolean;
  protect: boolean;
  /** Mega-forme override (types + scaled offensive stat), null for non-stone mons.
   *  A stone-holder enters battle in its BASE form, so every raw-stat read below is
   *  its weak pre-Mega form; this lets the plan score it at what it becomes. */
  mega: MegaCtx | null;
}

/** Base power of a mon's best damaging SPREAD move (0 if none) — the size of the
 *  nuke a spread payoff wins through, so a 150-BP Water Spout ranks as a bigger ace
 *  than a 95-BP Heat Wave (the team's primary win condition vs its alternate). */
function bestSpreadBP(p: Pokemon): number {
  let best = 0;
  for (const ms of p.moveSlots) {
    const mv = p.battle.dex.moves.get(ms.id);
    if (!mv || mv.category === 'Status' || !mv.basePower) continue;
    if (mv.target === 'allAdjacent' || mv.target === 'allAdjacentFoes') best = Math.max(best, mv.basePower);
  }
  return best;
}

function describePlan(p: Pokemon, i: number): PlanMon {
  const ids = p.moveSlots.map((m) => String(m.id));
  const has = (x: string) => ids.includes(x);
  const roles = planRoles(p);
  // Value a Mega-stone holder at its MEGA forme, not its (weak) pre-Mega base form.
  // A stone-holder enters battle in base form, so raw base stats badly undersell a
  // strong Mega (Charizard-Y-Mega SpA 159, BST 634) and let a flashier base form
  // (Floette-Eternal, base SpA 125) win the bring over the team's real ace.
  const megaForme = itemMegaForme(p);
  const baseStats = p.species.baseStats as Record<string, number>;
  const statsForQuality = megaForme ? megaForme.baseStats : baseStats;
  const bst = Object.values(statsForQuality).reduce((a: number, b) => a + (b as number), 0);
  const offense = megaAwareOffense(p, megaForme, baseStats);
  const spread = hasSpreadDamage(p);
  const sweeper = hasSetupMove(p);
  const ability = toID(p.ability);
  return {
    pos: i + 1, idx: i, p, offense, speed: spe(p), bst,
    spread, sweeper,
    payoff: isWinCondition(p),
    // Rank payoffs by offense + the size of their spread nuke (bigger spread move ⇒
    // primary ace) or setup. A single-target win con scores on raw offense alone.
    payoffScore: offense + (spread ? Math.max(45, bestSpreadBP(p)) : 0) + (sweeper ? 28 : 0),
    fakeout: has('fakeout'),
    redirect: roles.has(Role.REDIRECTOR),
    intimidate: ability === 'intimidate',
    disruptor: roles.has(Role.DISRUPTOR),
    wall: roles.has(Role.DEFENSIVE_WALL),
    // Category-aware weather tags — resolve WHICH weather a mon sets / abuses, so a
    // setter is matched to the right abusers (roles.ts confirms the SETTER/ABUSER
    // role exists; these helpers add the rain/sun/sand/snow category + Electro Shot
    // and STAB Water/Fire kit dependence the binary role tag can't express).
    setsCat: setsWeatherCat(p),
    abusesCat: abusesWeatherCat(p),
    trickroom: has('trickroom'),
    tailwind: has('tailwind'),
    screen: roles.has(Role.SCREEN_SETTER),
    speedControl: has('trickroom') || has('tailwind') || has('icywind') || has('electroweb') || has('thunderwave'),
    protect: has('protect'),
    mega: itemMegaFormeCtx(p),
  };
}

/** Offense stat scaled to the Mega forme when the mon holds a stone. Mirrors the
 *  damage estimator: keep the mon's EV/nature/level-built stored stat and scale it
 *  by the Mega/base baseStat ratio, then take the higher of Atk/SpA. Plain
 *  offenseStat (base form) for a non-stone mon. */
function megaAwareOffense(p: Pokemon, mega: { baseStats: Record<string, number> } | null, base: Record<string, number>): number {
  if (!mega) return offenseStat(p);
  const scale = (key: 'atk' | 'spa'): number => {
    const raw = safeStat(p, key);
    const b = base[key];
    const m = mega.baseStats[key];
    return b && m ? (raw * m) / b : raw;
  };
  return Math.max(scale('atk'), scale('spa'));
}

/** Everything the per-candidate scorer needs, precomputed ONCE per bring decision. */
interface PlanCtx {
  deal: number[][];       // deal[i][j] = best % botMons[i] does to foes[j]
  take: number[][];       // take[i][j] = best % foes[j] does to botMons[i]
  weight: number[];       // predicted-bring weight per foe j (1 = likely, low = bench)
  foeLeadIdx: number;     // index of the predicted foe lead in `foes` (−1 if none)
  foeSpeeds: number[];    // spe of each foe j
  predictedCount: number; // how many foes carry full weight
  teamHasTR: boolean;
  teamHasTailwind: boolean;
  weatherPlan: WeatherCat[]; // weather cats the TEAM both SETS and ABUSES (empty = none)
}

const dealBucket = (pct: number): number => (pct >= 100 ? 14 : pct >= 80 ? 9 : pct >= 55 ? 5 : pct >= 35 ? 2 : 0);

/** Predict which of the foe's six they're most likely to bring (open sheets), so
 *  the plan reasons against THAT four — not their bench. Scores each foe by its
 *  standalone threat to us (offense + speed + utility + best damage on our team);
 *  the top `bringCount` carry full weight, the rest a light one. Also returns the
 *  predicted foe LEAD (their strongest likely mon). Player-independent when there
 *  are no foes (the opponent-side bring), where all terms that read foes vanish. */
function predictFoeBring(foes: PlanMon[], take: number[][], nBot: number, bringCount: number): { weight: number[]; foeLeadIdx: number } {
  const F = foes.length;
  if (!F) return { weight: [], foeLeadIdx: -1 };
  const strength = foes.map((f, j) => {
    let maxThreat = 0;
    for (let i = 0; i < nBot; i++) maxThreat = Math.max(maxThreat, take[i][j]);
    return f.bst / 100 + f.speed / 40 + (f.fakeout ? 8 : 0) + (f.speedControl ? 6 : 0) + maxThreat / 20;
  });
  const order = foes.map((_, j) => j).sort((a, b) => strength[b] - strength[a]);
  const keep = Math.min(bringCount, F);
  const weight = new Array(F).fill(0.35);
  for (let k = 0; k < keep; k++) weight[order[k]] = 1;
  return { weight, foeLeadIdx: order[0] };
}

/** The plan-payoff's usability vs the predicted foes: FEED (foes it OHKOs) minus
 *  WALL (foes it can't dent that hit back — extra-penalized if they're a real
 *  DEFENSIVE_WALL), plus a small raw-quality term. This is what makes the plan
 *  prefer the ALTERNATE win condition when the primary is hard-walled (Blastoise
 *  walled by Venusaur → Delphox), and lean into a payoff the opponent folds to. */
function payoffUsability(m: PlanMon, foes: PlanMon[], ctx: PlanCtx): { use: number; feed: number; wall: number } {
  let feed = 0, wall = 0;
  for (let j = 0; j < foes.length; j++) {
    if (ctx.weight[j] < 0.6) continue; // only the foes they're likely to bring
    const d = ctx.deal[m.idx][j];
    const t = ctx.take[m.idx][j];
    if (d >= 100) feed += ctx.weight[j];
    else if (d < 35 && t >= 45) wall += ctx.weight[j] * (foes[j].wall ? 1.6 : 1);
  }
  const use = m.payoffScore * 0.05 + feed * PLAN_W.feedTeam - wall * PLAN_W.wallTeam;
  return { use, feed, wall };
}

type PlanMode = 'immediate' | 'enabler' | 'self' | 'disruption';

/** How the plan intends to get `payoff` online, given the subset it's brought with
 *  and the matchup. `self` = a setup sweeper boosting itself; `enabler` = a slow
 *  spread nuke that needs Trick Room / Tailwind first; `immediate` = lead it now
 *  (fast, OR the foes fold to it and we can shield it); `disruption` = no payoff. */
function planModeFor(payoff: PlanMon | null, sub: PlanMon[], feed: number, ctx: PlanCtx): PlanMode {
  if (!payoff) return 'disruption';
  if (payoff.sweeper && !payoff.spread) return 'self';
  const subHasShield = sub.some((m) => m.fakeout || m.redirect || m.intimidate);
  let slow = payoff.speed < SLOW_SPE;
  if (ctx.predictedCount > 0) {
    let faster = 0;
    for (let j = 0; j < ctx.foeSpeeds.length; j++) if (ctx.weight[j] >= 0.6 && ctx.foeSpeeds[j] > payoff.speed) faster++;
    if (faster * 2 >= ctx.predictedCount) slow = true;
  }
  // Folds-to-payoff + we can shield it ⇒ just lead it, even if slow.
  if (payoff.spread && feed >= FEED_IMMEDIATE && subHasShield) return 'immediate';
  // A weather-ABUSER payoff whose weather this bring can SET runs a weather SETUP
  // line: the setter is the enabler (lead it, weather up first), the abuser waits in
  // the back until it's online — the rain/sun analogue of a Trick Room setup. Not
  // speed-gated: Electro Shot / rain-boosted Water need the weather regardless of Speed.
  if (payoff.abusesCat && sub.some((m) => m.setsCat === payoff.abusesCat)) return 'enabler';
  const subHasEnabler = ctx.teamHasTR ? sub.some((m) => m.trickroom) : sub.some((m) => m.tailwind);
  if (slow && subHasEnabler && (ctx.teamHasTR || ctx.teamHasTailwind)) return 'enabler';
  return 'immediate';
}

/** Score one candidate: a chosen 4-mon subset with an ordered lead pair. */
function scorePlan(sub: PlanMon[], lead: [PlanMon, PlanMon], foes: PlanMon[], ctx: PlanCtx): number {
  let score = 0;
  const [l1, l2] = lead;
  const back = sub.filter((m) => m !== l1 && m !== l2);

  // — Subset matchup: coverage + resilience + raw quality (weighted by predicted bring)
  for (let j = 0; j < foes.length; j++) {
    let bestDeal = 0;
    for (const m of sub) bestDeal = Math.max(bestDeal, ctx.deal[m.idx][j]);
    score += dealBucket(bestDeal) * ctx.weight[j] * PLAN_W.coverage;
  }
  for (const m of sub) {
    let danger = 0;
    for (let j = 0; j < foes.length; j++) {
      const t = ctx.take[m.idx][j];
      danger = Math.max(danger, (t >= 100 ? 9 : t >= 80 ? 3 : 0) * ctx.weight[j]);
    }
    score -= danger * PLAN_W.resilience;
    score += m.bst * PLAN_W.quality;
  }

  // — Team utility present in the bring (once each)
  if (sub.some((m) => m.fakeout)) score += PLAN_W.fakeout;
  if (sub.some((m) => m.speedControl)) score += PLAN_W.speedControl;
  if (sub.some((m) => m.redirect)) score += PLAN_W.redirect;
  if (sub.some((m) => m.intimidate)) score += PLAN_W.intimidate;
  if (sub.some((m) => m.protect)) score += PLAN_W.protect;
  if (sub.some((m) => m.wall)) score += PLAN_W.wall;

  // — Choose the plan-payoff = the highest-USABILITY win condition in the subset.
  let payoff: PlanMon | null = null;
  let bestUse = -Infinity, feed = 0, wall = 0;
  for (const m of sub) {
    if (!m.payoff) continue;
    const u = payoffUsability(m, foes, ctx);
    if (u.use > bestUse) { bestUse = u.use; payoff = m; feed = u.feed; wall = u.wall; }
  }
  if (payoff) {
    score += feed * PLAN_W.feedTeam - wall * PLAN_W.wallTeam;
    // Support: does a NON-payoff bring mon neutralize the foe that threatens the
    // payoff most (KO it, or wall it)? — "cover the payoff's biggest threat".
    let threatFoe = -1, worst = 0;
    for (let j = 0; j < foes.length; j++) {
      const t = ctx.take[payoff.idx][j] * ctx.weight[j];
      if (t > worst) { worst = t; threatFoe = j; }
    }
    if (threatFoe >= 0 && worst >= 55) {
      const covered = sub.some((m) => m !== payoff && (ctx.deal[m.idx][threatFoe] >= 80 || ctx.take[m.idx][threatFoe] < 30));
      if (covered) score += PLAN_W.support;
    }
  }
  // — Weather-core synergy: for each weather the TEAM plans around (it both SETS and
  //   ABUSES that weather), the bring must keep the SETTER with the ABUSERS. Abusers
  //   are dead weight until the weather is up (no Swift Swim speed, no rain-boosted
  //   Water, Electro Shot stays a 2-turn charge), so reward bringing the setter with
  //   them (scaled by how many abusers rely on it) and penalize bringing abusers with
  //   no setter. Leading the setter (below/enabler) is what gets the weather up early.
  for (const cat of ctx.weatherPlan) {
    let nAbusers = 0;
    for (const m of sub) if (m.abusesCat === cat) nAbusers++;
    if (!nAbusers) continue;
    const capped = Math.min(nAbusers, 3);
    if (sub.some((m) => m.setsCat === cat)) {
      score += PLAN_W.weatherCore + PLAN_W.weatherCorePerAbuser * capped;
      if (l1.setsCat === cat || l2.setsCat === cat) score += PLAN_W.weatherSetterLead;
    } else {
      score -= PLAN_W.weatherOrphan + PLAN_W.weatherOrphanPerAbuser * capped;
    }
  }

  const mode = planModeFor(payoff, sub, feed, ctx);
  const payoffInLead = payoff != null && (l1 === payoff || l2 === payoff);
  const leadHasFakeout = l1.fakeout || l2.fakeout;
  const leadHasRedirect = l1.redirect || l2.redirect;
  const leadHasIntim = l1.intimidate || l2.intimidate;
  const leadHasDisruptor = l1.disruptor || l2.disruptor;
  const leadHasTR = l1.trickroom || l2.trickroom;
  const leadHasTailwind = l1.tailwind || l2.tailwind;
  // In an ENABLER plan for a weather-abuser payoff, the weather SETTER is the enabler
  // (the analogue of the Trick Room / Tailwind setter). Resolve which so the lead-fit
  // and passive-lead sanity below treat leading it exactly like leading a TR setter.
  const enablerCat: WeatherCat | null =
    mode === 'enabler' && payoff && payoff.abusesCat && sub.some((m) => m.setsCat === payoff.abusesCat)
      ? payoff.abusesCat
      : null;
  const enablerInLead = enablerCat
    ? (l1.setsCat === enablerCat || l2.setsCat === enablerCat)
    : (ctx.teamHasTR ? leadHasTR : leadHasTailwind);

  // — Lead-fit by readiness mode
  if (mode === 'immediate' && payoff) {
    score += payoffInLead ? PLAN_W.payoffLead : -PLAN_W.payoffNotLead;
    if (leadHasFakeout || leadHasRedirect) score += PLAN_W.shieldPartner;
    else if (leadHasIntim) score += PLAN_W.intimShield;
    if (ctx.foeLeadIdx >= 0) score += Math.min(PLAN_W.outdamage, ctx.deal[payoff.idx][ctx.foeLeadIdx] / 9);
  } else if (mode === 'self' && payoff) {
    score += payoffInLead ? PLAN_W.payoffLead : -PLAN_W.payoffNotLead;
    if (leadHasDisruptor) score += PLAN_W.shieldPartner; // stall so it can set up
  } else if (mode === 'enabler' && payoff) {
    score += enablerInLead ? PLAN_W.enablerLead : -PLAN_W.enablerMissing;
    if (leadHasDisruptor) score += PLAN_W.disruptorLead;
    score += payoffInLead ? -PLAN_W.payoffLedUnsafe : PLAN_W.payoffBack; // keep it safe in back
  } else {
    // Disruption / stall: reward a disruptor + a real attacker in the lead.
    if (leadHasDisruptor) score += PLAN_W.disruptorLead;
  }

  // — Lead sanity: no two-passive-support lead (the exact failure we're fixing).
  for (const L of lead) {
    let bestOnFoes = 0;
    for (let j = 0; j < foes.length; j++) bestOnFoes = Math.max(bestOnFoes, ctx.deal[L.idx][j]);
    const enablerRole = mode === 'enabler' && (enablerCat ? L.setsCat === enablerCat : (ctx.teamHasTR ? L.trickroom : L.tailwind));
    const purposeful =
      L === payoff || L.disruptor || L.redirect || enablerRole ||
      (mode !== 'enabler' && bestOnFoes >= 55);
    if (!purposeful) score -= PLAN_W.passiveLead;
    // Pressure the predicted foe lead; punish being OHKO'd by it first.
    if (ctx.foeLeadIdx >= 0) {
      const on = ctx.deal[L.idx][ctx.foeLeadIdx];
      if (on >= 100) score += PLAN_W.pressureLead;
      else if (on >= 55) score += PLAN_W.pressureLead * 0.5;
      if (ctx.take[L.idx][ctx.foeLeadIdx] >= 100) score -= PLAN_W.ohkoedLead;
    }
    score += Math.min(4, L.speed / 50); // faster acts first (small)
  }
  // Redundant leads.
  if (l1.fakeout && l2.fakeout) score -= PLAN_W.redundant;
  if (l1.trickroom && l2.trickroom) score -= PLAN_W.redundant * 0.7;
  if (l1.tailwind && l2.tailwind) score -= PLAN_W.redundant * 0.7;

  return score;
}

// ═══════════════════════════════════════════════════════════════════════════════
// SERIES ADAPTATION — Bo3/Bo5-style, deterministic, pure function of the history.
//
// The Arena benchmark plays 5 games per opponent (a future Bo3 sim mode plays 3).
// Without memory, `planBring` is deterministic, so every game in a matchup brings
// the IDENTICAL four on both ends — wasting the series format. `seriesHistory` lets
// each game AFTER the first adjust like a real Bo3/Bo5:
//   • Lose a game → shift. Repeating the lead/4 that LOST is penalized (the more it
//     lost across the series, the stronger the shift); a WINNING lead is rewarded so
//     a side that keeps winning holds its plan.
//   • Counter what they actually brought. Once we've SEEN the opponent's brings, the
//     predicted-bring weights lean toward those OBSERVED mons (they'll bring similar),
//     and their observed lead becomes the predicted foe lead — so we plan to beat the
//     four they keep showing, not their bench.
// All of this is a PURE function of the accumulated history, so the benchmark stays
// reproducible (no randomness enters here).
// ═══════════════════════════════════════════════════════════════════════════════

/** One prior game of a matchup, from ONE side's point of view. `myOrder` is the 4
 *  I brought (1-based positions into MY six, first two = leads); `oppOrder` is the 4
 *  I SAW the opponent bring (1-based into THEIR six, first two = their leads); `won`
 *  is whether I won that game (a draw counts as NOT won for both sides). */
export interface SeriesGame {
  myOrder: number[];
  oppOrder: number[];
  won: boolean;
}

/** Series-adaptation tuning. Losing terms push away from a losing lead/4 (stronger
 *  the more it lost); winning terms hold a winning plan. Kept modest relative to the
 *  plan's own lead-fit weights (PLAN_W) so adaptation nudges the choice among sane
 *  candidates rather than overriding the matchup read. */
const HIST_W = {
  loseLeadExact: 24, // repeating the exact ordered lead pair that lost
  loseLeadPair: 15,  // same two lead mons, either order, that lost
  loseLeadOne: 6,    // one lead mon shared with a losing lead
  loseBringSame: 12, // repeating the identical 4 that lost
  loseBringOverlap: 8, // partial overlap with a losing 4 (per fraction) — explore nudge
  winLeadExact: 13,  // keeping the exact ordered lead pair that WON
  winLeadPair: 8,    // keeping the two winning lead mons (either order)
  winBringSame: 4,   // keeping the identical winning 4
} as const;

/** A prior game compacted for scoring a candidate against it. */
interface HistEntry { leadA: number; leadB: number; set: Set<number>; won: boolean; recency: number; }

/** Compact `seriesHistory` (from MY perspective) into scorable entries, with a mild
 *  recency ramp so the most recent games weigh most (recent losses/wins dominate the
 *  shift) while every game still accumulates — so a lead that lost repeatedly is
 *  penalized progressively harder. Deterministic. */
function compactHistory(seriesHistory: SeriesGame[]): HistEntry[] {
  const N = seriesHistory.length;
  const out: HistEntry[] = [];
  for (let i = 0; i < N; i++) {
    const h = seriesHistory[i];
    if (!h.myOrder || h.myOrder.length < 2) continue;
    out.push({
      leadA: h.myOrder[0],
      leadB: h.myOrder[1],
      set: new Set(h.myOrder),
      won: h.won,
      recency: 0.6 + 0.4 * ((i + 1) / N), // oldest ~0.6..newest 1.0
    });
  }
  return out;
}

/** History adjustment for one candidate (its 4-mon set + ordered lead pair) against
 *  the accumulated series: penalize repeating a LOSING lead/4 (scaled by how much it
 *  lost, via recency accumulation), reward keeping a WINNING lead/4. Pure. */
function historyAdjust(hist: HistEntry[], candSet: Set<number>, leadA: number, leadB: number, bringCount: number): number {
  let adj = 0;
  for (const h of hist) {
    const exactLead = leadA === h.leadA && leadB === h.leadB;
    const pairLead = (leadA === h.leadA || leadA === h.leadB) && (leadB === h.leadA || leadB === h.leadB);
    const oneLead = leadA === h.leadA || leadA === h.leadB || leadB === h.leadA || leadB === h.leadB;
    let overlap = 0;
    for (const p of candSet) if (h.set.has(p)) overlap++;
    const sameBring = overlap === h.set.size && candSet.size === h.set.size;
    if (!h.won) {
      if (exactLead) adj -= HIST_W.loseLeadExact * h.recency;
      else if (pairLead) adj -= HIST_W.loseLeadPair * h.recency;
      else if (oneLead) adj -= HIST_W.loseLeadOne * h.recency;
      if (sameBring) adj -= HIST_W.loseBringSame * h.recency;
      else adj -= HIST_W.loseBringOverlap * (overlap / bringCount) * h.recency;
    } else {
      if (exactLead) adj += HIST_W.winLeadExact * h.recency;
      else if (pairLead) adj += HIST_W.winLeadPair * h.recency;
      if (sameBring) adj += HIST_W.winBringSame * h.recency;
    }
  }
  return adj;
}

/** Fold the opponent's OBSERVED brings from the series into the predicted-bring
 *  `weight` (mons they actually keep bringing get pushed toward full weight — they
 *  likely bring similar again) and return their most-observed LEAD as the predicted
 *  foe lead. Aligned to the FILTERED `foes` array by walking `foeMons` with 1-based
 *  team positions (robust to any null slot). No-op when there are no foes / no history
 *  with the opponent's brings. Deterministic. */
function applyObservedFoeBring(hist: SeriesGame[], foeMons: Pokemon[], weight: number[], foeLeadIdxIn: number): number {
  if (!weight.length) return foeLeadIdxIn;
  const posToIdx = new Map<number, number>();
  let k = 0;
  for (let i = 0; i < foeMons.length; i++) {
    if (!foeMons[i]) continue;
    posToIdx.set(i + 1, k++);
  }
  const brought = new Array(weight.length).fill(0);
  const led = new Array(weight.length).fill(0);
  let games = 0;
  for (const h of hist) {
    if (!h.oppOrder || !h.oppOrder.length) continue;
    games++;
    for (let p = 0; p < h.oppOrder.length; p++) {
      const idx = posToIdx.get(h.oppOrder[p]);
      if (idx == null) continue;
      brought[idx]++;
      if (p === 0) led[idx]++; // slot 0 = their lead
    }
  }
  if (!games) return foeLeadIdxIn;
  let bestLead = foeLeadIdxIn;
  let bestLed = 0;
  for (let j = 0; j < weight.length; j++) {
    const freq = brought[j] / games; // 0..1
    if (freq > 0) weight[j] = Math.max(weight[j], Math.min(1, 0.55 + 0.45 * freq));
    if (led[j] > bestLed) { bestLed = led[j]; bestLead = j; }
  }
  return bestLead;
}

/** Optional diagnostics from a plan decision — the chosen bring, the plan-payoff,
 *  its readiness mode, and the reasoning terms. Used by the validation harness. */
export interface PlanExplain {
  bring: number[];
  leadNames: string[];
  payoffName: string | null;
  mode: PlanMode;
  feed: number;
  wall: number;
  score: number;
}

/**
 * The GAME-PLAN bring: read the foe's open six, form a plan, and bring the lead
 * pair + back 2 that gets our win condition online safely. Deterministic, no
 * playouts. Returns 1-based team positions (first two = leads). Pass `foeMons`
 * empty for a PLAYER-INDEPENDENT bring (the gauntlet-opponent side) — the matchup
 * terms vanish and the plan is built around the team's own win condition, so it
 * still leads sensibly and stays a stable, monotone yardstick.
 *
 * `explain` (optional) is filled with the chosen plan's reasoning for diagnostics.
 *
 * `seriesHistory` (optional) makes the pick ADAPTIVE across a multi-game series
 * (Bo3/Bo5). Pass the prior games of THIS matchup, from this side's perspective
 * (see {@link SeriesGame}); games 2..N then shift off a losing lead/4, hold a winning
 * one, and lean the predicted-bring toward the four the opponent keeps showing. Empty
 * / omitted → the cold game-1 plan, unchanged. Deterministic (no rng) — the same
 * entry point a future Bo3 simulation mode calls each round.
 *
 * MONOTONICITY TRADEOFF: unlike the old outcome playout (which was engineered to be
 * strictly monotone in team size by playing every candidate out), a plan-anchored
 * bring is NOT guaranteed monotone — it brings the competitively-coherent four (the
 * win condition + its enablers/support), which the rule bot pilots imperfectly, so
 * a subset that drops a setup-reliant ace / redirector can out-SCORE the full team
 * in the bot's hands (spot-checked: 13–19 pts on setup/redirection teams). This is
 * the deliberate direction of the task — read the sheet and plan sensibly rather
 * than win-maximize a nonsensical bring — and the reason `ARENA_BRING=playout`
 * keeps the monotone selector one env flag away. The dropped mons are the plan's
 * intended centerpieces, never dead weight.
 */
export function planBring(
  botMons: Pokemon[],
  foeMons: Pokemon[],
  bringCount: number,
  explain?: { out?: PlanExplain },
  seriesHistory?: SeriesGame[],
): number[] {
  const mons = botMons.map(describePlan);
  const foesRaw = foeMons.filter((p): p is Pokemon => !!p);
  const foes = foesRaw.map(describePlan);
  const nBot = mons.length;
  // Series adaptation is a pure function of the accumulated history — compact it
  // once here; empty history reproduces the cold game-1 plan exactly.
  const hist = seriesHistory && seriesHistory.length ? compactHistory(seriesHistory) : [];

  // Precompute the damage matrices ONCE (this is the only "expensive" work, and it
  // is O(nBot × F) `bestDamageOn`, not O(candidates × games)).
  const deal: number[][] = mons.map(() => new Array(foes.length).fill(0));
  const take: number[][] = mons.map(() => new Array(foes.length).fill(0));
  for (let i = 0; i < nBot; i++) {
    for (let j = 0; j < foes.length; j++) {
      // deal: our attack is scored at our MEGA forme (a stone-holder fights as its
      // Mega, so base-form damage undersells its real offense). take: the foe's
      // Mega forme likewise (foes[j].mega). Defensive Mega bulk is NOT modeled yet,
      // so `take` still reads the stone-holder's base-form bulk (a documented gap).
      deal[i][j] = bestDamageOn(mons[i].p, foes[j].p, mons[i].mega);
      take[i][j] = bestDamageOn(foes[j].p, mons[i].p, foes[j].mega);
    }
  }
  const { weight, foeLeadIdx: predLeadIdx } = predictFoeBring(foes, take, nBot, bringCount);
  // Counter what they ACTUALLY brought: once the series has shown us their brings,
  // push the mons they keep bringing toward full weight and predict their observed
  // lead — so the plan beats their real four, not their bench. (No-op game 1 / no foes.)
  const foeLeadIdx = hist.length ? applyObservedFoeBring(seriesHistory!, foeMons, weight, predLeadIdx) : predLeadIdx;
  // Weather-core plan: a weather category the TEAM both SETS (a setter) and ABUSES
  // (≥1 abuser that needs it up). Only such a team has a synergy to protect — a
  // non-weather team (or an abuser with no setter anywhere) yields an empty list, so
  // every weather term below is a no-op and its brings are unchanged.
  const teamSets = new Set<WeatherCat>();
  const teamAbuses = new Set<WeatherCat>();
  for (const m of mons) {
    if (m.setsCat) teamSets.add(m.setsCat);
    if (m.abusesCat) teamAbuses.add(m.abusesCat);
  }
  const weatherPlan: WeatherCat[] = Array.from(teamSets).filter((c) => teamAbuses.has(c));

  const ctx: PlanCtx = {
    deal, take, weight, foeLeadIdx,
    foeSpeeds: foes.map((f) => f.speed),
    predictedCount: weight.filter((w) => w >= 0.6).length,
    teamHasTR: mons.some((m) => m.trickroom),
    teamHasTailwind: mons.some((m) => m.tailwind),
    weatherPlan,
  };

  const k = Math.min(bringCount, nBot);
  const subsets = combinations(mons, k);
  let best: number[] = mons.slice(0, k).map((m) => m.pos);
  let bestScore = -Infinity;
  let bestLead: [PlanMon, PlanMon] | null = null;
  let bestSub: PlanMon[] | null = null;
  for (const sub of subsets) {
    // The candidate's 4-mon set (position-space) — same for every lead ordering, so
    // build it once per subset for the series-history term.
    const candSet = hist.length ? new Set(sub.map((m) => m.pos)) : null;
    // Constant per subset: bringing two Mega-stone holders wastes one (only one can
    // Mega). Computed once here and folded into every lead ordering's score.
    const megaPen = megaOverloadPenalty(sub);
    if (sub.length < 2) {
      const order = sub.map((m) => m.pos);
      let s = scorePlanNoLead(sub, foes, ctx) + megaPen;
      if (candSet) s += historyAdjust(hist, candSet, order[0] ?? -1, order[1] ?? -1, bringCount);
      if (s > bestScore) { bestScore = s; best = order; bestSub = sub; bestLead = null; }
      continue;
    }
    for (const [a, b] of orderedPairs(sub)) {
      let s = scorePlan(sub, [a, b], foes, ctx) + megaPen;
      // Series adaptation: shift off a losing lead/4, hold a winning one (pure history).
      if (candSet) s += historyAdjust(hist, candSet, a.pos, b.pos, bringCount);
      if (s > bestScore) {
        bestScore = s;
        bestLead = [a, b];
        bestSub = sub;
        best = [a.pos, b.pos, ...sub.filter((m) => m !== a && m !== b).map((m) => m.pos)];
      }
    }
  }

  if (explain && bestSub) {
    let payoff: PlanMon | null = null;
    let bestUse = -Infinity, feed = 0, wall = 0;
    for (const m of bestSub) {
      if (!m.payoff) continue;
      const u = payoffUsability(m, foes, ctx);
      if (u.use > bestUse) { bestUse = u.use; payoff = m; feed = u.feed; wall = u.wall; }
    }
    explain.out = {
      bring: best,
      leadNames: bestLead ? [bestLead[0].p.species.name, bestLead[1].p.species.name] : bestSub.slice(0, 2).map((m) => m.p.species.name),
      payoffName: payoff ? payoff.p.species.name : null,
      mode: planModeFor(payoff, bestSub, feed, ctx),
      feed, wall, score: bestScore,
    };
  }
  return best;
}

/** Degenerate scorer for a <2-mon subset (only reachable for a tiny team): just the
 *  subset-matchup terms, no lead structure. */
function scorePlanNoLead(sub: PlanMon[], foes: PlanMon[], ctx: PlanCtx): number {
  let score = 0;
  for (let j = 0; j < foes.length; j++) {
    let bestDeal = 0;
    for (const m of sub) bestDeal = Math.max(bestDeal, ctx.deal[m.idx][j]);
    score += dealBucket(bestDeal) * ctx.weight[j];
  }
  for (const m of sub) score += m.bst * PLAN_W.quality;
  return score;
}
