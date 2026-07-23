# champteams-sim

A deterministic **Pokemon Champions** (VGC doubles, Reg M-B) battle simulator and rule-based AI, extracted from [ChampTeams.gg](https://champteams.gg). This is the engine behind the site's **AI Arena**: it plays full 4v4 doubles games with the same bot on both sides, so you can benchmark a team against the current meta or simulate any matchup, reproducibly.

No account, no server, no data collection. It runs entirely locally.

## Quick start

```bash
npm install
npm run game        # play one game: a sample team vs a meta opponent
npm run benchmark   # benchmark the sample team vs this week's 10 meta teams
```

Edit `examples/_sample-team.ts` to drop in your own team (a team is just an array of Showdown-style `PokemonSet` objects), then re-run.

## Test your own team (end to end)

Paste a team in Showdown format, benchmark it against this week's gauntlet, and watch the battles — the whole flow the AI Arena runs, in one command.

```bash
npm run test-team                      # uses examples/my-team.txt
npm run test-team -- path/to/team.txt  # your own Showdown paste
npm run test-team -- team.txt --replay # play-by-play for every matchup, not just the worst
```

It imports the paste, plays 5 deterministic games against each of the 10 Top Meta teams, prints a win/loss record and an overall Benchmark Score, then narrates the worst matchup turn by turn so you can see exactly what the bot did. Bringing 4 is legal in Champions, so 4-mon teams work too.

## What's in the box

- **A deterministic battle engine** (`src/lib/sim/engine.ts`) built on [`@pkmn/sim`](https://github.com/pkmn/ps). Same seed plus same teams gives the exact same game, every time.
- **A rule-based AI bot** (`src/lib/sim/bot/`) that chooses moves, targets, switches, and Mega Evolutions each turn by scoring every legal action across a set of evaluators (damage and KO, Fake Out, protect, redirection, setup payoff, focus-fire, priority, weather, and more).
- **Bring 6, pick 4 team selection** (`src/lib/sim/bot/team-select.ts`): reads both open team sheets, scores every 4-mon bring and lead pair against the opponent's likely four, and adapts across a best-of series.
- **The AI Arena benchmark** (`src/lib/sim/arena.worker.ts` -> `playGame`): runs a team vs a gauntlet of meta teams, N deterministic games per matchup, and returns a win/loss record per matchup plus an overall score.

## Key entry points

```ts
import { playGame } from '@/lib/sim/arena.worker';      // one full game, bot on both sides
import { gauntletPool } from '@/lib/sim/arena-opponents'; // this week's meta / winners / diverse gauntlet
import { ARENA_CFG } from '@/lib/sim/bot/policy';         // the standard bot config
import { chooseActionCfg } from '@/lib/sim/bot/policy';   // the bot's per-turn decision, if you want to drive a battle yourself
import { createBattle } from '@/lib/sim/engine';          // a raw @pkmn/sim battle from two teams
```

`playGame(playerTeam, oppTeam, playerIsP1, seed, ARENA_CFG)` returns `{ result: 'player' | 'opp' | 'draw', ... }`.

## How the bot decides

Each turn the bot enumerates every legal joint action (each move x each target, each switch, Mega or not) for its side, scores each with a stack of evaluators, and plays the best. The scoring encodes VGC fundamentals: never throw away a genuine KO for a flinch, focus-fire the mon that loses you the game if it lives, do not Fake Out into Queenly Majesty, value a Mega-stone holder at the form it becomes, and so on. It is intentionally a fast static policy (no deep lookahead), so a whole gauntlet benchmarks in a fraction of a second.

The gauntlet in `arena-gauntlet.generated.json` is a weekly snapshot of the top meta teams. Swap it for any teams you like.

## Format

This targets **Pokemon Champions Reg M-B**: doubles, level 50, bring 6 pick 4, Mega Evolution (one per team per battle), no Terastallization, Species and Item clauses. Teams should be Reg-M-B-legal for realistic results.

## Contributing

Found a bad bot decision or an engine mismatch? Open an issue with the two teams and the seed so it reproduces. Pull requests welcome.

## License

MIT. See [LICENSE](LICENSE). Built for and by the ChampTeams.gg community.
