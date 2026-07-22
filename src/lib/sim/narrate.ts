// Shared, framework-agnostic battle narrator.
//
// TEXT GENERATION uses Showdown's OFFICIAL log-text formatter (`@pkmn/view`'s
// `LogFormatter`, which re-exports Showdown's `battle-text` templates). We feed
// EVERY protocol line, in order, into one stateful `LogFormatter` — so narration
// (Trace copies, Armor Tail / Queenly Majesty blocks, Intimidate, crits, faints,
// "your" vs "the opposing", …) is correct by construction rather than re-derived
// by hand. This is the ONE narration code path shared by both /arena's battle
// replay (`arena-battle-log.tsx`) and /simulate's live action-log / captions
// (`battle-controller.ts` → `narrateToStrings`).
//
// We keep only the structural bits for callers to layer on top: each line carries
// its turn number (0 = pre-turn-1 leads), the acting-mon ident + resolved forme
// (for a sprite icon), an HP% (baked into the text and exposed separately), and a
// colour tone. The engine (`@pkmn/sim`) stays the source of game truth — this
// only turns its protocol log into display text.

import { LogFormatter } from '@pkmn/view';
import { Protocol } from '@pkmn/protocol';

export type Tone = 'plain' | 'faint' | 'crit' | 'super' | 'resist' | 'mega' | 'field';

/** One narrated event: the official formatter's (cleaned) text plus the structure
 *  a UI needs to render it — turn group, acting-mon icon, HP%, and colour tone. */
export interface NarratedLine {
  /** Turn this event belongs to. 0 = the lead switch-ins before turn 1. */
  turn: number;
  /** Official (cleaned) narration text, with an HP% suffix on damage/heal. */
  text: string;
  /** Raw acting-mon ident from the line, e.g. "p2a: Kingambit" (absent on field lines). */
  ident?: string;
  /** Resolved acting forme, e.g. "Rotom-Wash" (for the sprite icon). */
  species?: string;
  /** HP% remaining after a -damage/-heal line (also appended to `text`). */
  hpPct?: number;
  /** Colour tone for the line type. */
  tone: Tone;
  /** Protocol message type ('move' | 'switch' | '-damage' | …) — lets callers
   *  detect leads / switch-ins without re-parsing. */
  kind: string;
}

// "p1a: Incineroar" -> "Incineroar"
function nick(ident: string): string {
  const i = ident.indexOf(':');
  return i >= 0 ? ident.slice(i + 1).trim() : ident;
}
// The physical slot of a mon ident: "p1a: Rotom" -> "p1a". Constant across a
// switch (unlike the nickname-bearing full ident), so it keys slot occupancy.
function slotOf(ident: string): string {
  const i = ident.indexOf(':');
  return i >= 0 ? ident.slice(0, i).trim() : ident.trim();
}
// A mon ident at the head of a protocol line ("p2b: Kingambit"), or '' for
// field/side/weather lines that carry no acting mon.
function identOf(parts: string[]): string {
  const cand = parts[2] || '';
  return /^p[1-4][a-c]:\s/.test(cand) ? cand : '';
}
// Percent HP from a protocol HP field: "80/177" -> 45, "0 fnt" -> 0, else null.
function hpPctOf(raw: string | undefined): number | null {
  if (!raw) return null;
  const first = raw.split(' ')[0];
  if (first.includes('/')) {
    const [a, b] = first.split('/').map(Number);
    if (b > 0) return Math.max(0, Math.round((a / b) * 100));
  }
  if (first === '0') return 0;
  return null;
}
// Clean one text segment from the formatter: strip **bold** markup, trim, and drop
// a single wrapping "( … )" (the formatter parenthesises minor damage lines). The
// icon + colour carry the emphasis the markup encoded, so plain text is enough.
function cleanSeg(seg: string): string {
  let s = seg.replace(/\*\*(.+?)\*\*/g, '$1').trim();
  if (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1).trim();
  return s;
}
// Colour tone for a protocol line type.
function toneOf(type: string): Tone {
  switch (type) {
    case 'faint': return 'faint';
    case '-crit': return 'crit';
    case '-supereffective': return 'super';
    case '-resisted': case '-immune': return 'resist';
    case '-mega': return 'mega';
    case '-weather': case '-fieldstart': case '-fieldend': case '-sidestart': case '-sideend': return 'field';
    default: return 'plain';
  }
}
// Minimal readable fallback for a line whose template threw or is missing (some
// Champions-custom abilities / mega formes have no Showdown text template). Better
// a plain sentence than a raw protocol dump — or nothing at all.
function fallbackText(type: string, parts: string[]): string {
  const name = parts[2] ? nick(parts[2]) : '';
  switch (type) {
    case 'move': return `${name} used ${parts[3]}!`;
    case 'switch': case 'drag': return `${name} appeared!`;
    case 'faint': return `${name} fainted!`;
    case '-mega': return `${name} Mega Evolved!`;
    case '-ability': return `${name}: ${nick(parts[3] || '')}!`;
    default: return '';
  }
}

/**
 * Narrate a raw Showdown protocol log with Showdown's official formatter, from a
 * given side's perspective ('p1' says "your"/"Go!" for p1's side, "the opposing"
 * for p2's, and vice-versa). One stateful {@link LogFormatter} is fed EVERY line
 * in order (it tracks switch-ins, nicknames, active mons, weather, …), and its
 * per-line text is what we return, tagged with turn, acting-mon, HP%, and tone.
 *
 * `|split|` pairs (private exact-HP + public hidden view) are collapsed to the
 * private line before formatting, so callers can pass a raw `battle.log` slice
 * directly (Arena's stored logs are already split-deduped — a harmless no-op).
 */
export function narrateProtocol(rawLines: string[], perspective: 'p1' | 'p2'): NarratedLine[] {
  // Collapse |split| pairs: keep the private (exact-HP) line, drop the marker and
  // the duplicate public view. (No-op when the log was captured already deduped.)
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i].startsWith('|split|')) {
      if (rawLines[i + 1] != null) lines.push(rawLines[i + 1]);
      i += 2; // skip private (consumed) + public (duplicate)
      continue;
    }
    lines.push(rawLines[i]);
  }

  // 'p1' | 'p2' perspective → the formatter says "your" for that side and "the
  // opposing" for the other. Name the opposing trainer "Opp" and ours "You" so
  // switch-ins read "Opp sent out Farigiraf!" / "Go! Rotom!".
  const fmt = new LogFormatter(perspective);
  const other = perspective === 'p1' ? 'p2' : 'p1';
  (fmt as unknown as Record<string, string>)[perspective] = 'You';
  (fmt as unknown as Record<string, string>)[other] = 'Opp';

  const out: NarratedLine[] = [];
  let curTurn = 0;
  // Track the current occupant of each slot ident → its full species forme, so an
  // icon on a later |move|/|-damage| line uses the right sprite (e.g. Rotom-Wash,
  // not base Rotom). Names == species in our teams, so nick() is a safe default.
  const speciesAt = new Map<string, string>();
  // Live occupant species keyed by physical SLOT ('p1a', 'p2b', …) — a mon's full
  // ident carries its nickname ("p1a: Rotom"), so a pivot's incoming ident differs
  // from the outgoing one; the bare slot is what stays constant across a switch.
  const slotOccupant = new Map<string, string>();
  // Slots whose occupant just fainted — the NEXT |switch| into such a slot is a
  // forced replacement (no "withdrew" line), and the mark is then consumed.
  const faintedAt = new Set<string>();
  let lastKey = '';

  for (const line of lines) {
    if (!line.startsWith('|')) continue;
    const parts = line.split('|');
    const type = parts[1];

    // Official text for this line (stateful — must run for EVERY line, even ones we
    // don't render, so switch/nickname tracking stays consistent). Never throws.
    let raw = '';
    try {
      const { args, kwArgs } = Protocol.parseBattleLine(line);
      raw = fmt.formatText(args, kwArgs);
    } catch {
      raw = fallbackText(type, parts);
    }

    // Turn boundary: advance the counter; the formatter already advanced its own.
    if (type === 'turn') {
      curTurn = Number(parts[2]) || curTurn + 1;
      continue;
    }

    // A faint marks its SLOT so the NEXT switch into it reads as a forced
    // replacement (see below) rather than a voluntary pivot.
    if (type === 'faint') faintedAt.add(slotOf(parts[2]));

    // Track species per slot from switch-ins (for the acting-mon icon / leads).
    if (type === 'switch' || type === 'drag') {
      const ident = parts[2];
      const slot = slotOf(ident);
      const outgoing = slotOccupant.get(slot);
      const wasForced = faintedAt.delete(slot); // consume any faint mark on this slot
      // Voluntary pivot: a |switch| replacing a still-LIVE occupant (U-turn /
      // Parting Shot / manual switch). Emit a perspective-aware switch-OUT line
      // BEFORE the switch-in. Skip forced replacements after a faint (already
      // logged as fainting) and phazing drags (not the player's choice).
      if (type === 'switch' && outgoing && !wasForced) {
        const who = slot.slice(0, 2) === perspective ? 'You' : 'Opp';
        out.push({
          turn: curTurn,
          text: `${who} withdrew ${outgoing}!`,
          ident,
          species: outgoing,
          tone: 'plain',
          kind: 'switchout',
        });
      }
      const species = (parts[3] || '').split(',')[0].trim() || nick(ident);
      speciesAt.set(ident, species);
      slotOccupant.set(slot, species);
    }

    // The formatter may emit several newline-separated segments for one protocol
    // line (e.g. an ability banner + its effect). Join them into one row so there
    // is one icon per action, matching a one-event-per-line layout.
    let text = raw.split('\n').map(cleanSeg).filter(Boolean).join(' ');
    if (!text) continue;

    // Append HP% on damage/heal — the official text has no number.
    let hpPct: number | undefined;
    if (type === '-damage' || type === '-heal') {
      const pct = hpPctOf(parts[3]);
      if (pct !== null) { hpPct = pct; text += ` (→${pct}%)`; }
    }

    const ident = identOf(parts);
    const species = ident ? speciesAt.get(ident) ?? nick(ident) : undefined;

    // Dedup byte-identical consecutive rows (belt-and-braces: the stored log is
    // already |split|-deduped, so this only guards genuine repeats).
    const key = `${species ?? ''}|${text}`;
    if (key === lastKey && (type === '-damage' || type === '-heal')) continue;
    lastKey = key;

    out.push({
      turn: curTurn,
      text,
      ident: ident || undefined,
      species,
      hpPct,
      tone: toneOf(type),
      kind: type,
    });
  }

  return out;
}

/**
 * Convenience: flat "one line per event" narration (the official text, HP% suffix
 * included) — for the simulate action-log / captions and any plain-string log.
 */
export function narrateToStrings(rawLines: string[], perspective: 'p1' | 'p2'): string[] {
  return narrateProtocol(rawLines, perspective).map((l) => l.text);
}

/**
 * @pkmn/sim dumps engine-internal diagnostics into the protocol as `|message|`
 * lines and continues the game, rather than aborting. Two cases we see in the
 * Simulate bot:
 *   1. A caught event-handler error (e.g. Blaze / Torrent / Overgrow / Swarm
 *      reading `this.activeMove.type` when the engine reads a stat with no active
 *      move) → `|message|Parent event: ModifySpA`.
 *   2. The event-recursion depth cap (the engine bails a >20-deep event chain) →
 *      a block of `|message|STACK LIMIT EXCEEDED` / `PLEASE REPORT IN BUG THREAD` /
 *      `Event: <id>` / `Parent event: <id>` lines.
 * Both are engine-internal noise: the game still resolves and produces a winner
 * (the recursion is capped, the error caught), but the live renderer's message bar
 * — which the app mirrors into a caption box — would show the scary text to the
 * user. Strip the whole block from any protocol we display. Normal Showdown
 * `|message|` lines never start with these tokens, so legit messages are kept.
 */
const ENGINE_ERROR_MESSAGE = /^\|message\|(STACK LIMIT EXCEEDED|LINE LIMIT EXCEEDED|PLEASE REPORT IN BUG THREAD|Event: |Parent event:|Cannot read |Cannot set |TypeError|ReferenceError|RangeError|.*\bis not a function\b|.*\bis not defined\b)/i;
export function stripEngineErrorLines(rawLines: string[]): string[] {
  return rawLines.filter((l) => !ENGINE_ERROR_MESSAGE.test(l));
}
