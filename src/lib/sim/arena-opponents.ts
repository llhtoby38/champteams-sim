// The AI Arena gauntlet: ~10 strong, archetype-diverse, Reg M-B LEGAL teams the
// player's team is scored against. These are the fixed opponent pool, so they are
// built to be representative of the current Reg M-B meta (rosters seeded from the
// live season-m3 tier list) and correct.
//
// Legality rules (Champions Reg M-B):
//  - Species in the season-m3 roster only. NO Amoonguss, Paradox mons, or Treasures.
//  - Champions item pool ONLY: Choice Scarf (no Band/Specs), Life Orb, Leftovers,
//    Sitrus / type-resist berries, Focus Sash, Light Clay, weather rocks, Mystic
//    Water / Charcoal / other type gems, Fairy Feather, Wide Lens, mega stones.
//    NO Assault Vest, Rocky Helmet, Safety Goggles, Booster Energy, Loaded Dice.
//  - No Terastallization. No terrain setters (no Grassy/Psychic/etc. Surge).
//  - Species Clause + Item Clause respected within each team.
//
// Each team lists 6 (bring-6-pick-4). The Arena's bot picks its own 4 at preview.

import type { PokemonSet } from '@pkmn/sim';
import generatedGauntlet from './arena-gauntlet.generated.json';
import { normalizeMegaSet } from './team-convert';

type LooseSet = Omit<Partial<PokemonSet>, 'evs' | 'ivs'> & {
  evs?: Partial<PokemonSet['evs']>;
  ivs?: Partial<PokemonSet['ivs']>;
};
const set = (s: LooseSet): PokemonSet => s as PokemonSet;
const TR_IVS = { spe: 0 } as PokemonSet['ivs'];

export interface ArenaOpponent {
  /** Stable id used to key persistent Arena scores + the challenge handoff. */
  id: string;
  name: string;
  archetype: string;
  sets: PokemonSet[];
}

interface GeneratedGauntlet {
  weekOf: string;
  generatedAt: string;
  format: string;
  /** Top Meta pool (the leaderboard gauntlet). */
  opponents: ArenaOpponent[];
  /** Tournament Winners pool — winning teams of the largest events (optional). */
  winners?: ArenaOpponent[];
  /** Diverse Cut pool — a spread of top-cut teams picked for variety (optional). */
  diverse?: ArenaOpponent[];
}

/** A selectable gauntlet flavor. Only `meta` counts toward the leaderboard; the
 *  other two are optional extra challenges the player can benchmark against. */
export type GauntletPoolId = 'meta' | 'winners' | 'diverse';
export interface ArenaGauntletPool {
  id: GauntletPoolId;
  label: string;
  description: string;
  /** True for the pool whose Benchmark Score is the leaderboard score. */
  ranked: boolean;
  opponents: ArenaOpponent[];
}

/** The curated fallback gauntlet: ~10 strong, archetype-diverse, Reg M-B LEGAL
 *  teams. Used when no generated (weekly) gauntlet is available. */
export const CURATED_OPPONENTS: ArenaOpponent[] = [
  {
    id: 'pelipper-rain',
    name: 'Pelipper Rain',
    archetype: 'Rain / Swift Swim offense',
    sets: [
      set({ name: 'Pelipper', species: 'Pelipper', item: 'Damp Rock', ability: 'Drizzle', moves: ['Hurricane', 'Weather Ball', 'Tailwind', 'Wide Guard'], nature: 'Modest', evs: { hp: 252, spa: 252, spe: 4 }, level: 50 }),
      set({ name: 'Basculegion', species: 'Basculegion', item: 'Life Orb', ability: 'Swift Swim', moves: ['Wave Crash', 'Last Respects', 'Aqua Jet', 'Protect'], nature: 'Adamant', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Archaludon', species: 'Archaludon', item: 'Mystic Water', ability: 'Stamina', moves: ['Electro Shot', 'Draco Meteor', 'Flash Cannon', 'Protect'], nature: 'Modest', evs: { hp: 116, spa: 252, spe: 140 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Darkest Lariat', 'Parting Shot', 'Flare Blitz'], nature: 'Careful', evs: { hp: 252, atk: 4, spd: 252 }, level: 50 }),
      set({ name: 'Lycanroc-Dusk', species: 'Lycanroc-Dusk', item: 'Choice Scarf', ability: 'Tough Claws', moves: ['Accelerock', 'Close Combat', 'Stone Edge', 'Rock Slide'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Farigiraf', species: 'Farigiraf', item: 'Leftovers', ability: 'Armor Tail', moves: ['Psychic', 'Hyper Voice', 'Helping Hand', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, def: 4 }, level: 50 }),
    ],
  },
  {
    id: 'sun-charizard-y',
    name: 'Sun Charizard-Y',
    archetype: 'Sun / spread special offense',
    sets: [
      set({ name: 'Charizard', species: 'Charizard-Mega-Y', item: 'Charizardite Y', ability: 'Drought', moves: ['Heat Wave', 'Solar Beam', 'Air Slash', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Venusaur', species: 'Venusaur', item: 'Life Orb', ability: 'Chlorophyll', moves: ['Sludge Bomb', 'Giga Drain', 'Sleep Powder', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Torkoal', species: 'Torkoal', item: 'Charcoal', ability: 'Drought', moves: ['Eruption', 'Heat Wave', 'Earth Power', 'Protect'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Whimsicott', species: 'Whimsicott', item: 'Focus Sash', ability: 'Prankster', moves: ['Tailwind', 'Moonblast', 'Encore', 'Helping Hand'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Garchomp', species: 'Garchomp', item: 'Roseli Berry', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
    ],
  },
  {
    id: 'trick-room-torkoal',
    name: 'Trick Room Torkoal',
    archetype: 'Trick Room / slow wallbreakers',
    sets: [
      set({ name: 'Farigiraf', species: 'Farigiraf', item: 'Sitrus Berry', ability: 'Armor Tail', moves: ['Trick Room', 'Psychic', 'Hyper Voice', 'Helping Hand'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Torkoal', species: 'Torkoal', item: 'Charcoal', ability: 'Drought', moves: ['Eruption', 'Heat Wave', 'Earth Power', 'Protect'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Sinistcha', species: 'Sinistcha', item: 'Leftovers', ability: 'Hospitality', moves: ['Matcha Gotcha', 'Rage Powder', 'Trick Room', 'Life Dew'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Gardevoir', species: 'Gardevoir-Mega', item: 'Gardevoirite', ability: 'Pixilate', moves: ['Hyper Voice', 'Psychic', 'Trick Room', 'Protect'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Mamoswine', species: 'Mamoswine', item: 'Focus Sash', ability: 'Thick Fat', moves: ['Icicle Crash', 'Earthquake', 'Ice Shard', 'High Horsepower'], nature: 'Brave', evs: { hp: 252, atk: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Kingambit', species: 'Kingambit', item: 'Chople Berry', ability: 'Defiant', moves: ['Sucker Punch', 'Iron Head', 'Kowtow Cleave', 'Low Kick'], nature: 'Brave', evs: { hp: 252, atk: 252, spd: 4 }, ivs: TR_IVS, level: 50 }),
    ],
  },
  {
    id: 'incineroar-balance',
    name: 'Incineroar Balance',
    archetype: 'Incineroar balance / Intimidate control',
    sets: [
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Darkest Lariat', 'Parting Shot', 'Flare Blitz'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Gholdengo', species: 'Gholdengo', item: 'Metal Coat', ability: 'Good as Gold', moves: ['Make It Rain', 'Shadow Ball', 'Power Gem', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Garchomp', species: 'Garchomp', item: 'Life Orb', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Sylveon', species: 'Sylveon', item: 'Fairy Feather', ability: 'Pixilate', moves: ['Hyper Voice', 'Quick Attack', 'Yawn', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, spd: 4 }, level: 50 }),
      set({ name: 'Milotic', species: 'Milotic', item: 'Leftovers', ability: 'Competitive', moves: ['Scald', 'Icy Wind', 'Recover', 'Protect'], nature: 'Calm', evs: { hp: 252, def: 4, spd: 252 }, level: 50 }),
      set({ name: 'Kingambit', species: 'Kingambit', item: 'Black Glasses', ability: 'Defiant', moves: ['Sucker Punch', 'Iron Head', 'Kowtow Cleave', 'Protect'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
    ],
  },
  {
    id: 'tailwind-hyper-offense',
    name: 'Tailwind Hyper Offense',
    archetype: 'Tailwind hyper-offense',
    sets: [
      set({ name: 'Talonflame', species: 'Talonflame', item: 'Sharp Beak', ability: 'Gale Wings', moves: ['Tailwind', 'Brave Bird', 'Will-O-Wisp', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Garchomp', species: 'Garchomp', item: 'Life Orb', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Basculegion', species: 'Basculegion', item: 'Choice Scarf', ability: 'Adaptability', moves: ['Last Respects', 'Wave Crash', 'Aqua Jet', 'Flip Turn'], nature: 'Adamant', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Gholdengo', species: 'Gholdengo', item: 'Leftovers', ability: 'Good as Gold', moves: ['Make It Rain', 'Shadow Ball', 'Power Gem', 'Protect'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Sneasler', species: 'Sneasler', item: 'Focus Sash', ability: 'Unburden', moves: ['Close Combat', 'Fake Out', 'Dire Claw', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
    ],
  },
  {
    id: 'snow-veil-aurora',
    name: 'Snow Veil Aurora',
    archetype: 'Snow / Aurora Veil screens offense',
    sets: [
      set({ name: 'Ninetales-Alola', species: 'Ninetales-Alola', item: 'Light Clay', ability: 'Snow Warning', moves: ['Blizzard', 'Freeze-Dry', 'Aurora Veil', 'Moonblast'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Mamoswine', species: 'Mamoswine', item: 'Life Orb', ability: 'Thick Fat', moves: ['Icicle Crash', 'Earthquake', 'Ice Shard', 'Rock Slide'], nature: 'Adamant', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Kingambit', species: 'Kingambit', item: 'Black Glasses', ability: 'Defiant', moves: ['Sucker Punch', 'Iron Head', 'Kowtow Cleave', 'Protect'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Garchomp', species: 'Garchomp', item: 'Sitrus Berry', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Charcoal', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Careful', evs: { hp: 252, atk: 4, spd: 252 }, level: 50 }),
      set({ name: 'Whimsicott', species: 'Whimsicott', item: 'Focus Sash', ability: 'Prankster', moves: ['Tailwind', 'Moonblast', 'Encore', 'Helping Hand'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
    ],
  },
  {
    id: 'grimmsnarl-screens',
    name: 'Grimmsnarl Screens',
    archetype: 'Dual-screens hyper-offense',
    sets: [
      set({ name: 'Grimmsnarl', species: 'Grimmsnarl', item: 'Light Clay', ability: 'Prankster', moves: ['Light Screen', 'Reflect', 'Spirit Break', 'Fake Out'], nature: 'Careful', evs: { hp: 252, atk: 4, spd: 252 }, level: 50 }),
      set({ name: 'Metagross', species: 'Metagross-Mega', item: 'Metagrossite', ability: 'Clear Body', moves: ['Iron Head', 'Psychic Fangs', 'Stomping Tantrum', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Garchomp', species: 'Garchomp', item: 'Life Orb', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Gholdengo', species: 'Gholdengo', item: 'Metal Coat', ability: 'Good as Gold', moves: ['Make It Rain', 'Shadow Ball', 'Power Gem', 'Protect'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Sneasler', species: 'Sneasler', item: 'Focus Sash', ability: 'Unburden', moves: ['Close Combat', 'Fake Out', 'Dire Claw', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
    ],
  },
  {
    id: 'redirection-trick-room',
    name: 'Redirection Trick Room',
    archetype: 'Redirection Trick Room',
    sets: [
      set({ name: 'Sinistcha', species: 'Sinistcha', item: 'Sitrus Berry', ability: 'Hospitality', moves: ['Trick Room', 'Matcha Gotcha', 'Rage Powder', 'Life Dew'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Gardevoir', species: 'Gardevoir-Mega', item: 'Gardevoirite', ability: 'Pixilate', moves: ['Hyper Voice', 'Psychic', 'Trick Room', 'Protect'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Torkoal', species: 'Torkoal', item: 'Charcoal', ability: 'Drought', moves: ['Eruption', 'Heat Wave', 'Earth Power', 'Protect'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Mamoswine', species: 'Mamoswine', item: 'Focus Sash', ability: 'Thick Fat', moves: ['Icicle Crash', 'Earthquake', 'Ice Shard', 'High Horsepower'], nature: 'Brave', evs: { hp: 252, atk: 252, def: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Chople Berry', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Brave', evs: { hp: 252, atk: 252, spd: 4 }, ivs: TR_IVS, level: 50 }),
      set({ name: 'Kingambit', species: 'Kingambit', item: 'Black Glasses', ability: 'Defiant', moves: ['Sucker Punch', 'Iron Head', 'Kowtow Cleave', 'Low Kick'], nature: 'Brave', evs: { hp: 252, atk: 252, spd: 4 }, ivs: TR_IVS, level: 50 }),
    ],
  },
  {
    id: 'perish-trap-rain',
    name: 'Perish Trap Rain',
    archetype: 'Perish Song / Politoed rain control',
    sets: [
      set({ name: 'Politoed', species: 'Politoed', item: 'Damp Rock', ability: 'Drizzle', moves: ['Weather Ball', 'Perish Song', 'Encore', 'Protect'], nature: 'Calm', evs: { hp: 252, def: 4, spd: 252 }, level: 50 }),
      set({ name: 'Basculegion', species: 'Basculegion', item: 'Choice Scarf', ability: 'Swift Swim', moves: ['Wave Crash', 'Last Respects', 'Aqua Jet', 'Flip Turn'], nature: 'Adamant', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Whimsicott', species: 'Whimsicott', item: 'Focus Sash', ability: 'Prankster', moves: ['Tailwind', 'Moonblast', 'Encore', 'Helping Hand'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Archaludon', species: 'Archaludon', item: 'Mystic Water', ability: 'Stamina', moves: ['Electro Shot', 'Draco Meteor', 'Flash Cannon', 'Protect'], nature: 'Modest', evs: { hp: 116, spa: 252, spe: 140 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Careful', evs: { hp: 252, atk: 4, spd: 252 }, level: 50 }),
      set({ name: 'Gholdengo', species: 'Gholdengo', item: 'Leftovers', ability: 'Good as Gold', moves: ['Make It Rain', 'Shadow Ball', 'Nasty Plot', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, spd: 4 }, level: 50 }),
    ],
  },
  {
    id: 'aerodactyl-tailwind',
    name: 'Aerodactyl Tailwind',
    archetype: 'Wide Guard Tailwind offense',
    sets: [
      set({ name: 'Aerodactyl', species: 'Aerodactyl-Mega', item: 'Aerodactylite', ability: 'Rock Head', moves: ['Rock Slide', 'Tailwind', 'Dual Wingbeat', 'Wide Guard'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Hydreigon', species: 'Hydreigon', item: 'Life Orb', ability: 'Levitate', moves: ['Draco Meteor', 'Dark Pulse', 'Heat Wave', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Azumarill', species: 'Azumarill', item: 'Sitrus Berry', ability: 'Huge Power', moves: ['Aqua Jet', 'Play Rough', 'Liquidation', 'Protect'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Charcoal', ability: 'Intimidate', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Parting Shot'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Tsareena', species: 'Tsareena', item: 'Choice Scarf', ability: 'Queenly Majesty', moves: ['Triple Axel', 'Power Whip', 'Low Kick', 'U-turn'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Rotom-Wash', species: 'Rotom-Wash', item: 'Leftovers', ability: 'Levitate', moves: ['Hydro Pump', 'Thunderbolt', 'Will-O-Wisp', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, spe: 4 }, level: 50 }),
    ],
  },
];

/** The generated weekly gauntlet, regenerated by the limitless pipeline from the
 *  live top-teams meta (scripts/limitless-pipeline.ts → buildArenaGauntlet →
 *  arena-gauntlet.generated.json). It's bundled at build time, so it refreshes on
 *  the next deploy after a pipeline run. Prefer it when present + non-empty; fall
 *  back to the curated pool otherwise. */
function loadGeneratedGauntlet(): ArenaOpponent[] | null {
  const g = generatedGauntlet as unknown as GeneratedGauntlet;
  if (!g || !Array.isArray(g.opponents) || g.opponents.length === 0) return null;
  // Basic shape guard so a malformed file can never break the Arena.
  const valid = g.opponents.filter(
    (o) => o && o.id && o.name && Array.isArray(o.sets) && o.sets.length === 6,
  );
  // Use the real top-10 meta teams. Composition diversity is enforced upstream by
  // the size-6 diversity penalty in computeTopCombos (near-duplicate teams are
  // dropped there), so we don't second-guess the results here — the gauntlet IS
  // the accumulated Reg M-B top teams. Require at least 6 valid teams.
  return valid.length >= 6 ? valid : null;
}

/** ISO-week Monday the active gauntlet was generated for (generated pool only;
 *  the curated fallback reports null). */
export const ARENA_GAUNTLET_WEEK_OF: string | null =
  (loadGeneratedGauntlet() ? (generatedGauntlet as unknown as GeneratedGauntlet).weekOf : null) ?? null;

/** Normalize a pool's sets through normalizeMegaSet so a Mega mon enters the field
 *  as its BASE form and Mega-Evolves in battle (the generated + curated pools store
 *  the pre-evolved forme, e.g. "Froslass-Mega" holding Froslassite — which showed
 *  its Mega ability's weather on turn 1 and re-triggered the Key Stone on turn 2).
 *  This matches how the player's own team is built, so both sides evolve the same
 *  way. It slightly changes benchmark scores (opponents are base-stat until they
 *  evolve on turn 1) but is the correct representation. */
// Opponent ids are derived from the team's archetype name, and the SAME archetype
// (e.g. "Charizard Tailwind") can appear in more than one pool with a DIFFERENT
// team. `opponentsById` flattens all pools into one Map, so a bare id collides and
// a matchup can resolve to the wrong pool's team (the report shows a team the
// battle never used). Namespacing each id by its pool makes ids globally unique.
const normalizePool = (pool: ArenaOpponent[], poolId: string): ArenaOpponent[] =>
  pool.map((o) => ({ ...o, id: `${poolId}:${o.id}`, sets: o.sets.map(normalizeMegaSet) }));

/** The selectable gauntlet flavors. The player picks one before benchmarking; only
 *  Top Meta ("meta") is ranked (its Benchmark Score is the leaderboard score). The
 *  other two are optional extra challenges. Winners/Diverse appear only when the
 *  generated gauntlet supplies them (older files / the curated fallback don't). */
export const ARENA_GAUNTLETS: ArenaGauntletPool[] = (() => {
  const gen = loadGeneratedGauntlet() ? (generatedGauntlet as unknown as GeneratedGauntlet) : null;
  const meta = normalizePool(gen?.opponents ?? CURATED_OPPONENTS, 'meta');
  const pools: ArenaGauntletPool[] = [
    { id: 'meta', label: 'Top Meta', description: 'The top aggregate cores from this week’s tournaments. This is the ranked gauntlet.', ranked: true, opponents: meta },
  ];
  const validPool = (p: ArenaOpponent[] | undefined) =>
    Array.isArray(p) ? p.filter((o) => o && o.id && Array.isArray(o.sets) && o.sets.length === 6) : [];
  const winners = validPool(gen?.winners);
  if (winners.length >= 6) pools.push({ id: 'winners', label: 'Tournament Winners', description: 'The winning teams from this week’s largest events.', ranked: false, opponents: normalizePool(winners, 'winners') });
  const diverse = validPool(gen?.diverse);
  if (diverse.length >= 6) pools.push({ id: 'diverse', label: 'Diverse Cut', description: 'A spread of top-cut teams across archetypes, for a wider stress test.', ranked: false, opponents: normalizePool(diverse, 'diverse') });
  return pools;
})();

/** Look up a gauntlet pool by id, falling back to Top Meta. */
export function gauntletPool(id: GauntletPoolId): ArenaGauntletPool {
  return ARENA_GAUNTLETS.find((g) => g.id === id) ?? ARENA_GAUNTLETS[0];
}

/** The active (ranked) Arena gauntlet the player's team is scored against for the
 *  leaderboard. Prefers the weekly generated Top Meta pool, falling back to the
 *  curated one. The persistent Arena scoring keys off each opponent's `id`, so
 *  these must stay stable within a week. */
export const ARENA_OPPONENTS: ArenaOpponent[] = ARENA_GAUNTLETS[0].opponents;
