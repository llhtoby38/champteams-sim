// Thin wrapper around @pkmn/sim (the real Pokémon Showdown battle engine).
// Everything that touches the engine lives here so the bot + UI stay decoupled
// from Showdown's API surface. See docs/SIMULATE-MODE.md.

import { Battle, Teams, State, Dex } from '@pkmn/sim';
import type { PokemonSet, Side } from '@pkmn/sim';

export type { Battle } from '@pkmn/sim';

// ── @pkmn/sim engine patch: guard EVERY ability's offensive-stat hooks against a
// null active move. Many abilities implement onModifyAtk/onModifySpA as
// `if (move.type === 'Fire' && hp <= maxhp/3) …` (the pinch abilities Blaze /
// Torrent / Overgrow / Swarm) or `if (move.type === 'Water') …` (type boosters like
// Water Bubble / Steelworker / Dragon's Maw / Transistor / Sand Force) — all reading
// `move.type` (or `move.flags`) with NO null check. But the engine reads a Pokémon's
// offensive stat OUT OF TURN (e.g. getActionSpeed → runEvent('ModifyPriority'/
// 'ModifySpA'), and the bot's own out-of-turn getStat() probing) with no active move,
// so `move` is null and `move.type` throws. @pkmn/sim catches that and retries the
// event, which recurses until it bails with "Infinite loop" / "STACK LIMIT EXCEEDED"
// — FREEZING the turn and spamming the `|message|` dumps the renderer then showed
// ("Parent event: ModifySpA" / "PLEASE REPORT IN BUG THREAD"). Guarding only the four
// pinch abilities left the same crash reachable through any OTHER move-reading booster
// (reported late-game, low-HP), so we now wrap the hook on EVERY ability that defines
// it. When `move` is null there is no move to boost, so returning the stat unchanged
// is behaviour-identical to the real handler; when a move IS present the original runs
// verbatim. Covers onModifyAtk/onModifySpA (out-of-turn stat probing) and
// onModifyPriority (out-of-turn speed/priority probing). Runs once at import.
(function patchAbilityNullMoveGuards() {
  const abilities = (Dex as unknown as { data?: { Abilities?: Record<string, Record<string, unknown>> } }).data?.Abilities;
  if (!abilities) return;
  // These hooks receive the active `move` as their LAST argument and are fired by the
  // engine out of turn (with move === null) during stat/priority resolution.
  const MOVE_READING_HOOKS = ['onModifyAtk', 'onModifySpA', 'onModifyPriority'] as const;
  for (const ab of Object.values(abilities)) {
    if (!ab) continue;
    for (const hook of MOVE_READING_HOOKS) {
      const orig = ab[hook];
      if (typeof orig !== 'function') continue;
      ab[hook] = function (this: unknown, value: unknown, ...rest: unknown[]) {
        const move = rest[rest.length - 1];
        if (!move) return undefined; // no active move → nothing to modify, and don't read move.*
        return (orig as (...a: unknown[]) => unknown).call(this, value, ...rest);
      };
    }
  }
})();

/** Champions is doubles, level 50, no Tera, bring-6-pick-4. Custom game (no team
 *  validation) + the "Picked Team Size = 4" rule so only the 4 chosen Pokémon
 *  are in play (we never choose Tera). A bespoke Champions mod comes later. */
export const SIM_FORMAT = 'gen9doublescustomgame@@@Picked Team Size = 4';

export interface CreateBattleOpts {
  format?: string;
  p1Name?: string;
  p2Name?: string;
  seed?: [number, number, number, number];
}

/** Create a doubles battle from two unpacked team arrays (Showdown PokemonSet[]). */
export function createBattle(
  p1Team: PokemonSet[],
  p2Team: PokemonSet[],
  opts: CreateBattleOpts = {},
): Battle {
  const battle = new Battle({
    formatid: (opts.format ?? SIM_FORMAT) as never,
    strictChoices: false,
    seed: opts.seed as never,
  });
  battle.setPlayer('p1', { name: opts.p1Name ?? 'Player', team: p1Team });
  battle.setPlayer('p2', { name: opts.p2Name ?? 'Bot', team: p2Team });
  return battle;
}

/** Pack/unpack helpers so callers can hand us plain sets. */
export function unpackTeam(sets: PokemonSet[]): PokemonSet[] {
  return Teams.unpack(Teams.pack(sets)) as PokemonSet[];
}

/**
 * Clone a battle for lookahead. Serialize → deserialize gives an independent
 * battle for state, BUT the deserialized battle shares the `log`/`inputLog`
 * array references with the original — so simulating on the clone would append
 * to the real battle's log. Detach those arrays so lookahead is side-effect free.
 */
export function cloneBattle(battle: Battle): Battle {
  const clone = State.deserializeBattle(State.serializeBattle(battle));
  (clone as unknown as { log: string[]; inputLog: string[] }).log = [];
  (clone as unknown as { log: string[]; inputLog: string[] }).inputLog = [];
  return clone;
}

/**
 * Doubles target numbering for a Showdown choice fragment.
 * Foe slot j -> "j+1" (positive), own ally slot j -> "-(j+1)".
 */
export function foeTargetNum(foeSlot: number): string {
  return String(foeSlot + 1);
}
export function allyTargetNum(allySlot: number): string {
  return String(-(allySlot + 1));
}

/** Move target categories that require an explicit single target number. */
const SINGLE_FOE_TARGETS = new Set(['normal', 'any', 'adjacentFoe']);
const ALLY_TARGETS = new Set(['adjacentAlly']);
const ALLY_OR_SELF_TARGETS = new Set(['adjacentAllyOrSelf']);

export function targetKind(
  moveTarget: string,
): 'foe' | 'ally' | 'allyOrSelf' | 'none' {
  if (SINGLE_FOE_TARGETS.has(moveTarget)) return 'foe';
  if (ALLY_TARGETS.has(moveTarget)) return 'ally';
  if (ALLY_OR_SELF_TARGETS.has(moveTarget)) return 'allyOrSelf';
  return 'none'; // self / spread / field — no number needed
}

/** Indices of foe active slots that are alive (valid single-target foes). */
export function aliveFoeSlots(foe: Side): number[] {
  return foe.active.map((p, i) => (p && p.hp > 0 ? i : -1)).filter((i) => i >= 0);
}
export function aliveAllySlots(me: Side, selfSlot: number): number[] {
  return me.active
    .map((p, i) => (p && p.hp > 0 && i !== selfSlot ? i : -1))
    .filter((i) => i >= 0);
}

/** Bench Pokemon (not active, not fainted) available to switch in. Returns the
 *  1-based team positions Showdown's "switch N" choice expects. */
export function switchablePositions(side: Side): number[] {
  const out: number[] = [];
  side.pokemon.forEach((p, i) => {
    if (!p.isActive && p.hp > 0 && !p.fainted) out.push(i + 1);
  });
  return out;
}

export interface ActiveView {
  slot: number;
  name: string;
  species: string;
  hp: number;
  maxhp: number;
  hpPct: number;
  status: string;
  fainted: boolean;
  ability: string;
  item: string;
  types: string[];
  boosts: Record<string, number>;
  speed: number;
}

export interface BenchView {
  name: string;
  species: string;
  hpPct: number;
  fainted: boolean;
  status: string;
  /** 1-based team position (what "switch N" expects). */
  position: number;
}

/** Read a side's non-active Pokemon. */
export function readBench(side: Side): BenchView[] {
  return side.pokemon
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !p.isActive)
    .map(({ p, i }) => ({
      name: p.name,
      species: p.species.name,
      hpPct: p.maxhp ? (p.hp / p.maxhp) * 100 : 0,
      fainted: p.fainted,
      status: p.status || '',
      position: i + 1,
    }));
}

export interface FieldView {
  weather: string;
  terrain: string;
  trickRoom: boolean;
  p1: { tailwind: boolean; reflect: boolean; lightScreen: boolean; auroraVeil: boolean };
  p2: { tailwind: boolean; reflect: boolean; lightScreen: boolean; auroraVeil: boolean };
}

function sideConds(side: Side) {
  const c = side.sideConditions || {};
  return {
    tailwind: !!c['tailwind'],
    reflect: !!c['reflect'],
    lightScreen: !!c['lightscreen'],
    auroraVeil: !!c['auroraveil'],
  };
}

export function readField(battle: Battle): FieldView {
  return {
    weather: battle.field.weather || '',
    terrain: battle.field.terrain || '',
    trickRoom: !!battle.field.pseudoWeather['trickroom'],
    p1: sideConds(battle.p1),
    p2: sideConds(battle.p2),
  };
}

/** Read a side's active Pokemon into a plain, UI/evaluator-friendly view. */
export function readActives(side: Side): (ActiveView | null)[] {
  return side.active.map((p, slot) => {
    if (!p) return null;
    return {
      slot,
      name: p.name,
      species: p.species.name,
      hp: p.hp,
      maxhp: p.maxhp,
      hpPct: p.maxhp ? (p.hp / p.maxhp) * 100 : 0,
      status: p.status || '',
      fainted: p.fainted,
      ability: p.ability,
      item: p.item,
      types: p.getTypes(),
      boosts: { ...p.boosts },
      speed: p.getStat('spe'),
    };
  });
}
