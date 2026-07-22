import type { PokemonSet } from '@pkmn/sim';

/** A sample legal Reg M-B team (two-Mega goodstuffs). Replace with your own —
 *  a team is just an array of Showdown-style PokemonSet objects. */
const mk = (species: string, item: string, ability: string, moves: string[], nature = 'Adamant',
  evs = { hp: 4, atk: 252, def: 0, spa: 0, spd: 0, spe: 252 }): PokemonSet =>
  ({ name: species, species, item, ability, moves, level: 50, evs,
     ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 }, nature, gender: '' } as PokemonSet);

export const SAMPLE_TEAM: PokemonSet[] = [
  mk('Charizard', 'Charizardite Y', 'Blaze', ['Heat Wave', 'Weather Ball', 'Solar Beam', 'Protect'], 'Modest', { hp: 4, atk: 0, def: 0, spa: 252, spd: 0, spe: 252 }),
  mk('Incineroar', 'Sitrus Berry', 'Intimidate', ['Fake Out', 'Flare Blitz', 'Parting Shot', 'Knock Off']),
  mk('Garchomp', 'Life Orb', 'Rough Skin', ['Earthquake', 'Rock Slide', 'Dragon Claw', 'Protect'], 'Jolly'),
  mk('Sylveon', 'PixPlate', 'Pixilate', ['Hyper Voice', 'Protect', 'Moonblast', 'Helping Hand'], 'Modest', { hp: 252, atk: 0, def: 0, spa: 252, spd: 4, spe: 0 }),
  mk('Farigiraf', 'Electro Seed', 'Armor Tail', ['Trick Room', 'Psychic', 'Helping Hand', 'Protect'], 'Sassy', { hp: 252, atk: 0, def: 4, spa: 0, spd: 252, spe: 0 }),
  mk('Aerodactyl', 'Aerodactylite', 'Rock Head', ['Rock Slide', 'Tailwind', 'Wide Guard', 'Protect'], 'Jolly'),
];
