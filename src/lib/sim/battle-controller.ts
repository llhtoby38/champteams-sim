// Interactive battle controller: drives a single human-vs-bot doubles battle.
// The human is p1, the bot is p2. The UI reads snapshots and submits the
// player's per-slot choices; the controller computes the bot's reply and
// advances the engine.

import type { PokemonSet, Battle, Side } from '@pkmn/sim';
import {
  createBattle,
  readActives,
  readBench,
  readField,
  type ActiveView,
  type BenchView,
  type FieldView,
} from './engine';
import { enumerateSlotActions } from './bot/actions';
import { chooseAction, TRAINER_NAME } from './bot/policy';
import { calcHintRange } from '@/lib/calc/battle-calc';
import { pickBring, planBring } from './bot/team-select';
import { classifyTurn, conceptForMove, type Concept, type ConceptSlot } from './concepts';
import { narrateProtocol, narrateToStrings, stripEngineErrorLines } from './narrate';
import type { Difficulty, SlotAction } from './types';

export interface PlayerOption extends SlotAction {
  /** Human-friendly button label, e.g. "Flare Blitz → Landorus-T". */
  label: string;
  sub?: string; // secondary line (e.g. "spread", "mega")
  /** Move metadata for builder-style icons, from the @pkmn/sim dex. */
  moveType?: string;
  moveCategory?: 'Physical' | 'Special' | 'Status';
  movePower?: number;
  /** For switches: the bench Pokemon's species (for the correct sprite). */
  switchSpecies?: string;
}

export interface PlayerSlotChoice {
  slot: number;
  /** Name of the Pokemon in this slot (for the UI header). */
  name: string;
  /** Species forme (for the sprite — matches the HUD nameplate icon). */
  species: string;
  options: PlayerOption[];
}

/** One of the player's brought Pokémon, in team-selection order — for the
 *  unified switch screen (fainted = greyed; active = already out). */
export interface RosterMon {
  species: string;
  name: string;
  fainted: boolean;
  active: boolean;
  hp: number;
  maxhp: number;
  status: string;
  /** 1-based "switch N" position if it can be switched in, else null. */
  switchPos: number | null;
}

export interface BattleSnapshot {
  turn: number;
  phase: 'teampreview' | 'choose' | 'switch' | 'ended';
  winner: string | null;
  /** Slots the player must choose for this step (empty => auto-advance). */
  playerChoices: PlayerSlotChoice[];
  /** The player's brought team in selection order (for the switch screen). */
  myRoster: RosterMon[];
  myActives: (ActiveView | null)[];
  foeActives: (ActiveView | null)[];
  myBench: BenchView[];
  foeBench: BenchView[];
  field: FieldView;
  /** Newly produced human-readable log lines since the previous snapshot. */
  newLog: string[];
  /** Short note on what the bot did last turn (decision transparency). */
  botNote: string | null;
}

interface RequestShape {
  wait?: boolean;
  forceSwitch?: boolean[];
  active?: { moves: { move: string; id: string; target: string; disabled?: boolean; pp?: number }[]; canMegaEvo?: boolean; trapped?: boolean }[];
}

export interface TurnRecord {
  turn: number;
  playerChoice: string;
  botChoice: string;
  botReason: string | null;
  log: string[];
  /** Concept label the player's move(s) embodied this turn (for the recap). */
  playerConcept?: string | null;
}

export interface BattleRecord {
  difficulty: Difficulty;
  playerTeam: PokemonSet[];
  botTeam: PokemonSet[];
  turns: TurnRecord[];
  winner: string | null;
  turnCount: number;
}

export interface HintMove {
  name: string;
  type?: string;
  status: boolean;
  /** Damage range per foe (keyed by foe slot). */
  vs: { foeSlot: number; min: number; max: number; ko: boolean }[];
}
export interface HintActive { slot: number; name: string; speed: number; speedMod?: string; def?: number; spd?: number; evSpread?: string; moves: HintMove[] }
/** Defensive picture: a live foe's damaging moves and what they do to YOUR
 *  actives (open-sheets only). */
export interface HintFoeThreat {
  slot: number; name: string; species: string;
  moves: { name: string; type?: string; vs: { mySlot: number; min: number; max: number; ko: boolean }[] }[];
}
export interface BattleHints {
  actives: HintActive[];
  /** Live foes — column headers (icon) + speed (+ defenses/EVs on open sheets). */
  foes: { slot: number; name: string; species: string; speed: number; speedMod?: string; def?: number; spd?: number; evSpread?: string }[];
  /** Incoming-damage matrix (defense block) — only when sheets are open. */
  foeThreats?: HintFoeThreat[];
  suggestion: string | null;
  /** The VGC concept the suggested move(s) embody — a tag + guide link shown
   *  beneath the revealed suggestion. Null when no concept matches. */
  concept: Concept | null;
}

/** Short post-game recap in guide language — what carried a win, or the main
 *  concept missed on a loss (with a guide link). Rendered in the game-over area. */
export interface ConceptRecap {
  won: boolean;
  /** 1-3 short plain-English lines. */
  lines: string[];
  /** Optional guide to link ("Learn <label>" → /guides/<slug>). */
  concept: Concept | null;
}

/** One roster dot's state: brought-and-alive, brought-and-fainted, or not brought. */
export type RosterDot = 'alive' | 'fainted' | 'benched';

/** Live knowledge of one opponent brought Pokémon (for the team popup). */
export interface FoeKnown {
  species: string;
  fainted: boolean;
  active: boolean;
  /** Whether this brought Pokémon has been shown to the player yet. */
  revealed: boolean;
  revealedMoves: string[];
}

/** Result of the post-loss "could you have won?" counterfactual. */
export interface LossAnalysis {
  /** True if optimal play would have won vs the opponent's same recorded moves. */
  winnable: boolean;
  /** First turn your move differed from the optimal line (when winnable). */
  keyTurn: number | null;
  yourMove: string | null;
  betterMove: string | null;
  /** The action log of the winning line (optimal play) — the "path to victory". */
  winLog?: { turn: number; text: string }[];
}

export interface PreviewMon { species: string; name: string; kos: number; threatenedBy: number; speed: number; total: number }
export interface PreviewHints { mons: PreviewMon[]; suggested: string[] }

export class SimBattleController {
  private battle: Battle;
  private difficulty: Difficulty;
  private rng: () => number;
  private logIndex = 0;
  private lastBotNote: string | null = null;
  private playerTeam: PokemonSet[];
  private botTeam: PokemonSet[];
  private history: TurnRecord[] = [];
  private protocolIndex = 0;
  // Replay state so analyzeLoss() can re-run the exact game counterfactually.
  private seed: [number, number, number, number];
  private playerPreviewOrder: number[] = [];
  private botPreviewOrder: number[] = [];
  /** How many Pokémon are brought into the battle (VGC: bring 6, pick 4). */
  readonly bringCount = 4;

  constructor(playerTeam: PokemonSet[], botTeam: PokemonSet[], opts: { difficulty: Difficulty; seed?: [number, number, number, number]; rng?: () => number }) {
    this.difficulty = opts.difficulty;
    this.rng = opts.rng ?? Math.random;
    this.playerTeam = playerTeam;
    this.botTeam = botTeam;
    // Always pin a seed so the loss-analysis replay is deterministic (same rolls).
    this.seed = opts.seed ?? [Math.floor(this.rng() * 0x10000), Math.floor(this.rng() * 0x10000), Math.floor(this.rng() * 0x10000), Math.floor(this.rng() * 0x10000)];
    // The bot's display name shows in the action log ("Ultra Ball Trainer sent
    // out X"); the snapshot winner is normalised to 'You'/'Bot' for the UI.
    this.battle = createBattle(playerTeam, botTeam, { p1Name: 'You', p2Name: TRAINER_NAME[opts.difficulty], seed: this.seed });
    // NOTE: team preview is now interactive — the UI calls submitTeamPreview().
  }

  /** True while the battle is waiting for the bring-4 team-preview selection. */
  inTeamPreview(): boolean {
    return this.battle.requestState === 'teampreview';
  }

  /** The player's full 6 for the team-preview screen. */
  getTeamPreview(): { name: string; species: string }[] {
    return this.battle.p1.pokemon.map((p) => ({ name: p.name, species: p.species.name }));
  }

  /**
   * Submit the bring-4 selection. `order` is 1-based team positions; the first
   * two are the leads (order matters). The bot brings a reasonable 4.
   */
  submitTeamPreview(order: number[], botOrderOverride?: number[]): void {
    if (!this.inTeamPreview()) return;
    const playerChoice = `team ${order.join('')}`;
    const botOrder = botOrderOverride ?? this.pickBotTeam();
    this.playerPreviewOrder = order;
    this.botPreviewOrder = botOrder;
    try {
      this.battle.makeChoices(playerChoice, `team ${botOrder.join('')}`);
    } catch (e) {
      console.error('[sim] team preview failed', e);
    }
  }

  /** Bot's bring-4 + lead order, difficulty-gated — the same tiering as the
   *  per-turn play. Master Ball / Champion run the FULL matchup-aware game plan
   *  (`planBring`: readiness modes, win-condition, weather-core synergy — the same
   *  bring the Arena uses), so the top-tier bots pick the competitively-correct
   *  four here in Simulate too. Lower tiers stay greedy (`pickBring`, Poké Ball
   *  semi-random) so the ladder is monotonic and weaker trainers bring naively. */
  private pickBotTeam(): number[] {
    if (this.difficulty === 'masterball' || this.difficulty === 'champion') {
      return planBring(this.battle.p2.pokemon, this.battle.p1.pokemon, this.bringCount);
    }
    return pickBring(this.battle.p2.pokemon, this.battle.p1.pokemon, this.difficulty, this.bringCount, this.rng);
  }

  /** Raw Showdown protocol produced since the last drain — for live streaming
   *  into the forked renderer (battle.add per line). */
  drainProtocol(): string[] {
    const lines = this.battle.log.slice(this.protocolIndex);
    this.protocolIndex = this.battle.log.length;
    // Drop @pkmn/sim's caught-error `|message|` noise (e.g. "Parent event:
    // ModifySpA" from a Blaze/Torrent stat read) so the renderer never shows it.
    return stripEngineErrorLines(lines);
  }

  /** Raw Showdown protocol emitted so far (the same `|...|` lines the forked
   *  Showdown renderer consumes via battle.add()). */
  getFullProtocol(): string[] {
    return stripEngineErrorLines(this.battle.log.slice());
  }

  /** Alive (true) / fainted (false) status of each BROUGHT Pokémon per side.
   *  The sim is the source of truth (exactly the 4 picked), unlike the renderer
   *  whose roster still lists all 6 from team preview. */
  /** Per-slot roster status for the Champions-style dots: the brought Pokémon
   *  (alive/fainted) first, then the not-brought ones as 'benched' grey dots. */
  getRoster(): { mine: RosterDot[]; foe: RosterDot[] } {
    const side = (s: Side, teamSize: number): RosterDot[] => {
      const brought: RosterDot[] = s.pokemon.map((p) => (p.fainted ? 'fainted' : 'alive'));
      const benched: RosterDot[] = Array(Math.max(0, teamSize - brought.length)).fill('benched');
      return [...brought, ...benched];
    };
    return { mine: side(this.battle.p1, this.playerTeam.length), foe: side(this.battle.p2, this.botTeam.length) };
  }

  /** What we currently KNOW about the opponent's brought Pokémon — species,
   *  whether it's fainted/active, and which of its moves it has revealed (used).
   *  Updates live as the game progresses; powers the opponent-team popup. */
  getFoeKnown(): FoeKnown[] {
    const active = new Set(this.battle.p2.active.filter(Boolean));
    return this.battle.p2.pokemon.map((p) => ({
      species: p.species.name,
      fainted: p.fainted,
      active: active.has(p),
      // Even with open team sheets, you don't learn which 4 they BROUGHT until
      // each is shown — sent out (active now / has been active) or fainted.
      revealed: active.has(p) || p.fainted || (p.activeTurns ?? 0) > 0,
      revealedMoves: p.moveSlots.filter((m) => (m.maxpp ?? 0) > 0 && (m.pp ?? 0) < (m.maxpp ?? 0)).map((m) => m.move),
    }));
  }

  /**
   * Practice hints for the current decision: per-move damage estimates vs each
   * foe, the speed picture, and the move the bot would pick in your shoes.
   * Uses the fast sim-based damage estimate (instant; ~roll-average %).
   */
  getHints(openSheets = true): BattleHints | null {
    if (this.inTeamPreview() || this.battle.ended) return null;
    const me = this.battle.p1;
    const foe = this.battle.p2;
    const req = me.activeRequest as RequestShape | undefined;
    const liveFoes = foe.active
      .map((p, i) => ({ p, i }))
      .filter((x) => x.p && x.p.hp > 0);
    const liveMine = me.active.map((p, i) => ({ p, i })).filter((x) => x.p && x.p.hp > 0);

    const SPREAD = new Set(['allAdjacent', 'allAdjacentFoes']);

    // Speed: YOUR actives use their real speed; the OPPONENT's is shown at its
    // FASTEST possible (max stat points + boosting nature) as a reference tier —
    // open sheets don't reveal their spread, so you only know the ceiling.
    // Choice Scarf / weather-speed / Tailwind / paralysis are then applied.
    const weatherId = String(this.battle.field.weather || '');
    const w = { rain: /rain|primordial/.test(weatherId), sun: /sun|desolate/.test(weatherId), sand: /sand/.test(weatherId), snow: /snow|hail/.test(weatherId) };
    const WEATHER_SPE: Record<string, keyof typeof w> = { swiftswim: 'rain', chlorophyll: 'sun', sandrush: 'sand', slushrush: 'snow' };
    // Max Speed at L50: 31 IV, 252 EV (63), positive nature.
    const maxSpeedStat = (base: number) => Math.floor((Math.floor((2 * base + 31 + 63) * 50 / 100) + 5) * 1.1);
    const effSpeed = (p: { getStat: (s: 'spe') => number; ability?: string; item?: string; status: string; species: { baseStats: { spe: number } } }, side: Side, useMax: boolean): { spe: number; mod?: string } => {
      let s = useMax ? maxSpeedStat(p.species.baseStats.spe) : p.getStat('spe');
      const ab = String(p.ability || ''); const item = String(p.item || ''); const mods: string[] = [];
      if (item === 'choicescarf') { s = Math.floor(s * 1.5); mods.push('Scarf'); }
      const wk = WEATHER_SPE[ab]; if (wk && w[wk]) { s = Math.floor(s * 2); mods.push(wk); }
      if (side.sideConditions['tailwind']) { s = Math.floor(s * 2); mods.push('TW'); }
      if (p.status === 'par' && ab !== 'quickfeet') { s = Math.floor(s * 0.5); mods.push('par'); }
      return { spe: s, mod: mods.length ? mods.join('+') : undefined };
    };

    const actives: HintActive[] = [];
    me.active.forEach((mon, slot) => {
      if (!mon || mon.hp <= 0) return;
      const activeReq = req?.active?.[slot];
      const moves: HintMove[] = (activeReq?.moves ?? []).map((m) => {
        const mv = this.battle.dex.moves.get(m.id);
        const spread = SPREAD.has(mv?.target ?? '');
        const vs = liveFoes.map(({ p, i }) => {
          const { min, max } = calcHintRange(mon, p, m.id, spread);
          const hpPct = p.maxhp ? (p.hp / p.maxhp) * 100 : 100;
          return { foeSlot: i, min, max, ko: max >= hpPct };
        });
        return { name: m.move, type: mv?.type, status: mv?.category === 'Status', vs };
      });
      const es = effSpeed(mon, me, false); // your own real speed
      actives.push({ slot, name: mon.name, speed: es.spe, speedMod: es.mod, moves });
    });

    const foes = liveFoes.map(({ p, i }) => { const es = effSpeed(p, foe, true); return { slot: i, name: p.name, species: p.species.name, speed: es.spe, speedMod: es.mod }; });

    // Defense block — each live foe's damaging moves vs YOUR actives. Only on
    // open sheets (otherwise you don't know their full moveset).
    const foeThreats: HintFoeThreat[] | undefined = openSheets
      ? liveFoes.map(({ p, i }) => ({
          slot: i, name: p.name, species: p.species.name,
          moves: (p.moveSlots ?? []).map((ms) => {
            const mv = this.battle.dex.moves.get(ms.id);
            if (!mv || mv.category === 'Status') return null;
            const spread = SPREAD.has(mv.target ?? '');
            const vs = liveMine.map(({ p: mine, i: mySlot }) => {
              const { min, max } = calcHintRange(p, mine, ms.id, spread);
              const hpPct = mine.maxhp ? (mine.hp / mine.maxhp) * 100 : 100;
              return { mySlot, min, max, ko: max >= hpPct };
            });
            return { name: mv.name, type: mv.type, vs };
          }).filter((m): m is NonNullable<typeof m> => m !== null),
        }))
      : undefined;

    // What the bot would do as YOU (perfect-info advice) — for BOTH your actives.
    let suggestion: string | null = null;
    let concept: Concept | null = null;
    try {
      const advice = chooseAction(this.battle, 'p1', 'masterball', this.rng);
      if (advice) {
        concept = classifyTurn(advice.action.slots as ConceptSlot[]);
        const parts = advice.action.slots.map((a) => {
          const mon = me.active[a.slot];
          if (!mon || mon.hp <= 0) return null;
          if (a.kind === 'switch') { const inc = me.pokemon[(a.switchTo ?? 1) - 1]; return `${mon.name} → ${inc?.species.name ?? 'switch'}`; }
          if (a.kind === 'move' && a.moveId) {
            const mv = this.battle.dex.moves.get(a.moveId);
            const tgt = a.targetFoe != null ? foe.active[a.targetFoe] : null;
            let pct = '';
            if (tgt && mv?.category !== 'Status') { const { max } = calcHintRange(mon, tgt, a.moveId, false); pct = ` (~${Math.round(max)}%)`; }
            return `${mon.name}: ${mv?.name ?? a.moveName ?? 'move'}${tgt ? ` → ${tgt.name}${pct}` : ''}`;
          }
          return null;
        }).filter(Boolean);
        if (parts.length) suggestion = parts.join('   +   ');
      }
    } catch { /* ignore */ }

    return { actives, foes, foeThreats, suggestion, concept };
  }

  /** Team-preview matchup help: for each of your 6, how many of the opponent's
   *  Pokémon it can OHKO and how many can OHKO it, plus a suggested 4 to bring. */
  getPreviewHints(): PreviewHints | null {
    if (!this.inTeamPreview()) return null;
    const mine = this.battle.p1.pokemon;
    const foes = this.battle.p2.pokemon;
    const bestDmg = (atk: typeof mine[number], def: typeof mine[number]) => {
      let best = 0;
      for (const ms of atk.moveSlots ?? []) best = Math.max(best, calcHintRange(atk, def, ms.id, false).max);
      return best;
    };
    const mons: PreviewMon[] = mine.map((p) => {
      let kos = 0, threatenedBy = 0;
      for (const f of foes) {
        if (bestDmg(p, f) >= 100) kos++;
        if (bestDmg(f, p) >= 100) threatenedBy++;
      }
      return { species: p.species.name, name: p.name, kos, threatenedBy, speed: p.getStat('spe'), total: foes.length };
    });
    const suggested = [...mons]
      .sort((a, b) => (b.kos - b.threatenedBy) - (a.kos - a.threatenedBy) || b.speed - a.speed)
      .slice(0, this.bringCount)
      .map((m) => m.species);
    return { mons, suggested };
  }

  /** Full structured record of the battle so far — for DB persistence. */
  getRecord(): BattleRecord {
    return {
      difficulty: this.difficulty,
      playerTeam: this.playerTeam,
      botTeam: this.botTeam,
      turns: this.history,
      winner: this.battle.winner === 'You' ? 'You' : this.battle.winner ? 'Bot' : null,
      turnCount: this.battle.turn,
    };
  }

  setDifficulty(d: Difficulty) { this.difficulty = d; }

  /** Post-game: when the player LOST, was there a path to victory? Re-run the
   *  exact game (same seed, same brought teams) with OPTIMAL play (Champion) on
   *  the player's side while the OPPONENT REPLAYS its recorded moves. If optimal
   *  play wins, there was a way through — report the first turn it diverged. */
  analyzeLoss(): LossAnalysis | null {
    if (!this.battle.winner || this.battle.winner === 'You') return null; // only on a loss
    try {
      const sim = createBattle(this.playerTeam, this.botTeam, { p1Name: 'You', p2Name: 'Bot', seed: this.seed });
      if (sim.requestState === 'teampreview') {
        sim.makeChoices(`team ${this.playerPreviewOrder.join('')}`, `team ${this.botPreviewOrder.join('')}`);
      }
      let keyTurn: number | null = null, yourMove: string | null = null, betterMove: string | null = null;
      for (const t of this.history) {
        if (sim.winner) break;
        const oppReq = sim.p2.activeRequest as RequestShape | undefined;
        const oppChoice = !oppReq || oppReq.wait ? '' : t.botChoice;
        const userReq = sim.p1.activeRequest as RequestShape | undefined;
        let userChoice = '';
        if (userReq && !userReq.wait) {
          const dec = chooseAction(sim, 'p1', 'champion', this.rng, oppChoice || null);
          userChoice = dec?.action.choice ?? 'default';
          if (keyTurn === null) {
            const mine = this.humanizeP1Choice(sim, t.playerChoice);
            const better = this.humanizeP1Choice(sim, userChoice);
            if (mine && better && mine !== better) { keyTurn = sim.turn; yourMove = mine; betterMove = better; }
          }
        }
        try { sim.makeChoices(userChoice, oppChoice); }
        catch { try { sim.makeChoices(userChoice || 'default', 'default'); } catch { break; } }
      }
      const won = sim.winner === 'You';
      // The action log of the WINNING line (optimal play vs the same opp moves),
      // tagged with turns — shown as the "path to victory" reference.
      let winLog: { turn: number; text: string }[] | undefined;
      if (won) {
        // The player is always p1 here, so narrate from p1's perspective. Each
        // narrated line already carries its turn number.
        winLog = narrateProtocol((sim as unknown as { log: string[] }).log || [], 'p1')
          .filter((l) => l.text.trim())
          .map((l) => ({ turn: l.turn, text: l.text }));
      }
      return { winnable: won, keyTurn, yourMove, betterMove, winLog };
    } catch {
      return null;
    }
  }

  /** Resolve a raw p1 choice string ("move 1 2, switch 3") into ConceptSlots
   *  against `this.battle`'s CURRENT state (call before makeChoices advances). */
  private parseP1Concepts(choice: string): ConceptSlot[] {
    return choice.split(',').map((raw, i): ConceptSlot | null => {
      const frag = raw.trim();
      const mon = this.battle.p1.active[i];
      const mv = frag.match(/^move (\d+)(?:\s+(-?\d+))?/);
      if (mv) {
        const moveId = mon?.moveSlots[Number(mv[1]) - 1]?.id;
        // Positive target token => a foe slot (1-based). Negative => an ally.
        const tgt = mv[2] != null ? Number(mv[2]) : null;
        const targetFoe = tgt != null && tgt > 0 ? tgt - 1 : null;
        return { kind: 'move', moveId, targetFoe };
      }
      if (/^switch /.test(frag)) return { kind: 'switch' };
      return null;
    }).filter((s): s is ConceptSlot => s !== null);
  }

  /** Post-game concept recap in guide language. Builds on the loss-analysis:
   *  on a win it names what carried (setup, speed control, priority, focus fire,
   *  a key KO); on a loss it names the main concept the optimal line used that
   *  you missed, with a guide link. 1-3 short lines. Null before the game ends. */
  concludeRecap(loss?: LossAnalysis | null): ConceptRecap | null {
    if (!this.battle.ended) return null;
    const won = this.battle.winner === 'You';
    if (won) return this.winRecap();
    return this.lossRecap(loss ?? null);
  }

  private winRecap(): ConceptRecap {
    // Tally the concepts the player leaned on across the game.
    const counts = new Map<string, number>();
    for (const t of this.history) if (t.playerConcept) counts.set(t.playerConcept, (counts.get(t.playerConcept) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    // A decisive close: did a priority move land the final KO?
    const kos = this.history.filter((t) => t.log.some((l) => l.includes('fainted'))).length;

    const lines: string[] = ['You closed it out — nice game.'];
    let concept: Concept | null = null;
    if (top) {
      concept = this.conceptByLabel(top);
      const drivers: Record<string, string> = {
        'Speed control': 'Your speed control set the tempo — you moved first when it mattered.',
        'Focus fire': 'Focusing both attackers on one target got clean KOs.',
        'Fake Out': 'Fake Out kept denying their turns and bought you tempo.',
        'Setup': 'Setting up behind protection snowballed the game.',
        'Priority': 'Priority let you strike first and finish weakened foes.',
        'Redirection': 'Redirection kept your key threats safe to keep swinging.',
        'Status': 'Status crippled their answers and opened the game up.',
        'Pivot': 'Pivoting kept you in good matchups all game.',
        'Protect': 'Well-timed Protects scouted their plays and stalled damage.',
      };
      if (drivers[top]) lines.push(drivers[top]);
    } else if (kos >= 2) {
      lines.push('Trading efficiently and hitting the right KOs carried it.');
    }
    return { won: true, lines: lines.slice(0, 3), concept };
  }

  private lossRecap(loss: LossAnalysis | null): ConceptRecap {
    // The optimal winning line's better move names the concept you missed.
    if (loss?.winnable && loss.betterMove) {
      const concept = this.conceptFromHumanMove(loss.betterMove);
      const lines: string[] = ['So close — this one was winnable.'];
      if (loss.keyTurn) lines.push(`Turn ${loss.keyTurn} was the swing.`);
      lines.push(concept ? `The winning line leaned on ${concept.label.toLowerCase()} — ${concept.why}.` : 'A tighter line there flips the result.');
      return { won: false, lines: lines.slice(0, 3), concept };
    }
    if (loss?.winnable) {
      return { won: false, lines: ['So close — tighter play this game flips it.', 'Review the path to victory below for the swing turns.'], concept: null };
    }
    // Not winnable vs these exact moves — point at the teambuilding fix.
    return {
      won: false,
      lines: ['Tough matchup — even optimal play loses to their exact moves here.', 'A different lead or answer to their plan is the fix.'],
      concept: this.conceptByLabel('Speed control'),
    };
  }

  /** Best-effort concept from a humanized move line ("X used Tailwind"). */
  private conceptFromHumanMove(human: string): Concept | null {
    const used = human.match(/used ([^+]+)/);
    if (used) { const c = conceptForMove(used[1].trim()); if (c) return c; }
    if (/→/.test(human)) return { label: 'Pivot', why: 'swap out on your terms', guideSlug: 'battle-control-ultra-ball' };
    return null;
  }

  /** A representative Concept for a tallied label (reuses the classifier's map). */
  private conceptByLabel(label: string): Concept | null {
    const REP: Record<string, string> = {
      'Fake Out': 'fakeout', 'Speed control': 'tailwind', 'Redirection': 'ragepowder',
      'Setup': 'swordsdance', 'Priority': 'suckerpunch', 'Pivot': 'uturn',
      'Status': 'willowisp', 'Protect': 'protect',
    };
    if (label === 'Focus fire') return { label: 'Focus fire', why: 'both attackers on one target', guideSlug: 'battle-toolkit-great-ball' };
    return REP[label] ? conceptForMove(REP[label]) : null;
  }

  /** Human-readable form of a p1 choice string in `battle`'s current state,
   *  e.g. "Talonflame used Brave Bird + Dragapult → Kingambit". */
  private humanizeP1Choice(battle: Battle, choice: string): string {
    return choice.split(',').map((raw, i) => {
      const frag = raw.trim();
      const mon = battle.p1.active[i];
      if (!mon) return '';
      const mv = frag.match(/^move (\d+)/);
      if (mv) return `${mon.name} used ${mon.moveSlots[Number(mv[1]) - 1]?.move ?? 'a move'}`;
      const sw = frag.match(/^switch (\d+)/);
      if (sw) return `${mon.name} → ${battle.p1.pokemon[Number(sw[1]) - 1]?.species.name ?? '?'}`;
      return '';
    }).filter(Boolean).join(' + ');
  }

  private foeName(foeSlot: number | null | undefined): string {
    if (foeSlot == null) return '';
    const p = this.battle.p2.active[foeSlot];
    return p ? p.name : '';
  }
  private allyName(allySlot: number | null | undefined): string {
    if (allySlot == null) return '';
    const p = this.battle.p1.active[allySlot];
    return p ? p.name : '';
  }

  private labelFor(a: SlotAction): Pick<PlayerOption, 'label' | 'sub' | 'moveType' | 'moveCategory' | 'movePower' | 'switchSpecies'> {
    if (a.kind === 'switch') {
      const p = this.battle.p1.pokemon[(a.switchTo ?? 1) - 1];
      return { label: `Switch → ${p ? p.name : '?'}`, switchSpecies: p?.species.name };
    }
    if (a.kind === 'pass') return { label: 'Pass' };
    const target = a.targetFoe != null ? ` → ${this.foeName(a.targetFoe)}`
      : a.targetAlly != null ? ` → ${this.allyName(a.targetAlly)} (ally)` : '';
    const mv = a.moveId ? this.battle.dex.moves.get(a.moveId) : undefined;
    return {
      label: `${a.moveName}${target}`,
      sub: a.mega ? 'Mega Evolve' : undefined,
      moveType: mv?.type,
      moveCategory: mv?.category as PlayerOption['moveCategory'],
      movePower: mv?.basePower,
    };
  }

  /** Build the player's required choices for the current request. */
  private playerChoices(): PlayerSlotChoice[] {
    const side = this.battle.p1;
    const req = side.activeRequest as RequestShape | undefined;
    if (!req || req.wait) return [];
    const isSwitch = Array.isArray(req.forceSwitch);
    const out: PlayerSlotChoice[] = [];

    side.active.forEach((mon, slot) => {
      if (isSwitch) {
        if (!req.forceSwitch?.[slot]) return; // only fainted slots choose
        const acts = enumerateSlotActions(side, slot, { moves: [] }, true);
        out.push({ slot, name: mon ? mon.name : `Slot ${slot + 1}`, species: mon?.species.name ?? '', options: acts.map((a) => ({ ...a, ...this.labelFor(a) })) });
      } else {
        if (!mon || mon.fainted || mon.hp <= 0) return;
        const activeReq = req.active?.[slot];
        if (!activeReq) return;
        const acts = enumerateSlotActions(side, slot, activeReq, false);
        out.push({ slot, name: mon.name, species: mon.species.name, options: acts.map((a) => ({ ...a, ...this.labelFor(a) })) });
      }
    });
    return out;
  }

  snapshot(): BattleSnapshot {
    const ended = this.battle.ended;
    const req = this.battle.p1.activeRequest as RequestShape | undefined;
    const isSwitch = !!req && Array.isArray(req.forceSwitch);
    const newLog = this.drainLog();
    return {
      turn: this.battle.turn,
      phase: ended ? 'ended' : this.inTeamPreview() ? 'teampreview' : isSwitch ? 'switch' : 'choose',
      winner: this.battle.winner === 'You' ? 'You' : this.battle.winner ? 'Bot' : null,
      playerChoices: ended ? [] : this.playerChoices(),
      myRoster: this.battle.p1.pokemon.map((p, i) => ({
        species: p.species.name,
        name: p.name,
        fainted: !!p.fainted || p.hp <= 0,
        active: !!p.isActive,
        hp: p.hp,
        maxhp: p.maxhp,
        status: p.status || '',
        switchPos: !p.isActive && !p.fainted && p.hp > 0 ? i + 1 : null,
      })),
      myActives: readActives(this.battle.p1),
      foeActives: readActives(this.battle.p2),
      myBench: readBench(this.battle.p1),
      foeBench: readBench(this.battle.p2),
      field: readField(this.battle),
      newLog,
      botNote: this.lastBotNote,
    };
  }

  /** Does the player need to make any choice right now? */
  playerMustAct(): boolean {
    return this.playerChoices().length > 0;
  }

  /**
   * Submit the player's choice fragments (one per slot needing a choice, in the
   * order given by snapshot().playerChoices). Computes the bot's reply, advances
   * the engine, and returns the next snapshot.
   */
  submit(playerFragments: string[], botOverride?: string): BattleSnapshot {
    if (this.battle.ended) return this.snapshot();
    const playerChoice = playerFragments.filter(Boolean).join(', ');
    const turnAtChoice = this.battle.turn;

    // Bot side: only act if it has a live request this step. `botOverride` lets
    // a scripted clip drive BOTH sides deterministically (no AI involved).
    const botReq = this.battle.p2.activeRequest as RequestShape | undefined;
    let botChoice = '';
    if (botReq && !botReq.wait) {
      if (botOverride !== undefined) {
        botChoice = botOverride || 'default';
      } else {
        let decision = null;
        try {
          decision = chooseAction(this.battle, 'p2', this.difficulty, this.rng, playerChoice || null);
        } catch (e) {
          console.error('[sim] bot decision failed, using default', e);
        }
        botChoice = decision?.action.choice ?? 'default';
        this.lastBotNote = decision?.reasons.length ? decision.reasons.slice(0, 2).join(' · ') : null;
      }
    }

    const p1c = this.battle.p1.activeRequest && !(this.battle.p1.activeRequest as RequestShape).wait ? (playerChoice || 'default') : '';
    // Classify what the player did THIS turn while the state still matches the
    // choice (moveSlots resolve correctly) — for the post-game concept recap.
    const playerConcept = playerChoice ? classifyTurn(this.parseP1Concepts(playerChoice))?.label ?? null : null;
    const logStart = this.battle.log.length;
    try {
      this.battle.makeChoices(p1c, botChoice);
    } catch {
      // A side handed the engine a choice it rejected. Don't leave the turn
      // un-advanced (which strands the player on this turn with "an error") —
      // keep the player's move and default the bot, then fall back to all-default.
      try { this.battle.makeChoices(p1c || 'default', 'default'); }
      catch { try { this.battle.makeChoices('default', 'default'); } catch { /* truly un-advanceable */ } }
    }
    // Record this decision point for later analysis (raw choices + log slice).
    this.history.push({
      turn: turnAtChoice,
      playerChoice: playerChoice || '(auto)',
      botChoice: botChoice || '(none)',
      botReason: this.lastBotNote,
      log: narrateToStrings(stripEngineErrorLines(this.battle.log.slice(logStart)), 'p1'),
      playerConcept,
    });
    // Auto-advance ONLY while the player side is genuinely waiting (no request)
    // but the bot still owes a choice — e.g. the bot must replace a fainted mon.
    // We must never pass '' for a p1 that has a live request: with
    // strictChoices:false the engine would auto-pick real moves for the player.
    let guard = 0;
    while (!this.battle.ended && guard++ < 20) {
      const p1Req = this.battle.p1.activeRequest as RequestShape | undefined;
      const p1Waiting = !p1Req || p1Req.wait === true;
      if (!p1Waiting) break; // player must act — hand control back to the UI
      const bReq = this.battle.p2.activeRequest as RequestShape | undefined;
      if (!bReq || bReq.wait) break; // nobody owes a choice
      // Guard the bot decision: a throw here used to bubble up through submit() and
      // strand the live battle mid-turn. Fall back to 'default' so it advances.
      let d = null;
      try { d = chooseAction(this.battle, 'p2', this.difficulty, this.rng, null); } catch { /* use default below */ }
      try { this.battle.makeChoices('', d?.action.choice ?? 'default'); } catch { break; }
    }
    return this.snapshot();
  }

  private drainLog(): string[] {
    const lines = this.battle.log.slice(this.logIndex);
    this.logIndex = this.battle.log.length;
    // Human is always p1 in Simulate Mode → narrate from p1's perspective.
    // Strip engine-internal caught-error `|message|` lines first (see narrate.ts).
    return narrateToStrings(stripEngineErrorLines(lines), 'p1');
  }
}

// The protocol → display-text narration now lives in the shared `./narrate`
// module (Showdown's official LogFormatter), used by both Simulate Mode (here)
// and /arena's battle replay — one narration code path, no duplication.
