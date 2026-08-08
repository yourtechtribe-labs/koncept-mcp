import { describe, it, expect } from 'vitest'
import { toKonceptRelative } from '../src/commands/git.js'

// The seam between git's frame (repo-relative) and a concept's frame
// (koncept-root-relative). At the repo root the two are the same string, which
// is why the mismatch below it went unnoticed for so long.
describe('toKonceptRelative', () => {
  it('passes paths through untouched at the repo root', () => {
    const r = toKonceptRelative(['src/a.ts', 'tests/b.ts'], '')
    expect(r.ok).toBe(true)
    expect(r.files).toEqual(['src/a.ts', 'tests/b.ts'])
  })

  it('strips the prefix when the koncept root is below the repo root', () => {
    const r = toKonceptRelative(
      ['personal/games/foundation/harness/core/catalog.py'],
      'personal/games/foundation/',
    )
    expect(r.ok).toBe(true)
    expect(r.files).toEqual(['harness/core/catalog.py'])
  })

  it('refuses a path outside the prefix instead of guessing', () => {
    // Unreachable in practice because the diff is scoped with `-- .`; if it ever
    // happens, the assumption this module rests on has broken, and a plausible
    // answer built on a broken premise is the failure being fixed, not a
    // recovery from it.
    const r = toKonceptRelative(['uab/pruab/other.md'], 'personal/games/foundation/')
    expect(r.ok).toBe(false)
    expect(r.files).toEqual([])
    expect(r.error).toContain('uab/pruab/other.md')
    expect(r.error).toContain('personal/games/foundation/')
  })

  it('does not strip a prefix that only matches as a substring of a sibling', () => {
    // 'foundation-llm-twin/' must not be mistaken for a hit on 'foundation/'.
    const r = toKonceptRelative(['personal/foundation-llm-twin/x.py'], 'personal/foundation/')
    expect(r.ok).toBe(false)
  })

  it('handles an empty file list in both frames', () => {
    expect(toKonceptRelative([], '')).toEqual({ ok: true, files: [], error: '' })
    expect(toKonceptRelative([], 'nested/')).toEqual({ ok: true, files: [], error: '' })
  })
})
