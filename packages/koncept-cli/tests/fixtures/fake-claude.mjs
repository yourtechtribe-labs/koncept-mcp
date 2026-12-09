#!/usr/bin/env node
/* global process */
// A stand-in for `claude -p` in the unit tests: never the real CLI.
// Behaviour is chosen by FAKE_CLAUDE_MODE; the prompt arrives on stdin.
// It writes what it received (argv, whether it saw an API key, the prompt) to
// FAKE_CLAUDE_TRACE, so a test can check the boundary itself.
import { appendFileSync, writeFileSync } from 'node:fs'

let prompt = ''
process.stdin.setEncoding('utf-8')
process.stdin.on('data', (d) => (prompt += d))
process.stdin.on('end', () => {
  const sawKey = Object.keys(process.env).some((k) => k.toUpperCase() === 'ANTHROPIC_API_KEY')
  if (process.env.FAKE_CLAUDE_TRACE) {
    writeFileSync(
      process.env.FAKE_CLAUDE_TRACE,
      JSON.stringify({ argv: process.argv.slice(2), sawKey, prompt }),
      'utf-8',
    )
  }
  // One line per process: how many times claude was started.
  if (process.env.FAKE_CLAUDE_CALLS) appendFileSync(process.env.FAKE_CLAUDE_CALLS, 'call\n', 'utf-8')
  const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok'
  // Like the real CLI with a key in its environment: it would bill the API.
  if (sawKey && mode !== 'ignore-key') {
    process.stdout.write(
      JSON.stringify({ type: 'result', is_error: true, result: 'billed by API key' }),
    )
    process.exit(1)
  }
  if (mode === 'fail') {
    process.stderr.write('not logged in')
    process.exit(1)
  }
  if (mode === 'not-json') {
    process.stdout.write('Hello, I am not JSON')
    process.exit(0)
  }
  if (mode === 'is-error') {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'rate limited' }))
    process.exit(0)
  }
  // FAKE_CLAUDE_REPLY_BY_NEEDLE: {"<text in the prompt>": reply, "*": default}.
  const byNeedle = JSON.parse(process.env.FAKE_CLAUDE_REPLY_BY_NEEDLE ?? 'null')
  const hit = byNeedle && Object.keys(byNeedle).find((n) => n !== '*' && prompt.includes(n))
  const reply = byNeedle
    ? byNeedle[hit ?? '*']
    : JSON.parse(process.env.FAKE_CLAUDE_REPLY ?? '{}')
  const out = { type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(reply) }
  if (mode !== 'no-structured') out.structured_output = reply
  if (mode !== 'no-usage') {
    out.usage = {
      input_tokens: 3,
      cache_creation_input_tokens: 1000,
      cache_read_input_tokens: 200,
      output_tokens: 60,
    }
  }
  process.stdout.write(JSON.stringify(out))
})
