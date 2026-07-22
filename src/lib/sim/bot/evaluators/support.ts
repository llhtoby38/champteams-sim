// `support` evaluator — values the non-damaging VGC glue moves in the right
// context: speed control (Tailwind / Trick Room / Thunder Wave / Icy Wind),
// crippling status (Will-O-Wisp on physical attackers), sleep, redirection
// (Follow Me / Rage Powder), and the disruption / longevity kit that a "trick"
// mon like Sableye runs — recovery (Recover / Roost / …), Taunt, and Encore, each
// only in the window where it's actually good. Status moves otherwise score ~0 in
// the damage model, which is why the bot used to just spam its one damaging move
// on a support Pokémon.

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { aliveFoes, spe, safeStat, foeCanKO, isProtectMove } from '../util';

/** Reliable self-heal moves (~50% HP). Rest/Wish are excluded — different
 *  mechanics (self-sleep / delayed) that need their own handling. */
const RECOVERY_MOVES = new Set([
  'recover', 'roost', 'slackoff', 'softboiled', 'milkdrink',
  'synthesis', 'moonlight', 'morningsun', 'shoreup', 'lifedew', 'junglehealing',
]);
import {
  tailwindSetPayoff, trickroomSetPayoff, screenSetPayoff,
  selfSideCanKO, lateGameFactor, hasOutspedAttacker,
  weatherCategory, weatherSetPayoff, teamBenefitsFromWeather,
} from '../setup-payoff';

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Below the damage KO floor (100) so a genuine KO ALWAYS outscores setup. */
const SETUP_CAP = 90;

/** Floor for SETTING speed control when it genuinely helps the team but the
 *  per-active flip payoff is small/zero (a fast dedicated setter, or a slow
 *  attacker the flip math skipped). Chosen so finish() lands it at SETUP_CAP
 *  (just under the KO floor) while there are ≥3 mons to cash it in — so a
 *  dedicated setter reliably beats a NON-KO chip attack, never a real KO. */
const SPEED_CONTROL_BASE = 110;

/** Same idea for SETTING weather (Rain Dance / Sunny Day / Snowscape) when our
 *  team abuses it but the active board doesn't yet cash the payoff (e.g. a
 *  dedicated setter with bench abusers). Floors the score so a real weather team
 *  reliably sets it over a non-KO chip; finish() keeps it below the KO floor. */
const WEATHER_BASE = 110;

export const supportEvaluator: Evaluator = {
  name: 'support',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || !action.moveId) return { score: 0, reason: '' };
    const move = self.battle.dex.moves.get(action.moveId);
    if (!move) return { score: 0, reason: '' };

    const foes = aliveFoes(ctx.foe);
    const myActives = ctx.me.active.filter((p): p is Pokemon => !!p && p.hp > 0);
    const mySpe = avg(myActives.map(spe));
    const foeSpe = avg(foes.map(spe));

    // --- Delayed-payoff setup (speed control + screens) --------------------
    // Score the FORWARD, team-conditional payoff (see setup-payoff.ts), not a
    // flat number, then apply the shared KO-first + late-game guards via finish().
    // finish(): cap the bonus below the KO floor (100), damp it as the game runs
    // out of mons to cash it in, and — if OUR side already secures a KO this turn
    // — suppress it to a token so the damage evaluator's KO (>=100) wins cleanly.
    const finish = (raw: number, reason: string): EvalResult => {
      if (raw <= 0) return { score: raw, reason };
      // selfSideCanKO(self, …) tests the WHOLE side (the actor AND its partner),
      // so this one call covers "the acting mon OR its partner can KO a foe now".
      if (selfSideCanKO(self, ctx.me, ctx.foe)) {
        return { score: Math.min(raw, 15), reason: `${reason} (KO available — take the KO)` };
      }
      return { score: Math.min(raw * lateGameFactor(ctx.me), SETUP_CAP), reason };
    };

    // --- Speed control ---
    // A dedicated speed-control mon whose job IS setting Tailwind/Trick Room
    // should reliably get it up: whenever it helps ANY of our attackers (incl. a
    // slow bench sweeper that will switch in) and no KO is on the table, floor
    // the score at SPEED_CONTROL_BASE so it beats a NON-KO chip attack. The
    // graded per-active flip payoff still raises it further when the current
    // board already cashes in. finish() keeps it below the KO floor, damps it
    // late-game, and suppresses it to a token when a KO IS available.
    if (move.sideCondition === 'tailwind') {
      if (ctx.me.sideConditions['tailwind']) return { score: -30, reason: 'Tailwind already up' };
      if (ctx.battle.field.pseudoWeather['trickroom']) return { score: -10, reason: 'Tailwind fights our Trick Room' };
      const payoff = tailwindSetPayoff(ctx.me, ctx.foe);
      if (payoff <= 0 && !hasOutspedAttacker(ctx.me, ctx.foe)) {
        // Our whole team already outspeeds every foe — Tailwind is redundant.
        return { score: mySpe <= foeSpe ? 12 : -12, reason: 'Tailwind (we already outspeed)' };
      }
      return finish(Math.max(payoff, SPEED_CONTROL_BASE), 'sets Tailwind (speed control for our attackers)');
    }
    if (move.pseudoWeather === 'trickroom') {
      if (ctx.battle.field.pseudoWeather['trickroom']) return { score: 5, reason: 'flips Trick Room back' };
      const payoff = trickroomSetPayoff(ctx.me, ctx.foe);
      // TR HURTS a fast side, so (unlike Tailwind) only floor it for a genuinely
      // SLOW side — our active mons are slower than the foes AND we have an
      // outsped attacker to cash it in. A fast side keeps the graded payoff and
      // the "hurts our fast mons" penalty.
      //   The active average alone MISREADS a setup lead: the enabler (slow) is led
      // beside a fast disruptor/pivot (Sneasler) whose Speed pulls the average up,
      // so `mySpe < foeSpe` reads false even though the plan's real payoff is the
      // slow nuke waiting on the BENCH. `payoff` is now bench-aware, so a clearly
      // positive TR payoff (a real slow attacker, active or benched, that TR flips)
      // is itself the "slow side" signal — floor it so the enabler reliably sets TR.
      const slowSide = hasOutspedAttacker(ctx.me, ctx.foe) &&
        (mySpe < foeSpe || payoff >= SPEED_CONTROL_BASE * 0.4);
      const raw = slowSide ? Math.max(payoff, SPEED_CONTROL_BASE) : payoff;
      if (raw <= 0) return { score: mySpe >= foeSpe ? -25 : 8, reason: 'Trick Room hurts our fast mons' };
      return finish(raw, 'sets Trick Room (our slow hitters move first)');
    }

    // --- Screens (Reflect / Light Screen / Aurora Veil) -------------------
    const screenKind: 'reflect' | 'lightscreen' | 'auroraveil' | null =
      move.sideCondition === 'reflect' ? 'reflect'
        : move.sideCondition === 'lightscreen' ? 'lightscreen'
          : move.sideCondition === 'auroraveil' ? 'auroraveil' : null;
    if (screenKind) {
      if (ctx.me.sideConditions[screenKind]) return { score: -20, reason: `${screenKind} already up` };
      // Aurora Veil only succeeds in Snow/Hail — worthless otherwise.
      if (screenKind === 'auroraveil') {
        const w = ctx.battle.field.weather;
        if (w !== 'snow' && w !== 'hail') return { score: -15, reason: 'Aurora Veil fails (no Snow)' };
      }
      const payoff = screenSetPayoff(ctx.me, ctx.foe, screenKind, self);
      if (payoff <= 0) return { score: 4, reason: `${screenKind} (little incoming to blunt)` };
      return finish(payoff, `sets ${screenKind} (blunts incoming damage)`);
    }

    // --- Weather (Rain Dance / Sunny Day / Snowscape / Sandstorm) ----------
    // Weather is global: value SETTING it by how much OUR team abuses it (Swift
    // Swim speed flips + rain-boosted Water / sun-boosted Fire offense). Floor it
    // for a genuine weather team so a dedicated setter reliably beats a non-KO
    // chip; finish() keeps it below the KO floor and damps it late-game. Never
    // set weather already ours (redundant) or one our team gains nothing from.
    if (move.weather) {
      const cat = weatherCategory(move.weather);
      if (cat) {
        const current = weatherCategory(ctx.battle.field.effectiveWeather());
        if (current === cat) return { score: -20, reason: `${cat} already up` };
        const benefits = teamBenefitsFromWeather(ctx.me, cat);
        if (!benefits) return { score: -8, reason: `${cat} (our team gains nothing)` };
        const payoff = weatherSetPayoff(ctx.me, ctx.foe, cat);
        return finish(Math.max(payoff, WEATHER_BASE), `sets ${cat} (boosts our attackers)`);
      }
    }

    const target = action.targetFoe != null ? foes.find((f) => f === ctx.foe.active[action.targetFoe!]) : foes[0];

    // --- Crippling status (only on a healthy, unstatused target) ---
    if (move.status && target && !target.status) {
      if (move.status === 'brn') {
        const physical = safeStat(target, 'atk') > safeStat(target, 'spa');
        return { score: physical ? 45 : 12, reason: physical ? `burns physical ${target.name}` : 'burns target' };
      }
      if (move.status === 'par') {
        const fast = spe(target) >= mySpe;
        return { score: fast ? 42 : 18, reason: fast ? `paralyzes fast ${target.name}` : 'paralyzes target' };
      }
      if (move.status === 'slp') return { score: 55, reason: `puts ${target.name} to sleep` };
      if (move.status === 'tox' || move.status === 'psn') return { score: 20, reason: 'poisons target' };
    }

    // --- Redirection: only worth it with a living partner to protect ---
    if (move.id === 'followme' || move.id === 'ragepowder') {
      const partnerAlive = myActives.length > 1;
      return { score: partnerAlive ? 30 : -20, reason: partnerAlive ? 'redirects hits off the partner' : 'no partner to protect' };
    }

    // --- Icy Wind / Electroweb style: spread + speed drop ---
    if (move.target === 'allAdjacentFoes' && move.category !== 'Status' && (move.boosts?.spe ?? 0) < 0) {
      return { score: 12, reason: 'chip + speed drop' };
    }

    // --- Recovery (Recover / Roost / Slack Off / Synthesis …) --------------
    // Heal only when meaningfully damaged AND not about to be KO'd through the heal.
    // Healing at near-full wastes the turn; recovering when a faster foe OHKOs from
    // full is pointless. Otherwise value it by the HP it restores (capped by finish
    // below the KO floor, so a real KO always wins).
    if (RECOVERY_MOVES.has(move.id)) {
      const missing = 1 - self.hp / self.maxhp;
      if (missing < 0.35) return { score: -6, reason: 'already healthy — Recover wasted' };
      const ko = foeCanKO(self, ctx.foe);
      if (ko.by && ko.pct >= 100 && spe(ko.by) > spe(self)) {
        return { score: 2, reason: `Recover pointless (${ko.by.name} OHKOs through it)` };
      }
      return finish(missing * 95, `recovers ~${Math.round(missing * 100)}% HP`);
    }

    // --- Taunt: shut off a support/setup foe's status moves ----------------
    // Only worth it on a target we move before (faster, or Prankster gives our
    // status +1) and that actually leans on status — approximated by a defensive
    // stat spread (a Trick Room / screens / redirect / recovery mon).
    if (move.volatileStatus === 'taunt' && target && !target.volatiles['taunt']) {
      const prankster = (self.ability as string) === 'prankster';
      const weMoveFirst = prankster || spe(self) > spe(target);
      if (!weMoveFirst) return { score: 6, reason: 'Taunt (we move after — little value)' };
      const defensive = (safeStat(target, 'def') + safeStat(target, 'spd')) > (safeStat(target, 'atk') + safeStat(target, 'spa'));
      return { score: defensive ? 40 : 16, reason: defensive ? `Taunts support ${target.name}` : 'Taunts target' };
    }

    // --- Encore: lock a foe into a bad move it just used -------------------
    // Encore is only good AFTER the target commits to a non-damaging move
    // (Protect, setup, status) — then we lock them into wasting turns. Locking a
    // foe into an attack helps them, so require its LAST move to be bad and that we
    // move first.
    if (move.volatileStatus === 'encore' && target && !target.volatiles['encore']) {
      const lastRaw = target.lastMove as { id?: string } | string | null | undefined;
      const lastId = typeof lastRaw === 'string' ? lastRaw : lastRaw?.id;
      const lastMove = lastId ? self.battle.dex.moves.get(lastId) : null;
      if (!lastMove) return { score: 4, reason: 'Encore (nothing to lock yet)' };
      const prankster = (self.ability as string) === 'prankster';
      const weMoveFirst = prankster || spe(self) > spe(target);
      const lockedBad = lastMove.category === 'Status' || isProtectMove(lastMove.id);
      if (lockedBad && weMoveFirst) return { score: 42, reason: `Encores ${target.name} into ${lastMove.name}` };
      return { score: 6, reason: 'Encore (target not locked into a bad move)' };
    }

    return { score: 0, reason: '' };
  },
};
