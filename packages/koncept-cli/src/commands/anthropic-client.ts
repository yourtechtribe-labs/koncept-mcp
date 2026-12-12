/**
 * Anthropic Messages API provider for `koncepto review` — global `fetch`, no
 * SDK (D-004). Returns an `llm: (prompt) => Promise<string>` matching the seam
 * koncept-core's reviewAffected injects. One retry on network/5xx; a final
 * failure throws (reviewAffected re-tags it with concept:invariant → exit 2).
 */

const ENDPOINT = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'
const MAX_TOKENS = 1024

/**
 * Default judge for review, lint-naming and affected --for-task. Checked against
 * platform.claude.com/docs/en/about-claude/models/overview (2026-12-09): Sonnet
 * 5.5 is active (latest). Its adaptive thinking is on by default and counts
 * against MAX_TOKENS; measured on --for-task, at most 161 output tokens a call.
 */
export const DEFAULT_MODEL = 'claude-sonnet-5-5'

/**
 * The judge's system prompt, sent by BOTH providers (it replaces Claude Code's
 * coding-agent prompt, and the API gets it too): the judge decides from the
 * prompt's texts only. Without it the API judge kept invariants that the
 * claude-code judge dropped (measured 2026-12-11, 5/5 vs 0/5 on one invariant:
 * any system prompt flips the verdict, so both sides must send the same one).
 *
 * Measured (2026-12-09, trivial prompt): 4,118 input tokens
 * from the repo cwd with the default prompt, 1,127 with this one from a neutral
 * cwd (the child also runs in os.tmpdir(), so no repo CLAUDE.md or git context).
 */
export const JUDGE_SYSTEM_PROMPT =
  'You are a judge. Decide only from the texts given in the prompt and reply in the format it asks for.'

interface MessagesResponse {
  content?: Array<{ type?: string; text?: string }>
  usage?: { input_tokens?: number; output_tokens?: number }
}

/** Extra Messages API body fields (e.g. `output_config`), merged as-is. */
type ExtraBody = Record<string, unknown>

export function makeAnthropicLlm(
  apiKey: string,
  model: string,
): (prompt: string) => Promise<string> {
  return async (prompt: string): Promise<string> => {
    const res = await postWithRetry(apiKey, model, prompt, {})
    return textOf((await res.json()) as MessagesResponse)
  }
}

export interface JudgeReply {
  text: string
  /** From the provider's own `usage` (measured, not estimated); null when it gave none. */
  usage: { input_tokens: number; output_tokens: number } | null
  /** Wall time of the request, retries included. */
  latency_ms: number
}

/**
 * Like makeAnthropicLlm, but asks for structured output against `schema`
 * (`output_config.format`, json_schema) and returns usage + latency, so a
 * judge can be measured per call. `apiKey` is a thunk read on the first call:
 * a run whose verdicts are all cached never needs a key.
 */
export function makeAnthropicJudge(
  apiKey: () => string,
  model: string,
  schema: Readonly<Record<string, unknown>>,
): (prompt: string) => Promise<JudgeReply> {
  const extra: ExtraBody = { output_config: { format: { type: 'json_schema', schema } } }
  return async (prompt: string): Promise<JudgeReply> => {
    const started = performance.now()
    const res = await postWithRetry(apiKey(), model, prompt, extra)
    const json = (await res.json()) as MessagesResponse
    const latency_ms = Math.round(performance.now() - started)
    const u = json.usage
    const usage =
      typeof u?.input_tokens === 'number' && typeof u.output_tokens === 'number'
        ? { input_tokens: u.input_tokens, output_tokens: u.output_tokens }
        : null
    return { text: textOf(json), usage, latency_ms }
  }
}

function textOf(json: MessagesResponse): string {
  const text = json.content?.find((b) => b.type === 'text')?.text
  if (typeof text !== 'string') {
    throw new Error('Anthropic response had no text content block')
  }
  return text
}

/** `retry-after` in seconds → ms, capped at 30 s; 2 s when absent or unreadable. */
export function retryAfterMs(header: string | null): number {
  const s = header === null ? NaN : Number(header)
  return Number.isFinite(s) && s >= 0 ? Math.min(s, 30) * 1000 : 2000
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function postWithRetry(
  apiKey: string,
  model: string,
  prompt: string,
  extra: ExtraBody,
): Promise<Response> {
  let lastError = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response
    try {
      res = await post(apiKey, model, prompt, extra)
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err) // network → retry
      continue
    }
    if (res.ok) return res
    if (res.status === 429) {
      // Rate limit (likelier now that --for-task runs calls in parallel): wait as told, retry.
      lastError = `Anthropic API 429: ${await safeBody(res)}`
      await sleep(retryAfterMs(res.headers.get('retry-after')))
      continue
    }
    if (res.status < 500) {
      throw new Error(`Anthropic API ${res.status}: ${await safeBody(res)}`) // client error → no retry
    }
    lastError = `Anthropic API ${res.status}` // 5xx → retry
  }
  throw new Error(lastError || 'Anthropic API request failed')
}

function post(apiKey: string, model: string, prompt: string, extra: ExtraBody): Promise<Response> {
  return fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      system: JUDGE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt }],
      ...extra,
    }),
  })
}

async function safeBody(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300)
  } catch {
    return '(no body)'
  }
}
