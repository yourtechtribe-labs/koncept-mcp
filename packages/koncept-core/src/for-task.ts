/**
 * `affected --for-task` (#58): of the invariants `computeAffected` found by
 * FILE, keep only those that constrain the described TASK. Matching by file is
 * cheap and deterministic; whether an invariant concerns a change is a
 * question of meaning, so an injected judge (LLM) decides per invariant, and
 * classifyVerdict checks its quotes before anything is shown.
 *
 * Pure: the judge, the cache lookup and the key function are injected by the
 * CLI (D-002/D-004: network, hashing, files and clock live there).
 */

import type { AffectedInvariant, AffectedReport } from './affected.js'
import {
  asVerdict,
  classifyVerdict,
  parseTaskVerdict,
  type ForTaskOutcome,
  type TaskVerdict,
} from './for-task-verdict.js'

/** Bump when the prompt changes: it is part of every cache key. */
export const FOR_TASK_PROMPT_VERSION = 'for-task-v1'

export interface JudgeCall {
  text: string
  usage: { input_tokens: number; output_tokens: number }
  latency_ms: number
}

export interface ForTaskOptions {
  taskText: string
  judge: (prompt: string) => Promise<JudgeCall>
  /** Frozen verdict for a key, if one was decided before. */
  cached: (key: string) => TaskVerdict | undefined
  keyFor: (prompt: string) => string
  /** Called with each valid verdict as soon as it is decided, so a later judge failure loses none. */
  onFresh?: (fresh: FreshVerdict) => void
}

export interface JudgedInvariant extends AffectedInvariant {
  outcome: ForTaskOutcome
  verdict: TaskVerdict | null
  quotes_verified: boolean
  cached: boolean
  key: string
}

export interface FreshVerdict {
  key: string
  concept_id: string
  invariant_id: string
  verdict: TaskVerdict
  call: JudgeCall
}

export interface ForTaskCounters {
  candidates: number
  kept: number
  not_applicable: number
  /** `no` whose quotes did not verify: many of these means the question is badly asked. */
  no_unverified: number
  abstained: number
  unverified: number
  invalid: number
  cached: number
  judged: number
}

export interface ForTaskResult {
  kept: JudgedInvariant[]
  dropped: JudgedInvariant[]
  counters: ForTaskCounters
  usage: { calls: number; input_tokens: number; output_tokens: number; latency_ms: number }
  /** Valid verdicts decided in this run, for the CLI to append to the ledger. */
  fresh: FreshVerdict[]
}

export function buildForTaskPrompt(inv: AffectedInvariant, taskText: string): string {
  return [
    `[${FOR_TASK_PROMPT_VERSION}]`,
    'A developer is about to make the change described in TASK. The files it touches take part',
    'in a documented concept, which states the INVARIANT below. Decide whether the invariant',
    'constrains THIS change: would someone making it need to respect or check this rule?',
    'Answer "no" when the invariant is true but about something the task does not change; an',
    'irrelevant rule read as a constraint makes the developer refuse the requested fix.',
    'Answer "unsure" when the texts do not let you decide.',
    `\nCONCEPT: ${inv.concept_name} (${inv.concept_id})`,
    `INVARIANT: ${inv.description}`,
    `\nTASK:\n${taskText}`,
    '\nReply as JSON {"applies": "yes"|"no"|"unsure", "invariant_quote": "...", "task_quote": "...",',
    '"reason": "<one sentence>"}. The quotes are spans copied VERBATIM from INVARIANT and from',
    'TASK: the words that decided your answer.',
  ].join('\n')
}

/**
 * One judge call per candidate invariant, except those already decided (cache
 * hit). Judge errors propagate tagged `concept:invariant` (the CLI exits 2);
 * unparseable replies are `invalid` and are not returned as fresh.
 */
export async function filterForTask(
  report: AffectedReport,
  opts: ForTaskOptions,
): Promise<ForTaskResult> {
  const result = emptyResult()
  for (const concept of report.concepts) {
    for (const inv of concept.invariants) {
      const judged = await judgeOne(inv, opts, result)
      count(result, judged)
      if (judged.outcome === 'kept') result.kept.push(judged)
      else result.dropped.push(judged)
    }
  }
  return result
}

async function judgeOne(
  inv: AffectedInvariant,
  opts: ForTaskOptions,
  result: ForTaskResult,
): Promise<JudgedInvariant> {
  const key = opts.keyFor(buildForTaskPrompt(inv, opts.taskText))
  const hit = opts.cached(key)
  let verdict: TaskVerdict | null = hit !== undefined ? asVerdict(hit) : null
  if (hit === undefined) {
    const call = await callJudge(inv, opts)
    record(result.usage, call)
    verdict = parseTaskVerdict(call.text)
    if (verdict !== null) {
      const fresh = { key, concept_id: inv.concept_id, invariant_id: inv.invariant_id, verdict, call }
      result.fresh.push(fresh)
      opts.onFresh?.(fresh)
    }
  }
  const { outcome, quotesVerified } = classifyVerdict(verdict, inv.description, opts.taskText)
  return { ...inv, outcome, verdict, quotes_verified: quotesVerified, cached: hit !== undefined, key }
}

async function callJudge(inv: AffectedInvariant, opts: ForTaskOptions): Promise<JudgeCall> {
  try {
    return await opts.judge(buildForTaskPrompt(inv, opts.taskText))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`for-task judge failed for ${inv.concept_id}:${inv.invariant_id}: ${detail}`, {
      cause: err,
    })
  }
}

function record(usage: ForTaskResult['usage'], call: JudgeCall): void {
  usage.calls++
  usage.input_tokens += call.usage.input_tokens
  usage.output_tokens += call.usage.output_tokens
  usage.latency_ms += call.latency_ms
}

function count(result: ForTaskResult, j: JudgedInvariant): void {
  const c = result.counters
  c.candidates++
  c[j.outcome]++
  if (j.cached) c.cached++
  else c.judged++
  if (j.outcome === 'not_applicable' && !j.quotes_verified) c.no_unverified++
}

function emptyResult(): ForTaskResult {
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
