// Data-driven battle-analysis engine for the AI Arena's "How to improve" /
// "What beat you" section.
//
// The benchmark (arena.worker.ts) plays the player's team vs a fixed meta gauntlet
// and captures, per matchup, a set of compacted @pkmn/sim protocol logs
// ({@link ArenaGameLog}). This module reads those logs and reports OBSERVABLE,
// TYPE-VERIFIED FACTS about what actually happened in the games the player LOST:
//   • which of the user's Pokemon fainted, to which opposing Pokemon + move, and
//     whether that move was genuinely super-effective on THAT victim's real typing;
//   • which opposing Pokemon was the value engine (scored the most KOs on you);
//   • which opposing setup came online (Trick Room / Tailwind / screens / weather);
//   • whether you were outsped and KO'd before you could move.
//
// Design constraints (deliberate):
//   • FACTS ONLY. Every sentence is a thing that is observable in the protocol log.
//     We never prescribe a team change ("add a Water-type") — an observation can't
//     be wrong, advice can. And no effectiveness word ("super-effective",
//     "resists", "unresisted", "weak to") is ever printed unless it is verified by
//     the type math against the victim's REAL typing (see {@link typeEffectiveness}
//     + {@link SPECIES_TYPES}). Prefer a generic-but-true statement over a specific
//     one that might be false.
//   • PURE + DETERMINISTIC. No DB, no network, no Math.random, no clock. Given the
//     same matchups it always returns the same insight. Safe to import on the
//     client (arena-client) alongside the rest of the pure arena helpers.
//   • DEPENDENCY-LIGHT. It reads only the protocol strings + a small static
//     move→type table below + a static species→types map (so it never pulls
//     @pkmn/dex into the page bundle). Unknown moves/species degrade gracefully to
//     a still-factual, un-typed observation rather than a guessed effectiveness.
//   • ROBUST TO SPARSE LOGS. A DB-only reload strips gameLogs; a degraded game may
//     have a near-empty log. Every step tolerates missing data and simply produces
//     a smaller (or empty) insight rather than throwing.
//
// The perspective problem: each ArenaGameLog carries `playerIsP1`, so we know
// which PHYSICAL side (p1/p2) is the user's team and can read every line — who
// attacked, who fainted — from the user's point of view.

import type { PokemonSet as SimSet } from '@pkmn/sim';
import type { ArenaMatchup } from './arena-score';
import { typeEffectiveness } from '@/lib/pokemon/type-weakness';
import { SPECIES_TYPES } from '@/lib/pokemon/species-types.generated';

// ─────────────────────────────────────────────────────────────────────────────
// Exported insight types
// ─────────────────────────────────────────────────────────────────────────────

/** The kind of loss a weak matchup is dominated by — used only to pick the guide
 *  link in the UI (never to prescribe a change). */
export type LossPattern =
  | 'outsped-and-koed' // your mon was KO'd before it could move (speed/offense)
  | 'super-effective-swept' // your mons kept dying to (verified) super-effective hits
  | 'spread-move-pressure' // a spread move (Heat Wave, Rock Slide…) hit both your mons
  | 'out-bulked' // games dragged on; you couldn't break their wall
  | 'setup-never-landed' // your own setup (Trick Room / Tailwind / screens) never came online
  | 'mixed'; // no single pattern dominated

/** One recurring cause of death, aggregated across a matchup's losing games:
 *  a user Pokemon that fainted to a specific opposing Pokemon + move. */
export interface KillerAttribution {
  /** The user's Pokemon that fainted (species as it appeared on the field). */
  victimSpecies: string;
  /** The opposing Pokemon that landed the KO — or a cause label for an indirect
   *  KO (e.g. 'recoil', 'Life Orb', 'burn', 'Rough Skin'). */
  killerSpecies: string;
  /** The KOing move — or the indirect cause label (matches `killerSpecies`). */
  move: string;
  /** The move's attacking type, when known (from {@link MOVE_TYPE}); else undefined. */
  moveType?: string;
  /** Was the killing hit genuinely super-effective on THIS victim's real typing?
   *  Verified by the type math (never merely inferred from a spread move or a
   *  sibling target's effectiveness). */
  superEffective: boolean;
  /** Was the KOing move a spread move (`[spread]` in the protocol)? */
  spread: boolean;
  /** Was the KO an indirect one (recoil / item / ability / status / weather)
   *  rather than a direct opposing attack? */
  indirect: boolean;
  /** In how many of the matchup's LOSING games this exact victim→killer→move KO
   *  occurred (a game is counted once even if it happened twice in it). */
  games: number;
}

/** Raw per-matchup signal counts — exposed for the run-level aggregation and for
 *  debugging / display. All counts are over the matchup's LOSING games. */
export interface MatchupSignals {
  /** Games in this matchup the player lost. */
  losingGames: number;
  /** Losing games that actually carried a usable log (>= 1 protocol line). */
  analysedGames: number;
  /** Total user Pokemon faints across the analysed losing games. */
  totalUserFaints: number;
  /** …of those, how many were VERIFIED super-effective (type-math checked). */
  superEffectiveFaints: number;
  /** …how many came from a spread move. */
  spreadFaints: number;
  /** …how many hit a user mon that had not yet moved that turn (a speed/offense KO). */
  outspedFaints: number;
  /** Mean turns the analysed losing games lasted. */
  avgTurns: number;
  /** Mean opposing Pokemon the user KO'd per analysed losing game (low ⇒ out-bulked). */
  avgOppFaints: number;
  /** The user runs a side-condition/room setup AND it failed to come online in the
   *  majority of the losing games. */
  setupFailed: boolean;
  /** VERIFIED super-effective faint counts keyed by the KOing move's attacking type
   *  (a faint counts only when that type is genuinely >1x on the victim's typing).
   *  Powers the "super-effective <Type>" observation. */
  faintsByType: Record<string, number>;
  /** Opposing Pokemon → how many of YOUR Pokemon it directly KO'd across the
   *  analysed losing games. Powers the "value engine" observation. */
  oppKos: Record<string, number>;
  /** Opposing setup/field/weather conditions that came online → in how many
   *  analysed losing games each appeared. Powers the "unanswered setup"
   *  observation. Keyed by display name ("Trick Room", "Tailwind", "Sun", …). */
  oppConditions: Record<string, number>;
}

/** The full analysis of one matchup (a matchup with >= 1 losing game). */
export interface MatchupInsight {
  opponentId: string;
  opponentName: string;
  /** True games the player won / total games (from the matchup record). */
  wins: number;
  games: number;
  /** True ⇒ the player lost the majority of games (losses > wins). */
  isWeak: boolean;
  /** The user Pokemon that died most + its single most common killer (the headline
   *  fact — "Kingambit fell to Charizard's Heat Wave (super-effective) in 3 of 5
   *  games"). Undefined only if no faint could be attributed. */
  topVictim?: KillerAttribution;
  /** Every attributed cause of death, most frequent first. */
  attributions: KillerAttribution[];
  /** The dominant loss pattern (drives the guide link only). */
  pattern: LossPattern;
  /** One factual sentence describing the mechanical shape of the loss, grounded in
   *  the real counts (no prescription). */
  patternDetail: string;
  /** An OBSERVED "what beat you" sentence — the opposing engine / setup / speed
   *  fact, straight from the log. Never a team-change recommendation. */
  suggestion: string;
  signals: MatchupSignals;
}

/** One recurring, team-wide observation across the weak matchups — an OBSERVED
 *  fact about what the opponents kept doing, with the games/mons that ground it. */
export interface TeamWeakness {
  /** Stable key, e.g. 'type:Fire' | 'engine:Charizard' | 'setup:Trick Room' |
   *  'speed' | 'spread'. */
  id: string;
  /** Short title, e.g. "Charizard-Mega-Y was the opponent's engine". */
  title: string;
  /** The factual basis — the games/mons that ground it. */
  detail: string;
  /** How many distinct weak matchups exhibit this fact (the ranking key). */
  matchups: number;
  /** A second OBSERVED fact that elaborates the first (never advice). */
  fix: string;
}

/** The whole-run analysis handed to the "How to improve" UI. */
export interface RunInsight {
  /** One insight per weak matchup (losses > wins), worst matchup first. */
  weakMatchups: MatchupInsight[];
  /** Recurring, team-wide observations, ranked by how many matchups show them. */
  weaknesses: TeamWeakness[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Static reference tables (dependency-free)
// ─────────────────────────────────────────────────────────────────────────────

/** Move → attacking type for the offensive moves that appear in the gauntlet +
 *  common VGC coverage. Keyed by the move name lowercased with non-alphanumerics
 *  stripped (see {@link moveKey}). Used to TYPE the killing move so we can verify
 *  its effectiveness on the victim; an unknown move just yields an un-typed (still
 *  factual) observation, so the table never needs to be exhaustive. */
const MOVE_TYPE: Record<string, string> = {
  accelerock: 'Rock', aircutter: 'Flying', airslash: 'Flying', aquajet: 'Water', aquatail: 'Water',
  avalanche: 'Ice', bitterblade: 'Fire', blizzard: 'Ice', bodypress: 'Fighting', bodyslam: 'Normal',
  bravebird: 'Flying', brickbreak: 'Fighting', bugbuzz: 'Bug', bulldoze: 'Ground', closecombat: 'Fighting',
  collisioncourse: 'Fighting', darkpulse: 'Dark', darkestlariat: 'Dark', dazzlinggleam: 'Fairy',
  direclaw: 'Poison', discharge: 'Electric', dracometeor: 'Dragon', dragonclaw: 'Dragon',
  dragondarts: 'Dragon', dragonpulse: 'Dragon', drainpunch: 'Fighting', dualwingbeat: 'Flying',
  earthpower: 'Ground', earthquake: 'Ground', electroshot: 'Electric', energyball: 'Grass',
  eruption: 'Fire', expandingforce: 'Psychic', extremespeed: 'Normal', fakeout: 'Normal',
  fierywrath: 'Dark', firepunch: 'Fire', fireblast: 'Fire', firespin: 'Fire', fishiousrend: 'Water',
  flamethrower: 'Fire', flareblitz: 'Fire', flashcannon: 'Steel', flipturn: 'Water', flowertrick: 'Grass',
  focusblast: 'Fighting', freezedry: 'Ice', gigadrain: 'Grass', glaciallance: 'Ice', gunkshot: 'Poison',
  headlongrush: 'Ground', heatwave: 'Fire', heavyslam: 'Steel', highhorsepower: 'Ground',
  hurricane: 'Flying', hydropump: 'Water', hydrosteam: 'Water', hyperbeam: 'Normal', hypervoice: 'Normal',
  iceshard: 'Ice', icebeam: 'Ice', icepunch: 'Ice', iciclecrash: 'Ice', icespinner: 'Ice', icywind: 'Ice',
  ironhead: 'Steel', jetpunch: 'Water', knockoff: 'Dark', kowtowcleave: 'Dark', lastrespects: 'Ghost',
  leafblade: 'Grass', leafstorm: 'Grass', liquidation: 'Water', lowkick: 'Fighting', lunge: 'Bug',
  machpunch: 'Fighting', makeitrain: 'Steel', matchagotcha: 'Grass', meteormash: 'Steel',
  bulletpunch: 'Steel', crunch: 'Dark', icefang: 'Ice', firefang: 'Fire', thunderfang: 'Electric',
  waterspout: 'Water', watergun: 'Water', aquacutter: 'Water', boltbeak: 'Electric',
  moonblast: 'Fairy', mudshot: 'Ground', muddywater: 'Water', mysticalfire: 'Fire', outrage: 'Dragon',
  overheat: 'Fire', payback: 'Dark', phantomforce: 'Ghost', playrough: 'Fairy', poltergeist: 'Ghost',
  powergem: 'Rock', powerwhip: 'Grass', psychic: 'Psychic', psychicfangs: 'Psychic', psyshock: 'Psychic',
  psyblade: 'Psychic', quickattack: 'Normal', razorleaf: 'Grass', rockslide: 'Rock', rocktomb: 'Rock',
  sandsearstorm: 'Ground', scald: 'Water', scaleshot: 'Dragon', seedbomb: 'Grass', shadowball: 'Ghost',
  shadowclaw: 'Ghost', shadowsneak: 'Ghost', sludgebomb: 'Poison', sludgewave: 'Poison', snarl: 'Dark',
  solarbeam: 'Grass', spiritbreak: 'Fairy', stomping: 'Ground', stompingtantrum: 'Ground',
  stoneedge: 'Rock', suckerpunch: 'Dark', superpower: 'Fighting', surf: 'Water', tachyoncutter: 'Steel',
  temperflare: 'Fire', thunderbolt: 'Electric', thunderclap: 'Electric', thunderpunch: 'Electric',
  triattack: 'Normal', tripleaxel: 'Ice', throatchop: 'Dark',
  uturn: 'Bug', wavecrash: 'Water', wickedblow: 'Dark', wildcharge: 'Electric', xscissor: 'Bug',
  zenheadbutt: 'Psychic',
};

/** Setup / room / screen moves that define a "setup team" identity and whose
 *  payoff is a SIDE or FIELD condition that must come online. Keyed like MOVE_TYPE. */
const SIDE_SETUP_MOVES = new Set([
  'trickroom', 'tailwind', 'lightscreen', 'reflect', 'auroraveil',
]);
/** Self-boosting setup moves (a "setup" identity, though not a side condition). */
const SELF_SETUP_MOVES = new Set([
  'nastyplot', 'swordsdance', 'dragondance', 'calmmind', 'bulkup', 'quiverdance',
  'shellsmash', 'irondefense', 'bellydrum', 'agility', 'workup', 'growth', 'coil',
]);

/** Display name for a setup/side/field condition (for the observation copy). */
const SETUP_DISPLAY: Record<string, string> = {
  trickroom: 'Trick Room', tailwind: 'Tailwind', lightscreen: 'Light Screen',
  reflect: 'Reflect', auroraveil: 'Aurora Veil',
};

/** Weather moves (opponent-set), keyed like MOVE_TYPE → display weather name. */
const WEATHER_MOVES: Record<string, string> = {
  sunnyday: 'Sun', raindance: 'Rain', sandstorm: 'Sand', snowscape: 'Snow', hail: 'Snow',
  chillyreception: 'Snow',
};
/** Protocol weather code → display name (for `|-weather|CODE|…`). */
const WEATHER_DISPLAY: Record<string, string> = {
  SunnyDay: 'Sun', RainDance: 'Rain', Sandstorm: 'Sand', Snow: 'Snow', Hail: 'Snow',
  DesolateLand: 'Sun', PrimordialSea: 'Rain', DeltaStream: 'strong winds',
};

/** Move key: lowercase, alphanumerics only (matches how moves are keyed above). */
function moveKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The victim's real defensive typing, or undefined when unknown (so callers
 *  refuse to assert an effectiveness they can't verify). */
function typesOf(species: string): string[] | undefined {
  return SPECIES_TYPES[species];
}

// ─────────────────────────────────────────────────────────────────────────────
// Protocol parsing
// ─────────────────────────────────────────────────────────────────────────────

/** A parsed Pokemon identity from a protocol ident like `p2a: Rotom` (or a side
 *  ref like `p1: A`). `side` is 'p1'|'p2'; `slot` is the 3-char field slot
 *  ('p2a') or undefined for a side-only ref. */
interface Ident {
  side: 'p1' | 'p2';
  slot?: string;
}
function parseIdent(raw: string | undefined): Ident | null {
  if (!raw) return null;
  const m = /^(p[12])([a-c])?/.exec(raw.trim());
  if (!m) return null;
  return { side: m[1] as 'p1' | 'p2', slot: m[2] ? m[1] + m[2] : undefined };
}

/** Extract a named protocol field like `[from] item: Life Orb` or `[of] p2b: X`. */
function tagValue(fields: string[], tag: string): string | undefined {
  const f = fields.find((x) => x.startsWith(tag));
  return f ? f.slice(tag.length).trim() : undefined;
}

/** One attributed user faint extracted from a single game. */
interface FaintRecord {
  victimSpecies: string;
  killerSpecies: string;
  move: string;
  moveType?: string;
  /** Genuinely super-effective on THIS victim's real typing (type-math verified). */
  superEffective: boolean;
  /** The move's type is super-effective AND we could verify it against a known
   *  victim typing (so it may feed a "<Type> weakness" roll-up). */
  typeVerifiedWeak: boolean;
  spread: boolean;
  indirect: boolean;
  /** The victim had not yet acted this turn when it fainted (speed/offense KO). */
  outsped: boolean;
}

/** The per-game facts the matchup aggregator needs. */
interface GameFacts {
  faints: FaintRecord[];
  turns: number;
  /** Opposing Pokemon the user KO'd this game (for the out-bulked signal). */
  oppFaints: number;
  /** Opposing Pokemon → how many of the user's mons it directly KO'd this game. */
  oppKos: Record<string, number>;
  /** Opposing setup/field/weather conditions that came online this game (deduped). */
  oppConditions: Set<string>;
  /** The user established a side/field setup condition (Tailwind / Trick Room /
   *  screens) at some point this game. */
  userSetUpCondition: boolean;
  /** Whether the log was usable at all (had protocol lines). */
  usable: boolean;
}

/** The pending damage context for a slot: what most recently hit it, so a faint
 *  can be attributed to the right source. */
interface HitContext {
  attackerSlot?: string;
  attackerSide?: 'p1' | 'p2';
  move?: string;
  /** Protocol said this specific hit was super-effective on this slot. */
  protocolSE: boolean;
  /** Protocol said this specific hit was resisted or nullified on this slot. */
  protocolResistedImmune: boolean;
  spread: boolean;
  indirect: boolean;
  /** Cause label for an indirect hit (recoil / item / ability / status). */
  cause?: string;
}

/**
 * Read one game's compact protocol log from the USER's perspective and extract the
 * facts we aggregate on. `userSide` is the physical side ('p1'|'p2') the benchmarked
 * team is on this game (derived from `playerIsP1`). Never throws — a malformed or
 * truncated line is skipped, so a sparse log simply yields fewer facts.
 */
function analyzeGame(log: string[], userSide: 'p1' | 'p2'): GameFacts {
  const facts: GameFacts = {
    faints: [], turns: 0, oppFaints: 0, oppKos: {}, oppConditions: new Set<string>(),
    userSetUpCondition: false, usable: false,
  };
  if (!Array.isArray(log) || log.length === 0) return facts;
  facts.usable = true;

  const oppSide: 'p1' | 'p2' = userSide === 'p1' ? 'p2' : 'p1';
  // Species currently in each field slot (updated on switch/drag/mega).
  const slotSpecies: Record<string, string> = {};
  // The most-recent hit against each slot (for faint attribution).
  const lastHit: Record<string, HitContext> = {};
  // Slots that have already used a move THIS turn (for the outsped signal).
  let actedThisTurn = new Set<string>();
  // The move currently resolving (its damage lines follow immediately), plus the
  // per-target effectiveness flags collected between the move and its damage.
  let curMove:
    | { attackerSlot?: string; attackerSide?: 'p1' | 'p2'; move?: string; spread: boolean; seBySlot: Record<string, boolean>; reBySlot: Record<string, boolean> }
    | null = null;

  const addOppCond = (name: string) => { if (name) facts.oppConditions.add(name); };

  for (const line of log) {
    if (!line || line[0] !== '|') continue;
    const fields = line.split('|'); // fields[0] === '' , fields[1] === type
    const type = fields[1];

    switch (type) {
      case 'turn': {
        facts.turns = parseInt(fields[2] ?? '0', 10) || facts.turns;
        actedThisTurn = new Set<string>();
        break;
      }
      case 'switch':
      case 'drag': {
        const id = parseIdent(fields[2]);
        const species = (fields[3] ?? '').split(',')[0].trim();
        if (id?.slot && species) slotSpecies[id.slot] = species;
        break;
      }
      case '-mega': {
        // |-mega|p2a: Charizard|Charizard-Mega-Y|Charizardite Y — update the slot to
        // the Mega forme so its (possibly different) typing verifies effectiveness.
        const id = parseIdent(fields[2]);
        const mega = (fields[3] ?? '').split(',')[0].trim();
        if (id?.slot && mega && typesOf(mega)) slotSpecies[id.slot] = mega;
        break;
      }
      case 'move': {
        const id = parseIdent(fields[2]);
        const move = (fields[3] ?? '').trim();
        const spread = line.includes('[spread]');
        curMove = { attackerSlot: id?.slot, attackerSide: id?.side, move, spread, seBySlot: {}, reBySlot: {} };
        if (id?.slot) actedThisTurn.add(id.slot);
        break;
      }
      case '-supereffective': {
        const id = parseIdent(fields[2]);
        if (curMove && id?.slot) curMove.seBySlot[id.slot] = true;
        break;
      }
      case '-resisted':
      case '-immune': {
        const id = parseIdent(fields[2]);
        if (curMove && id?.slot) curMove.reBySlot[id.slot] = true;
        break;
      }
      case '-damage': {
        const id = parseIdent(fields[2]);
        if (!id?.slot) break;
        const from = tagValue(fields, '[from]');
        if (from) {
          // Indirect: recoil / item / ability / status / weather. Attacker (if any)
          // comes from [of]; otherwise it's a self-inflicted / field source.
          const ofId = parseIdent(tagValue(fields, '[of]'));
          lastHit[id.slot] = {
            attackerSlot: ofId?.slot,
            attackerSide: ofId?.side,
            protocolSE: false,
            protocolResistedImmune: false,
            spread: false,
            indirect: true,
            cause: cleanCause(from),
          };
        } else if (curMove) {
          // Direct: attributed to the currently-resolving move. Effectiveness flags
          // are read PER-SLOT, so a spread move that is SE on one target and resisted
          // on another attributes each correctly to its own victim.
          lastHit[id.slot] = {
            attackerSlot: curMove.attackerSlot,
            attackerSide: curMove.attackerSide,
            move: curMove.move,
            protocolSE: !!curMove.seBySlot[id.slot],
            protocolResistedImmune: !!curMove.reBySlot[id.slot],
            spread: curMove.spread,
            indirect: false,
          };
        }
        break;
      }
      case '-weather': {
        // Opponent-set weather that came online. Skip upkeep ticks (they re-announce
        // the same weather every turn with no source).
        if (line.includes('[upkeep]')) break;
        const code = fields[2];
        const disp = code ? WEATHER_DISPLAY[code] : undefined;
        if (!disp) break;
        const from = tagValue(fields, '[from]');
        if (from && /^ability:/.test(from)) {
          const ofId = parseIdent(tagValue(fields, '[of]'));
          if (ofId?.side === oppSide) addOppCond(disp);
        } else if (!from && curMove && curMove.attackerSide === oppSide) {
          const wm = WEATHER_MOVES[moveKey(curMove.move ?? '')];
          if (wm === disp) addOppCond(disp);
        }
        break;
      }
      case '-sidestart': {
        // e.g. |-sidestart|p1: A|move: Tailwind
        const id = parseIdent(fields[2]);
        const key = moveKey(stripMovePrefix(fields[3] ?? ''));
        if (!SIDE_SETUP_MOVES.has(key)) break;
        if (id?.side === userSide) facts.userSetUpCondition = true;
        else if (id?.side === oppSide) addOppCond(SETUP_DISPLAY[key] ?? key);
        break;
      }
      case '-fieldstart': {
        // e.g. |-fieldstart|move: Trick Room|[of] p2a: Farigiraf
        const key = moveKey(stripMovePrefix(fields[2] ?? ''));
        if (!SIDE_SETUP_MOVES.has(key)) break;
        const ofId = parseIdent(tagValue(fields, '[of]'));
        if (ofId?.side === userSide) facts.userSetUpCondition = true;
        else if (ofId?.side === oppSide) addOppCond(SETUP_DISPLAY[key] ?? key);
        break;
      }
      case 'faint': {
        const id = parseIdent(fields[2]);
        if (!id?.slot) break;
        const species = slotSpecies[id.slot] || '';
        if (id.side !== userSide) { facts.oppFaints++; break; }
        // A user Pokemon fainted — attribute it. "outsped" only counts when the
        // victim hadn't acted this turn AND a live OPPONENT attacker landed the KO.
        const hit = lastHit[id.slot];
        const outsped =
          !actedThisTurn.has(id.slot) && !!hit && !hit.indirect && hit.attackerSide === oppSide;
        const rec = buildFaint(species, hit, slotSpecies, outsped);
        facts.faints.push(rec);
        // Value-engine tally: a direct KO by a named opposing mon.
        if (!rec.indirect && hit && hit.attackerSide === oppSide) {
          const killer = (hit.attackerSlot && slotSpecies[hit.attackerSlot]) || '';
          if (killer && killer !== 'unknown') facts.oppKos[killer] = (facts.oppKos[killer] ?? 0) + 1;
        }
        break;
      }
      default:
        break;
    }
  }
  return facts;
}

/** Normalise a `[from]` cause into a short label (drop the `ability:`/`item:`/
 *  `move:` prefix, map status codes to words). */
function cleanCause(from: string): string {
  const m = /^(?:ability|item|move):\s*(.+)$/.exec(from);
  if (m) return m[1].trim();
  const status: Record<string, string> = { brn: 'burn', psn: 'poison', tox: 'poison', par: 'paralysis', frz: 'freeze', slp: 'sleep', Recoil: 'recoil' };
  return status[from] ?? from;
}

/** Strip the leading `move: ` from a side/field condition field. */
function stripMovePrefix(s: string): string {
  return s.replace(/^move:\s*/, '').trim();
}

/** Turn a slot's last-hit context into a FaintRecord, resolving the killer species
 *  from the attacker slot (falling back to the indirect cause label) and verifying
 *  the KOing move's effectiveness against the victim's REAL typing. */
function buildFaint(
  victimSpecies: string,
  hit: HitContext | undefined,
  slotSpecies: Record<string, string>,
  outsped: boolean,
): FaintRecord {
  if (!hit) {
    return { victimSpecies, killerSpecies: 'unknown', move: 'unknown', superEffective: false, typeVerifiedWeak: false, spread: false, indirect: true, outsped: false };
  }
  if (hit.indirect) {
    // Indirect KO (recoil / item / ability / status). The "killer" is the cause
    // label; if an [of] attacker exists (e.g. Rough Skin), name it too.
    const cause = hit.cause ?? 'chip';
    const attacker = hit.attackerSlot ? slotSpecies[hit.attackerSlot] : undefined;
    return {
      victimSpecies,
      killerSpecies: attacker ?? cause,
      move: cause,
      superEffective: false,
      typeVerifiedWeak: false,
      spread: false,
      indirect: true,
      outsped: false, // indirect KOs aren't a speed story
    };
  }
  const killerSpecies = (hit.attackerSlot && slotSpecies[hit.attackerSlot]) || 'unknown';
  const move = hit.move ?? 'unknown';
  const moveType = MOVE_TYPE[moveKey(move)];
  const victimTypes = typesOf(victimSpecies);

  // Verify effectiveness against the victim's REAL typing. When both the move type
  // and the victim's typing are known, the type math is authoritative for whether
  // we may call the hit super-effective; a protocol `-resisted`/`-immune` on this
  // exact hit (e.g. an ability immunity the static chart can't see) always vetoes
  // an SE claim. When the move type is unknown we fall back to the protocol's own
  // per-target super-effective flag for the DISPLAY tag (still a true statement),
  // but never treat it as a verified TYPE weakness (that needs a known type).
  const mult = moveType && victimTypes ? typeEffectiveness(moveType, victimTypes) : undefined;
  let superEffective: boolean;
  let typeVerifiedWeak: boolean;
  if (mult !== undefined) {
    superEffective = mult > 1 && !hit.protocolResistedImmune;
    typeVerifiedWeak = superEffective;
  } else {
    superEffective = hit.protocolSE && !hit.protocolResistedImmune;
    typeVerifiedWeak = false; // unverifiable type ⇒ never a "<Type> weakness"
  }

  return {
    victimSpecies,
    killerSpecies,
    move,
    moveType,
    superEffective,
    typeVerifiedWeak,
    spread: hit.spread,
    indirect: false,
    outsped,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Matchup-level analysis
// ─────────────────────────────────────────────────────────────────────────────

/** Verdict helper mirroring the UI's: weak = losses strictly greater than wins. */
function recordOf(m: ArenaMatchup): { wins: number; games: number } {
  const games = m.games ?? m.gameLogs?.length ?? 0;
  const wins = m.wins ?? (games ? Math.round((m.aiWinPct / 100) * games) : 0);
  return { wins, games };
}

/** Detect the user's setup identity from its sets: the side/field/self setup moves
 *  it actually runs. Returns the move keys. */
function userSetupMoves(userMons: readonly SimSet[]): { side: string[]; self: string[] } {
  const side: string[] = [];
  const self: string[] = [];
  for (const mon of userMons) {
    for (const mv of mon.moves ?? []) {
      const k = moveKey(mv);
      if (SIDE_SETUP_MOVES.has(k) && !side.includes(k)) side.push(k);
      if (SELF_SETUP_MOVES.has(k) && !self.includes(k)) self.push(k);
    }
  }
  return { side, self };
}

/**
 * Analyze ONE matchup: read its losing games, attribute every user faint, and
 * distil the OBSERVED facts of the loss (who KO'd you, the opposing engine + setup,
 * the mechanical shape). Returns null when the matchup has no losing games or no
 * usable logs (nothing to report from).
 */
export function analyzeMatchup(userMons: readonly SimSet[], matchup: ArenaMatchup): MatchupInsight | null {
  const { wins, games } = recordOf(matchup);
  const logs = matchup.gameLogs ?? [];
  const losing = logs.filter((g) => !g.won);
  if (losing.length === 0) return null;

  const setup = userSetupMoves(userMons);
  const perGame: GameFacts[] = losing.map((g) => analyzeGame(g.log, g.playerIsP1 ? 'p1' : 'p2'));
  const analysed = perGame.filter((g) => g.usable);
  if (analysed.length === 0) return null;

  // ── Aggregate attributions (victim → killer → move), counting distinct games ──
  const attrMap = new Map<string, KillerAttribution>();
  const victimGameCount = new Map<string, number>(); // games each victim species died in
  let totalUserFaints = 0;
  let superEffectiveFaints = 0;
  let spreadFaints = 0;
  let outspedFaints = 0;
  const faintsByType: Record<string, number> = {};
  const oppKos: Record<string, number> = {};
  const oppConditions: Record<string, number> = {};

  for (const g of analysed) {
    const seenCombo = new Set<string>();
    const seenVictim = new Set<string>();
    for (const f of g.faints) {
      totalUserFaints++;
      if (f.superEffective) superEffectiveFaints++;
      if (f.spread) spreadFaints++;
      if (f.outsped) outspedFaints++;
      // A faint feeds a "<Type> weakness" ONLY when the KOing move's type is
      // genuinely super-effective on the victim's real typing (verified above).
      if (f.moveType && f.typeVerifiedWeak) {
        faintsByType[f.moveType] = (faintsByType[f.moveType] ?? 0) + 1;
      }
      const key = `${f.victimSpecies}|${f.killerSpecies}|${f.move}`;
      let a = attrMap.get(key);
      if (!a) {
        a = {
          victimSpecies: f.victimSpecies,
          killerSpecies: f.killerSpecies,
          move: f.move,
          moveType: f.moveType,
          superEffective: f.superEffective,
          spread: f.spread,
          indirect: f.indirect,
          games: 0,
        };
        attrMap.set(key, a);
      }
      // OR-in the flags (a combo counts as SE/spread if it ever was). `superEffective`
      // is type-math-invariant for a fixed victim+move, so this stays deterministic.
      a.superEffective = a.superEffective || f.superEffective;
      a.spread = a.spread || f.spread;
      if (!seenCombo.has(key)) { a.games++; seenCombo.add(key); }
      if (f.victimSpecies && !seenVictim.has(f.victimSpecies)) {
        victimGameCount.set(f.victimSpecies, (victimGameCount.get(f.victimSpecies) ?? 0) + 1);
        seenVictim.add(f.victimSpecies);
      }
    }
    // Per-game opposing-mon KO tally (summed across games).
    for (const [sp, n] of Object.entries(g.oppKos)) oppKos[sp] = (oppKos[sp] ?? 0) + n;
    // Per-game opposing conditions (counted as games-appeared).
    for (const c of g.oppConditions) oppConditions[c] = (oppConditions[c] ?? 0) + 1;
  }

  const attributions = [...attrMap.values()].sort(
    (x, y) => y.games - x.games || Number(y.superEffective) - Number(x.superEffective) || y.move.localeCompare(x.move),
  );

  // Top victim = the single most-REPEATED cause of death (a victim→killer→move that
  // recurred across the most games), preferring a DIRECT (named-mon) KO over an
  // indirect one. The headline fact.
  const topVictim = [...attributions].sort(
    (a, b) =>
      Number(a.indirect) - Number(b.indirect) ||
      b.games - a.games ||
      (victimGameCount.get(b.victimSpecies) ?? 0) - (victimGameCount.get(a.victimSpecies) ?? 0) ||
      Number(b.superEffective) - Number(a.superEffective),
  )[0];

  const avgTurns = analysed.reduce((s, g) => s + g.turns, 0) / analysed.length;
  const avgOppFaints = analysed.reduce((s, g) => s + g.oppFaints, 0) / analysed.length;
  const setupFailedGames = setup.side.length
    ? analysed.filter((g) => !g.userSetUpCondition).length
    : 0;
  const setupFailed = setup.side.length > 0 && setupFailedGames > analysed.length / 2;

  const signals: MatchupSignals = {
    losingGames: losing.length,
    analysedGames: analysed.length,
    totalUserFaints,
    superEffectiveFaints,
    spreadFaints,
    outspedFaints,
    avgTurns: round1(avgTurns),
    avgOppFaints: round1(avgOppFaints),
    setupFailed,
    faintsByType,
    oppKos,
    oppConditions,
  };

  const pattern = pickPattern(signals, setup.side.includes('trickroom'));
  const { patternDetail, suggestion } = describe(pattern, { signals, topVictim, attributions });

  return {
    opponentId: matchup.opponentId,
    opponentName: matchup.name,
    wins,
    games,
    isWeak: wins * 2 < games,
    topVictim,
    attributions,
    pattern,
    patternDetail,
    suggestion,
    signals,
  };
}

/** Pick the dominant loss pattern from the signals — used ONLY to choose which
 *  guide to link (never to prescribe). Every candidate is SCORED and the strongest
 *  wins (falling back to 'mixed'). */
function pickPattern(s: MatchupSignals, setupIsRoom: boolean): LossPattern {
  const n = Math.max(1, s.totalUserFaints);
  const seR = s.superEffectiveFaints / n;
  const sprR = s.spreadFaints / n;
  const outR = s.outspedFaints / n;

  const scores: Array<[LossPattern, number]> = [
    ['spread-move-pressure', s.spreadFaints >= 2 && sprR >= 0.4 ? 2 + sprR : 0],
    ['super-effective-swept', seR >= 0.5 ? 1.5 + seR : 0],
    ['setup-never-landed', s.setupFailed ? (setupIsRoom ? 1.9 : 1.0) : 0],
    ['outsped-and-koed', outR >= 0.5 && s.totalUserFaints >= 2 ? 1 + outR : 0],
    ['out-bulked', s.avgTurns >= 12 && s.avgOppFaints <= 1.5 ? 1 + s.avgTurns / 30 : 0],
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0 ? scores[0][0] : 'mixed';
}

/** "3 of 5 games" style phrasing (games the fact occurred / games analysed). */
function inGames(occurred: number, total: number): string {
  return total > 0 ? `${occurred} of ${total} games` : `${occurred} game${occurred === 1 ? '' : 's'}`;
}

/** The opposing Pokemon that KO'd the most of your mons across the analysed losing
 *  games (the "value engine"), or undefined if none KO'd at least two. */
function topEngineOf(signals: MatchupSignals): { species: string; kos: number; perGame: number } | undefined {
  const e = Object.entries(signals.oppKos).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (!e || e[1] < 2) return undefined;
  return { species: e[0], kos: e[1], perGame: round1(e[1] / Math.max(1, signals.analysedGames)) };
}

/** The opposing setup conditions that came online, most-frequent first. */
function oppConditionsOf(signals: MatchupSignals): Array<{ name: string; games: number }> {
  return Object.entries(signals.oppConditions)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, games]) => ({ name, games }));
}

/** The single strongest OBSERVED "what beat you" sentence for a matchup: the value
 *  engine and/or the unanswered setup, straight from the log. Falls back to the
 *  headline KO, then to a plain factual line. Never prescribes a change. */
function whatBeatYou(signals: MatchupSignals, topVictim?: KillerAttribution): string {
  const analysed = signals.analysedGames;
  const engine = topEngineOf(signals);
  const conds = oppConditionsOf(signals);
  const parts: string[] = [];

  if (engine) {
    const rate = engine.perGame >= 1
      ? `about ${engine.perGame} of your Pokémon per game`
      : `${engine.kos} of your Pokémon`;
    parts.push(`${engine.species} was their engine — it KO'd ${rate} across these games`);
  }
  const setup = conds[0];
  if (setup) {
    parts.push(`their ${setup.name} was up in ${inGames(setup.games, analysed)}`);
  }
  if (parts.length) {
    const s = parts.join(', and ');
    return s.charAt(0).toUpperCase() + s.slice(1) + '.';
  }
  // No engine / setup stood out — restate the observed KO, or a plain fact.
  if (topVictim && !topVictim.indirect) {
    return `${topVictim.killerSpecies} kept landing the KO — ${topPhrase(topVictim)} took ${topVictim.victimSpecies} in ${inGames(topVictim.games, analysed)}.`;
  }
  return `The opponent kept scoring KOs faster than you did across these games.`;
}

/** Build the mechanical (patternDetail) + the observed "what beat you" (suggestion)
 *  sentences for a matchup. Both are facts; neither prescribes a change. */
function describe(
  pattern: LossPattern,
  ctx: { signals: MatchupSignals; topVictim?: KillerAttribution; attributions: KillerAttribution[] },
): { patternDetail: string; suggestion: string } {
  const { signals, topVictim } = ctx;

  let patternDetail: string;
  switch (pattern) {
    case 'spread-move-pressure': {
      const spreadAttr = ctx.attributions.find((a) => a.spread) ?? topVictim;
      const move = spreadAttr && !spreadAttr.indirect ? `${spreadAttr.killerSpecies}'s ${spreadAttr.move}` : 'a spread move';
      patternDetail = `${signals.spreadFaints} of your ${signals.totalUserFaints} faints came from spread moves — ${move} hit both your Pokémon at once.`;
      break;
    }
    case 'super-effective-swept': {
      const domType = topTypeOf(signals.faintsByType);
      patternDetail = domType
        ? `${signals.superEffectiveFaints} of your ${signals.totalUserFaints} faints were super-effective hits, mostly ${domType} — checked against your Pokémon's typing.`
        : `${signals.superEffectiveFaints} of your ${signals.totalUserFaints} faints were super-effective hits.`;
      break;
    }
    case 'outsped-and-koed': {
      patternDetail = `${signals.outspedFaints} of your ${signals.totalUserFaints} faints landed on a Pokémon that never got to move — you were outsped and KO'd first.`;
      break;
    }
    case 'out-bulked': {
      patternDetail = `These games dragged to ~${Math.round(signals.avgTurns)} turns and you only KO'd ${signals.avgOppFaints} of their Pokémon per game — you couldn't break through.`;
      break;
    }
    case 'setup-never-landed': {
      patternDetail = `Your side-condition setup never came online in most of these games — you were pressured before it could fire.`;
      break;
    }
    default: {
      patternDetail = topVictim
        ? `${victimFactSentence(topVictim, signals.analysedGames)}.`
        : `You lost this matchup more often than you won it.`;
      break;
    }
  }

  return { patternDetail, suggestion: whatBeatYou(signals, topVictim) };
}

/** A stand-alone factual sentence for a victim→killer→move (used when there is no
 *  stronger pattern). Type-verified: the "(super-effective)" tag only appears when
 *  the type math confirms it. */
function victimFactSentence(a: KillerAttribution, analysed: number): string {
  if (a.indirect) {
    const cause = a.killerSpecies === a.move ? a.move : `${a.killerSpecies} (${a.move})`;
    return `${a.victimSpecies} fell to ${cause} in ${inGames(a.games, analysed)}`;
  }
  return `${a.victimSpecies} fell to ${topPhrase(a)} in ${inGames(a.games, analysed)}`;
}

/** Compact "Charizard's Heat Wave (super-effective, spread)" phrasing. The
 *  "super-effective" tag is only ever present when type-verified upstream. */
function topPhrase(a: KillerAttribution): string {
  if (a.indirect) return a.killerSpecies === a.move ? a.move : `${a.killerSpecies} (${a.move})`;
  const tags: string[] = [];
  if (a.superEffective) tags.push('super-effective');
  if (a.spread) tags.push('spread');
  const suffix = tags.length ? ` (${tags.join(', ')})` : '';
  return `${a.killerSpecies}'s ${a.move}${suffix}`;
}

/** The attacking type responsible for the most VERIFIED super-effective faints. */
function topTypeOf(byType: Record<string, number>): string | undefined {
  const e = Object.entries(byType).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return e?.[0];
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ─────────────────────────────────────────────────────────────────────────────
// Run-level analysis (team-wide recurring observations)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Analyze a whole benchmark run: build a per-matchup insight for every weak
 * matchup (losses > wins) and roll them up into ranked, team-wide OBSERVATIONS
 * (what the opponents kept doing) with a factual basis each. Deterministic; robust
 * to matchups whose logs were stripped (they're simply skipped).
 */
export function analyzeRun(userMons: readonly SimSet[], matchups: readonly ArenaMatchup[]): RunInsight {
  const insights: MatchupInsight[] = [];
  for (const m of matchups) {
    const ins = analyzeMatchup(userMons, m);
    if (ins && ins.isWeak) insights.push(ins);
  }
  insights.sort((a, b) => a.wins - b.wins || (b.games - b.wins) - (a.games - a.wins));

  const weaknesses = rollUpWeaknesses(insights);
  return { weakMatchups: insights, weaknesses };
}

/** Aggregate the per-matchup insights into recurring, ranked team-wide OBSERVATIONS.
 *  Everything here is a fact observable in the logs — no prescriptions. */
function rollUpWeaknesses(insights: MatchupInsight[]): TeamWeakness[] {
  const out: TeamWeakness[] = [];
  if (insights.length === 0) return out;

  // 1) Value engines — the opposing Pokemon that scored the most KOs on you, across
  //    matchups. Counts a matchup when that mon was the top engine there (>= 2 KOs).
  const engineAgg = new Map<string, { kos: number; matchups: number; opps: Set<string> }>();
  for (const ins of insights) {
    const engine = topEngineOf(ins.signals);
    if (!engine) continue;
    let e = engineAgg.get(engine.species);
    if (!e) { e = { kos: 0, matchups: 0, opps: new Set() }; engineAgg.set(engine.species, e); }
    e.kos += engine.kos;
    e.matchups++;
    e.opps.add(ins.opponentName);
  }
  const engines = [...engineAgg.entries()].sort((a, b) => b[1].matchups - a[1].matchups || b[1].kos - a[1].kos || a[0].localeCompare(b[0]));
  for (const [species, e] of engines.slice(0, 2)) {
    out.push({
      id: `engine:${species}`,
      title: `${species} was the opponent's engine`,
      detail: `${species} KO'd ${e.kos} of your Pokémon across ${e.matchups} losing matchup${e.matchups === 1 ? '' : 's'} (${[...e.opps].slice(0, 3).join(', ')}).`,
      matchups: e.matchups,
      fix: `It kept getting on the field and scoring KOs before you removed it.`,
    });
  }

  // 2) Unanswered opposing setup — Trick Room / Tailwind / screens / weather that
  //    came online in the losing games.
  const setupAgg = new Map<string, { games: number; matchups: number; opps: Set<string> }>();
  for (const ins of insights) {
    for (const c of oppConditionsOf(ins.signals)) {
      let e = setupAgg.get(c.name);
      if (!e) { e = { games: 0, matchups: 0, opps: new Set() }; setupAgg.set(c.name, e); }
      e.games += c.games;
      e.matchups++;
      e.opps.add(ins.opponentName);
    }
  }
  for (const [name, e] of [...setupAgg.entries()].sort((a, b) => b[1].matchups - a[1].matchups || b[1].games - a[1].games || a[0].localeCompare(b[0]))) {
    out.push({
      id: `setup:${name}`,
      title: `Their ${name} went unanswered`,
      detail: `${name} came online against you in ${e.matchups} losing matchup${e.matchups === 1 ? '' : 's'} (${[...e.opps].slice(0, 3).join(', ')}) — you didn't stop it before it mattered.`,
      matchups: e.matchups,
      fix: `Once ${name} was up, the games it landed in are the games you lost.`,
    });
  }

  // 3) Unresisted attacking TYPES — VERIFIED super-effective KOs. A type "counts"
  //    for a matchup if it caused >= 2 verified super-effective faints there, and
  //    only genuinely-weak victims are named.
  const typeMatchups = new Map<string, { count: number; victims: Set<string>; opps: Set<string> }>();
  for (const ins of insights) {
    const domType = topTypeOf(ins.signals.faintsByType);
    if (!domType) continue;
    if ((ins.signals.faintsByType[domType] ?? 0) < 2) continue;
    let e = typeMatchups.get(domType);
    if (!e) { e = { count: 0, victims: new Set(), opps: new Set() }; typeMatchups.set(domType, e); }
    e.count++;
    e.opps.add(ins.opponentName);
    // Only name victims the type is GENUINELY super-effective on (verified upstream).
    for (const a of ins.attributions) if (a.moveType === domType && a.superEffective) e.victims.add(a.victimSpecies);
  }
  for (const [type, e] of [...typeMatchups.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))) {
    const victims = [...e.victims].slice(0, 3).join(', ');
    out.push({
      id: `type:${type}`,
      title: `${type} attacks broke through`,
      detail: `${e.count === 1 ? 'A losing matchup' : `${e.count} of your losing matchups`} hinged on ${type} attacks landing super-effectively on ${victims || 'your Pokémon'} (vs ${[...e.opps].slice(0, 3).join(', ')}).`,
      matchups: e.count,
      fix: `Every one of those KOs was a ${type} move the victim was weak to — checked against its typing.`,
    });
  }

  // 4) Speed — weak matchups dominated by getting outsped.
  const outsped = insights.filter((i) => i.pattern === 'outsped-and-koed');
  if (outsped.length >= 1) {
    out.push({
      id: 'speed',
      title: 'You were outsped and KO\'d first',
      detail: `Your Pokémon were KO'd before they could move in ${outsped.length} losing matchup${outsped.length === 1 ? '' : 's'} (${outsped.slice(0, 3).map((i) => i.opponentName).join(', ')}).`,
      matchups: outsped.length,
      fix: 'In those games the opponent moved first and the KO landed before you acted.',
    });
  }

  // 5) Spread pressure across matchups.
  const spread = insights.filter((i) => i.pattern === 'spread-move-pressure');
  if (spread.length >= 1) {
    out.push({
      id: 'spread',
      title: 'Spread moves hit both your Pokémon',
      detail: `A spread move broke your side in ${spread.length} losing matchup${spread.length === 1 ? '' : 's'} (${spread.slice(0, 3).map((i) => i.opponentName).join(', ')}) — one move hitting both of your Pokémon at once.`,
      matchups: spread.length,
      fix: 'Each of those turns, the same move damaged both of your active Pokémon.',
    });
  }

  // Rank by how many matchups each observation spans; keep the strongest five.
  return out.sort((a, b) => b.matchups - a.matchups).slice(0, 5);
}
