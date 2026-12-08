/**
 * The judge's verdict for `affected --for-task` (#58): its shape, how a reply
 * is parsed, and how the code checks it. The LLM decides whether an invariant
 * constrains the described task; it must quote both texts, and the quotes are
 * checked here as plain substrings. A verdict whose quotes do not check out is
 * never shown: the model cites, the code confirms.
 *
 * Pure: no I/O. Abstention (`unsure`) is its own outcome, never an error.
 */

export type Applies = 'yes' | 'no' | 'unsure'

export interface TaskVerdict {
  applies: Applies
  /** Literal span copied from the invariant text. */
  invariant_quote: string
  /** Literal span copied from the task text. */
  task_quote: string
  reason: string
}

export type ForTaskOutcome = 'kept' | 'not_applicable' | 'abstained' | 'unverified' | 'invalid'

export interface Classification {
  outcome: ForTaskOutcome
  /** Both quotes found in their source (false also when there is no verdict). */
  quotesVerified: boolean
}

const APPLIES: readonly Applies[] = ['yes', 'no', 'unsure']

/** JSON schema sent as the structured-output format; mirrors TaskVerdict. */
export const TASK_VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    applies: { type: 'string', enum: [...APPLIES] },
    invariant_quote: { type: 'string' },
    task_quote: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['applies', 'invariant_quote', 'task_quote', 'reason'],
  additionalProperties: false,
} as const

/** Collapse every run of whitespace to one space and trim. */
export function normalizeSpaces(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** True when `quote`, non-empty, occurs in `source` once both are normalized. */
export function quoteIn(quote: string, source: string): boolean {
  const q = normalizeSpaces(quote)
  return q.length > 0 && normalizeSpaces(source).includes(q)
}

/**
 * Parse the judge's reply. Structured output should give clean JSON; prose
 * around it is tolerated. Anything that is not exactly a TaskVerdict → null
 * (the caller counts it as `invalid` and does not cache it).
 */
export function parseTaskVerdict(raw: string): TaskVerdict | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
  return asVerdict(obj)
}

/** Shape check, also used on verdicts read back from the ledger. */
export function asVerdict(obj: unknown): TaskVerdict | null {
  if (typeof obj !== 'object' || obj === null) return null
  const o = obj as Record<string, unknown>
  if (typeof o.applies !== 'string' || !APPLIES.includes(o.applies as Applies)) return null
  const fields = [o.invariant_quote, o.task_quote, o.reason]
  if (!fields.every((f) => typeof f === 'string')) return null
  return {
    applies: o.applies as Applies,
    invariant_quote: o.invariant_quote as string,
    task_quote: o.task_quote as string,
    reason: o.reason as string,
  }
}

/** Decision table of SPEC §Decision table, rows 1-7. */
export function classifyVerdict(
  verdict: TaskVerdict | null,
  invariantText: string,
  taskText: string,
): Classification {
  if (verdict === null) return { outcome: 'invalid', quotesVerified: false }
  const quotesVerified =
    quoteIn(verdict.invariant_quote, invariantText) && quoteIn(verdict.task_quote, taskText)
  if (verdict.applies === 'unsure') return { outcome: 'abstained', quotesVerified }
  if (verdict.applies === 'no') return { outcome: 'not_applicable', quotesVerified }
  return { outcome: quotesVerified ? 'kept' : 'unverified', quotesVerified }
}
