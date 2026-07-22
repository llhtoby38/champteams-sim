// The bot policy: given a battle and the side to move, choose a JointAction.
// Utility scoring over enumerated actions, with difficulty knobs.

import type { Battle, Side, Pokemon } from '@pkmn/sim';
import type { PlayerId, Difficulty, DifficultyConfig, JointAction, BotContext } from '../types';
import { enumerateJointActions } from './actions';
import { getEvaluators, getJointEvaluators } from './evaluators';
import { bestDamageOn } from './util';
import { cloneBattle } from '../engine';
import { tailwindPositionMult, trickroomPositionMult, screenPositionValue, weatherSpeedValue } from './setup-payoff';
import { isWinCondition, isSpentSupport } from './wincon';

// Difficulty = which rules the bot knows + how much it randomizes / looks ahead.
// Rules layer up: Poké Ball barely thinks; Champion knows every rule, reads your
// move, and simulates two plies. ONLY Champion reads the player's locked move.
const CORE = ['damage', 'immunity'];
const FUNDAMENTALS = [...CORE, 'fakeOut', 'protect', 'mega'];
const FULL = [...FUNDAMENTALS, 'support', 'pivot', 'contactPunish', 'weaknessPolicy'];
// Joint (whole-turn) evaluator sets. `focusFire` (focus-fire KOs, don't double
// protect, redirect quality) turns on at Ultra Ball; the win-condition-aware
// joint rules (target the win con's threat, protect a threatened win con, value
// Helping Hand's crossed KOs) are the smarter layer, added at Master Ball+.
const JOINT_CORE = ['focusFire'];
const JOINT_FULL = ['focusFire', 'winCon'];

// The probabilistic ladder. Each tier scores the candidate actions (statically,
// plus engine lookahead on Master Ball), then SAMPLES one via a softmax whose
// `temperature` sets how loose the play is: Poké Ball plays frequently
// sub-optimally, Master Ball is near-optimal-but-human. Strength also layers up
// via richer evaluator sets + lookahead, so the ladder stays monotonic. Champion
// is NOT sampled — it's a deterministic oracle (temperature 0, perfectInfo) that
// reads the locked foe move and plays the exact best response (see chooseActionCfg).
export const DIFFICULTY_CONFIGS: Record<Difficulty, DifficultyConfig> = {
  pokeball:   { evaluators: ['damage'],   jointEvaluators: [],          lookahead: 0, temperature: 0.80, epsilon: 0, perfectInfo: false },
  greatball:  { evaluators: CORE,         jointEvaluators: [],          lookahead: 0, temperature: 0.42, epsilon: 0, perfectInfo: false },
  ultraball:  { evaluators: FUNDAMENTALS, jointEvaluators: JOINT_CORE,  lookahead: 0, temperature: 0.20, epsilon: 0, perfectInfo: false },
  masterball: { evaluators: FULL,         jointEvaluators: JOINT_FULL,  lookahead: 1, temperature: 0.07, epsilon: 0, perfectInfo: false },
  champion:   { evaluators: FULL,         jointEvaluators: JOINT_FULL,  lookahead: 2, temperature: 0,    epsilon: 0, perfectInfo: true  },
};

/** The AI Arena config — the full Master Ball bot: FULL heuristics + 1-ply
 *  lookahead, deterministic (temperature 0), no perfect-info read. BOTH sides of
 *  an Arena game run this identical config so matchups are symmetric and fair,
 *  and it IS the Master Ball tier (minus the softmax) — the benchmark is Master
 *  Ball bots playing each other. Lookahead 1 makes both sides play smarter and
 *  the scores more discriminating, at ~3s/game (vs ~270ms at lookahead 0). Not
 *  part of the `Difficulty` ladder — passed straight to `chooseActionCfg`. */
export const ARENA_CFG: DifficultyConfig = {
  evaluators: FULL,
  jointEvaluators: JOINT_FULL,
  lookahead: 1,
  temperature: 0, // deterministic — both Arena sides run this identical config
  epsilon: 0,
  perfectInfo: false,
};

/** Display name shown in the action log ("… sent out X"), per difficulty. */
export const TRAINER_NAME: Record<Difficulty, string> = {
  pokeball: 'Poké Ball Trainer',
  greatball: 'Great Ball Trainer',
  ultraball: 'Ultra Ball Trainer',
  masterball: 'Master Ball Trainer',
  champion: 'Champion',
};

export interface ScoredAction {
  action: JointAction;
  score: number;
  reasons: string[];
}

/** Static score for a joint action = per-slot evaluator scores + whole-turn
 *  (joint) evaluator scores. */
function scoreJointStatic(ctx: BotContext, action: JointAction, evaluatorNames: string[], jointNames: string[] = []): ScoredAction {
  const evaluators = getEvaluators(evaluatorNames);
  let score = 0;
  const reasons: string[] = [];
  for (const slotAction of action.slots) {
    const self = ctx.me.active[slotAction.slot];
    if (!self) continue;
    for (const ev of evaluators) {
      const res = ev.evaluate(ctx, slotAction, self);
      if (res.score !== 0) {
        score += res.score;
        if (res.reason) reasons.push(`${slotAction.moveName ?? slotAction.choice}: ${res.reason}`);
      }
    }
  }
  for (const ev of getJointEvaluators(jointNames)) {
    const res = ev.evaluate(ctx, action);
    if (res.score !== 0) {
      score += res.score;
      if (res.reason) reasons.push(res.reason);
    }
  }
  return { action, score, reasons };
}

const STATUS_COST: Record<string, number> = { slp: 45, frz: 45, par: 22, brn: 20, tox: 16, psn: 10 };
const netBoost = (p: Pokemon) => (p.boosts.atk + p.boosts.def + p.boosts.spa + p.boosts.spd + p.boosts.spe);

/** Position-eval weights + the two switching-brain weights (safeSwitch / pivot),
 *  tunable so the self-play evolution arena can search them (scripts/sim-evolve.ts
 *  mutates this object per variant). These defaults are the evolved champion
 *  (gen 1, validated: hard 64%->71% vs the expert).
 *  • `safeSwitch` scales the DEFENSIVE safe-switch value scored in scoreJointStatic
 *    (pivot.ts Capability 1). Its OUTCOME is reflected in evaluatePosition for the
 *    lookahead tiers via the existing hp / alive / koPressure terms (a mon that
 *    dodged a KO stays alive and un-threatened → a better resulting position).
 *  • `pivot` scales the pivot-MOVE payoff (pivot.ts Capability 2). Parting Shot's
 *    -Atk/-SpA is likewise reflected post-hoc via the `boost` position term. */
//  • The win-condition keys (winconThreatKO / winconProtect / winconRedirect /
//    helpingHand) scale the per-turn WIN-CONDITION rules (evaluators/wincon.ts +
//    the redirect half in focusfire.ts). All KO-FIRST: each is capped below the
//    ~100 KO anchor so a guaranteed KO always outscores them.
//  • winconAlive / spentDiscount are the FUTURE-VALUE discount folded into the
//    `alive` term of evaluatePosition: a live win condition is worth a bit MORE
//    (its fractional alive-weight bonus), a role-complete + chipped support piece
//    a bit LESS — so "protect the win condition, let the spent piece trade" falls
//    out of the 1-ply eval without deep search. Kept small so it never throws away
//    a healthy piece.
export const TUNING = {
  alive: 592, hp: 210, koPressure: 47, status: 1, boost: 12, tailwind: 64, trickroom: 50, screen: 1.3, weather: 30, safeSwitch: 1, pivot: 1,
  winconThreatKO: 34, winconProtect: 50, winconRedirect: 34, helpingHand: 58, winconAlive: 0.25, spentDiscount: 0.35,
};

/** Position evaluation used to score the *result* of a lookahead ply, from the
 *  bot's perspective. Beyond HP + fainted count: a statused/boosted foe and our
 *  own speed control are worth real points, so the bot values more than chip. */
function evaluatePosition(battle: Battle, meId: PlayerId): number {
  const me = battle[meId];
  const foe = battle[meId === 'p1' ? 'p2' : 'p1'];
  const hp = (s: Side) => s.pokemon.reduce((acc, p) => acc + (p.maxhp ? p.hp / p.maxhp : 0), 0);
  const statusBurden = (s: Side) => s.active.reduce((a, p) => a + (p && p.hp > 0 ? (STATUS_COST[p.status] || 0) : 0), 0);
  const boostSwing = (s: Side) => s.active.reduce((a, p) => a + (p && p.hp > 0 ? netBoost(p) : 0), 0);

  // FUTURE-VALUE-weighted "how many mons are alive": each live mon is worth 1,
  // but a live WIN CONDITION is worth a bit MORE (keeping it alive is the plan)
  // and a role-complete + chipped SUPPORT piece a bit LESS (it already did its job,
  // so trading it costs little). This makes "protect the win condition, let the
  // spent piece trade" emerge at 1-ply. Conservative weights (see TUNING) — a
  // HEALTHY piece is never discounted, so nothing gets thrown away.
  const weightedAlive = (s: Side): number => {
    let n = 0;
    for (const p of s.pokemon) {
      if (p.hp <= 0) continue;
      if (isWinCondition(p)) n += 1 + TUNING.winconAlive;
      else if (isSpentSupport(p, s, battle)) n += 1 - TUNING.spentDiscount;
      else n += 1;
    }
    return n;
  };

  // A Pokémon is worth far more than chip damage — preserving one (e.g. by
  // pivoting into an immunity) must beat trading it for ~80% on a foe.
  let score = (hp(me) - hp(foe)) * TUNING.hp + (weightedAlive(me) - weightedAlive(foe)) * TUNING.alive;
  score += (statusBurden(foe) - statusBurden(me)) * TUNING.status;  // their status helps us
  score += (boostSwing(me) - boostSwing(foe)) * TUNING.boost;       // net stat stages
  // Field-state credit, payoff-aware (see setup-payoff.ts): Tailwind/Trick Room
  // scaled by how much your side actually cashes in the speed, screens by threat
  // blunted — symmetric, so the foe holding it is a penalty. This is what lets
  // lookahead "see" that setting a delayed-payoff move was worth the turn.
  score += (tailwindPositionMult(me, foe) - tailwindPositionMult(foe, me)) * TUNING.tailwind;
  score += trickroomPositionMult(battle, me, foe) * TUNING.trickroom; // signed: favours the slower side
  score += (screenPositionValue(me, foe) - screenPositionValue(foe, me)) * TUNING.screen;
  // Weather: the Swift-Swim-style SPEED benefit lookahead can't see from damage
  // alone (rain/sun OFFENSE is already priced into weather-aware damage above).
  score += (weatherSpeedValue(battle, me, foe) - weatherSpeedValue(battle, foe, me)) * TUNING.weather;
  // KO pressure: positions where we threaten OHKOs and aren't threatened are
  // strong even at equal HP — but kept modest so "I can finish a mon I just
  // chipped" doesn't outweigh keeping a teammate alive.
  score += koPressure(me, foe) * TUNING.koPressure;
  return score;
}

/** (# foe actives we can OHKO next turn) − (# of our actives the foe can OHKO). */
function koPressure(me: Side, foe: Side): number {
  const liveMe = me.active.filter((p): p is Pokemon => !!p && p.hp > 0);
  const liveFoe = foe.active.filter((p): p is Pokemon => !!p && p.hp > 0);
  let p = 0;
  for (const f of liveFoe) if (liveMe.some((m) => bestDamageOn(m, f) >= (f.hp / f.maxhp) * 100)) p += 1;
  for (const m of liveMe) if (liveFoe.some((f) => bestDamageOn(f, m) >= (m.hp / m.maxhp) * 100)) p -= 1;
  return p;
}

/** Choose the bot's action. `meId` is the bot's player id.
 *  `knownFoeChoice` is the opponent's locked-in choice string this turn; on
 *  Impossible (perfectInfo) the bot uses it to play the exact counter. */
export function chooseAction(
  battle: Battle,
  meId: PlayerId,
  difficulty: Difficulty,
  rng: () => number = Math.random,
  knownFoeChoice?: string | null,
): ScoredAction | null {
  return chooseActionCfg(battle, meId, DIFFICULTY_CONFIGS[difficulty], rng, knownFoeChoice, difficulty);
}

/** Choose the bot's action from an explicit `DifficultyConfig` rather than a
 *  named `Difficulty`. This is the real implementation `chooseAction` calls, and
 *  the entry point the AI Arena uses (via `ARENA_CFG`) so a fast static config
 *  can be run without adding a tier to the `Difficulty` enum. `difficulty` is
 *  only carried through to `BotContext` for evaluators that read it. */
export function chooseActionCfg(
  battle: Battle,
  meId: PlayerId,
  cfg: DifficultyConfig,
  rng: () => number = Math.random,
  knownFoeChoice?: string | null,
  difficulty: Difficulty = 'masterball',
): ScoredAction | null {
  // EVENT-DEPTH GUARD. The static evaluators probe hypothetical stats via
  // `getStat()`, which fires the mon's onModifyAtk/onModifySpA ability hooks. The
  // pinch abilities (Torrent / Blaze / Overgrow / Swarm) read the battle's ACTIVE
  // move type — null during this out-of-turn probing — and THROW. @pkmn/sim
  // increments `eventDepth` before invoking a handler but decrements it on the
  // straight-line path (NOT in a finally), so every thrown probe LEAKS one level of
  // depth. A few such leaks per turn (guaranteed whenever a pinch-ability mon like
  // Blastoise-Torrent is active and the evaluators score its moves) accumulate until
  // the next REAL `makeChoices` trips the engine's depth-8 "Stack overflow" guard —
  // silently turning a winnable game into a draw (this is what capped setup teams
  // that bring such a mon at perf ~0.5). Snapshot the depth on entry and restore it
  // on every exit so evaluator probing can never corrupt the live battle.
  const depthRef = battle as unknown as { eventDepth: number };
  const depth0 = depthRef.eventDepth;
  try {
    return chooseActionCfgInner(battle, meId, cfg, rng, knownFoeChoice, difficulty);
  } finally {
    depthRef.eventDepth = depth0;
  }
}

function chooseActionCfgInner(
  battle: Battle,
  meId: PlayerId,
  cfg: DifficultyConfig,
  rng: () => number,
  knownFoeChoice: string | null | undefined,
  difficulty: Difficulty,
): ScoredAction | null {
  const me = battle[meId];
  const foeId: PlayerId = meId === 'p1' ? 'p2' : 'p1';
  const foe = battle[foeId];
  const ctx: BotContext = { battle, me, foe, difficulty };

  const actions = enumerateJointActions(me);
  if (!actions.length) return null;

  // Static pass first (also prunes the candidate set for lookahead / softmax).
  // Per-action guard: a malformed mon (e.g. a Champions mega like Pyroar-Mega
  // whose data recurses the damage model) can overflow the evaluator. Never let
  // that crash the whole game — score the offending action very low so the bot
  // just picks a safe legal move instead, and the game plays out normally.
  const scored = actions.map((a) => {
    try { return scoreJointStatic(ctx, a, cfg.evaluators, cfg.jointEvaluators); }
    catch { return { action: a, score: -1e6, reasons: ['eval-error'] }; }
  });
  scored.sort((a, b) => b.score - a.score);

  // --- Champion ORACLE: deterministic exact best response to the KNOWN move. --
  // With perfect info AND the foe's locked choice in hand, Champion doesn't
  // predict or sample: it enumerates its FULL legal option set, simulates each
  // against the known reply, and takes the genuinely best (max) — see below.
  if (cfg.perfectInfo && knownFoeChoice) {
    return oracleBestResponse(battle, meId, foeId, scored, knownFoeChoice, cfg);
  }

  let ranked = scored;
  if (cfg.lookahead > 0) {
    // Refine the top candidates with real engine simulation against the foe's
    // assumed best (competent) reply. Lookahead must NEVER throw out of
    // chooseAction (that would freeze the UI) — failures degrade to the
    // candidate's static score. (Champion-with-known is handled by the oracle
    // above; a Champion WITHOUT a known move — e.g. a forced-switch step — falls
    // through here and predicts a reply, staying deterministic at temperature 0.)
    const staticWidth = cfg.lookahead >= 2 ? 10 : 12;
    const topStatic = scored.slice(0, Math.min(staticWidth, scored.length));
    // ALWAYS simulate switches too. A defensive pivot (e.g. switching a mon into
    // one immune to the foe's locked move) often dodges a KO the static score
    // undervalues — without this it gets pruned before lookahead ever sees it.
    const seen = new Set(topStatic.map((s) => s.action.choice));
    const switchJoints = scored.filter((s) => !seen.has(s.action.choice) && s.action.slots.some((a) => a.kind === 'switch')).slice(0, 8);
    const top = [...topStatic, ...switchJoints];
    ranked = top.map((cand) => {
      try {
        const sim = cloneBattle(battle);
        const foeReply = bestStaticReply(sim, foeId);
        if (meId === 'p1') sim.makeChoices(cand.action.choice, foeReply);
        else sim.makeChoices(foeReply, cand.action.choice);
        // 1-ply: evaluate the resulting position. 2-ply (Champion): also play
        // out our best follow-up, so it sees one turn deeper than Master Ball.
        const posScore = sim.ended || cfg.lookahead < 2 ? evaluatePosition(sim, meId) : followupValue(sim, meId, foeId);
        return { ...cand, score: cand.score * 0.1 + posScore };
      } catch {
        return cand;
      }
    });
    ranked.sort((a, b) => b.score - a.score);
  }

  // --- Selection: softmax sampling (the probabilistic ladder). --------------
  if (cfg.temperature > 0 && ranked.length > 1) {
    return softmaxSample(ranked, cfg.temperature, rng);
  }
  // Legacy hard random floor (unused on the softmax tiers; kept for configs
  // that opt into a flat random component).
  if (cfg.epsilon > 0 && rng() < cfg.epsilon && ranked.length > 1) {
    const idx = 1 + Math.floor(rng() * (ranked.length - 1));
    return ranked[idx];
  }
  return ranked[0];
}

/**
 * Softmax sampling over scored candidates (sorted DESC): `p_i ∝ exp(z_i / T)`
 * where `z_i = (score_i − maxScore) / spread` is the score normalized by the
 * candidate spread (max − min). Normalizing by the spread makes the temperature
 * behave consistently regardless of the raw score magnitude (chip-damage points
 * vs thousand-point position evals): T is always "fraction of the score spread",
 * so `T→0` collapses to the deterministic best and larger T flattens toward
 * uniform. Samples with the provided (seeded) rng so the pick is reproducible.
 */
function softmaxSample(scored: ScoredAction[], temperature: number, rng: () => number): ScoredAction {
  const maxScore = scored[0].score; // sorted desc
  let minScore = maxScore;
  for (const s of scored) if (s.score < minScore) minScore = s.score;
  const spread = Math.max(maxScore - minScore, 1e-6);
  const denom = spread * temperature;
  const weights = scored.map((s) => Math.exp((s.score - maxScore) / denom));
  let sum = 0;
  for (const w of weights) sum += w;
  let r = rng() * sum;
  for (let i = 0; i < scored.length; i++) {
    r -= weights[i];
    if (r <= 0) return scored[i];
  }
  return scored[scored.length - 1];
}

/**
 * Champion oracle. The foe's move is KNOWN, so there's no prediction and no
 * sampling: enumerate EVERY legal joint action, simulate each against that exact
 * reply, and keep the one that leads to the best resulting position — the
 * genuine best response. The full-set 1-ply pass is the argmax basis (nothing is
 * pruned before simulation); the top contenders are then refined one ply deeper
 * (Champion's extra depth) to break near-ties by the stronger follow-up. Fully
 * deterministic: same battle + same known reply ⇒ same choice. Never throws —
 * per-candidate engine hiccups degrade to that candidate's 1-ply value.
 */
function oracleBestResponse(
  battle: Battle,
  meId: PlayerId,
  foeId: PlayerId,
  scored: ScoredAction[],
  knownFoeChoice: string,
  cfg: DifficultyConfig,
): ScoredAction {
  // 1-ply: simulate the FULL option set against the known reply.
  const onePly = scored.map((cand) => {
    try {
      const sim = cloneBattle(battle);
      if (meId === 'p1') sim.makeChoices(cand.action.choice, knownFoeChoice);
      else sim.makeChoices(knownFoeChoice, cand.action.choice);
      return { cand, pos: evaluatePosition(sim, meId), sim, ended: sim.ended };
    } catch {
      return { cand, pos: -Infinity, sim: null as Battle | null, ended: false };
    }
  });
  onePly.sort((a, b) => b.pos - a.pos);

  // 2-ply refine on the realistic contenders (Champion depth), taking the max.
  const refineCount = Math.min(16, onePly.length);
  let best = onePly[0];
  let bestVal = -Infinity;
  for (let i = 0; i < refineCount; i++) {
    const o = onePly[i];
    let val = o.pos;
    if (cfg.lookahead >= 2 && o.sim && !o.ended) {
      try { val = followupValue(o.sim, meId, foeId); } catch { val = o.pos; }
    }
    if (val > bestVal) { bestVal = val; best = o; }
  }
  return { action: best.cand.action, score: bestVal, reasons: best.cand.reasons };
}

/** Value of a position after playing our OWN best follow-up (the 2nd ply for
 *  Impossible). Narrow on purpose — depth, not breadth, at this level. */
function followupValue(battle: Battle, meId: PlayerId, foeId: PlayerId): number {
  const me = battle[meId];
  const acts = enumerateJointActions(me);
  if (!acts.length) return evaluatePosition(battle, meId); // we wait / nothing to do
  const ctx: BotContext = { battle, me, foe: battle[foeId], difficulty: 'masterball' };
  const scored = acts
    .map((a) => scoreJointStatic(ctx, a, DIFFICULTY_CONFIGS.masterball.evaluators, DIFFICULTY_CONFIGS.masterball.jointEvaluators))
    .sort((a, b) => b.score - a.score);
  let best = -Infinity;
  for (const cand of scored.slice(0, 4)) {
    try {
      const sim = cloneBattle(battle);
      const foeReq = sim[foeId].activeRequest as { wait?: boolean } | undefined;
      const foeReply = !foeReq || foeReq.wait ? '' : bestStaticReply(sim, foeId);
      if (meId === 'p1') sim.makeChoices(cand.action.choice, foeReply);
      else sim.makeChoices(foeReply, cand.action.choice);
      best = Math.max(best, evaluatePosition(sim, meId));
    } catch { /* skip */ }
  }
  return best === -Infinity ? evaluatePosition(battle, meId) : best;
}

/** The foe's best static joint choice — the assumed reply during lookahead. Uses
 *  the FULL rule set so the bot plans against a COMPETENT opponent (modelling it
 *  as a damage-only bot made the lookahead over-optimistic). */
function bestStaticReply(battle: Battle, foeId: PlayerId): string {
  const foe = battle[foeId];
  const actions = enumerateJointActions(foe);
  if (!actions.length) return 'default';
  const ctx: BotContext = {
    battle,
    me: foe,
    foe: battle[foeId === 'p1' ? 'p2' : 'p1'],
    difficulty: 'masterball',
  };
  // Light evaluator set: predicting the opponent's reply only needs the
  // fundamentals (damage / immunity / fake out / protect / focus-fire); the
  // heavier rules barely change the predicted move and cost a lot per call.
  const scored = actions.map((a) => scoreJointStatic(ctx, a, DIFFICULTY_CONFIGS.ultraball.evaluators, DIFFICULTY_CONFIGS.ultraball.jointEvaluators));
  scored.sort((a, b) => b.score - a.score);
  return scored[0].action.choice;
}
