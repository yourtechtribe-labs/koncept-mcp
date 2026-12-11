import { JUDGE_SYSTEM_PROMPT } from '../src/commands/anthropic-client.js'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runAffected } from '../src/commands/affected.js'
import { claudeCodeDeps } from '../src/commands/claude-code-client.js'
import { cacheKey, sha256 } from '../src/commands/for-task-ledger.js'

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
const realFind = claudeCodeDeps.find

const TASK = 'Archive a fully refunded order instead of keeping it in the active list.'
const APPLIES = {
  applies: 'yes',
  invariant_quote: 'never merged into the next shipment',
  task_quote: 'fully refunded order',
  reason: 'The fix decides where a refunded order goes.',
}
const FOREIGN = {
  applies: 'no',
  invariant_quote: 'sorted by date',
  task_quote: 'Archive',
  reason: 'Ordering is not what the task changes.',
}

describe('koncepto affected --for-task', () => {
  let tmp: string
  let stdout: string
  let stderr: string
  let bodies: Array<Record<string, unknown>>
  let outSpy: ReturnType<typeof vi.spyOn>
  let errSpy: ReturnType<typeof vi.spyOn>

  /** Anthropic-shaped reply chosen by what the prompt contains. */
  function stubJudge(byNeedle: Record<string, unknown> | { throw: true }): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        if ('throw' in byNeedle) throw new Error('network down')
        const body = JSON.parse(init.body) as Record<string, unknown>
        bodies.push(body)
        const prompt = (body.messages as Array<{ content: string }>)[0].content
        const hit = Object.entries(byNeedle).find(([needle]) => prompt.includes(needle))
        const text = JSON.stringify(hit ? hit[1] : FOREIGN)
        const usage = { input_tokens: 300, output_tokens: 40 }
        return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage }), {
          status: 200,
        })
      }),
    )
  }

  async function writeConcept(severity: 'high' | 'low' = 'high'): Promise<void> {
    await writeFile(join(tmp, 'shipments.ts'), '// fixture\n', 'utf-8')
    await writeFile(
      join(tmp, '.koncept/concepts/order-shipments.yaml'),
      `id: order-shipments
name: Order shipments
type: data-flow
description: Demo.
source_of_truth:
  file: shipments.ts
invariants:
  - id: cancelled-apart
    description: Cancelled orders are listed separately, never merged into the next shipment.
    severity: ${severity}
  - id: shipments-sorted
    description: Shipments are sorted by date.
    severity: ${severity}
created: 2026-05-03
last_updated: 2026-05-03
`,
      'utf-8',
    )
  }

  function run(flags: Record<string, string | boolean>): Promise<number> {
    return runAffected({ rootDir: tmp, positional: [], flags: { files: 'shipments.ts', ...flags } })
  }

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'koncepto-for-task-'))
    await mkdir(join(tmp, '.koncept/concepts'), { recursive: true })
    stdout = ''
    stderr = ''
    bodies = []
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    claudeCodeDeps.find = () => null // never the real claude in a unit test
    outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      stdout += typeof c === 'string' ? c : c.toString()
      return true
    })
    errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      stderr += typeof c === 'string' ? c : c.toString()
      return true
    })
  })

  afterEach(async () => {
    outSpy.mockRestore()
    errSpy.mockRestore()
    vi.unstubAllGlobals()
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.FAKE_CLAUDE_REPLY_BY_NEEDLE
    delete process.env.FAKE_CLAUDE_CALLS
    claudeCodeDeps.find = realFind
    await rm(tmp, { recursive: true, force: true })
  })

  /** Fake `claude` as a real child; it answers each prompt by what it contains. */
  function useFakeClaude(byNeedle: Record<string, unknown>): () => Promise<number> {
    claudeCodeDeps.find = () => ({ command: process.execPath, prefixArgs: [FAKE_CLAUDE] })
    process.env.FAKE_CLAUDE_REPLY_BY_NEEDLE = JSON.stringify({ '*': FOREIGN, ...byNeedle })
    const calls = join(tmp, 'claude-calls.log')
    process.env.FAKE_CLAUDE_CALLS = calls
    return async () =>
      existsSync(calls) ? (await readFile(calls, 'utf-8')).trim().split('\n').length : 0
  }

  async function ledger(): Promise<Array<Record<string, unknown>>> {
    return (await readFile(join(tmp, '.koncept/cache/for-task.jsonl'), 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  }

  describe('--judge claude-code', () => {
    it('asks the for-task-v1 question once per invariant, through claude, not the API', async () => {
      await writeConcept()
      const calls = useFakeClaude({ 'Cancelled orders': APPLIES })
      const code = await run({ 'for-task': TASK, judge: 'claude-code', json: true })
      expect(code).toBe(1)
      expect(await calls()).toBe(2)
      const out = JSON.parse(stdout)
      expect(out.judge).toBe('claude-code')
      expect(out.prompt_version).toBe('for-task-v1')
      expect(out.kept.map((k: { invariant_id: string }) => k.invariant_id)).toEqual([
        'cancelled-apart',
      ])
      expect(out.usage).toMatchObject({ calls: 2, input_tokens: 2406, output_tokens: 120 })
      expect(bodies).toHaveLength(0) // the API was never called
    })

    it('drops a yes whose quote was invented', async () => {
      await writeConcept()
      useFakeClaude({ 'Cancelled orders': { ...APPLIES, task_quote: 'keep every order active' } })
      await run({ 'for-task': TASK, judge: 'claude-code', json: true })
      const out = JSON.parse(stdout)
      expect(out.kept).toHaveLength(0)
      expect(out.counters.unverified).toBe(1)
    })

    it('writes one ledger line per verdict, saying the provider', async () => {
      await writeConcept()
      useFakeClaude({ 'Cancelled orders': APPLIES })
      await run({ 'for-task': TASK, judge: 'claude-code' })
      const lines = await ledger()
      expect(lines).toHaveLength(2)
      expect(lines.every((l) => l.provider === 'claude-code')).toBe(true)
      expect(lines[0]).toMatchObject({ usage: { input_tokens: 1203, output_tokens: 60 } })
    })

    it('keys the cache by provider: an API verdict is not reused by --judge claude-code', async () => {
      await writeConcept()
      stubJudge({ 'Cancelled orders': APPLIES })
      await run({ 'for-task': TASK, judge: 'api' })
      expect(bodies).toHaveLength(2)
      const calls = useFakeClaude({ 'Cancelled orders': APPLIES })
      await run({ 'for-task': TASK, judge: 'claude-code' })
      expect(await calls()).toBe(2)
    })

    it('does not reuse a verdict cached under another judge system prompt', async () => {
      await writeConcept()
      stubJudge({ 'Cancelled orders': APPLIES })
      await run({ 'for-task': TASK, judge: 'api' })
      const prompt = (bodies[0].messages as Array<{ content: string }>)[0].content
      expect(cacheKey('api', 'claude-sonnet-5-5', prompt, 'another system prompt')).not.toBe(
        cacheKey('api', 'claude-sonnet-5-5', prompt),
      )
      // Same ledger, keys as the old code wrote them (no system prompt in the key).
      const oldKey = sha256(`api\nclaude-sonnet-5-5\n${prompt}`)
      const old = (await ledger()).map((l) => JSON.stringify({ ...l, key: oldKey }))
      await writeFile(join(tmp, '.koncept/cache/for-task.jsonl'), old.join('\n') + '\n')
      bodies.length = 0
      await run({ 'for-task': TASK, judge: 'api' })
      expect(bodies.length).toBeGreaterThan(0)
    })

    it('auto reuses a frozen verdict from either provider and starts nothing', async () => {
      await writeConcept()
      const calls = useFakeClaude({ 'Cancelled orders': APPLIES })
      await run({ 'for-task': TASK, judge: 'claude-code' })
      expect(await calls()).toBe(2)
      stdout = ''
      // auto with a key would pick the API; the claude-code verdicts still count.
      stubJudge({})
      const code = await run({ 'for-task': TASK })
      expect(await calls()).toBe(2)
      expect(bodies).toHaveLength(0)
      expect(code).toBe(1)
    })

    it('auto without a key uses claude when it is on PATH', async () => {
      await writeConcept()
      delete process.env.ANTHROPIC_API_KEY
      const calls = useFakeClaude({ 'Cancelled orders': APPLIES })
      expect(await run({ 'for-task': TASK })).toBe(1)
      expect(await calls()).toBe(2)
    })

    it('exits 2 when the claude process fails, and lists nothing', async () => {
      await writeConcept()
      useFakeClaude({})
      process.env.FAKE_CLAUDE_MODE = 'fail'
      try {
        expect(await run({ 'for-task': TASK, judge: 'claude-code' })).toBe(2)
      } finally {
        delete process.env.FAKE_CLAUDE_MODE
      }
      expect(stdout).toBe('')
      expect(stderr).toContain('not logged in')
    })
  })

  it('--judge api runs the per-invariant calls in parallel', async () => {
    await writeConcept()
    let inFlight = 0
    let peak = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 20))
        inFlight--
        const text = JSON.stringify(FOREIGN)
        const usage = { input_tokens: 300, output_tokens: 40 }
        return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage }), {
          status: 200,
        })
      }),
    )
    expect(await run({ 'for-task': TASK, judge: 'api' })).toBe(0)
    expect(peak).toBe(2)
  })

  it('--judge api retries a 429 (rate limit) instead of failing the run', async () => {
    await writeConcept()
    let calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++
        if (calls === 1) {
          return new Response('{"type":"error"}', { status: 429, headers: { 'retry-after': '0' } })
        }
        const text = JSON.stringify(FOREIGN)
        const usage = { input_tokens: 300, output_tokens: 40 }
        return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage }), {
          status: 200,
        })
      }),
    )
    expect(await run({ 'for-task': TASK, judge: 'api' })).toBe(0)
    expect(calls).toBe(3)
  })

  it('exits 2 when neither a key nor claude is available, naming both ways out', async () => {
    await writeConcept()
    delete process.env.ANTHROPIC_API_KEY
    expect(await run({ 'for-task': TASK })).toBe(2)
    expect(stderr).toContain('ANTHROPIC_API_KEY')
    expect(stderr).toContain('--judge claude-code')
  })

  it('shows what survives as a check to run after the change, not as a rule', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': APPLIES })
    const code = await run({ 'for-task': TASK })
    expect(code).toBe(1)
    // Handwritten on purpose: this is the text a hook puts in front of an agent.
    expect(stdout).toBe(
      'After your change, check that these still hold (they are not a reason to skip the change):\n' +
        '- order-shipments / cancelled-apart: Cancelled orders are listed separately, never merged into the next shipment.\n',
    )
    expect(stderr).toContain('1 of 2 invariant(s) apply to the task')
  })

  it('keeps a multi-line description on its one line', async () => {
    await writeConcept()
    const yaml = join(tmp, '.koncept/concepts/order-shipments.yaml')
    const text = await readFile(yaml, 'utf-8')
    await writeFile(
      yaml,
      text.replace(
        'description: Cancelled orders are listed separately, never merged into the next shipment.',
        'description: |\n      Cancelled orders are listed separately,\n      never merged into the next shipment.',
      ),
      'utf-8',
    )
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': TASK })
    expect(stdout.split('\n')[1]).toBe(
      '- order-shipments / cancelled-apart: Cancelled orders are listed separately, never merged into the next shipment.',
    )
  })

  it('prints nothing at all when no invariant survives, so a hook injects nothing', async () => {
    await writeConcept()
    stubJudge({})
    expect(await run({ 'for-task': TASK })).toBe(0)
    expect(stdout).toBe('')
    expect(stderr).toContain('0 of 2 invariant(s) apply to the task')
  })

  it('judges with claude-sonnet-5-5 unless --model says otherwise', async () => {
    await writeConcept()
    stubJudge({})
    await run({ 'for-task': TASK })
    expect(bodies[0].model).toBe('claude-sonnet-5-5')
  })

  it('keeps the --json shape', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': TASK, json: true })
    expect(Object.keys(JSON.parse(stdout))).toEqual([
      'changed_files',
      'task_sha256',
      'model',
      'judge',
      'prompt_version',
      'kept',
      'dropped',
      'counters',
      'usage',
    ])
  })

  it('sends the same system prompt as the claude-code judge (verdicts must not depend on the provider)', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': TASK, json: true })
    expect(bodies[0].system).toBe(JUDGE_SYSTEM_PROMPT)
  })

  it('asks for structured output and reads the measured usage', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': TASK, json: true })
    const format = (bodies[0].output_config as { format: { type: string } }).format
    expect(format.type).toBe('json_schema')
    const out = JSON.parse(stdout)
    expect(out.usage).toMatchObject({ calls: 2, input_tokens: 600, output_tokens: 80 })
    expect(out.dropped[0]).toMatchObject({ invariant_id: 'shipments-sorted', outcome: 'not_applicable' })
    expect(out.counters).toMatchObject({ candidates: 2, kept: 1, not_applicable: 1 })
  })

  it('exits 0 when nothing that survives is high', async () => {
    await writeConcept()
    stubJudge({})
    expect(await run({ 'for-task': TASK })).toBe(0)
  })

  it('drops a yes whose quote is not in the task', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': { ...APPLIES, task_quote: 'keep every order active' } })
    await run({ 'for-task': TASK, json: true })
    const out = JSON.parse(stdout)
    expect(out.kept).toHaveLength(0)
    expect(out.counters.unverified).toBe(1)
  })

  it('reads the task text from @file', async () => {
    await writeConcept()
    await writeFile(join(tmp, 'task.md'), TASK, 'utf-8')
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': '@task.md' })
    expect(stdout).toContain('- order-shipments / cancelled-apart:')
  })

  it('a second run decides nothing again and needs no API key', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': TASK })
    expect(bodies).toHaveLength(2)
    delete process.env.ANTHROPIC_API_KEY
    stdout = ''
    const code = await run({ 'for-task': TASK })
    expect(bodies).toHaveLength(2)
    expect(code).toBe(1)
    expect(stdout).toContain('order-shipments / cancelled-apart')
  })

  it('appends verdicts to a ledger the repo ignores', async () => {
    await writeConcept()
    stubJudge({ 'Cancelled orders': APPLIES })
    await run({ 'for-task': TASK })
    const lines = (await readFile(join(tmp, '.koncept/cache/for-task.jsonl'), 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ concept_id: 'order-shipments', usage: { input_tokens: 300 } })
    expect(typeof lines[0].latency_ms).toBe('number')
    expect(existsSync(join(tmp, '.koncept/cache/.gitignore'))).toBe(true)
  })

  it('exits 2 without listing anything when the judge fails', async () => {
    await writeConcept()
    stubJudge({ throw: true })
    expect(await run({ 'for-task': TASK })).toBe(2)
    expect(stderr).toContain('order-shipments:')
    expect(stdout).toBe('')
  })

  it('keeps the verdicts already paid for when the judge fails half way', async () => {
    await writeConcept()
    // The second invariant's call fails every time (the client retries once).
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        if (init.body.includes('Shipments are sorted')) throw new Error('network down')
        bodies.push(JSON.parse(init.body) as Record<string, unknown>)
        const text = JSON.stringify(FOREIGN)
        const usage = { input_tokens: 300, output_tokens: 40 }
        return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage }), {
          status: 200,
        })
      }),
    )
    expect(await run({ 'for-task': TASK })).toBe(2)
    const ledger = await readFile(join(tmp, '.koncept/cache/for-task.jsonl'), 'utf-8')
    expect(ledger.trim().split('\n')).toHaveLength(1)
    bodies = []
    stubJudge({})
    expect(await run({ 'for-task': TASK })).toBe(0)
    expect(bodies).toHaveLength(1)
  })

  it('exits 2 when a judge call is needed and there is no API key', async () => {
    await writeConcept()
    delete process.env.ANTHROPIC_API_KEY
    stubJudge({})
    expect(await run({ 'for-task': TASK })).toBe(2)
    expect(stderr).toContain('ANTHROPIC_API_KEY')
  })

  it('exits 2 on a missing or empty task text', async () => {
    await writeConcept()
    expect(await run({ 'for-task': true })).toBe(2)
    expect(await run({ 'for-task': '   ' })).toBe(2)
    expect(stderr).toContain('--for-task')
  })

  it('refuses --require-ack together with --for-task', async () => {
    await writeConcept()
    expect(await run({ 'for-task': TASK, 'require-ack': true })).toBe(2)
  })

  it('needs no key and makes no call when no file has a concept', async () => {
    await writeConcept()
    delete process.env.ANTHROPIC_API_KEY
    stubJudge({})
    await writeFile(join(tmp, 'other.ts'), '//\n', 'utf-8')
    const code = await runAffected({
      rootDir: tmp,
      positional: [],
      flags: { files: 'other.ts', 'for-task': TASK },
    })
    expect(code).toBe(0)
    expect(bodies).toHaveLength(0)
  })
})
