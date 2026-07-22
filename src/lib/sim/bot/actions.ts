// Enumerate legal actions for the bot's side from the engine request.
// One SlotAction per (move, target, mega?) or switch; joint actions are the
// valid combinations across the two active slots.

import type { Side } from '@pkmn/sim';
import type { SlotAction, JointAction } from '../types';
import {
  foeTargetNum,
  allyTargetNum,
  targetKind,
  aliveFoeSlots,
  aliveAllySlots,
  switchablePositions,
} from '../engine';

interface RequestMove {
  move: string;
  id: string;
  target: string;
  disabled?: boolean;
  pp?: number;
  maxpp?: number;
}
interface RequestActive {
  moves: RequestMove[];
  canMegaEvo?: boolean;
  trapped?: boolean;
  maybeTrapped?: boolean;
}

/** All legal SlotActions for a single active slot. */
export function enumerateSlotActions(
  side: Side,
  slot: number,
  active: RequestActive,
  forceSwitch: boolean,
): SlotAction[] {
  const out: SlotAction[] = [];
  const foes = aliveFoeSlots(side.foe);
  const allies = aliveAllySlots(side, slot);
  const benchPositions = switchablePositions(side);

  // Forced replacement (current mon fainted) — only switches are legal.
  if (forceSwitch) {
    for (const pos of benchPositions) {
      out.push({ slot, kind: 'switch', choice: `switch ${pos}`, switchTo: pos });
    }
    return out;
  }

  active.moves.forEach((m, mi) => {
    if (m.disabled || (m.pp !== undefined && m.pp <= 0)) return;
    const moveNum = mi + 1; // Showdown move slots are 1-based
    const kind = targetKind(m.target);

    const pushMove = (choiceTarget: string, targetFoe: number | null, targetAlly: number | null) => {
      const base: SlotAction = {
        slot, kind: 'move', moveId: m.id, moveName: m.move,
        targetFoe, targetAlly, pp: m.pp, maxpp: m.maxpp,
        choice: `move ${moveNum}${choiceTarget ? ' ' + choiceTarget : ''}`,
      };
      out.push(base);
      if (active.canMegaEvo) {
        out.push({ ...base, mega: true, choice: `${base.choice} mega` });
      }
    };

    if (kind === 'foe') {
      for (const f of foes) pushMove(foeTargetNum(f), f, null);
      // NOTE: Showdown's "At who?" list lets a 'normal'/'any' single-target move
      // also aim at the adjacent ally, but the bot never wants to fire a damaging
      // foe-move into its own teammate (it has no Beat-Up / berry-trigger plan),
      // and enumerating that option let a mis-scored turn KO the ally (reported:
      // Mawile knocking out Grimmsnarl). So we do NOT enumerate the ally target
      // for foe-directed moves — genuinely ally-beneficial moves come through the
      // 'ally' / 'allyOrSelf' branches below.
    } else if (kind === 'ally') {
      for (const a of allies) pushMove(allyTargetNum(a), null, a);
    } else if (kind === 'allyOrSelf') {
      pushMove('', null, null); // default to self; ally variant optional later
      for (const a of allies) pushMove(allyTargetNum(a), null, a);
    } else {
      pushMove('', null, null); // self / spread / field — no target number
    }
  });

  // Switches (if not trapped).
  if (!active.trapped) {
    for (const pos of benchPositions) {
      out.push({ slot, kind: 'switch', choice: `switch ${pos}`, switchTo: pos });
    }
  }

  return out;
}

/** Build all legal joint actions (one SlotAction per active slot). */
export function enumerateJointActions(side: Side): JointAction[] {
  const req = side.activeRequest as
    | { active?: RequestActive[]; forceSwitch?: boolean[]; wait?: boolean }
    | undefined;
  if (!req || req.wait) return [];

  const numSlots = side.active.length;
  const isSwitchReq = Array.isArray(req.forceSwitch);
  const perSlot: SlotAction[][] = [];
  for (let s = 0; s < numSlots; s++) {
    const pass: SlotAction[] = [{ slot: s, kind: 'pass', choice: 'pass' }];

    // Switch request (a teammate fainted): ONLY the fainted slots choose a
    // replacement; every other slot passes — it does not get a move this turn.
    if (isSwitchReq) {
      if (req.forceSwitch![s]) {
        perSlot.push(enumerateSlotActions(side, s, { moves: [] }, true));
      } else {
        perSlot.push(pass);
      }
      continue;
    }

    // Move request. A fainted active (awaiting end-of-turn replacement) or an
    // empty slot contributes a pass — it does not act this turn.
    const activeReq = req.active?.[s];
    const mon = side.active[s];
    if (!mon || mon.fainted || mon.hp <= 0 || !activeReq) {
      perSlot.push(pass);
      continue;
    }
    const actions = enumerateSlotActions(side, s, activeReq, false);
    // Last-resort fallback (all moves disabled + trapped -> Struggle).
    perSlot.push(actions.length ? actions : [{ slot: s, kind: 'move', choice: `move 1`, moveName: 'Struggle' }]);
  }

  // Cartesian product across slots, filtering illegal combos.
  let joints: SlotAction[][] = [[]];
  for (const slotActions of perSlot) {
    const next: SlotAction[][] = [];
    for (const combo of joints) {
      for (const a of slotActions) {
        // No two slots switching to the same bench mon.
        if (a.kind === 'switch' && combo.some((c) => c.kind === 'switch' && c.switchTo === a.switchTo)) continue;
        // At most one mega per turn.
        if (a.mega && combo.some((c) => c.mega)) continue;
        next.push([...combo, a]);
      }
    }
    joints = next;
  }

  return joints.map((slots) => ({
    slots,
    choice: slots.map((s) => s.choice).join(', '),
  }));
}
