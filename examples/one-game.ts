/**
 * Play a single deterministic game between two teams (bot on both sides) and print
 * the outcome. Change the seed for a different game.
 *
 *   npm run game
 */
import { gauntletPool } from '@/lib/sim/arena-opponents';
import { playGame } from '@/lib/sim/arena.worker';
import { ARENA_CFG } from '@/lib/sim/bot/policy';
import { SAMPLE_TEAM } from './_sample-team';

const opponent = gauntletPool('meta').opponents[0];
const outcome = playGame(SAMPLE_TEAM as never, opponent.sets as never, true, 42, ARENA_CFG);
console.log(`Your team vs "${opponent.name}" (${opponent.sets.map((s) => s.species).join(', ')})`);
console.log(`Result: ${outcome.result === 'player' ? 'WIN' : outcome.result === 'opp' ? 'LOSS' : 'DRAW'}`);
