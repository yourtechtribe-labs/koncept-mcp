/**
 * Counters and usage totals of a for-task run, shared by the per-invariant path
 * (for-task.ts) and the one-call batch path (for-task-batch.ts). Pure.
 */

import type { ForTaskResult, JudgeCall, JudgedInvariant } from './for-task.js'

/** One judge call. A call without usage turns the token totals to null for the run. */
export function record(usage: ForTaskResult['usage'], call: JudgeCall): void {
  usage.calls++
  usage.latency_ms += call.latency_ms
  if (call.usage === null || usage.input_tokens === null || usage.output_tokens === null) {
    usage.input_tokens = null
    usage.output_tokens = null
    return
  }
  usage.input_tokens += call.usage.input_tokens
  usage.output_tokens += call.usage.output_tokens
}

export function count(result: ForTaskResult, j: JudgedInvariant): void {
  const c = result.counters
  c.candidates++
  c[j.outcome]++
  if (j.cached) c.cached++
  else c.judged++
  if (j.outcome === 'not_applicable' && !j.quotes_verified) c.no_unverified++
}

export function emptyResult(): ForTaskResult {
  return {
    kept: [],
    dropped: [],
    counters: {
      candidates: 0,
      kept: 0,
      not_applicable: 0,
      no_unverified: 0,
      abstained: 0,
      unverified: 0,
      invalid: 0,
      cached: 0,
      judged: 0,
    },
    usage: { calls: 0, input_tokens: 0, output_tokens: 0, latency_ms: 0 },
    fresh: [],
  }
}
