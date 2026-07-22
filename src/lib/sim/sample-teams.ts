// Preset VGC doubles teams (Showdown set format) for the Simulate Mode
// prototype, so a battle is playable immediately without the Champions-EV /
// custom-mega conversion layer (that lands when we wire in saved teams).
//
// Champions is bring-6-pick-4, so every team lists 6 Pokémon. Rosters are drawn
// from the live Reg M-B top-combos / tier-list data (season-m3). Everything here
// is Reg M-B legal: species are in the season-m3 roster, every move is learnable,
// and items come only from the Champions pool (Life Orb, Choice Scarf, Leftovers,
// Focus Sash, Sitrus / type-resist berries, Light Clay, Mystic Water, Charcoal,
// weather rocks, mega stones). NO Amoonguss, Safety Goggles, Rocky Helmet, or
// Assault Vest (none are Reg M-B legal). Redirection is handled by legal support
// mons (Whimsicott, Farigiraf, Sinistcha).

import type { PokemonSet } from '@pkmn/sim';

export interface SampleTeam {
  id: string;
  name: string;
  description: string;
  sets: PokemonSet[];
}

type LooseSet = Omit<Partial<PokemonSet>, 'evs' | 'ivs'> & {
  evs?: Partial<PokemonSet['evs']>;
  ivs?: Partial<PokemonSet['ivs']>;
};
const set = (s: LooseSet): PokemonSet => s as PokemonSet;

export const SAMPLE_TEAMS: SampleTeam[] = [
  {
    id: 'incin-bo',
    name: 'Incineroar Balance',
    description: 'Fake Out + Intimidate balance built around Gardevoir-Mega, with Garchomp, Kingambit and a Whimsicott redirector.',
    sets: [
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Darkest Lariat', 'Parting Shot', 'Flare Blitz'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Gardevoir', species: 'Gardevoir', item: 'Gardevoirite', ability: 'Trace', moves: ['Hyper Voice', 'Moonblast', 'Psychic', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Garchomp', species: 'Garchomp', item: 'Life Orb', ability: 'Rough Skin', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Protect'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Kingambit', species: 'Kingambit', item: 'Leftovers', ability: 'Defiant', moves: ['Sucker Punch', 'Iron Head', 'Kowtow Cleave', 'Protect'], nature: 'Adamant', evs: { hp: 252, atk: 252, spd: 4 }, level: 50 }),
      set({ name: 'Rotom-Wash', species: 'Rotom-Wash', item: 'Focus Sash', ability: 'Levitate', moves: ['Hydro Pump', 'Thunderbolt', 'Will-O-Wisp', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, spe: 4 }, level: 50 }),
      set({ name: 'Whimsicott', species: 'Whimsicott', item: 'Choice Scarf', ability: 'Prankster', moves: ['Tailwind', 'Moonblast', 'Encore', 'Helping Hand'], nature: 'Timid', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
    ],
  },
  {
    id: 'rain-offense',
    name: 'Pelipper Rain',
    description: 'Drizzle and Swift Swim pressure. Basculegion and Archaludon abuse the rain while Incineroar and Farigiraf provide control.',
    sets: [
      set({ name: 'Pelipper', species: 'Pelipper', item: 'Focus Sash', ability: 'Drizzle', moves: ['Hurricane', 'Weather Ball', 'Tailwind', 'Protect'], nature: 'Modest', evs: { hp: 4, spa: 252, spe: 252 }, level: 50 }),
      set({ name: 'Basculegion', species: 'Basculegion', item: 'Life Orb', ability: 'Swift Swim', moves: ['Wave Crash', 'Last Respects', 'Aqua Jet', 'Protect'], nature: 'Adamant', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Archaludon', species: 'Archaludon', item: 'Mystic Water', ability: 'Stamina', moves: ['Electro Shot', 'Draco Meteor', 'Flash Cannon', 'Protect'], nature: 'Modest', evs: { hp: 116, spa: 252, spe: 140 }, level: 50 }),
      set({ name: 'Incineroar', species: 'Incineroar', item: 'Sitrus Berry', ability: 'Intimidate', moves: ['Fake Out', 'Darkest Lariat', 'Parting Shot', 'Flare Blitz'], nature: 'Careful', evs: { hp: 252, atk: 4, spd: 252 }, level: 50 }),
      set({ name: 'Lycanroc-Dusk', species: 'Lycanroc-Dusk', item: 'Choice Scarf', ability: 'Tough Claws', moves: ['Accelerock', 'Close Combat', 'Stone Edge', 'Rock Slide'], nature: 'Jolly', evs: { hp: 4, atk: 252, spe: 252 }, level: 50 }),
      set({ name: 'Farigiraf', species: 'Farigiraf', item: 'Leftovers', ability: 'Armor Tail', moves: ['Psychic', 'Hyper Voice', 'Helping Hand', 'Protect'], nature: 'Modest', evs: { hp: 252, spa: 252, def: 4 }, level: 50 }),
    ],
  },
  {
    id: 'tr-room',
    name: 'Trick Room',
    description: 'Farigiraf and Sinistcha flip the speed order; Torkoal, Ceruledge, Mamoswine and Kingambit are slow, heavy hitters that clean up under the room.',
    sets: [
      set({ name: 'Farigiraf', species: 'Farigiraf', item: 'Sitrus Berry', ability: 'Armor Tail', moves: ['Trick Room', 'Psychic', 'Hyper Voice', 'Helping Hand'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: { spe: 0 } as PokemonSet['ivs'], level: 50 }),
      set({ name: 'Torkoal', species: 'Torkoal', item: 'Charcoal', ability: 'Drought', moves: ['Eruption', 'Heat Wave', 'Earth Power', 'Protect'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: { spe: 0 } as PokemonSet['ivs'], level: 50 }),
      set({ name: 'Sinistcha', species: 'Sinistcha', item: 'Leftovers', ability: 'Hospitality', moves: ['Matcha Gotcha', 'Shadow Ball', 'Rage Powder', 'Trick Room'], nature: 'Quiet', evs: { hp: 252, spa: 252, def: 4 }, ivs: { spe: 0 } as PokemonSet['ivs'], level: 50 }),
      set({ name: 'Ceruledge', species: 'Ceruledge', item: 'Life Orb', ability: 'Flash Fire', moves: ['Bitter Blade', 'Shadow Sneak', 'Close Combat', 'Protect'], nature: 'Brave', evs: { hp: 252, atk: 252, spd: 4 }, ivs: { spe: 0 } as PokemonSet['ivs'], level: 50 }),
      set({ name: 'Mamoswine', species: 'Mamoswine', item: 'Focus Sash', ability: 'Thick Fat', moves: ['Icicle Crash', 'Earthquake', 'Ice Shard', 'High Horsepower'], nature: 'Brave', evs: { hp: 252, atk: 252, def: 4 }, ivs: { spe: 0 } as PokemonSet['ivs'], level: 50 }),
      set({ name: 'Kingambit', species: 'Kingambit', item: 'Chople Berry', ability: 'Defiant', moves: ['Sucker Punch', 'Iron Head', 'Kowtow Cleave', 'Low Kick'], nature: 'Brave', evs: { hp: 252, atk: 252, spd: 4 }, ivs: { spe: 0 } as PokemonSet['ivs'], level: 50 }),
    ],
  },
];

export function getSampleTeam(id: string): SampleTeam | undefined {
  return SAMPLE_TEAMS.find((t) => t.id === id);
}
