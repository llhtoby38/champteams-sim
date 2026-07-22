/**
 * Benchmark a team against this week's Top Meta gauntlet — the core of the
 * ChampTeams "AI Arena". The same rule-based bot plays both sides, 5 deterministic
 * games per matchup, so the result is a fair, reproducible read on the team.
 *
 *   npm run benchmark
 */
import { gauntletPool } from '@/lib/sim/arena-opponents';
import { playGame } from '@/lib/sim/arena.worker';
import { ARENA_CFG } from '@/lib/sim/bot/policy';
import { SAMPLE_TEAM } from './_sample-team';

const GAMES = 5;
const gauntlet = gauntletPool('meta').opponents;
let totalW = 0, totalG = 0;

console.log(`Benchmarking a team vs ${gauntlet.length} meta opponents, ${GAMES} games each:\n`);
for (let i = 0; i < gauntlet.length; i++) {
  let w = 0, d = 0;
  for (let g = 0; g < GAMES; g++) {
    const o = playGame(SAMPLE_TEAM as never, gauntlet[i].sets as never, g % 2 === 0, 1000 + i * 13 + g, ARENA_CFG);
    if (o.result === 'player') w++; else if (o.result === 'draw') d++;
    totalG++;
  }
  totalW += w;
  const verdict = w > (GAMES - w - d) ? 'FAVOURABLE' : w === 0 ? 'WEAK' : 'EVEN';
  console.log(`  ${gauntlet[i].name.padEnd(30)} ${w}W-${GAMES - w - d}L${d ? ` ${d}D` : ''}  ${verdict}`);
}
console.log(`\nOverall: ${totalW}/${totalG} games won (${Math.round((100 * totalW) / totalG)}%).`);
