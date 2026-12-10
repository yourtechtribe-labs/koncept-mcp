/**
 * `koncepto affected --for-task <text|@file>` (#58): the CLI half of
 * filterForTask. Owns what core may not do: read the task file, hash, call the
 * Anthropic API, and keep the append-only ledger that doubles as the verdict
 * cache (first entry per key wins: a re-run never re-decides).
 *
 * `--judge` picks who decides: the API or Claude Code (`claude -p`). Both ask
 * the same for-task-v1 question, one call per invariant, and with both the calls
 * run in parallel (JUDGE_CONCURRENCY at a time): a `claude -p` process takes
 * seconds to start, and an API call takes 2-3 s. The ledger lives in
 * for-task-ledger.ts.
 *
 * Why not one call for all the invariants of a task: measured (2026-12-09, 9
 * invariants, 2 tasks) it was as fast as the parallel calls but did not give
 * the same verdicts as asking one invariant at a time (on one task it kept 4
 * invariants where the per-invariant judge kept 5-6, sharing only 2). The
 * parallel calls gave the per-invariant verdicts in the same wall time.
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  FOR_TASK_PROMPT_VERSION,
  TASK_VERDICT_SCHEMA,
  buildForTaskPrompt,
  filterForTask,
  type AffectedReport,
  type ForTaskOptions,
  type ForTaskResult,
  type TaskVerdict,
} from '@yourtechtribe-labs/koncept-core'
import { makeAnthropicJudge } from './anthropic-client.js'
import { makeClaudeCodeJudge } from './claude-code-client.js'
import { renderForTaskCheck } from './for-task-render.js'
import { cacheKey, ledgerWriter, loadLedger, sha256 } from './for-task-ledger.js'
import {
  apiKeyFromEnv,
  resolveJudge,
  type JudgeChoice,
  type JudgeProvider,
} from './judge-select.js'

/**
 * Judge calls in flight at once, for either provider. Measured with 9
 * invariants (2026-12-09/10): `claude -p` 6.5-9.3 s in parallel against 33-50 s
 * one after another; the API 23-26 s one after another. With Claude Code each
 * call is a whole process, so the cap keeps a task with dozens of invariants
 * from starting dozens of them; with the API a 429 is waited out and retried.
 */
export const JUDGE_CONCURRENCY = 8

export interface ForTaskRun {
  rootDir: string
  taskText: string
  model: string
  judge: JudgeChoice
  json: boolean
}

/** `--for-task` value → task text. `@path` reads a file relative to rootDir. */
export function resolveTaskText(
  flag: string | boolean | undefined,
  rootDir: string,
): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof flag !== 'string') return { ok: false, error: '--for-task needs a text or @file' }
  let text = flag
  if (flag.startsWith('@')) {
    const path = resolve(rootDir, flag.slice(1))
    if (!existsSync(path)) return { ok: false, error: `--for-task file not found: ${flag.slice(1)}` }
    text = readFileSync(path, 'utf-8')
  }
  if (text.trim().length === 0) return { ok: false, error: '--for-task text is empty' }
  return { ok: true, text }
}

/**
 * Which provider's frozen verdicts count. An explicit `--judge X` reads only
 * X's; `auto` accepts either, and resolves a provider only if something is
 * still undecided (an all-cached run needs no key and starts no process).
 */
function lookup(run: ForTaskRun, cache: Map<string, TaskVerdict>) {
  const readable: JudgeProvider[] = run.judge === 'auto' ? ['api', 'claude-code'] : [run.judge]
  return (prompt: string): TaskVerdict | undefined => {
    for (const p of readable) {
      const hit = cache.get(cacheKey(p, run.model, prompt))
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

/** Filter `report` for the task, write the ledger, print, return the exit code. */
export async function runForTask(report: AffectedReport, run: ForTaskRun): Promise<number> {
  const find = lookup(run, loadLedger(run.rootDir))
  const prompts = report.concepts.flatMap((c) =>
    c.invariants.map((inv) => buildForTaskPrompt(inv, run.taskText)),
  )
  let provider: JudgeProvider | null = null
  if (prompts.some((p) => find(p) === undefined)) {
    const resolved = resolveJudge(run.judge)
    if (!resolved.ok) {
      process.stderr.write(`koncepto affected: ${resolved.error}\n`)
      return 2
    }
    provider = resolved.provider
  }
  let result: ForTaskResult
  try {
    result = await judge(report, run, provider ?? (run.judge === 'auto' ? 'api' : run.judge), find)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    process.stderr.write(`koncepto affected: ${detail}\n`)
    return 2
  }
  if (run.json) printJson(report, run, provider, result)
  else printHuman(result)
  return result.kept.some((k) => k.severity === 'high') ? 1 : 0
}

function judge(
  report: AffectedReport,
  run: ForTaskRun,
  provider: JudgeProvider,
  find: (prompt: string) => TaskVerdict | undefined,
): Promise<ForTaskResult> {
  const promptOf = new Map<string, string>()
  const opts: Omit<ForTaskOptions, 'judge'> = {
    taskText: run.taskText,
    keyFor: (prompt) => {
      const key = cacheKey(provider, run.model, prompt)
      promptOf.set(key, prompt)
      return key
    },
    cached: (key) => {
      const prompt = promptOf.get(key)
      return prompt === undefined ? undefined : find(prompt)
    },
    onFresh: ledgerWriter({
      rootDir: run.rootDir,
      model: run.model,
      provider,
      taskSha: sha256(run.taskText),
    }),
  }
  if (provider === 'claude-code') {
    const judge = makeClaudeCodeJudge(run.model, TASK_VERDICT_SCHEMA)
    return filterForTask(report, { ...opts, judge, concurrency: JUDGE_CONCURRENCY })
  }
  const apiKey = (): string => {
    const key = apiKeyFromEnv()
    if (key === null) throw new Error('ANTHROPIC_API_KEY is required')
    return key
  }
  return filterForTask(report, {
    ...opts,
    judge: makeAnthropicJudge(apiKey, run.model, TASK_VERDICT_SCHEMA),
    concurrency: JUDGE_CONCURRENCY,
  })
}

function printJson(
  report: AffectedReport,
  run: ForTaskRun,
  provider: JudgeProvider | null,
  result: ForTaskResult,
): void {
  const strip = ({ key: _key, ...rest }: ForTaskResult['kept'][number]): object => rest
  const out = {
    changed_files: report.changed_files,
    task_sha256: sha256(run.taskText),
    model: run.model,
    /** Who judged this run's misses; null when every verdict came from the cache. */
    judge: provider,
    prompt_version: FOR_TASK_PROMPT_VERSION,
    kept: result.kept.map(strip),
    dropped: result.dropped.map(strip),
    counters: result.counters,
    usage: result.usage,
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

function printHuman(result: ForTaskResult): void {
  const c = result.counters
  const u = result.usage
  const tokens =
    u.input_tokens === null || u.output_tokens === null
      ? 'usage not reported'
      : `${u.input_tokens} in / ${u.output_tokens} out tokens`
  process.stdout.write(renderForTaskCheck(result.kept))
  process.stderr.write(
    `koncepto affected --for-task: ${c.kept} of ${c.candidates} invariant(s) apply to the task · ` +
      `${c.not_applicable} not applicable · ${c.abstained} unsure · ` +
      `${c.unverified} unverified · ${c.invalid} invalid · ${c.cached} cached · ` +
      `${u.calls} call(s), ${tokens}\n`,
  )
}
