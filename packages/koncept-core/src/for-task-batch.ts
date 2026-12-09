/**
 * `affected --for-task` in ONE judge call per task: for a judge whose every call
 * has a fixed start-up cost (a `claude -p` process), the cache misses of a task
 * are judged together. The question is the same as for-task-v1 (its
 * instructions are reused verbatim); only the envelope changes: numbered
 * invariants in, verdicts keyed by id out. Each verdict is then checked by the
 * same classifyVerdict, against the invariant its id names.
 *
 * Pure: judge, cache and key function are injected (D-002/D-004).
 */

import type { AffectedInvariant, AffectedReport } from './affected.js'
import {
  FOR_TASK_INSTRUCTIONS,
  buildForTaskPrompt,
  type ForTaskOptions,
  type ForTaskResult,
  type JudgeCall,
  type JudgedInvariant,
} from './for-task.js'
import { count, emptyResult, record } from './for-task-tally.js'
import {
  TASK_VERDICT_SCHEMA,
  asVerdict,
  classifyVerdict,
  type TaskVerdict,
} from './for-task-verdict.js'

/** Bump when the batch envelope changes; the CLI puts it in the cache key. */
export const FOR_TASK_BATCH_PROMPT_VERSION = 'for-task-batch-v1'

/** Structured-output schema of the batch reply: TaskVerdict plus the id it answers. */
export const TASK_BATCH_VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, ...TASK_VERDICT_SCHEMA.properties },
        required: ['id', ...TASK_VERDICT_SCHEMA.required],
        additionalProperties: false,
      },
    },
  },
  required: ['verdicts'],
  additionalProperties: false,
} as const

export function buildForTaskBatchPrompt(
  invs: readonly AffectedInvariant[],
  taskText: string,
): string {
  const blocks = invs.map(
    (inv, i) =>
      `[${i + 1}] CONCEPT: ${inv.concept_name} (${inv.concept_id})\nINVARIANT: ${inv.description}`,
  )
  return [
    `[${FOR_TASK_BATCH_PROMPT_VERSION}]`,
    'Each numbered INVARIANT below is judged on its own, with these instructions:',
    '',
    ...FOR_TASK_INSTRUCTIONS,
    '',
    blocks.join('\n\n'),
    `\nTASK:\n${taskText}`,
    '\nReply as JSON {"verdicts": [{"id": "<the number in brackets>", "applies": "yes"|"no"|"unsure",',
    '"invariant_quote": "...", "task_quote": "...", "reason": "<one sentence>"}]}, one entry per',
    'INVARIANT. The quotes are spans copied VERBATIM from THAT INVARIANT and from TASK: the words',
    'that decided your answer.',
  ].join('\n')
}

/** Verdicts by id. Entries without an id or with a wrong shape are skipped. */
export function parseBatchVerdicts(raw: string): Map<string, TaskVerdict> {
  const out = new Map<string, TaskVerdict>()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) return out
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return out
  }
  const list = (obj as { verdicts?: unknown } | null)?.verdicts
  if (!Array.isArray(list)) return out
  for (const entry of list as unknown[]) {
    const id = (entry as { id?: unknown } | null)?.id
    const verdict = asVerdict(entry)
    if (
      (typeof id === 'string' || typeof id === 'number') &&
      verdict !== null &&
      !out.has(String(id))
    ) {
      out.set(String(id), verdict)
    }
  }
  return out
}

interface Slot {
  inv: AffectedInvariant
  key: string
  hit: TaskVerdict | undefined
}

/**
 * Same result as filterForTask, but every cache miss is judged in one call
 * (none when all are cached). A missing or malformed entry is `invalid` and is
 * not returned as fresh. A judge failure propagates, tagged as a batch.
 */
export async function filterForTaskBatch(
  report: AffectedReport,
  opts: ForTaskOptions,
): Promise<ForTaskResult> {
  const result = emptyResult()
  const slots: Slot[] = report.concepts.flatMap((c) =>
    c.invariants.map((inv) => {
      const key = opts.keyFor(buildForTaskPrompt(inv, opts.taskText))
      return { inv, key, hit: opts.cached(key) }
    }),
  )
  const misses = slots.filter((s) => s.hit === undefined)
  const decided = misses.length > 0 ? await judgeMisses(misses, opts, result) : new Map()
  for (const slot of slots) {
    const judged = classify(slot, decided.get(slot.key) ?? null, opts.taskText)
    count(result, judged)
    if (judged.outcome === 'kept') result.kept.push(judged)
    else result.dropped.push(judged)
  }
  return result
}

/** One call for all misses; returns the fresh verdicts by cache key. */
async function judgeMisses(
  misses: Slot[],
  opts: ForTaskOptions,
  result: ForTaskResult,
): Promise<Map<string, TaskVerdict>> {
  const call = await callBatch(misses, opts)
  record(result.usage, call)
  const byId = parseBatchVerdicts(call.text)
  const decided = new Map<string, TaskVerdict>()
  misses.forEach((slot, i) => {
    const verdict = byId.get(String(i + 1))
    if (verdict === undefined) return
    decided.set(slot.key, verdict)
    const fresh = {
      key: slot.key,
      concept_id: slot.inv.concept_id,
      invariant_id: slot.inv.invariant_id,
      verdict,
      call,
    }
    result.fresh.push(fresh)
    opts.onFresh?.(fresh)
  })
  return decided
}

async function callBatch(misses: Slot[], opts: ForTaskOptions): Promise<JudgeCall> {
  try {
    return await opts.judge(
      buildForTaskBatchPrompt(
        misses.map((s) => s.inv),
        opts.taskText,
      ),
    )
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    const ids = misses.map((s) => `${s.inv.concept_id}:${s.inv.invariant_id}`).join(', ')
    throw new Error(`for-task judge failed for ${misses.length} invariant(s) (${ids}): ${detail}`, {
      cause: err,
    })
  }
}

function classify(slot: Slot, fresh: TaskVerdict | null, taskText: string): JudgedInvariant {
  const verdict = slot.hit !== undefined ? asVerdict(slot.hit) : fresh
  const { outcome, quotesVerified } = classifyVerdict(verdict, slot.inv.description, taskText)
  return {
    ...slot.inv,
    outcome,
    verdict,
    quotes_verified: quotesVerified,
    cached: slot.hit !== undefined,
    key: slot.key,
  }
}
