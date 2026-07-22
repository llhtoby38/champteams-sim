// `damage` evaluator — values dealing damage and (heavily) securing KOs.
// This is the first/base evaluator; on Easy it runs alone. It uses a fast
// self-contained estimate from the sim's dex so it works without lookahead.
// Hard/Impossible refine the same intent with exact engine simulation.

import type { Pokemon } from '@pkmn/sim';
import type { Evaluator, EvalResult, BotContext, SlotAction } from '../../types';
import { isImmuneTo, safeStat } from '../util';

/** The attacker properties a damage estimate depends on. When a mon Mega-Evolves
 *  THIS turn it hasn't formeChanged yet at scoring time, so `self` still reports
 *  its base forme's types/ability/stats. This lets the evaluator override them
 *  with the incoming Mega forme (see `megaFormeCtx`). */
export interface MegaCtx {
  /** Mega forme's ability id (e.g. 'pixilate'). */
  ability: string;
  /** Mega forme's types (for STAB + self-type reference). */
  types: string[];
  /** Mega forme's base stats (to scale the attacker's offensive stat). */
  baseStats: { atk: number; spa: number; [k: string]: number };
}

/** Abilities that set a DAMAGE-affecting weather. A Mega with one of these has that
 *  weather up the moment it evolves: `type` moves gain ×1.5, `weakens` moves ×0.5.
 *  Sand/Snow don't scale move damage, so they're intentionally absent. */
const WEATHER_SETTER: Record<string, { type: string; weakens: string }> = {
  drought: { type: 'Fire', weakens: 'Water' },
  desolateland: { type: 'Fire', weakens: 'Water' },
  drizzle: { type: 'Water', weakens: 'Fire' },
  primordialsea: { type: 'Water', weakens: 'Fire' },
};

/** "-ate" abilities that convert a Normal-type move into another type (+1.2x). */
const ATE_TYPES: Record<string, string> = {
  pixilate: 'Fairy',
  aerilate: 'Flying',
  refrigerate: 'Ice',
  galvanize: 'Electric',
};

/** Build the Mega-forme override for a mon that Mega-Evolves this turn, or null.
 *  `self.canMegaEvo` is the Mega species name (set by the engine while the mon
 *  can still Mega this turn); we read the forme's ability/types/stats off the dex. */
function megaFormeCtx(self: Pokemon): MegaCtx | null {
  const name = self.canMegaEvo;
  if (!name || typeof name !== 'string') return null;
  return megaCtxFromSpeciesName(self, name);
}

/** Same override, but resolved from the mon's HELD ITEM's Mega stone rather than
 *  the engine's `canMegaEvo`. `canMegaEvo` is only populated for a mon that can
 *  Mega right now (an active mon at request time), so it is null for BENCH mons —
 *  which is exactly who the bring/team-select decision reasons about. The item's
 *  `megaStone` (the Mega species name) is present regardless of position, so a
 *  stone-holder is scored at its Mega forme whether it is active or benched.
 *  Returns null for a mon holding no Mega stone. */
export function itemMegaFormeCtx(self: Pokemon): MegaCtx | null {
  const megaName = itemMegaSpeciesName(self);
  if (!megaName) return null;
  return megaCtxFromSpeciesName(self, megaName);
}

/** Resolve the Mega species NAME a mon's held stone produces. Handles both the
 *  standard string form (`megaStone: 'Charizard-Mega-Y'`) and the Champions dex's
 *  map form (`megaStone: { Charizard: 'Charizard-Mega-Y' }`, base species → Mega),
 *  keyed by this mon's species so a multi-target stone resolves to the right forme.
 *  Null when the mon holds no Mega stone. */
function itemMegaSpeciesName(self: Pokemon): string | null {
  const itemId = typeof self.item === 'string' ? self.item : '';
  if (!itemId) return null;
  const item = self.battle.dex.items.get(itemId) as { megaStone?: string | Record<string, string> } | null;
  const stone = item?.megaStone;
  if (!stone) return null;
  if (typeof stone === 'string') return stone;
  // Map form: prefer the entry for this mon's species / base species, else the only
  // value (single-target stones have exactly one).
  return stone[self.species.name] ?? stone[self.species.baseSpecies] ?? Object.values(stone)[0] ?? null;
}

function megaCtxFromSpeciesName(self: Pokemon, name: string): MegaCtx | null {
  const dex = self.battle.dex;
  const species = dex.species.get(name);
  if (!species?.exists) return null;
  const abilityName = species.abilities['0'];
  const ability = abilityName ? dex.abilities.get(abilityName).id : '';
  return { ability, types: species.types, baseStats: species.baseStats as MegaCtx['baseStats'] };
}

/** The Mega forme's full base stats + types, for team-select to value a stone-
 *  holder (BST quality, offense, and defensive bulk) at what it will become —
 *  not its weak pre-Mega base form. Null when the mon holds no Mega stone. */
export function itemMegaForme(self: Pokemon): { types: string[]; baseStats: Record<string, number> } | null {
  const megaName = itemMegaSpeciesName(self);
  if (!megaName) return null;
  const species = self.battle.dex.species.get(megaName);
  if (!species?.exists) return null;
  return { types: species.types, baseStats: species.baseStats as Record<string, number> };
}

/** Max-roll damage (% of target max HP) before the 0.85–1.00 roll, 0 if none.
 *  When `mega` is supplied the estimate uses the incoming Mega forme's type-
 *  converting ability (Pixilate etc.), types (STAB) and offensive stat. */
function maxRollPct(attacker: Pokemon, defender: Pokemon, moveId: string, spread: boolean, mega?: MegaCtx | null): number {
  const dex = attacker.battle.dex;
  const move = dex.moves.get(moveId);
  if (!move || move.category === 'Status' || !move.basePower) return 0;

  const isPhysical = move.category === 'Physical';
  // getStat() runs the mon's onModifyAtk/onModifySpA ability hooks; some pinch
  // abilities (Blaze, Torrent, Overgrow, Swarm) read the battle's active move's
  // type, which is null during this out-of-turn estimation and throws. Fall back
  // to the stored (pre-modifier) stat so the hint estimate never crashes.
  let atk: number, def: number;
  try {
    atk = attacker.getStat(isPhysical ? 'atk' : 'spa');
    def = defender.getStat(isPhysical ? 'def' : 'spd');
  } catch {
    atk = attacker.storedStats[isPhysical ? 'atk' : 'spa'];
    def = defender.storedStats[isPhysical ? 'def' : 'spd'];
  }
  if (!def) return 0;

  // Effective (type, STAB-types, power, offensive stat) — Mega-aware.
  let moveType = move.type;
  let basePower = move.basePower;
  let attackerTypes = mega ? mega.types : attacker.getTypes();
  // Type-converting abilities apply whether the mon is Mega-Evolving THIS turn
  // (use the incoming Mega forme's ability) or is ALREADY Mega / natively has one
  // (use its current ability) — Pixilate makes Hyper Voice Fairy either way.
  // Normalize turns every move Normal; the "-ate" abilities convert Normal moves
  // to their element. Both add ~1.2x power.
  const effAbility = mega ? mega.ability : (typeof attacker.ability === 'string' ? attacker.ability : '');
  if (effAbility === 'normalize') {
    moveType = 'Normal';
    basePower *= 1.2;
  } else if (move.type === 'Normal' && ATE_TYPES[effAbility]) {
    moveType = ATE_TYPES[effAbility];
    basePower *= 1.2;
  }
  if (mega) {
    // Scale the attacker's offensive stat by the Mega forme's base-stat ratio
    // (preserves EV/nature/boosts already baked into `atk`).
    const statKey = isPhysical ? 'atk' : 'spa';
    const baseStat = attacker.species.baseStats[statKey];
    const megaStat = mega.baseStats[statKey];
    if (baseStat && megaStat) atk = (atk * megaStat) / baseStat;
  }

  // Self-set weather: a Mega whose forme ability sets a damage weather (Drought →
  // sun, Drizzle → rain) will have that weather up as soon as it evolves, so its
  // own boosted-type moves hit harder. Modeling this is what separates a sun-setter
  // like Charizard-Mega-Y (Fire ×1.5, Weather Ball → 100-BP Fire) from a raw-stat
  // rival with no field synergy — without it the estimate undersells the setter and
  // the bring picks the flashier base-stat Mega instead of the team's real engine.
  const selfWeather = mega ? WEATHER_SETTER[mega.ability] : undefined;
  let weatherMult = 1;
  if (selfWeather) {
    if (move.id === 'weatherball') {
      // Weather Ball becomes the weather's type at 100 BP under active weather.
      moveType = selfWeather.type;
      basePower = 100;
    }
    if (moveType === selfWeather.type) weatherMult = 1.5;
    else if (moveType === selfWeather.weakens) weatherMult = 0.5;
  }

  if (!dex.getImmunity(moveType, defender.getTypes())) return 0;

  // Multi-hit moves (Triple Axel, Dual Wingbeat, Bullet Seed, …) land several hits,
  // so the per-hit basePower badly undersells them — a 3-hit 20-BP move is not a
  // 20-BP move. Approximate the total as basePower × hit count so the bot values,
  // e.g., Triple Axel into a 4x-weak Garchomp instead of ignoring it. A range
  // (`[2,5]`) averages ~3 hits without Loaded Dice (not legal in Champions).
  const multihit = (move as { multihit?: number | [number, number] }).multihit;
  if (multihit) basePower *= Array.isArray(multihit) ? 3 : multihit;

  const level = attacker.level || 50;
  let dmg = (((2 * level) / 5 + 2) * basePower * (atk / def)) / 50 + 2;
  if (attackerTypes.includes(moveType)) dmg *= 1.5; // STAB
  dmg *= Math.pow(2, dex.getEffectiveness(moveType, defender.getTypes())); // type
  dmg *= weatherMult; // self-set Mega weather (sun/rain), 1 otherwise
  if (spread) dmg *= 0.75; // spread moves in doubles
  if (isPhysical && attacker.status === 'brn') dmg *= 0.5; // burn
  return defender.maxhp ? (dmg / defender.maxhp) * 100 : 0;
}

/** Abilities that block ALL positive-priority moves used against the holder's
 *  SIDE — field-wide, so they protect the holder AND its ally. Confirmed enforced
 *  by @pkmn/sim in our doubles format (Sucker Punch into Armor Tail fails with
 *  `|cant|…|ability: Armor Tail`, 0 damage; the block also covers the ally). */
export const PRIORITY_BLOCK_ABILITIES = new Set(['armortail', 'queenlymajesty', 'dazzling']);

/** Positive-priority moves whose dex `priority` is 0 because the +1 is granted
 *  CONDITIONALLY at runtime (e.g. Grassy Glide is +1 only in Grassy Terrain).
 *  A small fallback so the priority-block guard still catches them structurally
 *  where `move.priority` alone wouldn't. */
const CONDITIONAL_PRIORITY_MOVES = new Set(['grassyglide']);

/** Would `moveId` from `attacker` at `defender` be nullified by a priority-blocking
 *  ability on the DEFENDER's side? True only for a POSITIVE-PRIORITY move when some
 *  alive Pokémon on that side has Armor Tail / Queenly Majesty / Dazzling (all
 *  field-wide). Priority is detected structurally from the dex (`priority > 0`),
 *  with a small fallback for terrain-conditional priority moves. Realism-first:
 *  even where the engine already fails the move, the bot must not VALUE it — so it
 *  picks a non-priority attack, Protect, or a switch instead of wasting the turn. */
export function isPriorityBlocked(attacker: Pokemon, defender: Pokemon, moveId: string): boolean {
  const move = attacker.battle.dex.moves.get(moveId);
  if (!move) return false;
  let isPriority = move.priority > 0;
  if (!isPriority && CONDITIONAL_PRIORITY_MOVES.has(move.id)) {
    // Grassy Glide only gains +1 (and thus is only blockable) in Grassy Terrain.
    isPriority = move.id === 'grassyglide' && attacker.battle.field.terrain === 'grassyterrain';
  }
  if (!isPriority) return false;
  const side = defender.side;
  return side.active.some((p) => !!p && p.hp > 0 && PRIORITY_BLOCK_ABILITIES.has(p.ability as string));
}

/** True when `moveId` from `attacker` is a move that would simply FAIL this turn
 *  because of an unmet precondition — so the bot must value it at 0 rather than as
 *  its raw base power. Covers Last Resort (needs every OTHER known move used at
 *  least once first, so it always fails turn 1) and First Impression (only works on
 *  the user's first turn out). These read like strong attacks to a naive damage
 *  scorer, which is why the bot led Kangaskhan into a turn-1 Last Resort. */
export function moveWillFailPrecondition(attacker: Pokemon, moveId: string): boolean {
  const id = attacker.battle.dex.moves.get(moveId)?.id;
  if (!id) return false;
  const slots = (attacker.moveSlots ?? []) as { id: string; used?: boolean }[];
  if (id === 'lastresort') {
    // Fails unless the mon knows ≥2 moves and every non-Last-Resort move is used.
    if (slots.length < 2) return true;
    return slots.some((s) => s.id !== 'lastresort' && !s.used);
  }
  if (id === 'firstimpression') {
    // Like Fake Out: usable only on the mon's first MOVE action after switching
    // in. The engine gates it on `activeMoveActions > 1` (that counter is bumped
    // to 1 by this move), so at choice time it fails once the mon has already
    // taken a move action (activeMoveActions >= 1). `activeTurns` is wrong here —
    // it counts turns on the field, so it both misses a mon that moved and stayed
    // one turn, and wrongly blocks a mon that only flinched.
    return (attacker.activeMoveActions ?? 0) >= 1;
  }
  return false;
}

/** Average damage (% of target max HP) — used by the bot's scoring. Pass `mega`
 *  when the attacker Mega-Evolves this turn to score its POST-Mega form. Returns 0
 *  when the hit would be nullified by a priority-blocking ability on the defender's
 *  side, or when the move would fail an unmet precondition (Last Resort / First
 *  Impression), so the bot never values a move that would simply fail. */
export function estimateDamagePct(attacker: Pokemon, defender: Pokemon, moveId: string, spread: boolean, mega?: MegaCtx | null): number {
  if (isPriorityBlocked(attacker, defender, moveId)) return 0;
  if (moveWillFailPrecondition(attacker, moveId)) return 0;
  return maxRollPct(attacker, defender, moveId, spread, mega) * 0.925;
}

/** Damage range (min 0.85 roll → max 1.0 roll), for the hints display. */
export function estimateDamageRange(attacker: Pokemon, defender: Pokemon, moveId: string, spread: boolean): { min: number; max: number } {
  const max = maxRollPct(attacker, defender, moveId, spread);
  return { min: max * 0.85, max };
}

const SPREAD_TARGETS = new Set(['allAdjacent', 'allAdjacentFoes']);

export const damageEvaluator: Evaluator = {
  name: 'damage',
  evaluate(ctx: BotContext, action: SlotAction, self: Pokemon): EvalResult {
    if (action.kind !== 'move' || !action.moveId) return { score: 0, reason: '' };
    const move = self.battle.dex.moves.get(action.moveId);
    if (!move || move.category === 'Status') return { score: 0, reason: '' };

    const spread = SPREAD_TARGETS.has(move.target);

    // Collect the foe(s) this move would ACTUALLY damage — skipping any that are
    // immune via the type chart, an absorbing ability (Levitate/Flash Fire/…) or
    // Air Balloon. Without the ability/item check the evaluator would score
    // Earthquake as "KOing" a Levitate Rotom (0 real damage), massively
    // over-valuing a wasted spread. The `immunity` evaluator adds the explicit
    // penalty; here we simply don't credit damage that never lands.
    const foeActives = ctx.foe.active;
    const targets: Pokemon[] = [];
    if (spread) {
      for (const p of foeActives) if (p && p.hp > 0 && !isImmuneTo(p, move.type)) targets.push(p);
    } else if (action.targetFoe != null) {
      const t = foeActives[action.targetFoe];
      if (t && t.hp > 0 && !isImmuneTo(t, move.type)) targets.push(t);
    }
    if (!targets.length) return { score: 0, reason: '' };

    // If this action includes Mega Evolution, score the move with the POST-Mega
    // forme (its type-converting ability, types and offensive stat) — the mon
    // hasn't formeChanged yet, so `self` still reports its base forme here.
    const mega = action.mega ? megaFormeCtx(self) : null;

    // Value each target hit (KO weighted heavily), then combine so a SPREAD move
    // is credited for hitting BOTH foes, not just its single best hit (Pixilate
    // Hyper Voice doing 75% to two foes must beat a single-target 100%).
    let koCount = 0;
    let detail = '';
    const vals: number[] = [];
    for (const t of targets) {
      const pct = estimateDamagePct(self, t, action.moveId, spread, mega);
      const hpPct = t.maxhp ? (t.hp / t.maxhp) * 100 : 100;
      if (pct >= hpPct) {
        koCount++;
        // Prioritize KOing the faster / more offensive threat.
        const threat = safeStat(t, 'spe') + Math.max(safeStat(t, 'atk'), safeStat(t, 'spa'));
        vals.push(100 + threat / 10);
        if (!detail || koCount === 1) detail = `KO ${t.name} (~${pct.toFixed(0)}%)`;
      } else {
        vals.push(pct);
        if (!detail) detail = `${pct.toFixed(0)}% on ${t.name}`;
      }
    }
    // Primary = strongest hit (a KO leads); each ADDITIONAL foe hit adds its own
    // damage at a discount, so a spread that meaningfully hits both foes beats a
    // single-target of equal top hit.
    vals.sort((a, b) => b - a);
    const primary = vals[0] ?? 0;
    const secondary = vals.slice(1).reduce((s, v) => s + v, 0) * 0.7;
    const koBonus = koCount > 1 ? 60 : 0; // double KO is huge

    return {
      score: primary + secondary + koBonus,
      reason: detail + (koCount > 1 ? ` (+double KO)` : ''),
    };
  },
};
