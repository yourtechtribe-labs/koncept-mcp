import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  claudeArgs,
  claudeCodeDeps,
  makeClaudeCodeJudge,
  makeClaudeCodeLlm,
} from '../src/commands/claude-code-client.js'
import { childEnv, findOnPath } from '../src/commands/claude-bin.js'

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
const SCHEMA = { type: 'object', properties: { x: { type: 'string' } } }

describe('claude-code judge (fake claude as a real child process)', () => {
  let tmp: string
  let trace: string
  const saved = { ...process.env }
  const realFind = claudeCodeDeps.find

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'koncepto-cc-'))
    trace = join(tmp, 'trace.json')
    process.env.FAKE_CLAUDE_TRACE = trace
    delete process.env.FAKE_CLAUDE_MODE
    claudeCodeDeps.find = () => ({ command: process.execPath, prefixArgs: [FAKE] })
  })

  afterEach(async () => {
    process.env = { ...saved }
    claudeCodeDeps.find = realFind
    await rm(tmp, { recursive: true, force: true })
  })

  async function traced(): Promise<{ argv: string[]; sawKey: boolean; prompt: string }> {
    return JSON.parse(await readFile(trace, 'utf-8'))
  }

  it('reads the structured output and the measured usage, cache tokens included', async () => {
    process.env.FAKE_CLAUDE_REPLY = JSON.stringify({ x: 'hi' })
    const reply = await makeClaudeCodeJudge('claude-sonnet-5-5', SCHEMA)('judge this')
    expect(JSON.parse(reply.text)).toEqual({ x: 'hi' })
    expect(reply.usage).toEqual({ input_tokens: 1203, output_tokens: 60 })
    expect(typeof reply.latency_ms).toBe('number')
    expect((await traced()).prompt).toBe('judge this')
  })

  it('reports usage as null when the CLI gives none, never a made-up number', async () => {
    process.env.FAKE_CLAUDE_MODE = 'no-usage'
    process.env.FAKE_CLAUDE_REPLY = JSON.stringify({ x: 'hi' })
    const reply = await makeClaudeCodeJudge('claude-sonnet-5-5', SCHEMA)('p')
    expect(reply.usage).toBeNull()
  })

  it('falls back to `result` when there is no structured_output', async () => {
    process.env.FAKE_CLAUDE_MODE = 'no-structured'
    process.env.FAKE_CLAUDE_REPLY = JSON.stringify({ x: 'hi' })
    expect(await makeClaudeCodeLlm('claude-sonnet-5-5')('p')).toBe('{"x":"hi"}')
  })

  it('never hands ANTHROPIC_API_KEY to the child (canary: let it through and this goes red)', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak'
    process.env.FAKE_CLAUDE_REPLY = JSON.stringify({ x: 'hi' })
    await makeClaudeCodeJudge('claude-sonnet-5-5', SCHEMA)('p')
    expect((await traced()).sawKey).toBe(false)
  })

  it('fails on output that is not JSON', async () => {
    process.env.FAKE_CLAUDE_MODE = 'not-json'
    await expect(makeClaudeCodeLlm('m')('p')).rejects.toThrow(/not JSON/)
  })

  it('fails when the process exits non-zero, with its stderr', async () => {
    process.env.FAKE_CLAUDE_MODE = 'fail'
    await expect(makeClaudeCodeLlm('m')('p')).rejects.toThrow(/exited 1.*not logged in/)
  })

  it('fails when the CLI reports is_error', async () => {
    process.env.FAKE_CLAUDE_MODE = 'is-error'
    await expect(makeClaudeCodeLlm('m')('p')).rejects.toThrow(/rate limited/)
  })

  it('fails clearly when claude is not on PATH', async () => {
    claudeCodeDeps.find = () => null
    await expect(makeClaudeCodeLlm('m')('p')).rejects.toThrow(/claude.*PATH/)
  })
})

describe('claudeArgs', () => {
  it('runs headless with no tools, no session, no settings, the model and the schema', () => {
    const args = claudeArgs('claude-sonnet-5-5', SCHEMA)
    expect(args).toEqual(
      expect.arrayContaining(['-p', '--output-format', 'json', '--no-session-persistence']),
    )
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args[args.indexOf('--model') + 1]).toBe('claude-sonnet-5-5')
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1])).toEqual(SCHEMA)
    expect(args).toContain('--strict-mcp-config')
    expect(args[args.indexOf('--system-prompt') + 1]).toMatch(/^You are a judge\./)
    expect(args).not.toContain('--bare')
  })
  it('leaves --json-schema out when there is no schema', () => {
    expect(claudeArgs('m')).not.toContain('--json-schema')
  })
})

describe('childEnv', () => {
  it('drops the API key whatever its case, and keeps the rest', () => {
    const env = childEnv({
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'a',
      anthropic_api_key: 'b',
      HOME: '/h',
    })
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' })
  })
})

describe('findOnPath', () => {
  it('finds the executable through PATH and PATHEXT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'koncepto-path-'))
    const { writeFile } = await import('node:fs/promises')
    const name = process.platform === 'win32' ? 'claude.exe' : 'claude'
    await writeFile(join(dir, name), '', { mode: 0o755 })
    const found = findOnPath('claude', { PATH: dir, PATHEXT: '.COM;.EXE;.CMD' })
    expect(found?.toLowerCase()).toBe(join(dir, name).toLowerCase())
    expect(findOnPath('claude', { PATH: join(dir, 'nope') })).toBeNull()
    await rm(dir, { recursive: true, force: true })
  })
})
