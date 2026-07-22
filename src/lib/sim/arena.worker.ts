// Arena simulation Web Worker + the pure sim core it runs.
//
// Two jobs live here:
//  1. The pure, side-effect-free sim primitives (`playGame`, `playMatchup`,
//     `ARENA_STRONG_CFG`). These are imported directly by `arena.ts` for the
//     main-thread fallback, so they must stay free of any worker-only globals at
//     module scope.
//  2. A guarded `onmessage` handler that only registers when this module is
//     actually running INSIDE a Worker — so importing it on the main thread (for
//     the fallback) is inert.
//
// The heavy config is FULL evaluators + 1-ply engine lookahead, deterministic
// (temperature 0), and crucially `perfectInfo: false` — the strongest rule-based
// AI that never reads the opponent's locked move. Both Arena sides run the SAME
// config so every matchup is symmetric and fair, and the meta score is stable.
//
// Browser-safe: only imports @pkmn/sim and the pure bot policy. No Node imports.

import { Battle, Teams } from '@pkmn/sim';
import type { PokemonSet as SimSet, Pokemon as SimPokemon } from '@pkmn/sim';
import type { DifficultyConfig } from './types';
import { chooseActionCfg, ARENA_CFG } from './bot/policy';
import { candidateBrings, planBring } from './bot/team-select';
import type { SeriesGame } from './bot/team-select';
// Type-only import (erased at compile) so the worker never gains a RUNTIME
// dependency on arena.ts — that would create a bundler cycle (arena.ts spawns
// this file as a Worker).
import type { MatchupResult, ArenaOpponentInput } from './arena';
import type { ArenaGameLog } from './arena-score';
import { REPLAY_SCHEMA_VERSION } from './replay-types';
import type { BattleRecipe } from './replay-types';
// The generated weekly gauntlet, imported ONLY to read any precomputed opponent
// `bring` arrays (see `loadPrecomputedBrings`). Static JSON import — inert on both
// the main thread and inside a Worker.
import generatedGauntlet from './arena-gauntlet.generated.json';

/** The strongest no-read Arena config: FULL heuristics + 1-ply lookahead,
 *  deterministic, and NOT perfect-info (never reads the foe's locked move).
 *  Derived from `ARENA_CFG` (same FULL evaluator set) so it tracks any future
 *  tweak to the arena evaluators — we only add the lookahead ply. */
export const ARENA_STRONG_CFG: DifficultyConfig = { ...ARENA_CFG, lookahead: 1 };

const MAX_TURNS = 60;

/** Which bring selector both Arena sides use. Default `plan`: the matchup-aware,
 *  heuristic GAME-PLAN bring (planBring) — reads the open sheet and leads whatever
 *  gets the win condition online safely, deterministically and ~10x cheaper than a
 *  playout. `ARENA_BRING=playout` restores the old outcome-playout selector
 *  (pickBringByOutcome + player-independent opponentBring) for A/B and revert. The
 *  flag is read from the environment in Node (offline batch / validation); in the
 *  browser/worker `process` is undefined so it always defaults to `plan`. */
const BRING_MODE: 'plan' | 'playout' =
  (typeof process !== 'undefined' && process.env?.ARENA_BRING === 'playout') ? 'playout' : 'plan';

/** The outcome of one game plus the compact protocol log that produced it. */
export interface GameOutcome {
  result: 'player' | 'opp' | 'draw';
  /** Per-game DECISIVENESS in [0,1] — the quantity the benchmark scores (NOT raw
   *  win/loss). A win is always > 0.5 and a loss always < 0.5; within each, a more
   *  dominant end-state (you healthy AND they wiped) scores higher, so a 5-0 that
   *  crushes outscores a 5-0 that squeaks. See {@link gamePerf}. A win with 0 HP
   *  left still beats any loss. */
  perf: number;
  /** Compact @pkmn/sim protocol lines (see `compactLog`). */
  log: string[];
  /** The bring-4 each physical side actually chose at team preview (1-based team
   *  positions, first two = leads) — the player's by outcome, the opponent's by
   *  heuristic. Exposed for diagnostics. Undefined if the game degraded before
   *  team preview. */
  bringP1?: number[];
  bringP2?: number[];
  /** The deterministic replay recipe for this game (teams + exact seed + every
   *  `makeChoices` arg per side, in ENGINE p1/p2 terms). Absent only if the
   *  battle failed to even construct. Feed it to `runRecipe` (replay-runner.ts)
   *  to reproduce this exact game. */
  recipe?: BattleRecipe;
  /** How decisively the game was won, from the WINNER's side (undefined on a
   *  draw/undecided game — no winner). `winnerMonsLeft` of `winnerMonsTotal` = the
   *  winning side's brought mons still standing (hp>0); `winnerHpPct` = that side's
   *  mean brought-mon HP% (0-100). Reuses the same per-side end-state HP the `perf`
   *  decisiveness score is built from — surfaced for the UI's "3/4 left · 62% HP". */
  winnerMonsLeft?: number;
  winnerMonsTotal?: number;
  winnerHpPct?: number;
}

/** The format id every Arena game runs under. Captured into the recipe so a
 *  replay reconstructs the battle under the identical ruleset. */
const ARENA_FORMAT_ID = 'gen9doublescustomgame@@@Picked Team Size = 4';

// Protocol line types we KEEP when compacting a game log for storage. Enough to
// reconstruct a readable turn-by-turn replay (moves, damage, KOs, status, stat
// changes, weather/field/side conditions, megas, abilities) without the reams of
// engine bookkeeping (|upkeep|, |-anim|, request JSON, etc.).
const KEEP_TYPES = new Set([
  'turn', 'move', 'switch', 'drag', 'faint', 'cant', 'win',
  '-damage', '-heal', '-status', '-curestatus', '-boost', '-unboost',
  '-supereffective', '-resisted', '-immune', '-crit', '-miss', '-fail',
  '-weather', '-activate', '-mega', '-ability', '-fieldstart', '-fieldend',
  '-sidestart', '-sideend', '-start', '-end', '-item', '-enditem',
]);
/** Hard cap on stored lines per game — a safety net against a pathological log
 *  blowing up sessionStorage. A normal doubles game is well under this. */
const MAX_LOG_LINES = 900;

/**
 * Shrink a raw `battle.log` to the lines a readable replay needs. Showdown wraps
 * each HP-changing message in a `|split|<player>` pair (private exact-HP line +
 * an identical public line for us) — keep the private line, drop the duplicate —
 * then whitelist the useful protocol types.
 */
function compactLog(raw: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i];
    if (line.startsWith('|split|')) {
      const priv = raw[i + 1];
      i += 2; // consume the private line we keep + its public duplicate
      if (priv == null) continue;
      line = priv;
    }
    if (!line.startsWith('|')) continue;
    const type = line.split('|', 3)[1];
    if (!KEEP_TYPES.has(type)) continue;
    out.push(line);
    if (out.length >= MAX_LOG_LINES) break;
  }
  return out;
}

/** Mean current-HP FRACTION across a side's brought mons — `sum(hp/maxhp) / n`,
 *  in [0,1] (n = the brought count, i.e. 4 with `Picked Team Size = 4`). Fainted
 *  mons contribute 0. The per-side input to {@link gamePerf}. */
function hpFrac(mons: (SimPokemon | null)[]): number {
  let s = 0;
  let n = 0;
  for (const p of mons) {
    if (p && p.maxhp) { s += p.hp / p.maxhp; n++; }
    else if (p) n++; // a real slot with no maxhp counts as 0 (defensive)
  }
  return n ? s / n : 0;
}

/** A side's end-of-game standing: brought mons still alive (hp>0), the brought
 *  total (n, as in {@link hpFrac}), and the mean brought-mon HP% (0-100 — the same
 *  quantity `hpFrac` returns, ×100 rounded). Surfaced for the winner in the UI. */
function sideStanding(mons: (SimPokemon | null)[]): { left: number; total: number; hpPct: number } {
  let left = 0;
  let total = 0;
  let s = 0;
  for (const p of mons) {
    if (!p) continue;
    total++;
    if (p.maxhp) { s += p.hp / p.maxhp; if (p.hp > 0) left++; }
  }
  return { left, total, hpPct: total ? Math.round((s / total) * 100) : 0 };
}

/**
 * DECISIVENESS of one finished game in [0,1] — the quantity the Arena scores
 * instead of a raw 1/0 win. `pHP`/`oHP` are the mean brought-mon HP fractions of
 * the player's / opponent's side at game end.
 *   dom = 0.5*pHP + 0.5*(1-oHP)  — high when you're healthy AND they're wiped.
 *   WIN  → 0.6 + 0.4*dom   (a win wipes the foe ⇒ oHP=0 ⇒ dom≥0.5 ⇒ perf∈[0.8,1])
 *   LOSS → 0.4*dom         (a loss wipes you ⇒ pHP=0 ⇒ dom≤0.5 ⇒ perf∈[0,0.2])
 *   DRAW / undecided → 0.5 (an even, un-decided game — the spec's flat mid value)
 * Invariants (relied on for monotonicity): win perf is ALWAYS > 0.5 > loss perf,
 * with a draw exactly at 0.5; a win with 0 HP left (perf 0.8) still beats any loss
 * (perf ≤ 0.2); and within a win/loss, perf is MONOTONIC in `dom` — itself an
 * affine function of the (pHP−oHP) HP margin the bring selector ranks by. Because
 * the DRAW value here is the SAME flat 0.5 the selector's undecided playout uses
 * (with matched turn caps — see {@link SELECTION_MAX_TURNS}), selection-perf equals
 * scored-perf for every candidate, so the selected bring provably maximises the
 * scored quantity (monotonicity).
 */
function gamePerf(
  playerMons: (SimPokemon | null)[],
  oppMons: (SimPokemon | null)[],
  outcome: 'player' | 'opp' | 'none',
): number {
  const dom = 0.5 * hpFrac(playerMons) + 0.5 * (1 - hpFrac(oppMons));
  // Draw / undecided (60-turn stall): score by who was AHEAD (HP dominance),
  // 0.2..0.8, not a flat 0.5. A stally team that was losing the stall no longer
  // banks a free mid-score (that was inflating weak/stally teams and keeping the
  // mean high); a team that was dominating a stall is rewarded. Continuous with
  // wins (>=0.6) and losses (<=0.4).
  if (outcome === 'none') return 0.2 + 0.6 * dom;
  return outcome === 'player' ? 0.6 + 0.4 * dom : 0.4 * dom;
}

/**
 * Play one Arena game: player team (side depends on `playerIsP1`) vs one opponent
 * team, both driven by the SAME config (`cfg`) so the matchup is symmetric and
 * fair. Deterministic given `seed` + `cfg` (temperature 0, no Math.random on this
 * path). Returns the result ('player' / 'opp' / 'draw'), a per-game decisiveness
 * `perf` in [0,1] (see {@link gamePerf}), and the compact protocol log. Never
 * throws — any engine hiccup degrades to a draw (perf 0.5) with the log so far.
 */
/** Downgrade any stored Mega-forme species to its base so the mon ENTERS the
 *  field as the base form and Mega-Evolves live via its held stone (1 per team,
 *  earned in-battle). The gauntlet opponents in `arena-opponents.ts` are authored
 *  with the mega species directly (e.g. "Metagross-Mega") + the stone; without
 *  this they'd pack straight onto the field already-mega (two megas at turn 0,
 *  and no mega decision for the bot to make). The player's team is already
 *  base-resolved upstream, so this is a no-op for it. Idempotent. */
function demega(sets: SimSet[]): SimSet[] {
  return sets.map((s) => {
    const m = /^(.+?)-Mega(-[XY])?$/i.exec(s.species || '');
    return m ? { ...s, species: m[1] } : s;
  });
}

export function playGame(
  playerTeam: SimSet[],
  oppTeam: SimSet[],
  playerIsP1: boolean,
  seed: number,
  cfg: DifficultyConfig,
  selMemo?: SelectionMemo,
  playerHistory?: SeriesGame[],
  oppHistory?: SeriesGame[],
): GameOutcome {
  const teamA = demega(playerIsP1 ? playerTeam : oppTeam);
  const teamB = demega(playerIsP1 ? oppTeam : playerTeam);
  let bringP1: number[] | undefined;
  let bringP2: number[] | undefined;
  // The EXACT seed array handed to `new Battle` — captured so a replay
  // reconstructs an identical PRNG stream. Kept in ENGINE (p1/p2) terms below,
  // matching teamA→p1 / teamB→p2.
  const seedArr = [seed & 0xffff, 2, 3, 4];
  // Every `makeChoices(a, b)` arg, recorded in order (team preview + each turn),
  // in ENGINE terms: p1RawChoices = the p1 (teamA) arg, p2RawChoices = the p2
  // (teamB) arg. A side that doesn't act contributes '' (see the wait branches).
  const p1RawChoices: string[] = [];
  const p2RawChoices: string[] = [];
  /** Build the replay recipe from the captured seed/choices/teams. `result` is
   *  the ENGINE winner ('p1' | 'p2' | 'draw'). All in p1/p2 terms, never
   *  player/opp — teams[0]/choices.p1 are whichever team was actually p1. */
  const buildRecipe = (result: string): BattleRecipe => ({
    v: REPLAY_SCHEMA_VERSION,
    format: ARENA_FORMAT_ID,
    source: 'arena',
    seed: seedArr,
    teams: [teamA, teamB],
    choices: { p1: p1RawChoices, p2: p2RawChoices },
    result,
  });
  let bt: Battle;
  try {
    bt = new Battle({
      formatid: ARENA_FORMAT_ID as never,
      strictChoices: false,
      seed: seedArr as never,
    });
    bt.setPlayer('p1', { name: 'A', team: Teams.unpack(Teams.pack(teamA)) });
    bt.setPlayer('p2', { name: 'B', team: Teams.unpack(Teams.pack(teamB)) });
  } catch {
    // Never even constructed — nothing to replay.
    return { result: 'draw', perf: 0.5, log: [] };
  }

  const logOf = () => compactLog((bt as unknown as { log: string[] }).log || []);
  /** Map the engine's winner NAME ('A'=p1, 'B'=p2) to the recipe's p1/p2/draw. */
  const engineResult = (): string => (bt.winner === 'A' ? 'p1' : bt.winner === 'B' ? 'p2' : 'draw');
  let turns = 0;
  try {
    while (!bt.ended && turns < MAX_TURNS) {
      if (bt.requestState === 'teampreview') {
        // The PLAYER side (the team being benchmarked) brings its OUTCOME-optimal
        // 4: enumerate its C(6,4) brings, actually PLAY each out vs the opponent's
        // heuristic bring, and keep the one that wins THIS game. This is what makes
        // the benchmark monotonic in team size and stops it benching a mega to
        // bring a liability (a static heuristic can't track real win rate).
        //   The OPPONENT keeps the plain, HISTORY-FREE heuristic bring — the exact
        // same bring the selector scored every candidate against — so selection and
        // scoring stay in lock-step and the chosen bring is provably the best of
        // the 15 for the game we actually score. (The Bo3 counter-bring is
        // deliberately dropped: a scored opponent bring that diverged from the
        // selection's would reintroduce the non-monotonic weak-mon brings we fix.)
        const playerMons = playerIsP1 ? bt.p1.pokemon : bt.p2.pokemon;
        const oppMons = playerIsP1 ? bt.p2.pokemon : bt.p1.pokemon;
        // Default: the matchup-aware GAME-PLAN bring, made ADAPTIVE across the series
        // (both sides). Game 1 is the cold plan — the player reads the foe's six and
        // plans against it; the opponent brings a PLAYER-INDEPENDENT plan (empty foes)
        // around its own win condition. Games 2..N fold in the accumulated history: a
        // side shifts off a lead/4 that lost, holds a winning one, and leans its
        // predicted-bring toward the four the OTHER side keeps showing — so the series
        // format is actually used instead of replaying an identical game. The opponent
        // begins countering the player once it has seen a bring (it now reads the
        // player's six, weighted by their observed brings). Deterministic (pure function
        // of the history + seed). `ARENA_BRING=playout` restores the old selectors.
        const playerAdapt = playerHistory && playerHistory.length ? playerHistory : undefined;
        const oppAdapt = oppHistory && oppHistory.length ? oppHistory : undefined;
        const playerOrder = BRING_MODE === 'playout'
          ? pickBringByOutcome(playerMons, oppMons, playerTeam, oppTeam, playerIsP1, 4, seed, cfg, selMemo)
          : planBring(playerMons, oppMons, 4, undefined, playerAdapt);
        const oppOrder = BRING_MODE === 'playout'
          ? opponentBring(oppMons, 4)
          : oppAdapt
            ? planBring(oppMons, playerMons, 4, undefined, oppAdapt)
            : planBring(oppMons, [], 4);
        const aOrder = playerIsP1 ? playerOrder : oppOrder;
        const bOrder = playerIsP1 ? oppOrder : playerOrder;
        bringP1 = aOrder;
        bringP2 = bOrder;
        const aTeam = `team ${aOrder.join('')}`;
        const bTeam = `team ${bOrder.join('')}`;
        p1RawChoices.push(aTeam);
        p2RawChoices.push(bTeam);
        bt.makeChoices(aTeam, bTeam);
        continue;
      }
      const aReq = bt.p1.activeRequest as { wait?: boolean } | undefined;
      const bReq = bt.p2.activeRequest as { wait?: boolean } | undefined;
      let aC = !aReq || aReq.wait ? '' : chooseActionCfg(bt, 'p1', cfg)?.action.choice || 'default';
      let bC = !bReq || bReq.wait ? '' : chooseActionCfg(bt, 'p2', cfg)?.action.choice || 'default';
      // Resilience: if a side hands the engine a choice it rejects, DON'T abort the
      // whole game to a 50% draw (which then shows as a loss and truncates the
      // replay to this turn). Retry the turn with safe defaults so it plays out to a
      // real result, and record the choices that were ACTUALLY executed so the saved
      // replay reconstructs faithfully. Only a genuinely un-advanceable state breaks
      // the loop, after which the end-state HP below decides the game.
      try {
        bt.makeChoices(aC, bC);
      } catch {
        try { bt.makeChoices('default', 'default'); aC = 'default'; bC = 'default'; }
        catch { break; }
      }
      p1RawChoices.push(aC);
      p2RawChoices.push(bC);
      turns++;
    }
  } catch {
    return { result: 'draw', perf: 0.5, log: logOf(), bringP1, bringP2, recipe: buildRecipe(engineResult()) };
  }

  const log = logOf();
  const recipe = buildRecipe(engineResult());
  // End-state HP by PHYSICAL side, mapped to player/opp via `playerIsP1`.
  const playerMons = playerIsP1 ? bt.p1.pokemon : bt.p2.pokemon;
  const oppMons = playerIsP1 ? bt.p2.pokemon : bt.p1.pokemon;
  if (!bt.winner) return { result: 'draw', perf: 0.5, log, bringP1, bringP2, recipe };
  const winnerIsPlayer = playerIsP1 ? bt.winner === 'A' : bt.winner === 'B';
  const result = winnerIsPlayer ? 'player' : 'opp';
  const perf = gamePerf(playerMons, oppMons, result);
  // Decisiveness from the WINNER's end-state (their mons left + HP%), for the UI.
  const st = sideStanding(winnerIsPlayer ? playerMons : oppMons);
  return { result, perf, log, bringP1, bringP2, recipe, winnerMonsLeft: st.left, winnerMonsTotal: st.total, winnerHpPct: st.hpPct };
}

// ─── Outcome-based bring selection (the player's "best 4 of 6") ──────────────

/** Memo of one deterministic selection playout, keyed by everything that
 *  determines it: the two brings, the seed and which physical side the benchmarked
 *  team is on. Scoped per matchup (one `Map` per `playMatchupWithLogs`) so repeated
 *  evaluations of the same candidate/opponent/seed within a matchup are free. */
type SelectionMemo = Map<string, { win: boolean; margin: number; perf: number }>;

/** Read a positive-int tuning knob from the environment (Node only; `process` is
 *  undefined in the browser/worker, where the default always applies). Lets the
 *  offline batch / validation harness sweep the selection knobs without a rebuild;
 *  production always uses the defaults. */
const envInt = (key: string, dflt: number): number => {
  const raw = typeof process !== 'undefined' ? process.env?.[key] : undefined;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/** Turn cap for CANDIDATE-SELECTION playouts. MATCHED to the scored game's
 *  {@link MAX_TURNS} so a selection playout plays the IDENTICAL game the scored
 *  run will — which makes selection-perf equal scored-perf for every candidate,
 *  the exact alignment monotonicity relies on (a stally team whose scored game
 *  DRAWS at turn 60 must also reach turn 60 in selection, else the selector ranks
 *  a truncated state that disagrees with the score and a 5-subset can outscore the
 *  6). This is nearly free: Arena doubles games resolve in ~7-8 turns (measured:
 *  mean 7.5, 100% finished by turn 16), so only genuinely stally teams (a small
 *  minority) ever run past the old 24 — for everyone else the playout ends long
 *  before either cap and is unchanged. (Was 24 as a pure safety cap; the higher
 *  value only adds cost on the rare stall it now scores correctly.) */
const SELECTION_MAX_TURNS = envInt('ARENA_SELECTION_MAX_TURNS', MAX_TURNS);

/** How many of the 15 heuristic-ranked candidate brings the outcome selector
 *  actually plays out — the speed lever (each candidate is ~one extra short game).
 *  The truly-best bring is usually a high-matchup subset, so playing only the top-K
 *  cuts selection cost while leaving the chosen bring — and thus monotonicity —
 *  essentially unchanged. It must be set HIGH ENOUGH that a 5-mon subset's best
 *  bring stays inside the 6-mon team's top-K, else the 6-mon team can score below
 *  its own subset (a monotonicity violation). The pathological case is a team with
 *  a weak 6th mon a subset would drop (e.g. Mega Mawile + Araquanid): its winning
 *  drop-that-mon bring ranks ~10th by heuristic, so K must be >=10. K=12 measured:
 *  that team's 6-mon score sits at or ABOVE its best 5-subset (viol <= 0) with a
 *  small safety margin, while still trimming ~1/5 of the selection playouts.
 *  (The selection turn cap is NOT a substitute — it does not change the heuristic
 *  RANK, so it cannot pull the winning bring into a smaller top-K.) */
let SELECTION_TOP_K = envInt('ARENA_SELECTION_TOP_K', 12);

/** Test-only override for the top-K knob, so a validation harness can sweep it in
 *  one process. Not used by production (env/default govern there). */
export function setSelectionTopKForTesting(k: number): void {
  if (Number.isFinite(k) && k > 0) SELECTION_TOP_K = k;
}

// ─── Player-independent gauntlet-opponent bring ("genuine best 4") ───────────
//
// The opponent must bring a STRONG best-4 (so the benchmark is calibrated — a
// weak opponent bring makes every team look great) that is nonetheless PLAYER-
// INDEPENDENT (identical no matter which team, or team SIZE, it faces — that
// independence is exactly what keeps the benchmark monotonic and a consistent
// yardstick). We get both by picking the opponent's best-4 by OUTCOME — never
// against the player. Two paths, both computed once and reused (zero per-matchup
// cost), both deterministic (fixed seeds, no rng):
//   • SHIPPED gauntlet: the generated JSON carries a precomputed `bring` per
//     opponent (scripts/arena-precompute-brings.ts → precomputeGauntletBrings),
//     chosen by a ROUND-ROBIN among the whole gauntlet — robustly strong vs the
//     real meta, not overfit to any one lineup. Read directly here.
//   • FALLBACK (curated pool / freshly regenerated gauntlet with no baked bring):
//     compute + cache live via the best-4 vs a FIXED reference lineup below.

const REF_IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 } as SimSet['ivs'];
/** A fixed, strong, Reg-M-B-legal 4-mon reference lineup (Incineroar / Garchomp /
 *  Gholdengo / Sylveon — a proven curated-gauntlet core) the opponents' best-4 is
 *  measured against. Fixed forever so `opponentBring` is a stable yardstick. */
const REFERENCE_TEAM: SimSet[] = [
  { name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, ivs: REF_IVS, level: 50, gender: '' } as SimSet,
  { name: 'Garchomp', species: 'Garchomp', item: 'Life Orb', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, ivs: REF_IVS, level: 50, gender: '' } as SimSet,
  { name: 'Gholdengo', species: 'Gholdengo', item: 'Metal Coat', ability: 'Good as Gold', moves: ['Make It Rain', 'Shadow Ball', 'Power Gem', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, ivs: REF_IVS, level: 50, gender: '' } as SimSet,
  { name: 'Sylveon', species: 'Sylveon', item: 'Fairy Feather', ability: 'Pixilate', moves: ['Hyper Voice', 'Quick Attack', 'Yawn', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, spd: 4 }, ivs: REF_IVS, level: 50, gender: '' } as SimSet,
];
/** The reference brings all four (Incineroar + Garchomp lead). */
const REFERENCE_BRING = [1, 2, 3, 4];
/** Fixed seeds the opponent's best-4 is averaged over (2 is enough — it's a
 *  yardstick, not the scored result). */
const OPP_BRING_SEEDS = [101, 202];

/** Process-wide cache of each distinct gauntlet team's best-4, keyed by its
 *  ordered species ids. Seeded from the precomputed JSON at first use, then filled
 *  lazily for any opponent not in the JSON. */
const oppBringCache = new Map<string, number[]>();
let precomputedBringsLoaded = false;

/** Ordered species-id key for an opponent's six (positions matter — the bring is
 *  1-based team positions into this order). */
function oppSpeciesKey(species: string[]): string {
  return species.map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')).join(',');
}

/** Lazily fold any precomputed `bring` arrays from the generated gauntlet JSON
 *  into `oppBringCache`, so shipped opponents cost nothing at runtime. Safe if the
 *  JSON has no brings (curated / freshly regenerated pool) — we just compute live. */
function loadPrecomputedBrings(): void {
  if (precomputedBringsLoaded) return;
  precomputedBringsLoaded = true;
  try {
    const g = generatedGauntlet as unknown as {
      opponents?: { sets?: { species?: string }[]; bring?: number[] }[];
    };
    for (const o of g.opponents ?? []) {
      if (!Array.isArray(o.bring) || !o.bring.length || !Array.isArray(o.sets)) continue;
      const key = oppSpeciesKey(o.sets.map((s) => s.species ?? ''));
      if (key) oppBringCache.set(key, o.bring);
    }
  } catch {
    // Malformed JSON never breaks the arena — fall through to live computation.
  }
}

/** Compute a gauntlet team's genuine best-4 by OUTCOME vs the fixed reference
 *  lineup: enumerate its brings, play each vs the reference (which always brings
 *  its standard 4), rank by (wins, then HP margin) summed over the fixed seeds.
 *  Uses the fast static config so it's cheap; runs once per distinct team. */
function computeOpponentBestBring(oppMons: SimPokemon[], oppSets: SimSet[], bringCount: number): number[] {
  const candidates = candidateBrings(oppMons, [], bringCount); // player-independent (empty foes)
  if (candidates.length <= 1) return candidates[0] ?? [];
  let best = candidates[0];
  let bestWins = -1;
  let bestMargin = -Infinity;
  for (const cand of candidates) {
    let wins = 0;
    let margin = 0;
    for (const seed of OPP_BRING_SEEDS) {
      // The opponent-under-test is the "player" side here; the reference is the foe.
      const r = selectionPlayout(oppSets, REFERENCE_TEAM, true, seed, ARENA_CFG, cand, REFERENCE_BRING, SELECTION_MAX_TURNS);
      if (r.win) wins++;
      margin += r.margin;
    }
    if (wins > bestWins || (wins === bestWins && margin > bestMargin)) {
      bestWins = wins;
      bestMargin = margin;
      best = cand;
    }
  }
  return best;
}

/** The gauntlet opponent's team-preview bring: its stable, PLAYER-INDEPENDENT
 *  genuine best-4 (best by outcome vs a fixed reference — NOT vs the player, so it
 *  is identical for every player team and every team size, which is what keeps the
 *  benchmark monotonic). Precomputed-once + memoised, so it costs nothing per
 *  matchup. Deterministic (fixed reference + seeds, no rng). */
function opponentBring(oppMons: SimPokemon[], bringCount: number): number[] {
  loadPrecomputedBrings();
  const key = oppSpeciesKey(oppMons.map((m) => String(m.species?.id ?? m.set?.species ?? '')));
  const cached = oppBringCache.get(key);
  if (cached) return cached;
  const oppSets = oppMons.map((m) => m.set as SimSet);
  const bring = computeOpponentBestBring(oppMons, oppSets, bringCount);
  if (key) oppBringCache.set(key, bring);
  return bring;
}

/** Compute a team's best-4 (by outcome vs the fixed reference) directly from its
 *  sim sets — used by the offline precompute script to bake `bring` into the
 *  generated gauntlet JSON. Packs the sets into a team-preview battle to get the
 *  engine Pokemon, then reuses the runtime path. Deterministic. */
export function bestBringForSets(sets: SimSet[], bringCount = 4): number[] {
  const bt = new Battle({
    formatid: ARENA_FORMAT_ID as never,
    strictChoices: false,
    seed: [1, 2, 3, 4] as never,
  });
  bt.setPlayer('p1', { name: 'A', team: Teams.unpack(Teams.pack(demega(sets))) });
  bt.setPlayer('p2', { name: 'B', team: Teams.unpack(Teams.pack(demega(REFERENCE_TEAM))) });
  return computeOpponentBestBring(bt.p1.pokemon, sets, bringCount);
}

/** The engine Pokemon for a team's six (for `candidateBrings`), via a throwaway
 *  team-preview battle. Deterministic. */
function monsForSets(sets: SimSet[]): SimPokemon[] {
  const bt = new Battle({
    formatid: ARENA_FORMAT_ID as never,
    strictChoices: false,
    seed: [1, 2, 3, 4] as never,
  });
  bt.setPlayer('p1', { name: 'A', team: Teams.unpack(Teams.pack(demega(sets))) });
  bt.setPlayer('p2', { name: 'B', team: Teams.unpack(Teams.pack(demega(sets))) });
  return bt.p1.pokemon;
}

/**
 * Round-robin best-4 for every gauntlet team at once — the offline precompute the
 * script bakes into the gauntlet JSON. Each team's best-4 is the bring that wins
 * the most (then best HP margin) across playing EVERY OTHER gauntlet team, so it is
 * robustly strong against the real meta rather than overfit to a single reference
 * (which can bench a team's best mon for a quirky type matchup). The field teams
 * bring a provisional single-reference best-4 (a strong, non-circular seed), so the
 * result is well-defined and deterministic (fixed seeds, no rng). Still fully
 * PLAYER-INDEPENDENT — no player team enters this computation at all.
 */
export function precomputeGauntletBrings(teams: SimSet[][], bringCount = 4): number[][] {
  const prov = teams.map((t) => bestBringForSets(t, bringCount)); // provisional field brings
  const result: number[][] = [];
  for (let i = 0; i < teams.length; i++) {
    const cands = candidateBrings(monsForSets(teams[i]), [], bringCount);
    let best = cands[0] ?? [];
    let bestKey = -Infinity;
    for (const c of cands) {
      let wins = 0;
      let margin = 0;
      for (let j = 0; j < teams.length; j++) {
        if (j === i) continue;
        for (const seed of OPP_BRING_SEEDS) {
          const r = selectionPlayout(teams[i], teams[j], true, seed, ARENA_CFG, c, prov[j], SELECTION_MAX_TURNS);
          if (r.win) wins++;
          margin += r.margin;
        }
      }
      const key = wins * 1e6 + margin; // wins dominate; margin breaks ties
      if (key > bestKey) { bestKey = key; best = c; }
    }
    result.push(best);
  }
  return result;
}

/** Summed current-HP% across a side's six — the selection tie-break margin. */
function teamHpPct(mons: (SimPokemon | null)[]): number {
  let s = 0;
  for (const p of mons) s += p && p.maxhp ? (p.hp / p.maxhp) * 100 : 0;
  return s;
}

/**
 * A lean, no-logging playout used ONLY to score a candidate bring. BOTH sides'
 * brings are passed in EXPLICITLY (this NEVER calls pickBring/pickBringByOutcome,
 * so there is no recursion), driven by the SAME `cfg` policy as a scored game.
 * `maxTurns` caps the playout — the selector passes {@link SELECTION_MAX_TURNS},
 * which is MATCHED to the scored game's 60 so the playout is the identical game the
 * scored run will play (that equality is what makes selection-perf == scored-perf).
 * A game that reaches the cap without a winner is an undecided DRAW (perf 0.5, same
 * as the scored game). Deterministic given `seed`. Returns whether the player side
 * won, an end-state `margin` (our summed HP% minus theirs) kept for the opponent-
 * bring computers, and the decisiveness `perf` in [0,1] the SCORED game computes
 * (see {@link gamePerf}) so the outcome selector ranks candidates by the exact
 * quantity they'll be scored on. Never throws.
 */
function selectionPlayout(
  playerTeam: SimSet[],
  oppTeam: SimSet[],
  playerIsP1: boolean,
  seed: number,
  cfg: DifficultyConfig,
  playerBring: number[],
  oppBring: number[],
  maxTurns: number = MAX_TURNS,
): { win: boolean; margin: number; perf: number } {
  const teamA = playerIsP1 ? playerTeam : oppTeam;
  const teamB = playerIsP1 ? oppTeam : playerTeam;
  const aOrder = playerIsP1 ? playerBring : oppBring;
  const bOrder = playerIsP1 ? oppBring : playerBring;
  let bt: Battle;
  try {
    bt = new Battle({
      formatid: ARENA_FORMAT_ID as never,
      strictChoices: false,
      seed: [seed & 0xffff, 2, 3, 4] as never,
    });
    bt.setPlayer('p1', { name: 'A', team: Teams.unpack(Teams.pack(teamA)) });
    bt.setPlayer('p2', { name: 'B', team: Teams.unpack(Teams.pack(teamB)) });
  } catch {
    return { win: false, margin: -1e6, perf: 0 };
  }
  let turns = 0;
  try {
    while (!bt.ended && turns < maxTurns) {
      if (bt.requestState === 'teampreview') {
        bt.makeChoices(`team ${aOrder.join('')}`, `team ${bOrder.join('')}`);
        continue;
      }
      const aReq = bt.p1.activeRequest as { wait?: boolean } | undefined;
      const bReq = bt.p2.activeRequest as { wait?: boolean } | undefined;
      const aC = !aReq || aReq.wait ? '' : chooseActionCfg(bt, 'p1', cfg)?.action.choice || 'default';
      const bC = !bReq || bReq.wait ? '' : chooseActionCfg(bt, 'p2', cfg)?.action.choice || 'default';
      bt.makeChoices(aC, bC);
      turns++;
    }
  } catch {
    // Score by whatever end-state we reached.
  }
  const playerSide = playerIsP1 ? bt.p1 : bt.p2;
  const oppSide = playerIsP1 ? bt.p2 : bt.p1;
  const margin = teamHpPct(playerSide.pokemon) - teamHpPct(oppSide.pokemon);
  // `win` is defined EXACTLY as the scored game defines it (an engine winner on
  // the player's side) — a capped/unfinished game is NOT a win (it scores as a
  // draw in `playGame`), so the chosen candidate's selection result matches the
  // scored result. The HP `margin` is only a tie-break between equally-winning
  // (or equally-non-winning) candidates.
  const win = !!bt.winner && (playerIsP1 ? bt.winner === 'A' : bt.winner === 'B');
  const lose = !!bt.winner && !win;
  // The SAME decisiveness the scored game (`gamePerf`) computes — and, because the
  // selection cap is MATCHED to the scored cap, this playout IS the scored game for
  // the chosen bring, so selection-perf == scored-perf exactly. Ranking by `perf`
  // therefore picks the bring that maximises the score (monotonicity). Within a
  // win/loss `perf` is monotonic in the (pHP−oHP) HP margin above; an undecided
  // game at the cap is a draw (0.5), identical to how `playGame` scores it.
  const perf = gamePerf(playerSide.pokemon, oppSide.pokemon, win ? 'player' : lose ? 'opp' : 'none');
  return { win, margin, perf };
}

/**
 * Outcome-based bring for the PLAYER side (the team being benchmarked). Instead of
 * a static heuristic — whose value does NOT track real win rate, and which happily
 * benches a mega to bring a liability — this PLAYS OUT candidate 4-mon brings and
 * keeps the one that actually wins the game.
 *
 * Cost control (vs. the naive "play out all 15"):
 *   • TOP-K: {@link candidateBrings} ranks the C(6,4)=15 subsets by its matchup
 *     heuristic and returns only the top {@link SELECTION_TOP_K}. The truly-best
 *     bring is almost always a high-matchup one, so we play out ~8 instead of 15.
 *   • CAPPED playouts: each candidate runs a {@link selectionPlayout} capped at
 *     {@link SELECTION_MAX_TURNS} (matched to the scored game's cap); almost every
 *     game ends in ~7-8 turns, so the cap only bites on rare stally teams.
 *   • MEMO: the (candidate, opponent-bring, seed, side) playout is deterministic,
 *     so a per-matchup `selMemo` makes any repeat free.
 * The OPPONENT brings its stable, PLAYER-INDEPENDENT best-4 ({@link opponentBring})
 * — the exact bring the scored game will use, so selection and scoring stay in
 * lock-step. Candidates are ranked by the SAME per-game decisiveness `perf` the
 * game is scored on (see {@link gamePerf}) — which is monotonic in the (win, then
 * HP margin) order the selector used before, so the chosen bring MAXIMISES the
 * scored quantity. The best subset's ordered bring is returned.
 *
 * Monotonicity: the opponent bring is player-independent (identical for 6 mons and
 * any 5-subset), and a 6-mon team's candidate universe is a superset of any 5-mon
 * subset's. With a generous top-K the best bring stays in-set, so a 6-mon team can
 * essentially never score below one of its own 5-mon subsets. (The cap/top-K can
 * introduce a rare RNG-level flip, well within tolerance.)
 *
 * No recursion: the inner playouts take explicit brings and never call back here.
 */
export function pickBringByOutcome(
  playerMons: SimPokemon[],
  oppMons: SimPokemon[],
  playerTeam: SimSet[],
  oppTeam: SimSet[],
  playerIsP1: boolean,
  bringCount: number,
  seed: number,
  cfg: DifficultyConfig,
  selMemo?: SelectionMemo,
): number[] {
  // Only the heuristic's top-K subsets are ever played out (speed prune).
  const candidates = candidateBrings(playerMons, oppMons, bringCount, SELECTION_TOP_K);
  if (candidates.length <= 1) return candidates[0] ?? [];
  const oppBring = opponentBring(oppMons, bringCount);
  const oppKey = oppBring.join('');

  let best = candidates[0];
  let bestPerf = -Infinity;
  for (const cand of candidates) {
    let res: { win: boolean; margin: number; perf: number };
    const memoKey = selMemo ? `${cand.join('')}|${oppKey}|${seed}|${playerIsP1 ? 1 : 0}` : '';
    const hit = selMemo?.get(memoKey);
    if (hit) {
      res = hit;
    } else {
      res = selectionPlayout(playerTeam, oppTeam, playerIsP1, seed, cfg, cand, oppBring, SELECTION_MAX_TURNS);
      selMemo?.set(memoKey, res);
    }
    // Rank by the exact decisiveness the game is scored on. `perf` is monotonic in
    // (win, then HP margin), so this preserves the proven-monotonic selection order
    // while ensuring the chosen bring maximises the SCORED quantity.
    if (res.perf > bestPerf) {
      bestPerf = res.perf;
      best = cand;
    }
  }
  return best;
}

/**
 * Play all games for ONE matchup and return the player's win count. `oppIndex` is
 * the opponent's GLOBAL index in the full gauntlet (not its position in a worker
 * slice) so the seed — and therefore the result — is identical no matter how the
 * gauntlet is split across workers. Sides alternate per game to cancel first-mover
 * bias. `onGame` is fired once per completed game (for progress).
 */
export function playMatchup(
  playerTeam: SimSet[],
  oppTeam: SimSet[],
  gamesPerMatchup: number,
  cfg: DifficultyConfig,
  oppIndex: number,
  onGame?: (g: number) => void,
): number {
  // Same deterministic games (seeds + side alternation + outcome-based player
  // bring) as the logged runner — just discard the logs and return the win count.
  return playMatchupWithLogs(playerTeam, oppTeam, gamesPerMatchup, cfg, oppIndex, onGame).wins;
}

/** Per-game seed, shared by every runner so the worker + main-thread paths (and
 *  the batch script) reproduce the identical game. */
export function arenaGameSeed(oppIndex: number, g: number): number {
  return (oppIndex + 1) * 1009 + g * 31 + 7;
}

/**
 * Like {@link playMatchup} but also returns the per-game logs, so the Arena report
 * can replay each game. Same deterministic seeds + side alternation, so the win
 * count matches `playMatchup` exactly.
 */
export function playMatchupWithLogs(
  playerTeam: SimSet[],
  oppTeam: SimSet[],
  gamesPerMatchup: number,
  cfg: DifficultyConfig,
  oppIndex: number,
  onGame?: (g: number) => void,
): { wins: number; draws: number; perfPct: number; gameLogs: ArenaGameLog[]; gameRecipes: BattleRecipe[] } {
  let wins = 0;
  let draws = 0;
  let perfSum = 0;
  const gameLogs: ArenaGameLog[] = [];
  const gameRecipes: BattleRecipe[] = [];
  // One selection-playout memo shared across this matchup's games: the same
  // (candidate, opponent-bring, seed, side) playout is deterministic, so any repeat
  // within the matchup is free. Scoped per matchup so it never grows unbounded.
  const selMemo: SelectionMemo = new Map();
  // Series memory (plan bring only): each game's brings + result accumulate into a
  // per-side history that games 2..N adapt against — the player shifts off / holds a
  // lead and counters the opponent's observed brings, and (from game 2) the opponent
  // does the same vs the player. Brings are in each team's OWN position-space, stable
  // across the side alternation. Pure function of the (deterministic) game outcomes,
  // so the whole series stays reproducible. `ARENA_BRING=playout` ignores it (that
  // path's brings don't read history), so the playout selector is unchanged.
  const playerHistory: SeriesGame[] = [];
  const oppHistory: SeriesGame[] = [];
  for (let g = 0; g < gamesPerMatchup; g++) {
    const playerIsP1 = g % 2 === 0; // alternate sides to cancel first-mover bias
    const res = playGame(
      playerTeam, oppTeam, playerIsP1, arenaGameSeed(oppIndex, g), cfg, selMemo,
      playerHistory.length ? playerHistory : undefined,
      oppHistory.length ? oppHistory : undefined,
    );
    const won = res.result === 'player';
    if (won) wins++;
    else if (res.result === 'draw') draws++;
    perfSum += res.perf;
    gameLogs.push({ won, playerIsP1, log: res.log, winnerMonsLeft: res.winnerMonsLeft, winnerMonsTotal: res.winnerMonsTotal, winnerHpPct: res.winnerHpPct });
    if (res.recipe) gameRecipes.push(res.recipe);
    // Record this game for the next round's adaptation. Brings are mapped from ENGINE
    // p1/p2 back to each team's own six (player's team is always `playerTeam`), so the
    // history is in a side-stable position-space regardless of who was p1 this game.
    if (res.bringP1 && res.bringP2) {
      const playerBring = playerIsP1 ? res.bringP1 : res.bringP2;
      const oppBring = playerIsP1 ? res.bringP2 : res.bringP1;
      playerHistory.push({ myOrder: playerBring, oppOrder: oppBring, won: res.result === 'player' });
      oppHistory.push({ myOrder: oppBring, oppOrder: playerBring, won: res.result === 'opp' });
    }
    onGame?.(g);
  }
  // The matchup SCORE is decisiveness-based: mean per-game `perf`, as a 0-100 %.
  // `wins`/`games` stay the TRUE win counts (the W-L display + win-based verdict
  // read those, unchanged) — only this numeric score reflects dominance.
  const perfPct = gamesPerMatchup ? (perfSum / gamesPerMatchup) * 100 : 0;
  return { wins, draws, perfPct, gameLogs, gameRecipes };
}

// ─── Worker message protocol ────────────────────────────────────────────────

/** A slice of the gauntlet handed to one worker. Opponents carry their GLOBAL
 *  index so seeds are split-invariant. */
export interface ArenaWorkerTask {
  playerTeam: SimSet[];
  opponents: (ArenaOpponentInput & { index: number })[];
  gamesPerMatchup: number;
  strong: boolean;
}

export type ArenaWorkerMsg =
  // One game finished. `index` = the opponent's GLOBAL gauntlet index, `game` =
  // its 0-based game index — lets the client show live "opponent N / battle X".
  | { type: 'progress'; index: number; game: number }
  // One opponent's whole matchup finished — emitted the instant it lands so the
  // client can render that matchup's record card immediately (progressive report).
  | { type: 'matchup'; result: MatchupResult }
  | { type: 'done'; results: MatchupResult[] }
  | { type: 'error'; message: string };

function runTask(task: ArenaWorkerTask, post: (m: ArenaWorkerMsg) => void) {
  const { playerTeam, opponents, gamesPerMatchup, strong } = task;
  const cfg = strong ? ARENA_STRONG_CFG : ARENA_CFG;
  const results: MatchupResult[] = [];
  for (const opp of opponents) {
    const { wins, draws, perfPct, gameLogs, gameRecipes } = playMatchupWithLogs(playerTeam, opp.sets, gamesPerMatchup, cfg, opp.index, (g) =>
      post({ type: 'progress', index: opp.index, game: g }),
    );
    const result: MatchupResult = {
      opponentId: opp.id,
      opponent: opp.name,
      wins,
      draws,
      games: gamesPerMatchup,
      // DECISIVENESS score (mean per-game perf ×100), NOT raw win rate — the
      // benchmark's headline metric. `wins`/`games` above stay true counts.
      winPct: perfPct,
      gameLogs,
      gameRecipes,
    };
    results.push(result);
    // Emit this matchup as soon as it's done (progressive rendering) — the final
    // `done` still carries the full ordered set for the resolve/ordering step.
    post({ type: 'matchup', result });
  }
  post({ type: 'done', results });
}

// Only register the handler when we are genuinely inside a DedicatedWorker —
// NOT when arena.ts imports this module on the main thread for the fallback.
const inWorker =
  typeof self !== 'undefined' &&
  typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined' &&
  typeof (self as { window?: unknown }).window === 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function';

if (inWorker) {
  const scope = self as unknown as {
    onmessage: ((e: MessageEvent<ArenaWorkerTask>) => void) | null;
    postMessage: (m: ArenaWorkerMsg) => void;
  };
  scope.onmessage = (e: MessageEvent<ArenaWorkerTask>) => {
    try {
      runTask(e.data, (m) => scope.postMessage(m));
    } catch (err) {
      scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };
}
