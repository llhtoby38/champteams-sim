// Exact (@smogon/calc) damage for the USER-FACING pre-move hints in /simulate.
//
// The Simulate bot's internal scoring stays on the fast heuristic
// (`estimateDamageRange` in sim/bot/evaluators/damage.ts) — changing it would
// alter the AI's timing/calibration. This module is ONLY for the numbers a
// player sees, so those match what the @pkmn/sim engine actually deals: it
// models items, weather, terrain, screens, boosts, status and abilities that
// the heuristic ignores.
//
// It converts an in-battle @pkmn/sim `Pokemon` (with its CURRENT state — mega
// forme, boosts, status, HP, item, ability) into an @smogon/calc `Pokemon`,
// builds the `Field` from the live battle (weather/terrain + the defender's
// screens), and runs `calculate()`. On ANY error — typically a Champions-custom
// species/ability/item @smogon/calc can't resolve — it FALLS BACK to the
// heuristic so a hint is never missing or crashing.

import { calculate, Pokemon as CalcPokemon, Move as CalcMove, Field } from '@smogon/calc';
import type { Weather, Terrain, StatusName } from '@smogon/calc/dist/data/interface';
import type { Pokemon } from '@pkmn/sim';
import { gen, moveIdOf, championsMoveOverrides, normalizeCalcSpecies } from './damage';
import { estimateDamageRange } from '@/lib/sim/bot/evaluators/damage';

/**
 * Resolve an in-battle item id (e.g. `lifeorb`) to @smogon/calc's proper item
 * NAME (`Life Orb`). @smogon/calc's `hasItem` compares by exact name, so passing
 * the raw id silently drops every held-item effect. Champions-original items the
 * calc doesn't know (custom mega stones like `staraptorite`) resolve to
 * undefined → dropped, which is also mechanically correct (a mega stone has no
 * in-battle effect beyond enabling an evolution that has already happened).
 */
function battleItemName(itemId?: string): string | undefined {
  if (!itemId) return undefined;
  const id = itemId.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!id) return undefined;
  try {
    const it = gen.items.get(id as Parameters<typeof gen.items.get>[0]) as { name?: string; megaStone?: unknown } | undefined;
    if (!it?.name) return undefined;
    // The mon is already in its current (possibly mega) forme; drop the stone so
    // the calc never tries to (re-)derive a forme from it.
    if (it.megaStone) return undefined;
    return it.name;
  } catch {
    return undefined;
  }
}

/** @pkmn/sim weather id → @smogon/calc Weather name (undefined = none). */
const WEATHER_MAP: Record<string, Weather> = {
  sunnyday: 'Sun',
  desolateland: 'Harsh Sunshine',
  raindance: 'Rain',
  primordialsea: 'Heavy Rain',
  sandstorm: 'Sand',
  hail: 'Hail',
  snow: 'Snow',
  snowscape: 'Snow',
  deltastream: 'Strong Winds',
};

/** @pkmn/sim terrain id → @smogon/calc Terrain name (undefined = none). */
const TERRAIN_MAP: Record<string, Terrain> = {
  electricterrain: 'Electric',
  grassyterrain: 'Grassy',
  psychicterrain: 'Psychic',
  mistyterrain: 'Misty',
};

const CALC_STATUSES = new Set<StatusName>(['slp', 'psn', 'brn', 'frz', 'par', 'tox']);

/**
 * Resolve an in-battle ability id (e.g. `adaptability`) to @smogon/calc's proper
 * ability NAME (`Adaptability`). Like items, @smogon/calc's `hasAbility` compares
 * by exact name, so the raw id would silently disable damage-affecting abilities
 * (Adaptability, Blaze, Sheer Force, Levitate immunity, etc.).
 */
function battleAbilityName(abilityId?: string): string | undefined {
  if (!abilityId) return undefined;
  const id = abilityId.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!id) return undefined;
  try {
    const ab = gen.abilities.get(id as Parameters<typeof gen.abilities.get>[0]) as { name?: string } | undefined;
    return ab?.name;
  } catch {
    return undefined;
  }
}

/** The five boostable battle stats @smogon/calc reads (skip HP/accuracy/evasion). */
const BOOST_KEYS = ['atk', 'def', 'spa', 'spd', 'spe'] as const;

/**
 * Convert an in-battle @pkmn/sim Pokémon to an @smogon/calc Pokémon, carrying
 * its CURRENT battle state: live forme/species (e.g. a mega it evolved into),
 * level, item, ability, nature + EVs + IVs (from `mon.set`), current boosts,
 * status, and current HP. Champions-custom items @smogon/calc doesn't know are
 * dropped (via `safeItem`); an unknown SPECIES will make this throw, which the
 * callers catch and fall back on.
 */
export function battleMonToCalc(mon: Pokemon): CalcPokemon {
  const set = mon.set;
  // The sim already stores standard Showdown EVs (0–252) — the app's Champions
  // stat-point → EV conversion happens upstream in team-convert.ts — so pass
  // them straight through (do NOT re-run the calc tool's spToEvs).
  const evs = set?.evs ?? {};
  const ivs = set?.ivs ?? { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };

  const boosts: Record<string, number> = {};
  for (const k of BOOST_KEYS) if (mon.boosts?.[k]) boosts[k] = mon.boosts[k];

  const status = mon.status && CALC_STATUSES.has(mon.status as StatusName)
    ? (mon.status as StatusName)
    : '';

  const species = normalizeCalcSpecies(mon.species.name);
  // @smogon/calc silently builds a bogus default Pokémon for a species it
  // doesn't know (e.g. a future Champions-original mega) rather than throwing —
  // which would yield wrong hint numbers. Detect it here and throw so the caller
  // cleanly falls back to the heuristic.
  // @smogon/calc's dex getters return `undefined` (not an object with `.exists`)
  // for names it doesn't know.
  const known = gen.species.get(species.toLowerCase().replace(/[^a-z0-9]/g, '') as Parameters<typeof gen.species.get>[0]);
  if (!known) throw new Error(`unknown calc species: ${species}`);

  return new CalcPokemon(gen, species, {
    level: mon.level || 50,
    // mon.item / mon.ability are the CURRENT (post-evolution / post-Trace) ids.
    item: battleItemName(mon.item || undefined),
    ability: battleAbilityName(mon.ability || undefined),
    nature: set?.nature || undefined,
    evs,
    ivs,
    boosts,
    status: status as '',
    // Carry live HP so HP-dependent effects (e.g. abilities) read correctly;
    // the % denominator is still the defender's max HP.
    curHP: mon.hp,
  });
}

/** Build the @smogon/calc Field from the live battle: weather, terrain and the
 *  DEFENDER side's screens. `spread` decides whether the doubles 0.75× applies. */
function buildField(attacker: Pokemon, defender: Pokemon): Field {
  const weatherId = String(attacker.battle?.field?.weather || '');
  const terrainId = String(attacker.battle?.field?.terrain || '');
  const defConds = defender.side?.sideConditions || {};
  return new Field({
    gameType: 'Doubles',
    weather: WEATHER_MAP[weatherId],
    terrain: TERRAIN_MAP[terrainId],
    defenderSide: {
      isReflect: !!defConds['reflect'],
      isLightScreen: !!defConds['lightscreen'],
      isAuroraVeil: !!defConds['auroraveil'],
    },
  });
}

/**
 * Exact damage range (min%/max% of the defender's max HP) for a single move,
 * using @smogon/calc so the number matches what the engine actually deals.
 * Rounded to whole percents. On ANY failure (Champions-custom data the calc
 * can't resolve), falls back to the fast heuristic so a hint always exists.
 */
export function calcHintRange(
  attacker: Pokemon,
  defender: Pokemon,
  moveId: string,
  spread: boolean,
): { min: number; max: number } {
  try {
    const atk = battleMonToCalc(attacker);
    const def = battleMonToCalc(defender);

    // Champions basePower/type/accuracy tweaks, plus force the move's target so
    // the doubles spread 0.75× is applied iff the caller says this hit is spread
    // (mirrors the heuristic's `spread` flag exactly rather than trusting the
    // calc dex's default target).
    const overrides: Record<string, unknown> = {
      ...(championsMoveOverrides[moveIdOf(moveId)] ?? {}),
      target: spread ? 'allAdjacentFoes' : 'normal',
    };
    const move = new CalcMove(gen, moveId, { overrides: overrides as never });

    const field = buildField(attacker, defender);
    const result = calculate(gen, atk, def, move, field);
    const range = result.range();
    const defHp = def.maxHP();
    if (!defHp) return estimateDamageRange(attacker, defender, moveId, spread);
    return {
      min: Math.round((range[0] / defHp) * 100),
      max: Math.round((range[1] / defHp) * 100),
    };
  } catch {
    return estimateDamageRange(attacker, defender, moveId, spread);
  }
}
