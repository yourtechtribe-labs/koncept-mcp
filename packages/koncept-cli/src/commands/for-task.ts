/**
 * `koncepto affected --for-task <text|@file>` (#58): the CLI half of
 * filterForTask. Owns what core may not do: read the task file, hash, call the
 * Anthropic API, and keep the append-only ledger that doubles as the verdict
 * cache (first entry per key wins: a re-run never re-decides).
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  FOR_TASK_PROMPT_VERSION,
  TASK_VERDICT_SCHEMA,
  asVerdict,
  filterForTask,
  type AffectedReport,
  type ForTaskResult,
  type FreshVerdict,
  type TaskVerdict,
} from '@yourtechtribe-labs/koncept-core'
import { makeAnthropicJudge } from './anthropic-client.js'

export interface ForTaskRun {
  rootDir: string
  taskText: string
  model: string
  json: boolean
}

const LEDGER_DIR = '.koncept/cache'
const LEDGER_FILE = 'for-task.jsonl'
const LEDGER_GITIGNORE = '# Local verdict cache of `koncepto affected --for-task`. Never commit.\n*\n'

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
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

/** Frozen verdicts by key. Lines that do not parse are skipped, never fatal. */
export function loadLedger(rootDir: string): Map<string, TaskVerdict> {
  const file = join(rootDir, LEDGER_DIR, LEDGER_FILE)
  const cache = new Map<string, TaskVerdict>()
  if (!existsSync(file)) return cache
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    const entry = parseLine(line)
    if (entry === null || cache.has(entry.key)) continue
    const verdict = asVerdict(entry.verdict)
    if (verdict !== null) cache.set(entry.key, verdict)
  }
  return cache
}

function parseLine(line: string): { key: string; verdict: unknown } | null {
  if (line.trim().length === 0) return null
  try {
    const o = JSON.parse(line) as { key?: unknown; verdict?: unknown }
    return typeof o.key === 'string' ? { key: o.key, verdict: o.verdict } : null
  } catch {
    return null
  }
}

/** Append one decided verdict; called per verdict so a later failure loses none. */
function appendLedger(run: ForTaskRun, f: FreshVerdict): void {
  const dir = join(run.rootDir, LEDGER_DIR)
  mkdirSync(dir, { recursive: true })
  const ignore = join(dir, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, LEDGER_GITIGNORE, 'utf-8')
  const line = JSON.stringify({
    at: new Date().toISOString(),
    key: f.key,
    model: run.model,
    prompt_version: FOR_TASK_PROMPT_VERSION,
    task_sha256: sha256(run.taskText),
    concept_id: f.concept_id,
    invariant_id: f.invariant_id,
    verdict: f.verdict,
    usage: f.call.usage,
    latency_ms: f.call.latency_ms,
  })
  appendFileSync(join(dir, LEDGER_FILE), line + '\n', 'utf-8')
}

/** Filter `report` for the task, write the ledger, print, return the exit code. */
export async function runForTask(report: AffectedReport, run: ForTaskRun): Promise<number> {
  const cache = loadLedger(run.rootDir)
  const apiKey = (): string => {
    const key = process.env.ANTHROPIC_API_KEY
    if (key === undefined || key.length === 0) throw new Error('ANTHROPIC_API_KEY is required')
    return key
  }
  let result: ForTaskResult
  try {
    result = await filterForTask(report, {
      taskText: run.taskText,
      judge: makeAnthropicJudge(apiKey, run.model, TASK_VERDICT_SCHEMA),
      cached: (key) => cache.get(key),
      keyFor: (prompt) => sha256(`${run.model}\n${prompt}`),
      onFresh: (fresh) => appendLedger(run, fresh),
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    process.stderr.write(`koncepto affected: ${detail}\n`)
    return 2
  }
  if (run.json) printJson(report, run, result)
  else printHuman(result)
  return result.kept.some((k) => k.severity === 'high') ? 1 : 0
}

function printJson(report: AffectedReport, run: ForTaskRun, result: ForTaskResult): void {
  const strip = ({ key: _key, ...rest }: ForTaskResult['kept'][number]): object => rest
  const out = {
    changed_files: report.changed_files,
    task_sha256: sha256(run.taskText),
    model: run.model,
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
  process.stdout.write(`${c.kept} of ${c.candidates} invariant(s) apply to the task\n`)
  for (const k of result.kept) {
    process.stdout.write(`  ${k.concept_id} / ${k.invariant_id} [${k.severity}]: ${k.description}\n`)
  }
  process.stderr.write(
    `koncepto affected --for-task: ${c.not_applicable} not applicable · ${c.abstained} unsure · ` +
      `${c.unverified} unverified · ${c.invalid} invalid · ${c.cached} cached · ` +
      `${result.usage.calls} call(s), ${result.usage.input_tokens} in / ${result.usage.output_tokens} out tokens\n`,
  )
}
