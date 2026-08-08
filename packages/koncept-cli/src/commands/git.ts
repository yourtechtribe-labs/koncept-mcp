/**
 * Git helpers shared by `affected` and `review` — the diff resolution both
 * commands need. `git diff --name-only -z` is NUL-terminated (so paths with
 * spaces survive); splitting on space silently matched nothing.
 *
 * TWO PATH FRAMES, AND THEY ONLY COINCIDE AT THE REPO ROOT
 * --------------------------------------------------------
 * A concept names its participants relative to the `.koncept/` root. `git diff`
 * reports paths relative to the REPO root — always, whatever cwd it was given.
 * When `.koncept/` sits at the repo root the two frames are the same string and
 * everything works by coincidence; one directory down they never match again.
 *
 * The failure is silent and points the wrong way: every changed file lands in
 * the "without any concept" bucket and the command reports a CLEAN result,
 * byte-identical to a diff that genuinely touched no invariant. Measured on a
 * real nested project before this fix: `--from HEAD~1` over a commit that
 * rewrote the subject code reported 0 invariants; the same files passed to
 * `--files` with the prefix stripped reported 8.
 *
 * That direction is what makes it worth guarding rather than documenting. This
 * is the resolver behind a PR gate, and a gate that cannot tell a real
 * all-clear from its own breakage approves by staying quiet — the more files
 * the diff touches, the more plausible the empty result looks.
 *
 * So the diff is asked for the subtree (`-- .`) and translated into the
 * concept's frame here, at the single place both commands go through, with the
 * prefix DERIVED from git rather than configured. Deriving it means a project
 * later lifted into its own repo keeps working unchanged: the prefix simply
 * becomes empty.
 */

import { spawnSync } from 'node:child_process'

export interface ChangedFilesResult {
  ok: boolean
  files: string[]
  error: string
}

/**
 * Translate repo-relative paths into paths relative to `prefix`.
 *
 * Exported for its own test. `prefix` is git's `--show-prefix`: '' at the repo
 * root, otherwise the path from the repo root to cwd WITH a trailing slash.
 *
 * A path outside the prefix is refused rather than passed through or quietly
 * dropped. It cannot match a participant of this root, so passing it through
 * would only pad the "without any concept" list — but arriving here at all
 * means `-- .` did not scope the diff the way this code assumes, and a wrong
 * assumption about the path frame is precisely the bug being fixed. Fail loudly
 * instead of producing a plausible answer from a premise that just broke.
 */
export function toKonceptRelative(files: string[], prefix: string): ChangedFilesResult {
  if (prefix === '') {
    return { ok: true, files, error: '' }
  }
  const out: string[] = []
  for (const f of files) {
    if (!f.startsWith(prefix)) {
      return {
        ok: false,
        files: [],
        error:
          `git reported a changed file outside the koncept root: ${f} ` +
          `(expected everything under '${prefix}'). The diff was scoped to the ` +
          `subtree, so this should be unreachable — please report it.`,
      }
    }
    out.push(f.slice(prefix.length))
  }
  return { ok: true, files: out, error: '' }
}

/** cwd's path from the repo root, with a trailing slash; '' at the root itself. */
function repoPrefix(rootDir: string): { ok: boolean; prefix: string; error: string } {
  const result = spawnSync('git', ['rev-parse', '--show-prefix'], {
    cwd: rootDir,
    encoding: 'utf-8',
  })
  if (result.error) {
    return { ok: false, prefix: '', error: `git invocation failed: ${result.error.message}` }
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.trim() : ''
    return {
      ok: false,
      prefix: '',
      error: `git rev-parse --show-prefix exited with status ${result.status}${stderr ? `: ${stderr}` : ''}`,
    }
  }
  return { ok: true, prefix: (result.stdout ?? '').trim(), error: '' }
}

export function resolveChangedFiles(
  rootDir: string,
  from: string,
  filesOverride: string[] | null,
): ChangedFilesResult {
  if (filesOverride !== null) {
    // Already in the concept's frame — the caller said which files it meant.
    return { ok: true, files: filesOverride, error: '' }
  }
  const prefix = repoPrefix(rootDir)
  if (!prefix.ok) {
    return { ok: false, files: [], error: prefix.error }
  }
  // `-- .` scopes the diff to this subtree. At the repo root it is a no-op; below
  // it, it keeps the rest of the repo out of a report about THIS project.
  const result = spawnSync('git', ['diff', '--name-only', '-z', from, '--', '.'], {
    cwd: rootDir,
    encoding: 'buffer',
  })
  if (result.error) {
    return { ok: false, files: [], error: `git invocation failed: ${result.error.message}` }
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString('utf-8').trim() : ''
    return {
      ok: false,
      files: [],
      error: `git diff exited with status ${result.status}${stderr ? `: ${stderr}` : ''}`,
    }
  }
  const stdout = result.stdout ? result.stdout.toString('utf-8') : ''
  const files = stdout.split('\0').filter((s) => s.length > 0)
  return toKonceptRelative(files, prefix.prefix)
}

/** Unified diff for one file against `from` (sync — the injected `diff` seam). */
export function fileDiff(rootDir: string, from: string, file: string): string {
  const result = spawnSync('git', ['diff', from, '--', file], {
    cwd: rootDir,
    encoding: 'utf-8',
  })
  if (result.error) {
    throw new Error(`git diff failed for ${file}: ${result.error.message}`)
  }
  return result.stdout ?? ''
}
