// The AI Arena: batch-simulate a player's VGC team against a gauntlet of meta
// teams and return a per-opponent matchup report. This is a teambuilding-insight
// tool, NOT a competitive leaderboard.
//
// Strength: BOTH sides run the strongest rule-based AI that does NOT read the
// opponent (FULL evaluators + 1-ply lookahead, deterministic, `perfectInfo:false`
// — see ARENA_STRONG_CFG in arena.worker.ts). Lookahead is ~40x heavier than the
// old static config, so the gauntlet is fanned out across a pool of Web Workers
// (the @pkmn/sim engine + bot policy are pure JS and run fine off-main-thread),
// keeping the page fully responsive during a run. Results are deterministic and
// split-invariant (the seed derives from each opponent's GLOBAL index), so the
// meta score is identical no matter how many workers ran it.
//
// If Workers are unavailable (or fail to spin up), it degrades to a main-thread
// chunked runner — same primitives, same results, just slower.

import type { PokemonSet as SimSet } from '@pkmn/sim';
import { playGame, arenaGameSeed, ARENA_STRONG_CFG } from './arena.worker';
import type { ArenaWorkerTask, ArenaWorkerMsg } from './arena.worker';
import type { ArenaGameLog } from './arena-score';
import type { BattleRecipe } from './replay-types';
import { ARENA_CFG } from './bot/policy';

export type { PokemonSet as SimSet } from '@pkmn/sim';

export interface ArenaOpponentInput {
  id: string;
  name: string;
  sets: SimSet[];
}

export interface MatchupResult {
  /** Stable opponent id (ARENA_OPPONENTS[i].id) — the persistent matchup key. */
  opponentId: string;
  opponent: string;
  /** TRUE games won (drives the W-L display + win-based verdict). */
  wins: number;
  /** Games that ended without a winner (60-turn stall or simultaneous faint).
   *  Tracked separately so they are shown as draws, not lumped into losses. */
  draws: number;
  games: number;
  /** DECISIVENESS score 0-100 (mean per-game `perf` ×100), NOT raw win rate. A
   *  dominant 5-0 scores higher than a narrow 5-0; a near-win 0-5 higher than a
   *  blowout. This is the benchmark's numeric score (→ `ArenaMatchup.aiWinPct`). */
  winPct: number;
  /** Per-game protocol logs (won/side/log), for the turn-by-turn replay UI. */
  gameLogs?: ArenaGameLog[];
  /** Per-game deterministic replay recipes (teams + seed + choices, in ENGINE
   *  p1/p2 terms), one per game. Lets the client build a shareable "Watch full
   *  battle" replay via `runRecipe` (replay-runner.ts). */
  gameRecipes?: BattleRecipe[];
}

export interface RunArenaOpts {
  gamesPerMatchup: number;
  onProgress?: (done: number, total: number) => void;
  /** Fired once per completed GAME with the opponent's global index + the game's
   *  0-based index (plus the running done/total). Lets the UI show a live
   *  "opponent N / battle X" ticker as the sim streams results. */
  onGameProgress?: (info: { index: number; game: number; done: number; total: number }) => void;
  /** Fired the instant one opponent's whole matchup finishes, so the UI can render
   *  that matchup's record card immediately (progressive report). With the worker
   *  pool, opponents can complete out of gauntlet order — cards should append in
   *  arrival order. */
  onMatchup?: (result: MatchupResult) => void;
  /** Use the strong (lookahead) config. Defaults to true. Set false to force the
   *  fast static config (e.g. for a quick smoke run). */
  strong?: boolean;
  /** Force the main-thread runner (skip Web Workers). For tests / benchmarking. */
  forceMainThread?: boolean;
}

const yieldToUI = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** How many workers to fan out across: leave a core for the UI, cap at 4. */
function workerCount(nOpponents: number): number {
  const hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  return Math.max(1, Math.min(hw - 1, 4, nOpponents));
}

/** Round-robin split of `n` opponent indices into `k` roughly-equal chunks. */
function splitIndices(n: number, k: number): number[][] {
  const chunks: number[][] = Array.from({ length: k }, () => []);
  for (let i = 0; i < n; i++) chunks[i % k].push(i);
  return chunks.filter((c) => c.length);
}

/**
 * Run the full gauntlet across a pool of Web Workers. Rejects if Workers can't be
 * created or any worker errors, so `runArena` can fall back to the main thread.
 */
function runArenaWorkers(
  playerTeam: SimSet[],
  opponents: ArenaOpponentInput[],
  opts: RunArenaOpts,
): Promise<MatchupResult[]> {
  const { gamesPerMatchup, onProgress, onGameProgress, onMatchup, strong = true } = opts;
  const total = opponents.length * gamesPerMatchup;

  return new Promise<MatchupResult[]>((resolve, reject) => {
    const chunks = splitIndices(opponents.length, workerCount(opponents.length));
    const workers: Worker[] = [];
    const byId = new Map<string, MatchupResult>();
    let done = 0;
    let finished = 0;
    let settled = false;

    const cleanup = () => workers.forEach((w) => w.terminate());
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    try {
      for (const chunk of chunks) {
        // Turbopack/webpack statically resolves this literal `new URL(...,
        // import.meta.url)` into a separate worker chunk at build time.
        const worker = new Worker(new URL('./arena.worker.ts', import.meta.url), { type: 'module' });
        workers.push(worker);
        worker.onerror = (e) => fail(e.message || 'arena worker error');
        worker.onmessage = (e: MessageEvent<ArenaWorkerMsg>) => {
          const msg = e.data;
          if (msg.type === 'progress') {
            done++;
            onProgress?.(done, total);
            onGameProgress?.({ index: msg.index, game: msg.game, done, total });
          } else if (msg.type === 'matchup') {
            onMatchup?.(msg.result);
          } else if (msg.type === 'error') {
            fail(msg.message);
          } else if (msg.type === 'done') {
            for (const r of msg.results) byId.set(r.opponentId, r);
            finished++;
            if (finished === chunks.length && !settled) {
              settled = true;
              cleanup();
              resolve(opponents.map((o) => byId.get(o.id)!).filter(Boolean)); // original order
            }
          }
        };
        const task: ArenaWorkerTask = {
          playerTeam,
          opponents: chunk.map((i) => ({ ...opponents[i], index: i })),
          gamesPerMatchup,
          strong,
        };
        worker.postMessage(task);
      }
      if (!chunks.length) resolve([]);
    } catch (err) {
      fail(err);
    }
  });
}

/**
 * Main-thread fallback: same primitives, run in async chunks that yield to the
 * event loop after every game so the UI stays responsive and the progress bar can
 * update. Slower than the worker pool but always available. Uses `playGame`
 * directly (rather than `playMatchup`) so it can yield between games while keeping
 * the identical per-game seed formula, so results match the worker path exactly.
 */
async function runArenaMainThread(
  playerTeam: SimSet[],
  opponents: ArenaOpponentInput[],
  opts: RunArenaOpts,
): Promise<MatchupResult[]> {
  const { gamesPerMatchup, onProgress, onGameProgress, onMatchup, strong = true } = opts;
  const cfg = strong ? ARENA_STRONG_CFG : ARENA_CFG;
  const total = opponents.length * gamesPerMatchup;
  const results: MatchupResult[] = [];
  let done = 0;

  for (let oi = 0; oi < opponents.length; oi++) {
    const opp = opponents[oi];
    let wins = 0;
    let draws = 0;
    let perfSum = 0;
    const gameLogs: ArenaGameLog[] = [];
    const gameRecipes: BattleRecipe[] = [];
    for (let g = 0; g < gamesPerMatchup; g++) {
      const playerIsP1 = g % 2 === 0;
      const res = playGame(playerTeam, opp.sets, playerIsP1, arenaGameSeed(oi, g), cfg);
      const won = res.result === 'player';
      if (won) wins++;
      else if (res.result === 'draw') draws++;
      perfSum += res.perf;
      gameLogs.push({ won, playerIsP1, log: res.log, winnerMonsLeft: res.winnerMonsLeft, winnerMonsTotal: res.winnerMonsTotal, winnerHpPct: res.winnerHpPct });
      if (res.recipe) gameRecipes.push(res.recipe);
      done++;
      onProgress?.(done, total);
      onGameProgress?.({ index: oi, game: g, done, total });
      await yieldToUI();
    }
    const result: MatchupResult = {
      opponentId: opp.id,
      opponent: opp.name,
      wins,
      draws,
      games: gamesPerMatchup,
      // Decisiveness score (mean perf ×100) — identical to the worker path, so the
      // fallback and worker runs produce the same score for the same team.
      winPct: gamesPerMatchup ? (perfSum / gamesPerMatchup) * 100 : 0,
      gameLogs,
      gameRecipes,
    };
    results.push(result);
    onMatchup?.(result);
  }

  return results;
}

/**
 * Run the full gauntlet: the player team vs every opponent, `gamesPerMatchup`
 * games each. Prefers a Web Worker pool (keeps the main thread free); falls back
 * to the main-thread chunked runner if Workers aren't available or fail.
 *
 * Deterministic: the seed derives from the opponent's global index + game index,
 * so the same player team + gauntlet reproduces identical results regardless of
 * worker count.
 */
export async function runArena(
  playerTeam: SimSet[],
  opponents: ArenaOpponentInput[],
  opts: RunArenaOpts,
): Promise<MatchupResult[]> {
  if (!opts.forceMainThread && typeof Worker !== 'undefined') {
    try {
      return await runArenaWorkers(playerTeam, opponents, opts);
    } catch {
      // Worker path unavailable — fall through to the main thread.
    }
  }
  return runArenaMainThread(playerTeam, opponents, opts);
}

// Re-export the pure primitives so tests / benchmarks can import them from the
// public arena module without reaching into the worker file.
export { playGame, playMatchup, playMatchupWithLogs, arenaGameSeed, ARENA_STRONG_CFG } from './arena.worker';
