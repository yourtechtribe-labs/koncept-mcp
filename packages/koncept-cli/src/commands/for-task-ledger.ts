/**
 * The append-only ledger of `koncepto affected --for-task`, which doubles as
 * the verdict cache (first entry per key wins: a re-run never re-decides).
 *
 * The key carries the provider, so verdicts decided by different ways of
 * asking (one call per invariant through the API, one call per task through
 * Claude Code) are never mixed under one key. A Claude Code call decides many
 * verdicts at once: it is written once as a `call` line, and each verdict line
 * points at it by `call_id` instead of repeating its usage.
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FOR_TASK_BATCH_PROMPT_VERSION,
  FOR_TASK_PROMPT_VERSION,
  asVerdict,
  type FreshVerdict,
  type JudgeCall,
  type TaskVerdict,
} from '@yourtechtribe-labs/koncept-core'
import type { JudgeProvider } from './judge-select.js'

const LEDGER_DIR = '.koncept/cache'
const LEDGER_FILE = 'for-task.jsonl'
const LEDGER_GITIGNORE = '# Local verdict cache of `koncepto affected --for-task`. Never commit.\n*\n'

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/** The prompt version that decided a verdict of this provider. */
export function promptVersionOf(provider: JudgeProvider): string {
  return provider === 'claude-code' ? FOR_TASK_BATCH_PROMPT_VERSION : FOR_TASK_PROMPT_VERSION
}

/** Cache key of one invariant's verdict: provider + how it was asked + model + prompt. */
export function cacheKey(provider: JudgeProvider, model: string, prompt: string): string {
  return sha256(`${provider}\n${promptVersionOf(provider)}\n${model}\n${prompt}`)
}

/** Frozen verdicts by key. Lines that do not parse (and `call` lines) are skipped. */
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

/**
 * Returns the onFresh callback: appends each decided verdict as soon as it is
 * decided, so a later failure loses none.
 */
export function ledgerWriter(run: LedgerRun): (f: FreshVerdict) => void {
  const callIds = new WeakMap<JudgeCall, string>()
  return (f) => {
    const base = {
      at: new Date().toISOString(),
      key: f.key,
      model: run.model,
      provider: run.provider,
      prompt_version: promptVersionOf(run.provider),
      task_sha256: run.taskSha,
      concept_id: f.concept_id,
      invariant_id: f.invariant_id,
      verdict: f.verdict,
    }
    if (run.provider === 'api') {
      append(run.rootDir, { ...base, usage: f.call.usage, latency_ms: f.call.latency_ms })
      return
    }
    let callId = callIds.get(f.call)
    if (callId === undefined) {
      callId = randomUUID()
      callIds.set(f.call, callId)
      append(run.rootDir, callLine(run, callId, f.call))
    }
    append(run.rootDir, { ...base, call_id: callId })
  }
}

function callLine(run: LedgerRun, callId: string, call: JudgeCall): object {
  return {
    at: new Date().toISOString(),
    type: 'call',
    call_id: callId,
    provider: run.provider,
    model: run.model,
    prompt_version: promptVersionOf(run.provider),
    task_sha256: run.taskSha,
    usage: call.usage,
    latency_ms: call.latency_ms,
  }
}

function append(rootDir: string, line: object): void {
  const dir = join(rootDir, LEDGER_DIR)
  mkdirSync(dir, { recursive: true })
  const ignore = join(dir, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, LEDGER_GITIGNORE, 'utf-8')
  appendFileSync(join(dir, LEDGER_FILE), JSON.stringify(line) + '\n', 'utf-8')
}
