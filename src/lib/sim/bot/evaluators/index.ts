// Evaluator registry. Add a rule = add an evaluator here.
import type { Evaluator, JointEvaluator } from '../../types';
import { damageEvaluator } from './damage';
import { immunityEvaluator } from './immunity';
import { fakeOutEvaluator } from './fakeout';
import { protectEvaluator } from './protect';
import { supportEvaluator } from './support';
import { pivotEvaluator } from './pivot';
import { megaEvaluator } from './mega';
import { contactPunishEvaluator } from './contactpunish';
import { weaknessPolicyEvaluator } from './weaknesspolicy';
import { focusFireEvaluator } from './focusfire';
import { winConEvaluator } from './wincon';

export const ALL_EVALUATORS: Record<string, Evaluator> = {
  [damageEvaluator.name]: damageEvaluator,
  [immunityEvaluator.name]: immunityEvaluator,
  [fakeOutEvaluator.name]: fakeOutEvaluator,
  [protectEvaluator.name]: protectEvaluator,
  [supportEvaluator.name]: supportEvaluator,
  [pivotEvaluator.name]: pivotEvaluator,
  [megaEvaluator.name]: megaEvaluator,
  [contactPunishEvaluator.name]: contactPunishEvaluator,
  [weaknessPolicyEvaluator.name]: weaknessPolicyEvaluator,
};

export const ALL_JOINT_EVALUATORS: Record<string, JointEvaluator> = {
  [focusFireEvaluator.name]: focusFireEvaluator,
  [winConEvaluator.name]: winConEvaluator,
};

export function getEvaluators(names: string[]): Evaluator[] {
  return names.map((n) => ALL_EVALUATORS[n]).filter(Boolean);
}

export function getJointEvaluators(names: string[]): JointEvaluator[] {
  return names.map((n) => ALL_JOINT_EVALUATORS[n]).filter(Boolean);
}
