// Convert the app's team data (Champions stat-point EVs, possibly custom Mega
// forms) into engine-ready Showdown PokemonSet[]. Unknown species fall back to
// their base form; unknown items/abilities/moves are dropped so the battle
// never crashes on Champions-original data the Showdown dex doesn't know.

import { Dex } from '@pkmn/sim';
import type { PokemonSet as SimSet } from '@pkmn/sim';
import type { PokemonSet, StatsTable } from '@/types/pokemon';
import type { MetaThreat } from '@/types/calc';

const GEN = Dex.forGen(9);

/** Champions stat point (0-32, cap 66 total) -> Showdown EV (0-252). */
function spToEv(sp: number): number {
  return sp >= 32 ? 252 : Math.max(0, sp) * 8;
}

/**
 * Resolve a species to its IN-BATTLE base form. A stored Mega form (e.g.
 * "Sceptile-Mega") is downgraded to its base species so it enters the field as
 * the base and Mega-Evolves during battle via its held stone (correct
 * 1-mega-per-turn behaviour). `droppedMega` means the form couldn't be resolved
 * at all and we hard-fell-back (so a now-meaningless stone is stripped).
 */
function resolveSpecies(name: string): { species: string; droppedMega: boolean } | null {
  const direct = GEN.species.get(name);
  if (direct?.exists) {
    // A Mega forme -> use its base so the engine handles mega evolution live.
    if (direct.baseSpecies && /mega/i.test(direct.forme || '')) {
      const base = GEN.species.get(direct.baseSpecies);
      if (base?.exists) return { species: base.name, droppedMega: false };
    }
    return { species: direct.name, droppedMega: false };
  }
  // Unknown form: strip a -Mega / -Mega-X/Y / -Gmax suffix and retry.
  const base = name.replace(/-Mega(-[XY])?$/i, '').replace(/-Gmax$/i, '');
  const baseSpec = GEN.species.get(base);
  if (baseSpec?.exists) return { species: baseSpec.name, droppedMega: true };
  return null;
}

function validItem(item: string | undefined, droppedMega: boolean): string | undefined {
  if (!item) return undefined;
  const it = GEN.items.get(item);
  if (!it?.exists) return undefined; // unknown (Champions-original) item -> none
  // Only strip a stone when we hard-fell-back off an unresolvable Mega form.
  if (droppedMega && /ite($| )/i.test(it.name)) return undefined;
  return it.name;
}

function validAbility(ability: string | undefined, speciesName: string): string {
  const ab = ability ? GEN.abilities.get(ability) : null;
  if (ab?.exists) return ab.name;
  // Fall back to the species' primary ability.
  const sp = GEN.species.get(speciesName);
  const first = sp && sp.abilities ? sp.abilities[0] : undefined;
  return first ?? 'No Ability';
}

function validMoves(moves: (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const m of moves) {
    if (!m) continue;
    const mv = GEN.moves.get(m);
    if (mv?.exists && !out.includes(mv.name)) out.push(mv.name);
  }
  return out.length ? out.slice(0, 4) : ['Tackle']; // engine needs >=1 move
}

const STAT_KEYS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;

function evsFrom(evs: Partial<StatsTable>): SimSet['evs'] {
  const out = {} as Record<string, number>;
  for (const k of STAT_KEYS) out[k] = spToEv(evs[k] ?? 0);
  return out as SimSet['evs'];
}

const FULL_IVS = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };

export interface ConvertResult {
  set: SimSet | null;
  /** Human note if something was adjusted (custom mega dropped, etc.). */
  note?: string;
}

/**
 * Normalize a set that will Mega-Evolve IN BATTLE so it enters the field as its
 * true base form. Two problems this fixes, both reported from real games:
 *   1. A pre-evolved Mega forme (species = "Froslass-Mega") holding its own stone
 *      starts already-Mega and then nonsensically "reacts to the Key Stone" a
 *      second time. We downgrade the species to its base so it evolves once.
 *   2. Even after the species is downgraded, the set kept the MEGA ability, so the
 *      base form ran it from turn 1 — Froslass's Snow Warning set snow before it
 *      evolved, a Charizard-Y set sun a turn early. When a set holds a Mega stone,
 *      the base form must carry the BASE ability; the engine grants the Mega
 *      ability automatically at evolution, so nothing is lost.
 * No-op for any set that neither is a Mega forme nor holds a Mega stone (every
 * ordinary set), and deterministic, so it's safe to apply at set construction on
 * both sides of every battle.
 */
export function normalizeMegaSet(set: SimSet): SimSet {
  let { species, name, ability } = set;
  const sp = GEN.species.get(species);
  // 1. Downgrade a pre-evolved Mega forme to its base species (+ base display name).
  if (sp?.exists && /mega/i.test(sp.forme || '') && sp.baseSpecies) {
    const base = GEN.species.get(sp.baseSpecies);
    if (base?.exists) {
      if (!name || name === sp.name) name = base.name;
      species = base.name;
    }
  }
  // 2. If it holds a real Mega stone, force the BASE ability on the base form.
  const item = set.item ? GEN.items.get(set.item) : null;
  if (item?.megaStone) {
    const baseSp = GEN.species.get(species);
    const baseAbil = baseSp?.abilities?.['0'];
    if (baseAbil) ability = baseAbil;
  }
  return { ...set, species, name, ability };
}

/** Convert one of the user's own team slots. */
export function convertPlayerSet(set: PokemonSet): ConvertResult {
  const resolved = resolveSpecies(set.species);
  if (!resolved) return { set: null, note: `${set.species} not in engine dex — skipped` };
  const { species, droppedMega } = resolved;
  const sim: SimSet = {
    name: set.nickname || species,
    species,
    item: validItem(set.item, droppedMega) ?? '',
    ability: validAbility(set.ability, species),
    moves: validMoves(set.moves),
    nature: set.nature || 'Serious',
    evs: evsFrom(set.evs),
    ivs: { ...FULL_IVS, ...(set.ivs ?? {}) },
    level: set.level || 50,
    gender: (set.gender as SimSet['gender']) ?? '',
    shiny: set.shiny,
    teraType: set.teraType,
  };
  return { set: normalizeMegaSet(sim), note: droppedMega ? `${set.species} → ${species} (Champions Mega not in engine yet)` : undefined };
}

/** Convert an opponent MetaThreat (sparse: may lack ivs/level/full moves). */
export function convertThreat(t: MetaThreat): ConvertResult {
  const resolved = resolveSpecies(t.species);
  if (!resolved) return { set: null, note: `${t.species} not in engine dex — skipped` };
  const { species, droppedMega } = resolved;
  const sim: SimSet = {
    name: species,
    species,
    item: validItem(t.item, droppedMega) ?? '',
    ability: validAbility(t.ability, species),
    moves: validMoves(t.moves),
    nature: t.nature || 'Serious',
    evs: evsFrom(t.evs),
    ivs: { ...FULL_IVS },
    level: 50,
    gender: '',
  };
  return { set: normalizeMegaSet(sim), note: droppedMega ? `${t.species} → ${species} (Champions Mega not in engine yet)` : undefined };
}

export interface TeamConversion {
  sets: SimSet[];
  notes: string[];
}

export function convertPlayerTeam(slots: (PokemonSet | null)[]): TeamConversion {
  const sets: SimSet[] = [];
  const notes: string[] = [];
  for (const slot of slots) {
    if (!slot) continue;
    const { set, note } = convertPlayerSet(slot);
    if (set) sets.push(set);
    if (note) notes.push(note);
  }
  return { sets, notes };
}

export function convertThreatTeam(threats: MetaThreat[]): TeamConversion {
  const sets: SimSet[] = [];
  const notes: string[] = [];
  for (const t of threats) {
    const { set, note } = convertThreat(t);
    if (set) sets.push(set);
    if (note) notes.push(note);
  }
  return { sets, notes };
}
