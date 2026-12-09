/**
 * `--judge api|claude-code|auto`: which provider runs the LLM judge of review,
 * lint-naming and affected --for-task. `auto` (default): the API when
 * ANTHROPIC_API_KEY is set, else Claude Code when `claude` is on PATH, else an
 * error naming both ways out.
 */

import { makeAnthropicLlm } from './anthropic-client.js'
import { claudeCodeDeps, makeClaudeCodeLlm } from './claude-code-client.js'

export type JudgeProvider = 'api' | 'claude-code'
export type JudgeChoice = JudgeProvider | 'auto'

const CHOICES: readonly JudgeChoice[] = ['api', 'claude-code', 'auto']

export const NO_JUDGE_HINT =
  'set ANTHROPIC_API_KEY (--judge api) or install Claude Code so `claude` is on PATH (--judge claude-code)'

export function parseJudgeFlag(
  flag: string | boolean | undefined,
): { ok: true; choice: JudgeChoice } | { ok: false; error: string } {
  if (flag === undefined) return { ok: true, choice: 'auto' }
  if (typeof flag === 'string' && CHOICES.includes(flag as JudgeChoice)) {
    return { ok: true, choice: flag as JudgeChoice }
  }
  return { ok: false, error: `--judge must be one of ${CHOICES.join(', ')}` }
}

export function apiKeyFromEnv(): string | null {
  const key = process.env.ANTHROPIC_API_KEY
  return key === undefined || key.length === 0 ? null : key
}

/** The provider to use now, or why there is none. */
export function resolveJudge(
  choice: JudgeChoice,
): { ok: true; provider: JudgeProvider } | { ok: false; error: string } {
  const hasKey = apiKeyFromEnv() !== null
  if (choice === 'api') {
    return hasKey
      ? { ok: true, provider: 'api' }
      : { ok: false, error: 'ANTHROPIC_API_KEY is required for --judge api' }
  }
  const hasClaude = claudeCodeDeps.find() !== null
  if (choice === 'claude-code') {
    return hasClaude
      ? { ok: true, provider: 'claude-code' }
      : {
          ok: false,
          error: 'claude (Claude Code) is not on PATH, required for --judge claude-code',
        }
  }
  if (hasKey) return { ok: true, provider: 'api' }
  if (hasClaude) return { ok: true, provider: 'claude-code' }
  return {
    ok: false,
    error: `no judge available (ANTHROPIC_API_KEY unset, claude not on PATH): ${NO_JUDGE_HINT}`,
  }
}

/** Plain-text judge for review and lint-naming: one call per prompt. */
export function makeLlm(
  provider: JudgeProvider,
  model: string,
): (prompt: string) => Promise<string> {
  if (provider === 'claude-code') return makeClaudeCodeLlm(model)
  return makeAnthropicLlm(apiKeyFromEnv() ?? '', model)
}

/** Resolve `--judge` for review/lint-naming; prints the error under `cmd` and returns null. */
export function judgeLlmOrReport(
  cmd: string,
  flag: string | boolean | undefined,
  model: string,
): { provider: JudgeProvider; llm: (prompt: string) => Promise<string> } | null {
  const parsed = parseJudgeFlag(flag)
  const resolved = parsed.ok ? resolveJudge(parsed.choice) : parsed
  if (!resolved.ok) {
    process.stderr.write(`koncepto ${cmd}: ${resolved.error}\n`)
    return null
  }
  return { provider: resolved.provider, llm: makeLlm(resolved.provider, model) }
}
