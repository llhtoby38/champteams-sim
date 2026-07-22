// Concept classifier: maps a bot's chosen move(s) to a plain-English VGC
// concept and the guide that teaches it. Used two ways:
//   A) HintsDrawer tags the revealed "Bot would" suggestion with the concept.
//   B) The post-game recap names what carried (or lost) the game.
//
// It reads move ids + resolved targets from the bot's chosen action, so it works
// off the same data the controller already has. All guide slugs are real (see
// deep-dives.ts + guides.ts). Reg M-B legal — only current-format examples.

/** A classified concept with its guide link and short guide-language line. */
export interface Concept {
  /** Short tag label, e.g. "Fake Out". */
  label: string;
  /** One-line "why" in guide language, e.g. "deny their turn". */
  why: string;
  /** Guide slug under /guides/<slug>. */
  guideSlug: string;
}

/** Minimal shape of a chosen slot action the classifier reads. */
export interface ConceptSlot {
  kind: 'move' | 'switch' | 'pass';
  moveId?: string;
  /** Resolved foe slot this move targets (for focus-fire / redirection reads). */
  targetFoe?: number | null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// --- concept move buckets (Reg M-B) --------------------------------------
const FAKE_OUT = new Set(['fakeout']);
const PROTECT = new Set(['protect', 'detect', 'spikyshield', 'kingsshield', 'banefulbunker', 'burningbulwark', 'silktrap']);
const SPEED_CONTROL = new Set(['tailwind', 'trickroom', 'icywind', 'electroweb', 'bleakwindstorm', 'stringshot']);
const REDIRECTION = new Set(['ragepowder', 'followme']);
const SETUP = new Set(['swordsdance', 'nastyplot', 'calmmind', 'quiverdance', 'dragondance', 'bulkup', 'irondefense', 'shellsmash', 'workup', 'howl', 'tailglow', 'victorydance']);
const PRIORITY = new Set(['suckerpunch', 'aquajet', 'bulletpunch', 'iceshard', 'machpunch', 'shadowsneak', 'extremespeed', 'vacuumwave', 'watershuriken', 'grassyglide', 'jetpunch', 'accelerock', 'quickattack']);
const PIVOT = new Set(['uturn', 'voltswitch', 'partingshot', 'flipturn', 'teleport', 'batonpass']);
const STATUS = new Set(['willowisp', 'thunderwave', 'spore', 'sleeppowder', 'toxic', 'glare', 'nuzzle', 'yawn', 'stunspore', 'poisonpowder']);

// Which guide teaches each concept (real slugs from deep-dives.ts / guides.ts).
const GUIDE = {
  fakeOut: 'fake-out',
  speedControl: 'speed-control',
  // ladder pillars
  fundamentals: 'battle-fundamentals-poke-ball',
  toolkit: 'battle-toolkit-great-ball',
  control: 'battle-control-ultra-ball',
} as const;

/** Classify a single move id into a concept, if it maps to one. */
export function conceptForMove(moveId: string): Concept | null {
  const m = norm(moveId);
  if (FAKE_OUT.has(m)) return { label: 'Fake Out', why: 'deny their turn', guideSlug: GUIDE.fakeOut };
  if (SPEED_CONTROL.has(m)) return { label: 'Speed control', why: 'flip who moves first', guideSlug: GUIDE.speedControl };
  if (REDIRECTION.has(m)) return { label: 'Redirection', why: 'pull attacks off the ally', guideSlug: GUIDE.control };
  if (SETUP.has(m)) return { label: 'Setup', why: 'boost behind cover', guideSlug: GUIDE.toolkit };
  if (PRIORITY.has(m)) return { label: 'Priority', why: 'strike first, ignore Speed', guideSlug: GUIDE.toolkit };
  if (PIVOT.has(m)) return { label: 'Pivot', why: 'swap out on your terms', guideSlug: GUIDE.control };
  if (STATUS.has(m)) return { label: 'Status', why: 'cripple a key threat', guideSlug: GUIDE.fundamentals };
  if (PROTECT.has(m)) return { label: 'Protect', why: 'scout and stall a turn', guideSlug: GUIDE.fundamentals };
  return null;
}

// Priority order when a turn contains several taggable moves (most instructive first).
const ORDER = ['Fake Out', 'Speed control', 'Redirection', 'Setup', 'Priority', 'Pivot', 'Status', 'Protect'];

/**
 * Classify the bot's whole turn into ONE headline concept, in priority order.
 * Focus fire (both actives hitting the same foe) is a cross-slot read that
 * beats any single-move tag when no marquee tag is present.
 */
export function classifyTurn(slots: ConceptSlot[]): Concept | null {
  const moveSlots = slots.filter((s) => s.kind === 'move' && s.moveId);

  // Focus fire: two damaging moves aimed at the same foe (not a shared status/
  // setup — those get their own tags). Only when neither slot is a marquee tag.
  const targeted = moveSlots.filter((s) => s.targetFoe != null);
  if (targeted.length >= 2 && targeted[0].targetFoe === targeted[1].targetFoe) {
    const anyMarquee = moveSlots.some((s) => {
      const c = conceptForMove(s.moveId!);
      return c && (c.label === 'Fake Out' || c.label === 'Setup' || c.label === 'Speed control');
    });
    if (!anyMarquee) return { label: 'Focus fire', why: 'both attackers on one target', guideSlug: GUIDE.toolkit };
  }

  // Otherwise take the highest-priority single-move concept present.
  let best: Concept | null = null;
  for (const s of moveSlots) {
    const c = conceptForMove(s.moveId!);
    if (!c) continue;
    if (!best || ORDER.indexOf(c.label) < ORDER.indexOf(best.label)) best = c;
  }
  // A pure switch (no move) reads as a pivot.
  if (!best && slots.some((s) => s.kind === 'switch')) {
    return { label: 'Pivot', why: 'swap out on your terms', guideSlug: GUIDE.control };
  }
  return best;
}
