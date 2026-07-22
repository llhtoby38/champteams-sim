// WIN-CONDITION AWARENESS. The organizing insight: on many VGC teams one Pokémon
// is the key attacker / WIN CONDITION (e.g. Gardevoir with spread Hyper Voice),
// and every teammate's per-turn job is to enable and protect it. This module is
// the shared, PURE, deterministic core the win-condition rules build on:
//   • identify a team's win condition(s) from KIT + STATS — a high-offense mon
//     with a spread/coverage move OR a setup sweeper (boost move + high offense);
//   • ask "does THIS foe threaten our win condition?" (via threat.ts);
//   • the future-value pieces the position discount needs — is a support mon's
//     job DONE (its state is up) and is it chipped, so losing it costs little.
// Conservative on purpose: better to flag NO win condition than the wrong mon.

import type { Pokemon, Side, Battle } from '@pkmn/sim';
import { toID } from '@pkmn/sim';
import { hpPct } from './util';
import { attackerThreatOn } from './evaluators/threat';
import { inferRoles, Role } from './roles';
import { weatherCategory } from './setup-payoff';

/** Minimum Atk/SpA (actual level-50 stat) to be considered a WIN CONDITION via a
 *  spread/coverage move OR a setup move. High enough that only a genuine offensive
 *  threat qualifies — e.g. Gardevoir-Mega's ~238 SpA clears it, a support mon's
 *  incidental attacking stat does not on its own (it also needs a spread move or a
 *  setup move, below). */
const OFFENSE_MIN = 130;

/** A SECOND, higher gate: an attacker this strong is a win condition REGARDLESS of
 *  move target — a 150+ offense mon threatens KOs whether its big move is spread or
 *  single-target. This catches the strong single-target physical attackers the
 *  spread-or-setup gate misses (Kingambit 174, Metagross-Mega 185, Sneasler 169,
 *  Gallade-Mega 207, Heracross-Mega 229, Dragonite 173 …) — a gap the role-tag
 *  audit flagged as the biggest WIN_CONDITION miss. */
const STRONG_OFFENSE_MIN = 150;

/** Minimum base power for a damaging spread move to count toward WIN_CONDITION.
 *  Below this, a "spread move" is a UTILITY spread (Icy Wind / Electroweb / Snarl /
 *  Bulldoze / Struggle Bug / Breaking Swipe) whose job is speed control or a stat
 *  drop — NOT a spread nuke — so it must not flag a bulky speed-control pivot
 *  (Arcanine, Manectric-Mega, Jolteon, Empoleon, Milotic) as a win condition. */
const SPREAD_BP_MIN = 70;

/** Setup / boosting moves that turn a strong attacker into a sweeper win con. */
const SETUP_MOVES = new Set([
  'swordsdance', 'nastyplot', 'dragondance', 'calmmind', 'bulkup', 'quiverdance',
  'shellsmash', 'victorydance', 'tidyup', 'clangoroussoul', 'howl', 'workup',
  'coil', 'growth', 'irondefense', 'agility', 'rockpolish', 'shiftgear',
]);

// ─── Curated WIN_CONDITION overrides (from the role-tag audit) ────────────────
// Inference (offense gates + spread/setup) first, THEN these overrides. Keyed by
// species id (base form too, since Arena mons enter DEMEGA'd at team preview).

/** Strong SINGLE-TARGET attackers the move-inference gate can't see are win
 *  conditions (no spread/setup on their default set). ADD them. Base + mega ids. */
const WC_ADD = new Set([
  'absol', 'absolmega', 'alakazam', 'alakazammega', 'ampharosmega', 'arcaninehisui',
  'archaludon', 'banettemega', 'basculegion', 'beartic', 'beedrillmega', 'clawitzer',
  'conkeldurr', 'crabominable', 'crabominablemega', 'decidueyehisui', 'dragalgemega',
  'dragapult', 'dragonite', 'dragonitemega', 'emboar', 'emboarmega', 'espeon', 'flareon',
  'gallade', 'gallademega', 'gengarmega', 'glimmora', 'glimmoramega', 'golurk', 'golurkmega',
  'greninjamega', 'hawluchamega', 'heracrossmega', 'kangaskhanmega', 'kingambit', 'kleavor',
  'lopunnymega', 'lucariomega', 'machamp', 'meowsticmmega', 'metagross', 'metagrossmega',
  'pangoro', 'pinsir', 'pinsirmega', 'quaquaval', 'raichumegax', 'raichumegay', 'samurotthisui',
  'sceptilemega', 'scovillainmega', 'scraftymega', 'sharpedo', 'skeledirge', 'slowbromega',
  'sneasler', 'staraptormega', 'toucannon', 'victreebelmega', 'weavile', 'zoroark',
]);

/** Bulky speed-control / defensive pivots the utility-spread over-flag wrongly
 *  tagged as win conditions. SUPPRESS them — their real job is control, not KOs. */
const WC_REMOVE = new Set(['arcanine', 'empoleon', 'jolteon', 'manectricmega', 'milotic']);

/** The species-id key used to match the curated overrides. Robust to the demega'd
 *  base form entering the field (matches both the live species id and its base). */
function speciesKey(mon: Pokemon): string {
  return mon.species?.id || toID(mon.species?.name ?? '');
}

/** getStat that never throws (some pinch/booster abilities read a null active
 *  move during out-of-turn probing) and works for BENCH mons. */
function statSafe(p: Pokemon, stat: 'atk' | 'spa'): number {
  try { return p.getStat(stat); } catch { return p.storedStats[stat]; }
}

/** A mon's offensive stat = the better of Atk / SpA (actual, ability-modified). */
export function offenseStat(p: Pokemon): number {
  return Math.max(statSafe(p, 'atk'), statSafe(p, 'spa'));
}

/** Does `mon` carry a damaging SPREAD NUKE (Hyper Voice / Heat Wave / Earthquake /
 *  Dazzling Gleam / Muddy Water …)? Detected structurally by the move's target so
 *  it generalizes past a name list, with a base-power floor ({@link SPREAD_BP_MIN})
 *  so a low-BP UTILITY spread (Icy Wind / Electroweb / Snarl) — whose job is speed
 *  control, not damage — doesn't count. Exported for the bring game-plan reasoning. */
export function hasSpreadDamage(mon: Pokemon): boolean {
  for (const ms of mon.moveSlots) {
    const mv = mon.battle.dex.moves.get(ms.id);
    if (!mv || mv.category === 'Status' || !mv.basePower || mv.basePower < SPREAD_BP_MIN) continue;
    if (mv.target === 'allAdjacent' || mv.target === 'allAdjacentFoes') return true;
  }
  return false;
}

/** Does `mon` carry a stat-boosting setup move (Swords Dance / Nasty Plot / …)?
 *  Exported for the bring game-plan (a setup mon is a setup-gated payoff). */
export function hasSetupMove(mon: Pokemon): boolean {
  return mon.moveSlots.some((ms) => SETUP_MOVES.has(toID(ms.id)));
}

/** Is `mon` a WIN CONDITION — the high-offense piece the team wins THROUGH: a
 *  spread/coverage attacker OR a setup sweeper. Pure + deterministic; works on a
 *  live battle mon (active OR bench). Conservative: needs genuinely high offense
 *  AND a spread-or-setup kit, so on a redirection team only the real threat (e.g.
 *  Gardevoir) flags, not the Choice-Scarf single-target cleaner beside it. */
export function isWinCondition(mon: Pokemon | null | undefined): boolean {
  if (!mon || mon.hp <= 0) return false;
  const id = speciesKey(mon);
  // Curated overrides (role-tag audit): suppress the utility-spread over-flags,
  // add the strong single-target attackers move-inference can't see.
  if (WC_REMOVE.has(id)) return false;
  if (WC_ADD.has(id)) return true;
  const off = offenseStat(mon);
  // Strong single-target attacker gate — a 150+ offense mon is a threat whether or
  // not its big move is spread/setup (Huge/Pure Power is already reflected here by
  // the runtime getStat, so Azumarill/Mawile-Mega/Medicham read correctly).
  if (off >= STRONG_OFFENSE_MIN) return true;
  if (off < OFFENSE_MIN) return false;
  return hasSpreadDamage(mon) || hasSetupMove(mon);
}

/** Our live ACTIVE win conditions — the ones a per-turn joint rule can protect. */
export function activeWinCons(side: Side): Pokemon[] {
  return side.active.filter((p): p is Pokemon => !!p && p.hp > 0 && isWinCondition(p));
}

/** Does `foe` THREATEN `wc` — i.e. its best hit on our win condition KOs it or is
 *  super-effective? The trigger for biasing our KO onto that exact foe. */
export function foeThreatensWinCon(foe: Pokemon, wc: Pokemon): boolean {
  if (!foe || foe.hp <= 0 || !wc || wc.hp <= 0) return false;
  const t = attackerThreatOn(foe, wc);
  return t.pct > 0 && (t.isKO || t.superEffective);
}

/** Is `mon` a SUPPORT piece whose job is DONE — the field/side state it exists to
 *  set is already up — AND it's chipped low, so its REMAINING value is small? Used
 *  by the future-value discount: a spent, chipped setter should be cheaper to lose
 *  than a healthy piece, so "Protect the win condition, let the spent piece trade"
 *  emerges at 1-ply. Conservative — only fires on genuinely low HP. */
export function isSpentSupport(mon: Pokemon | null | undefined, side: Side, battle: Battle): boolean {
  if (!mon || mon.hp <= 0) return false;
  if (hpPct(mon) > 45) return false; // only a genuinely chipped piece is "spent"
  if (isWinCondition(mon)) return false; // never discount the win condition itself
  const roles = inferRoles(mon);
  if (roles.has(Role.TAILWIND_SETTER) && side.sideConditions['tailwind']) return true;
  if (roles.has(Role.TRICKROOM_SETTER) && battle.field.pseudoWeather['trickroom']) return true;
  if (roles.has(Role.SCREEN_SETTER) &&
    (side.sideConditions['reflect'] || side.sideConditions['lightscreen'] || side.sideConditions['auroraveil'])) return true;
  if (roles.has(Role.WEATHER_SETTER) && weatherCategory(battle.field.effectiveWeather())) return true;
  return false;
}
