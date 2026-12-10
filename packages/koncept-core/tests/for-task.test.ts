import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { computeAffected } from '../src/affected.js'
import {
  classifyVerdict,
  parseTaskVerdict,
  quoteIn,
  type TaskVerdict,
} from '../src/for-task-verdict.js'
import { buildForTaskPrompt, filterForTask, type JudgeCall } from '../src/for-task.js'
import type { Concept } from '../src/schema.js'

const INVARIANT = 'Cancelled orders are listed separately, never merged into the next shipment.'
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

describe('quoteIn (the citation verifier)', () => {
  it('accepts a quote that is a substring once whitespace is normalized', () => {
    expect(quoteIn('listed   separately,\n never', INVARIANT)).toBe(true)
  })
  it('rejects a quote that is not in the source', () => {
    expect(quoteIn('always merged', INVARIANT)).toBe(false)
  })
  it('rejects an empty or whitespace-only quote', () => {
    expect(quoteIn('', INVARIANT)).toBe(false)
    expect(quoteIn('   \n ', INVARIANT)).toBe(false)
  })
})

describe('classifyVerdict (decision table)', () => {
  it('row 1: yes with both quotes verified is kept', () => {
    expect(classifyVerdict(verdict(), INVARIANT, TASK).outcome).toBe('kept')
  })
  it('row 2: yes with an invented invariant quote is unverified', () => {
    const v = verdict({ invariant_quote: 'cancelled orders must be merged' })
    expect(classifyVerdict(v, INVARIANT, TASK).outcome).toBe('unverified')
  })
  it('row 3: yes with an invented task quote is unverified', () => {
    const v = verdict({ task_quote: 'keep every order active' })
    expect(classifyVerdict(v, INVARIANT, TASK).outcome).toBe('unverified')
  })
  it('row 4: yes with an empty quote is unverified', () => {
    expect(classifyVerdict(verdict({ task_quote: ' ' }), INVARIANT, TASK).outcome).toBe(
      'unverified',
    )
  })
  it('row 5: no is not_applicable, and flags quotes that do not verify', () => {
    const ok = classifyVerdict(verdict({ applies: 'no' }), INVARIANT, TASK)
    expect(ok).toEqual({ outcome: 'not_applicable', quotesVerified: true })
    const bad = classifyVerdict(verdict({ applies: 'no', task_quote: 'x y z' }), INVARIANT, TASK)
    expect(bad).toEqual({ outcome: 'not_applicable', quotesVerified: false })
  })
  it('row 6: unsure is an abstention, not an error', () => {
    expect(classifyVerdict(verdict({ applies: 'unsure' }), INVARIANT, TASK).outcome).toBe(
      'abstained',
    )
  })
  it('row 7: an unparseable reply is invalid', () => {
    expect(classifyVerdict(null, INVARIANT, TASK).outcome).toBe('invalid')
  })
})

describe('parseTaskVerdict', () => {
  it('parses a structured reply', () => {
    expect(parseTaskVerdict(JSON.stringify(verdict()))).toEqual(verdict())
  })
  it('extracts JSON wrapped in prose', () => {
    expect(parseTaskVerdict(`Here:\n${JSON.stringify(verdict())}\n`)).toEqual(verdict())
  })
  it('returns null for a wrong shape or no JSON', () => {
    expect(parseTaskVerdict('{"applies":"maybe"}')).toBeNull()
    expect(parseTaskVerdict('it applies')).toBeNull()
  })
})

describe('filterForTask', () => {
  const concepts = [
    concept('order-shipments', [
      { id: 'cancelled-apart', description: INVARIANT },
      { id: 'shipments-sorted', description: 'Shipments are sorted by date.' },
    ]),
  ]
  const report = computeAffected(concepts, ['src/order-shipments.ts'])

  function fakeJudge(replies: Record<string, TaskVerdict | string>) {
    const calls: string[] = []
    const judge = async (prompt: string): Promise<JudgeCall> => {
      calls.push(prompt)
      const hit = Object.entries(replies).find(([needle]) => prompt.includes(needle))
      const reply = hit ? hit[1] : verdict({ applies: 'no' })
      const text = typeof reply === 'string' ? reply : JSON.stringify(reply)
      return { text, usage: { input_tokens: 100, output_tokens: 20 }, latency_ms: 5 }
    }
    return { judge, calls }
  }

  it('keeps the invariant that applies and drops the foreign one', async () => {
    const { judge } = fakeJudge({ 'Cancelled orders': verdict() })
    const r = await filterForTask(report, { taskText: TASK, judge, cached: () => undefined, keyFor: (p) => p })
    expect(r.kept.map((k) => k.invariant_id)).toEqual(['cancelled-apart'])
    expect(r.dropped.map((d) => d.outcome)).toEqual(['not_applicable'])
    expect(r.counters).toMatchObject({ candidates: 2, kept: 1, not_applicable: 1, judged: 2, cached: 0 })
    expect(r.usage).toEqual({ calls: 2, input_tokens: 200, output_tokens: 40, latency_ms: 10 })
  })

  it('does not call the judge for a cached verdict', async () => {
    const { judge, calls } = fakeJudge({})
    const cache = new Map<string, TaskVerdict>()
    const keyFor = (p: string): string => p
    for (const c of report.concepts[0].invariants) cache.set(keyFor(buildForTaskPrompt(c, TASK)), verdict({ applies: 'unsure' }))
    const r = await filterForTask(report, { taskText: TASK, judge, cached: (k) => cache.get(k), keyFor })
    expect(calls).toHaveLength(0)
    expect(r.counters).toMatchObject({ cached: 2, judged: 0, abstained: 2 })
    expect(r.fresh).toHaveLength(0)
  })

  it('returns fresh valid verdicts for the ledger, never invalid ones', async () => {
    const { judge } = fakeJudge({ 'Cancelled orders': 'not json at all' })
    const r = await filterForTask(report, { taskText: TASK, judge, cached: () => undefined, keyFor: (p) => p })
    expect(r.counters.invalid).toBe(1)
    expect(r.fresh.map((f) => f.invariant_id)).toEqual(['shipments-sorted'])
  })

  it('keeps the for-task-v1 prompt byte for byte (hash taken from main, 865b351)', () => {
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
    expect(createHash('sha256').update(p).digest('hex')).toBe(
      '12e5430680834563a3271abc9da2af6d18eac83979b54a87a958d30d7bc92fb5',
    )
  })

  it('with concurrency, runs the calls at the same time and keeps the report order', async () => {
    let inFlight = 0
    let peak = 0
    const judge = async (prompt: string): Promise<JudgeCall> => {
      inFlight++
      peak = Math.max(peak, inFlight)
      // The first invariant answers last: order must still follow the report.
      await new Promise((r) => setTimeout(r, prompt.includes('Cancelled orders') ? 30 : 5))
      inFlight--
      const text = JSON.stringify(verdict({ applies: 'no' }))
      return { text, usage: { input_tokens: 100, output_tokens: 20 }, latency_ms: 5 }
    }
    const r = await filterForTask(report, {
      taskText: TASK,
      judge,
      cached: () => undefined,
      keyFor: (p) => p,
      concurrency: 4,
    })
    expect(peak).toBe(2)
    expect(r.dropped.map((d) => d.invariant_id)).toEqual(['cancelled-apart', 'shipments-sorted'])
    expect(r.usage).toMatchObject({ calls: 2, input_tokens: 200 })
  })

  it('without concurrency, never has two calls in flight', async () => {
    let inFlight = 0
    let peak = 0
    const judge = async (): Promise<JudgeCall> => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return { text: JSON.stringify(verdict()), usage: null, latency_ms: 5 }
    }
    const r = await filterForTask(report, { taskText: TASK, judge, cached: () => undefined, keyFor: (p) => p })
    expect(peak).toBe(1)
    expect(r.usage).toEqual({ calls: 2, input_tokens: null, output_tokens: null, latency_ms: 10 })
  })

  it('with concurrency, a failure waits for the calls in flight and keeps their verdicts', async () => {
    const fresh: string[] = []
    let finished = 0
    const judge = async (prompt: string): Promise<JudgeCall> => {
      if (prompt.includes('Cancelled orders')) throw new Error('claude exited 1')
      await new Promise((r) => setTimeout(r, 30))
      finished++
      const text = JSON.stringify(verdict({ applies: 'no' }))
      return { text, usage: { input_tokens: 100, output_tokens: 20 }, latency_ms: 30 }
    }
    await expect(
      filterForTask(report, {
        taskText: TASK,
        judge,
        cached: () => undefined,
        keyFor: (p) => p,
        concurrency: 4,
        onFresh: (f) => fresh.push(f.invariant_id),
      }),
    ).rejects.toThrow(/order-shipments:cancelled-apart.*claude exited 1/)
    expect(finished).toBe(1)
    expect(fresh).toEqual(['shipments-sorted'])
  })

  it('propagates a judge failure tagged with concept:invariant', async () => {
    const judge = async (): Promise<JudgeCall> => {
      throw new Error('network down')
    }
    await expect(
      filterForTask(report, { taskText: TASK, judge, cached: () => undefined, keyFor: (p) => p }),
    ).rejects.toThrow(/order-shipments:cancelled-apart.*network down/)
  })
})
