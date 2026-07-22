// ROLE INFERENCE. Classify a Pokémon from its KIT into a small set of competitive
// role tags, so evaluators can reason about a mon's JOB (pivot, screen-setter,
// redirector, speed / weather setter) instead of re-matching raw move ids in a
// dozen places. Pure, deterministic, dependency-light: the core is a function
// from a set of move ids to Role tags, so it works for a live battle mon OR a
// static SimSet (`PokemonSet.moves`, toID-normalized by the caller).
//
// The setter roles (Tailwind / Trick Room / weather) are already handled
// implicitly by support.ts + setup-payoff.ts — they're enumerated here so the
// taxonomy is complete and future evaluators have one place to look.

import type { Pokemon } from '@pkmn/sim';
import { toID } from '@pkmn/sim';

export enum Role {
  /** Momentum move: act, then switch the user out to bring a check in. */
  PIVOT = 'pivot',
  /** Reflect / Light Screen / Aurora Veil. */
  SCREEN_SETTER = 'screen',
  /** Follow Me / Rage Powder — draws hits off the partner. */
  REDIRECTOR = 'redirector',
  TAILWIND_SETTER = 'tailwind',
  TRICKROOM_SETTER = 'trickroom',
  WEATHER_SETTER = 'weather',
  /** Grinds the opponent so a payoff can set up / fire safely — Intimidate,
   *  Fake Out, Parting Shot, Taunt, Encore, Will-O-Wisp. Ability- AND move-keyed
   *  (Intimidate isn't readable from moves). The lead half of a setup-gated plan. */
  DISRUPTOR = 'disruptor',
  /** A defensive backbone (Regenerator / Recover-family + high bulk, low offense).
   *  No move signal on its own, so this is ability + curated. A foe wall here is a
   *  reason to down-weight a payoff that can't break it. */
  DEFENSIVE_WALL = 'wall',
  /** Wants its weather setter co-brought (Swift Swim / Chlorophyll / Sand Rush /
   *  Slush Rush) — splitting an abuser from its setter is a bad bring. Ability-keyed. */
  WEATHER_ABUSER = 'weatherabuser',
}

/** Pivot / momentum moves — the user acts, then switches out. Parting Shot also
 *  debuffs the target's Atk & SpA on the way out. */
export const PIVOT_MOVES = new Set(['partingshot', 'uturn', 'voltswitch', 'flipturn', 'teleport']);
const SCREEN_MOVES = new Set(['reflect', 'lightscreen', 'auroraveil']);
const REDIRECT_MOVES = new Set(['followme', 'ragepowder']);
const TAILWIND_MOVES = new Set(['tailwind']);
const TRICKROOM_MOVES = new Set(['trickroom']);
const WEATHER_MOVES = new Set(['raindance', 'sunnyday', 'snowscape', 'hail', 'sandstorm', 'chillyreception']);
/** Moves whose payoff DEPENDS on the weather being up — the user is a weather ABUSER
 *  even without a speed-doubling ability. Electro Shot charges a turn normally but
 *  fires INSTANTLY under rain, so an Electro Shot user wants its rain setter along. */
const WEATHER_ABUSER_MOVES = new Set(['electroshot']);
/** Disruption MOVES (Fake Out is also handled directly by fakeout.ts). Parting Shot
 *  is a pivot AND a disruptor. */
const DISRUPTOR_MOVES = new Set(['fakeout', 'partingshot', 'taunt', 'encore', 'willowisp', 'thunderwave']);
/** Abilities that confer a role move ids can't reveal. */
const DISRUPTOR_ABILITIES = new Set(['intimidate']);
const WEATHER_ABUSER_ABILITIES = new Set(['swiftswim', 'chlorophyll', 'sandrush', 'slushrush']);
/** Abilities that permanently SET weather on switch-in (the ability-keyed setter, the
 *  companion to the Rain Dance / Sunny Day / … move setters above). */
const WEATHER_SETTER_ABILITIES = new Set(['drizzle', 'drought', 'sandstream', 'snowwarning', 'primordialsea', 'desolateland', 'orichalcumpulse']);
const WALL_ABILITIES = new Set(['regenerator', 'unaware', 'naturalcure', 'waterabsorb']);

// ─── Curated role overrides (from the role-tag audit), keyed by species id ────
// Applied ON TOP of ability/move inference for the ~40-60 mons whose identity the
// runtime signals miss. Base + mega ids (Arena mons enter demega'd at preview).
const CURATED_DISRUPTOR = new Set([
  'arbok', 'arcanine', 'arcaninehisui', 'banettemega', 'gengar', 'grimmsnarl', 'gyarados',
  'gyaradosmega', 'hydreigon', 'incineroar', 'kangaskhanmega', 'krookodile', 'luxray', 'mawile',
  'mawilemega', 'pangoro', 'qwilfish', 'sableyemega', 'salazzle', 'scrafty', 'scraftymega',
  'staraptor', 'staraptormega', 'taurospaldeaaqua', 'taurospaldeablaze', 'taurospaldeacombat',
  'whimsicott', 'wyrdeer',
]);
const CURATED_WALL = new Set([
  'audinomega', 'clefable', 'corviknight', 'goodra', 'hippowdon', 'milotic', 'skeledirge',
  'slowbromega', 'snorlax', 'toxapex', 'umbreon',
  // defensive pivots — a bulky backbone for wall-vs-payoff reasoning
  'arcanine', 'farigiraf', 'grimmsnarl', 'incineroar', 'manectricmega',
  'rotomfrost', 'rotomheat', 'rotommow', 'rotomwash',
]);
const CURATED_WEATHER_ABUSER = new Set([
  'excadrill', 'leafeon', 'overqwil', 'venusaur', 'venusaurmega', 'victreebelmega', 'vileplume',
]);

/** Is `id` a pivot / momentum move (Parting Shot / U-turn / Volt Switch / …)? */
export const isPivotMove = (id?: string): boolean => !!id && PIVOT_MOVES.has(toID(id));

/** The role tag(s) a single move id confers (usually 0 or 1). */
export function rolesOfMove(id: string): Role[] {
  const mid = toID(id);
  const out: Role[] = [];
  if (PIVOT_MOVES.has(mid)) out.push(Role.PIVOT);
  if (SCREEN_MOVES.has(mid)) out.push(Role.SCREEN_SETTER);
  if (REDIRECT_MOVES.has(mid)) out.push(Role.REDIRECTOR);
  if (TAILWIND_MOVES.has(mid)) out.push(Role.TAILWIND_SETTER);
  if (TRICKROOM_MOVES.has(mid)) out.push(Role.TRICKROOM_SETTER);
  if (WEATHER_MOVES.has(mid)) out.push(Role.WEATHER_SETTER);
  if (WEATHER_ABUSER_MOVES.has(mid)) out.push(Role.WEATHER_ABUSER);
  if (DISRUPTOR_MOVES.has(mid)) out.push(Role.DISRUPTOR);
  return out;
}

/** All role tags for a collection of move ids — the pure core. Works for a live
 *  mon's move slots or a SimSet's `moves` (any string form; toID-normalized). */
export function rolesFromMoveIds(ids: Iterable<string>): Set<Role> {
  const roles = new Set<Role>();
  for (const id of ids) for (const r of rolesOfMove(id)) roles.add(r);
  return roles;
}

/** Role tags for a live battle Pokémon (reads its move slots). */
export function inferRoles(mon: Pokemon): Set<Role> {
  return rolesFromMoveIds(mon.moveSlots.map((ms) => ms.id));
}

/** Does this mon carry a PIVOT move (i.e. can it execute the pivot line)? Used by
 *  the screen payoff to credit a screen-then-Parting-Shot setter. */
export function hasPivotRole(mon: Pokemon): boolean {
  return mon.moveSlots.some((ms) => PIVOT_MOVES.has(toID(ms.id)));
}

/** Species-id key for the curated overrides — robust to the demega'd base form. */
function speciesKey(mon: Pokemon): string {
  return mon.species?.id || toID(mon.species?.name ?? '');
}

/** Role tags conferred by a mon's ABILITY (invisible to move inference): Intimidate
 *  ⇒ DISRUPTOR, Swift Swim / Chlorophyll / Sand Rush / Slush Rush ⇒ WEATHER_ABUSER,
 *  Drizzle / Drought / Sand Stream / Snow Warning / … ⇒ WEATHER_SETTER,
 *  Regenerator / Unaware / … ⇒ DEFENSIVE_WALL. */
export function rolesOfAbility(ability: string): Role[] {
  const a = toID(ability);
  const out: Role[] = [];
  if (DISRUPTOR_ABILITIES.has(a)) out.push(Role.DISRUPTOR);
  if (WEATHER_ABUSER_ABILITIES.has(a)) out.push(Role.WEATHER_ABUSER);
  if (WEATHER_SETTER_ABILITIES.has(a)) out.push(Role.WEATHER_SETTER);
  if (WALL_ABILITIES.has(a)) out.push(Role.DEFENSIVE_WALL);
  return out;
}

/** The FULL role set for the bring game-plan: move inference ∪ ability roles ∪ the
 *  curated audit overrides (DISRUPTOR / DEFENSIVE_WALL / WEATHER_ABUSER for the mons
 *  whose identity the runtime signals miss). Deterministic; reads a live mon. */
export function planRoles(mon: Pokemon): Set<Role> {
  const roles = inferRoles(mon);
  for (const r of rolesOfAbility(mon.ability)) roles.add(r);
  const id = speciesKey(mon);
  if (CURATED_DISRUPTOR.has(id)) roles.add(Role.DISRUPTOR);
  if (CURATED_WALL.has(id)) roles.add(Role.DEFENSIVE_WALL);
  if (CURATED_WEATHER_ABUSER.has(id)) roles.add(Role.WEATHER_ABUSER);
  return roles;
}
