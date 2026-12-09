/**
 * Text output of `koncepto affected --for-task` (#58). This is what a hook puts
 * in front of an agent before it edits, so the wording is part of the contract
 * and its test pins the exact text.
 *
 * Why a check and not a rule: measured with a real agent (issue #58), the same
 * surviving invariant listed as a constraint held the requested fix back and
 * broke the guard in 4 of 5 runs; framed as something to verify after making
 * the change, it broke the guard in 0 of 5. n=5 on one task: a direction.
 */

import type { ForTaskResult } from '@yourtechtribe-labs/koncept-core'

export const FOR_TASK_CHECK_HEADING =
  'After your change, check that these still hold (they are not a reason to skip the change):'

/** Empty string when nothing survives: no heading, so a hook injects nothing. */
export function renderForTaskCheck(kept: ForTaskResult['kept']): string {
  if (kept.length === 0) return ''
  const lines = kept.map((k) => `- ${k.concept_id} / ${k.invariant_id}: ${k.description}`)
  return [FOR_TASK_CHECK_HEADING, ...lines].join('\n') + '\n'
}
