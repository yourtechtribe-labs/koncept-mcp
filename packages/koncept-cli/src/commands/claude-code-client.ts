/**
 * The `claude-code` judge provider: runs `claude -p` (Claude Code headless) so
 * the judge is paid by the Claude Code subscription, with no API key. Headless
 * flags checked against `claude --help` of Claude Code 2.1.340 (2026-12-09).
 *
 * The judge gets no tools (it can read and edit nothing), no saved session, no
 * settings (so no hooks: a hook that calls koncepto cannot recurse) and no MCP
 * servers. Never `--bare`: it skips the subscription's authentication. The
 * prompt goes on stdin, which is then closed (the CLI waits ~3 s otherwise).
 */

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { childEnv, findOnPath } from './claude-bin.js'
import type { JudgeReply } from './anthropic-client.js'

export interface ClaudeCommand {
  command: string
  /** Arguments before claude's own (a test runs `node fake-claude.mjs`). */
  prefixArgs: string[]
}

/** Seams for tests: where claude is, and how long a call may take. */
export const claudeCodeDeps: { find: () => ClaudeCommand | null; timeoutMs: number } = {
  find: () => {
    const path = findOnPath('claude', process.env)
    return path === null ? null : { command: path, prefixArgs: [] }
  },
  timeoutMs: 180_000,
}

/**
 * Replaces Claude Code's coding-agent system prompt: the judge decides from the
 * prompt's texts only. Measured (2026-12-09, trivial prompt): 4,118 input tokens
 * from the repo cwd with the default prompt, 1,127 with this one from a neutral
 * cwd (the child also runs in os.tmpdir(), so no repo CLAUDE.md or git context).
 */
export const JUDGE_SYSTEM_PROMPT =
  'You are a judge. Decide only from the texts given in the prompt and reply in the format it asks for.'

export function claudeArgs(model: string, schema?: Readonly<Record<string, unknown>>): string[] {
  const args = ['-p', '--output-format', 'json', '--model', model, '--tools', '']
  args.push('--no-session-persistence', '--strict-mcp-config', '--setting-sources', '')
  args.push('--system-prompt', JUDGE_SYSTEM_PROMPT)
  if (schema !== undefined) args.push('--json-schema', JSON.stringify(schema))
  return args
}

/** Plain-text judge for review and lint-naming. */
export function makeClaudeCodeLlm(model: string): (prompt: string) => Promise<string> {
  return async (prompt) => (await runClaude(prompt, model)).text
}

/** Structured judge for --for-task: text is the JSON of structured_output. */
export function makeClaudeCodeJudge(
  model: string,
  schema: Readonly<Record<string, unknown>>,
): (prompt: string) => Promise<JudgeReply> {
  return (prompt) => runClaude(prompt, model, schema)
}

async function runClaude(
  prompt: string,
  model: string,
  schema?: Readonly<Record<string, unknown>>,
): Promise<JudgeReply> {
  const cmd = claudeCodeDeps.find()
  if (cmd === null) throw new Error('claude (Claude Code) is not on PATH')
  if (/\.(cmd|bat)$/i.test(cmd.command)) {
    throw new Error(
      `${cmd.command} is a shell shim, which koncepto cannot run without a shell; ` +
        'install the native Claude Code binary (claude.exe) or use --judge api',
    )
  }
  const started = performance.now()
  const { code, stdout, stderr } = await exec(
    cmd,
    [...cmd.prefixArgs, ...claudeArgs(model, schema)],
    prompt,
  )
  const latency_ms = Math.round(performance.now() - started)
  return { ...parseReply(code, stdout, stderr), latency_ms }
}

interface Raw {
  is_error?: unknown
  result?: unknown
  structured_output?: unknown
  usage?: Record<string, unknown>
}

/** stdout only; stderr is used for the error message. */
export function parseReply(
  code: number | null,
  stdout: string,
  stderr: string,
): Omit<JudgeReply, 'latency_ms'> {
  let raw: Raw
  try {
    raw = JSON.parse(stdout) as Raw
  } catch {
    if (code !== 0)
      throw new Error(`claude exited ${code}: ${(stderr || stdout).trim().slice(0, 300)}`)
    throw new Error(`claude output is not JSON: ${stdout.trim().slice(0, 200)}`)
  }
  if (raw.is_error === true || code !== 0) {
    const why = typeof raw.result === 'string' ? raw.result : stderr.trim()
    throw new Error(`claude exited ${code} with an error: ${why.slice(0, 300)}`)
  }
  const text =
    raw.structured_output !== undefined ? JSON.stringify(raw.structured_output) : raw.result
  if (typeof text !== 'string') throw new Error('claude reply had no result')
  return { text, usage: usageOf(raw.usage) }
}

/**
 * Input counts every token the model read: uncached + cache writes + cache
 * reads (the CLI reports them apart, and most of a call is cache). null when
 * the reply carries no usage: measured or nothing.
 */
function usageOf(u: Record<string, unknown> | undefined): JudgeReply['usage'] {
  if (
    u === undefined ||
    typeof u.input_tokens !== 'number' ||
    typeof u.output_tokens !== 'number'
  ) {
    return null
  }
  const n = (v: unknown): number => (typeof v === 'number' ? v : 0)
  const input = u.input_tokens + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens)
  return { input_tokens: input, output_tokens: u.output_tokens }
}

function exec(
  cmd: ClaudeCommand,
  args: string[],
  input: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.command, args, {
      env: childEnv(process.env),
      cwd: tmpdir(),
      stdio: 'pipe',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), claudeCodeDeps.timeoutMs)
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf-8')))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf-8')))
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`could not start claude: ${err.message}`))
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (signal !== null)
        reject(new Error(`claude was stopped (${signal}) after ${claudeCodeDeps.timeoutMs} ms`))
      else resolve({ code, stdout, stderr })
    })
    child.stdin.end(input, 'utf-8')
  })
}
