/**
 * End-to-end team test: import a Showdown paste, benchmark it against this week's
 * Top Meta gauntlet (the AI Arena), then print a turn-by-turn play-by-play of the
 * worst matchup (the replay view). One command, the whole flow.
 *
 *   npx tsx examples/test-team.ts [path/to/paste.txt] [--replay]
 *
 * Defaults to examples/my-team.txt. Pass --replay to print the play-by-play for
 * EVERY matchup, not just the worst.
 */
import { readFileSync } from 'node:fs';
import { Teams } from '@pkmn/sim';
import { gauntletPool } from '@/lib/sim/arena-opponents';
import { playGame } from '@/lib/sim/arena.worker';
import { ARENA_CFG } from '@/lib/sim/bot/policy';
import { narrateToStrings } from '@/lib/sim/narrate';

const args = process.argv.slice(2);
const pastePath = args.find((a) => !a.startsWith('--')) ?? 'examples/my-team.txt';
const replayAll = args.includes('--replay');

// --- 1. Showdown import ----------------------------------------------------
const paste = readFileSync(pastePath, 'utf8');
const team = Teams.import(paste);
if (!team || team.length < 4) {
  console.error(`Could not import a 4+ mon team from ${pastePath}. Is it a valid Showdown paste?`);
  process.exit(1);
}
console.log(`\nImported ${team.length} Pokemon from ${pastePath}:`);
console.log(`  ${team.map((s) => s.species || s.name).join(', ')}\n`);

// --- 2. Benchmark vs the gauntlet (the Arena) ------------------------------
const GAMES = 5;
const gauntlet = gauntletPool('meta').opponents;
interface Row { name: string; team: string; w: number; l: number; d: number; log: string[]; asP1: boolean }
const rows: Row[] = [];
let totalW = 0, totalG = 0;

for (let i = 0; i < gauntlet.length; i++) {
  let w = 0, d = 0;
  let sampleLog: string[] = [], sampleAsP1 = true;
  for (let g = 0; g < GAMES; g++) {
    const asP1 = g % 2 === 0;
    const o = playGame(team as never, gauntlet[i].sets as never, asP1, 1000 + i * 13 + g, ARENA_CFG);
    if (o.result === 'player') w++; else if (o.result === 'draw') d++;
    if (!sampleLog.length) { sampleLog = o.log; sampleAsP1 = asP1; }
    totalG++;
  }
  totalW += w;
  rows.push({ name: gauntlet[i].name, team: gauntlet[i].sets.map((s) => s.species).join(', '), w, l: GAMES - w - d, d, log: sampleLog, asP1: sampleAsP1 });
}

console.log("AI ARENA BENCHMARK  (this week's Top Meta gauntlet, 5 deterministic games each)\n");
for (const r of rows) {
  const verdict = r.w > r.l ? 'FAVOURABLE' : r.w === 0 ? 'WEAK    ' : 'EVEN    ';
  console.log(`  ${verdict}  ${r.name.padEnd(28)} ${r.w}W-${r.l}L${r.d ? ` ${r.d}D` : ''}`);
}
console.log(`\n  Overall: ${totalW}/${totalG} games won (${Math.round((100 * totalW) / totalG)}%)\n`);

// --- 3. Replay: play-by-play of the battle(s) ------------------------------
const toShow = replayAll ? rows : [[...rows].sort((a, b) => (a.w - a.l) - (b.w - b.l))[0]];
for (const r of toShow) {
  if (!r?.log?.length) continue;
  console.log(`\n${'─'.repeat(64)}`);
  console.log(`BATTLE PLAY-BY-PLAY  vs ${r.name}${replayAll ? '' : '  (your worst matchup)'}`);
  console.log(`opponent: ${r.team}`);
  console.log('─'.repeat(64));
  for (const line of narrateToStrings(r.log, r.asP1 ? 'p1' : 'p2')) console.log(`  ${line}`);
}
