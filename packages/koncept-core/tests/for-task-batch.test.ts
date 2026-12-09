import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { computeAffected } from '../src/affected.js'
import type { TaskVerdict } from '../src/for-task-verdict.js'
import { buildForTaskPrompt, type JudgeCall } from '../src/for-task.js'
import {
  FOR_TASK_BATCH_PROMPT_VERSION,
  buildForTaskBatchPrompt,
  filterForTaskBatch,
  parseBatchVerdicts,
} from '../src/for-task-batch.js'
import type { Concept } from '../src/schema.js'

const INVARIANT = 'Cancelled orders are listed separately, never merged into the next shipment.'
const SORTED = 'Shipments are sorted by date.'
const TASK = 'Archive a fully refunded order instead of keeping it in the active list.'

function verdict(over: Partial<TaskVerdict> = {}): TaskVerdict {
  return {
    applies: 'yes',
    invariant_quote: 'never merged into the next shipment',
    task_quote: 'fully refunded order',
    reason: 'test',
    ...over,
  }
}

function concept(id: string, invariants: Array<{ id: string; description: string }>): Concept {
  return {
    id,
    name: `Concept ${id}`,
    type: 'data-flow',
    status: 'active',
    description: 'test concept',
    source_of_truth: { file: `src/${id}.ts` },
    participants: [],
    invariants: invariants.map((i) => ({ ...i, severity: 'high', check: { kind: 'none' } })),
    risks_if_broken: [],
    related_concepts: [],
    tags: [],
    created: '2026-01-01',
    last_updated: '2026-01-01',
    references: [],
  } as Concept
}

const report = computeAffected(
  [
    concept('order-shipments', [
      { id: 'cancelled-apart', description: INVARIANT },
      { id: 'shipments-sorted', description: SORTED },
    ]),
  ],
  ['src/order-shipments.ts'],
)

/** A batch judge that answers by id; records every prompt it receives. */
function fakeBatch(byId: Record<string, TaskVerdict | 'missing'>, raw?: string) {
  const calls: string[] = []
  const judge = async (prompt: string): Promise<JudgeCall> => {
    calls.push(prompt)
    const verdicts = Object.entries(byId)
      .filter(([, v]) => v !== 'missing')
      .map(([id, v]) => ({ id, ...(v as TaskVerdict) }))
    const text = raw ?? JSON.stringify({ verdicts })
    return { text, usage: { input_tokens: 900, output_tokens: 70 }, latency_ms: 40 }
  }
  return { judge, calls }
}

describe('buildForTaskPrompt is unchanged by the batch mode', () => {
  it('produces the exact for-task-v1 text it produced before', () => {
    const p = buildForTaskPrompt(
      {
        concept_id: 'order-shipments',
        concept_name: 'Order shipments',
        invariant_id: 'x',
        description: 'Cancelled orders are listed separately.',
        severity: 'high',
      } as never,
      'Archive a refunded order.',
    )
    // Hash taken from main (865b351) before the batch mode existed.
    expect(createHash('sha256').update(p).digest('hex')).toBe(
      '12e5430680834563a3271abc9da2af6d18eac83979b54a87a958d30d7bc92fb5',
    )
  })
})

describe('buildForTaskBatchPrompt', () => {
  it('carries the for-task-v1 instructions verbatim and one numbered block per invariant', () => {
    const invs = report.concepts[0].invariants
    const p = buildForTaskBatchPrompt(invs, TASK)
    expect(p).toContain(`[${FOR_TASK_BATCH_PROMPT_VERSION}]`)
    const single = buildForTaskPrompt(invs[0], TASK)
    const instructions = single.split('\n').slice(1, 7).join('\n')
    expect(p).toContain(instructions)
    expect(p).toContain(
      `[1] CONCEPT: Concept order-shipments (order-shipments)\nINVARIANT: ${INVARIANT}`,
    )
    expect(p).toContain(
      `[2] CONCEPT: Concept order-shipments (order-shipments)\nINVARIANT: ${SORTED}`,
    )
    expect(p).toContain(`TASK:\n${TASK}`)
  })
})

describe('parseBatchVerdicts', () => {
  it('maps verdicts by id, never by position', () => {
    const text = JSON.stringify({
      verdicts: [
        { id: '2', ...verdict({ applies: 'no' }) },
        { id: '1', ...verdict() },
      ],
    })
    const m = parseBatchVerdicts(text)
    expect(m.get('1')?.applies).toBe('yes')
    expect(m.get('2')?.applies).toBe('no')
  })
  it('returns an empty map for a reply that is not JSON or has no verdicts array', () => {
    expect(parseBatchVerdicts('it applies').size).toBe(0)
    expect(parseBatchVerdicts('{"verdicts": 3}').size).toBe(0)
  })
  it('skips an entry with a wrong shape and keeps the others', () => {
    const text = JSON.stringify({
      verdicts: [
        { id: '1', applies: 'maybe' },
        { id: '2', ...verdict() },
      ],
    })
    const m = parseBatchVerdicts(text)
    expect(m.has('1')).toBe(false)
    expect(m.has('2')).toBe(true)
  })
})

describe('filterForTaskBatch', () => {
  const base = { taskText: TASK, cached: () => undefined, keyFor: (p: string) => p }

  it('judges every candidate in one call and verifies quotes per invariant', async () => {
    const { judge, calls } = fakeBatch({
      '1': verdict(),
      '2': verdict({ applies: 'no', invariant_quote: 'sorted by date', task_quote: 'Archive' }),
    })
    const r = await filterForTaskBatch(report, { ...base, judge })
    expect(calls).toHaveLength(1)
    expect(r.kept.map((k) => k.invariant_id)).toEqual(['cancelled-apart'])
    expect(r.counters).toMatchObject({ candidates: 2, kept: 1, not_applicable: 1, judged: 2 })
    expect(r.usage).toEqual({ calls: 1, input_tokens: 900, output_tokens: 70, latency_ms: 40 })
  })

  it('tumbles a yes whose quote was invented, inside the single call', async () => {
    const { judge } = fakeBatch({
      '1': verdict({ task_quote: 'keep every order active' }),
      '2': verdict({ applies: 'no' }),
    })
    const r = await filterForTaskBatch(report, { ...base, judge })
    expect(r.kept).toHaveLength(0)
    expect(r.counters.unverified).toBe(1)
  })

  it('checks a quote against the invariant its id names, not the one in that position', async () => {
    // Quote from invariant 1 attached to id 2: must not verify for id 2.
    const { judge } = fakeBatch({ '2': verdict(), '1': verdict({ applies: 'no' }) })
    const r = await filterForTaskBatch(report, { ...base, judge })
    const sorted = r.dropped.find((d) => d.invariant_id === 'shipments-sorted')
    expect(sorted?.outcome).toBe('unverified')
  })

  it('a missing id is invalid and is not returned as fresh', async () => {
    const { judge } = fakeBatch({ '1': verdict(), '2': 'missing' })
    const r = await filterForTaskBatch(report, { ...base, judge })
    expect(r.counters.invalid).toBe(1)
    expect(r.fresh.map((f) => f.invariant_id)).toEqual(['cancelled-apart'])
  })

  it('an unparseable reply leaves every candidate invalid', async () => {
    const { judge } = fakeBatch({}, 'not json')
    const r = await filterForTaskBatch(report, { ...base, judge })
    expect(r.counters.invalid).toBe(2)
    expect(r.fresh).toHaveLength(0)
  })

  it('sends only the cache misses, and makes no call when everything is cached', async () => {
    const first = buildForTaskPrompt(report.concepts[0].invariants[0], TASK)
    const cache = new Map([[first, verdict()]])
    const { judge, calls } = fakeBatch({
      '1': verdict({ applies: 'no', invariant_quote: 'sorted by date', task_quote: 'Archive' }),
    })
    const r = await filterForTaskBatch(report, { ...base, judge, cached: (k) => cache.get(k) })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain(SORTED)
    expect(calls[0]).not.toContain(INVARIANT)
    expect(r.counters).toMatchObject({ cached: 1, judged: 1, kept: 1 })

    const all = new Map(
      report.concepts[0].invariants.map((i) => [
        buildForTaskPrompt(i, TASK),
        verdict({ applies: 'unsure' }),
      ]),
    )
    const again = fakeBatch({})
    const r2 = await filterForTaskBatch(report, {
      ...base,
      judge: again.judge,
      cached: (k) => all.get(k),
    })
    expect(again.calls).toHaveLength(0)
    expect(r2.usage.calls).toBe(0)
  })

  it('all fresh verdicts of one call share that call, so the ledger records it once', async () => {
    const { judge } = fakeBatch({ '1': verdict(), '2': verdict({ applies: 'no' }) })
    const seen: unknown[] = []
    const r = await filterForTaskBatch(report, {
      ...base,
      judge,
      onFresh: (f) => seen.push(f.call),
    })
    expect(r.fresh).toHaveLength(2)
    expect(seen[0]).toBe(seen[1])
  })

  it('keeps null usage as null: an unmeasured call never becomes a number', async () => {
    const judge = async (): Promise<JudgeCall> => ({
      text: JSON.stringify({
        verdicts: [
          { id: '1', ...verdict() },
          { id: '2', ...verdict({ applies: 'no' }) },
        ],
      }),
      usage: null,
      latency_ms: 10,
    })
    const r = await filterForTaskBatch(report, { ...base, judge })
    expect(r.usage).toEqual({ calls: 1, input_tokens: null, output_tokens: null, latency_ms: 10 })
  })

  it('propagates a judge failure tagged as a batch', async () => {
    const judge = async (): Promise<JudgeCall> => {
      throw new Error('claude exited 1')
    }
    await expect(filterForTaskBatch(report, { ...base, judge })).rejects.toThrow(
      /for-task judge failed for 2 invariant\(s\).*claude exited 1/,
    )
  })
})
