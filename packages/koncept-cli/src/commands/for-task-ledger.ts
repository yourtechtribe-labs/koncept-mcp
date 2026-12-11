/**
 * The append-only ledger of `koncepto affected --for-task`, which doubles as
 * the verdict cache (first entry per key wins: a re-run never re-decides).
 *
 * The key carries the judge provider, so a verdict decided through the API and
 * one decided through Claude Code are never mixed under one key; each line also
 * says which provider decided it.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FOR_TASK_PROMPT_VERSION,
  asVerdict,
  type FreshVerdict,
  type TaskVerdict,
} from '@yourtechtribe-labs/koncept-core'
import { JUDGE_SYSTEM_PROMPT } from './anthropic-client.js'
import type { JudgeProvider } from './judge-select.js'

const LEDGER_DIR = '.koncept/cache'
const LEDGER_FILE = 'for-task.jsonl'
const LEDGER_GITIGNORE = '# Local verdict cache of `koncepto affected --for-task`. Never commit.\n*\n'

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * Cache key of one invariant's verdict: provider + model + judge system prompt +
 * prompt. The system prompt is in the key because it changes verdicts: changing
 * it invalidates the cache by itself, with no FOR_TASK_PROMPT_VERSION bump.
 */
export function cacheKey(
  provider: JudgeProvider,
  model: string,
  prompt: string,
  system: string = JUDGE_SYSTEM_PROMPT,
): string {
  return sha256(`${provider}\n${model}\n${system}\n${prompt}`)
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

export interface LedgerRun {
  rootDir: string
  model: string
  provider: JudgeProvider
  taskSha: string
}

/** The onFresh callback: one line per verdict, appended as soon as it is decided. */
export function ledgerWriter(run: LedgerRun): (f: FreshVerdict) => void {
  return (f) => {
    const dir = join(run.rootDir, LEDGER_DIR)
    mkdirSync(dir, { recursive: true })
    const ignore = join(dir, '.gitignore')
    if (!existsSync(ignore)) writeFileSync(ignore, LEDGER_GITIGNORE, 'utf-8')
    const line = JSON.stringify({
      at: new Date().toISOString(),
      key: f.key,
      model: run.model,
      provider: run.provider,
      prompt_version: FOR_TASK_PROMPT_VERSION,
      task_sha256: run.taskSha,
      concept_id: f.concept_id,
      invariant_id: f.invariant_id,
      verdict: f.verdict,
      usage: f.call.usage,
      latency_ms: f.call.latency_ms,
    })
    appendFileSync(join(dir, LEDGER_FILE), line + '\n', 'utf-8')
  }
}
