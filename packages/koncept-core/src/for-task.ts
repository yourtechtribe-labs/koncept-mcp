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
import { count, emptyResult, record } from './for-task-tally.js'

/** Bump when the prompt changes: it is part of every cache key. */
export const FOR_TASK_PROMPT_VERSION = 'for-task-v1'

export interface JudgeCall {
  text: string
  /** Measured by the provider; null when it did not report usage (never estimated). */
  usage: { input_tokens: number; output_tokens: number } | null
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
  /** Judge calls in flight at once (default 1, one after another). */
  concurrency?: number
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
  /** Token totals are null as soon as one call of the run did not report usage. */
  usage: {
    calls: number
    input_tokens: number | null
    output_tokens: number | null
    latency_ms: number
  }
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
 *
 * Up to `opts.concurrency` calls run at once (default 1). Each call asks the
 * same for-task-v1 question about one invariant, so running them together
 * changes the wall time and nothing else; results keep the report's order.
 */
export async function filterForTask(
  report: AffectedReport,
  opts: ForTaskOptions,
): Promise<ForTaskResult> {
  const result = emptyResult()
  const invs = report.concepts.flatMap((c) => c.invariants)
  const judged = await mapLimited(invs, opts.concurrency ?? 1, (inv) => judgeOne(inv, opts, result))
  for (const j of judged) {
    count(result, j)
    if (j.outcome === 'kept') result.kept.push(j)
    else result.dropped.push(j)
  }
  return result
}

/**
 * `fn` over `items`, at most `limit` at a time, results in input order. After a
 * failure no new item starts, the calls already in flight are waited for (so
 * their verdicts still reach onFresh and no judge is left running), and then
 * the first failure rejects.
 */
async function mapLimited<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed: { err: unknown } | null = null
  const worker = async (): Promise<void> => {
    while (failed === null && next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i])
      } catch (err) {
        failed ??= { err }
      }
    }
  }
  const n = Math.max(1, Math.min(Math.floor(limit), items.length))
  await Promise.all(Array.from({ length: n }, worker))
  if (failed !== null) throw (failed as { err: unknown }).err
  return out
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
