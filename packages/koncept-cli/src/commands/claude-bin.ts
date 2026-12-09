/**
 * Where the `claude` CLI is, and the environment its child gets. No new deps:
 * PATH (and PATHEXT on Windows) is walked by hand.
 */

import { statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Variables that make `claude -p` bill an API account instead of the Claude
 * Code subscription. Compared without case: on Windows a copied env object is
 * case-sensitive, the OS is not.
 */
const BILLING_VARS = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    if (!BILLING_VARS.has(k.toUpperCase())) out[k] = v
  }
  return out
}

/** Read a variable the way the OS does: by name, case-insensitively on Windows. */
function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return env[name]
  const key = Object.keys(env).find((k) => k.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

/** Absolute path of `name` on PATH, or null. On Windows, tries each PATHEXT. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const dirs = (envVar(env, 'PATH') ?? '').split(delimiter).filter((d) => d.length > 0)
  const exts =
    process.platform === 'win32'
      ? (envVar(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e.length > 0)
      : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext.toLowerCase())
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
