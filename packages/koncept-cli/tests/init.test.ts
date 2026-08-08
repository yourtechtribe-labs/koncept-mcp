import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInit } from '../src/commands/init.js'

describe('koncepto init', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'koncepto-init-'))
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  async function exists(p: string): Promise<boolean> {
    try {
      await stat(p)
      return true
    } catch {
      return false
    }
  }

  it('bootstraps .koncept/ structure on empty dir', async () => {
    const code = await runInit({ rootDir: tmp, positional: [], flags: {} })
    expect(code).toBe(0)
    expect(await exists(join(tmp, '.koncept'))).toBe(true)
    expect(await exists(join(tmp, '.koncept/concepts'))).toBe(true)

    const index = await readFile(join(tmp, '.koncept/index.json'), 'utf-8')
    expect(JSON.parse(index)).toEqual([])

    const readme = await readFile(join(tmp, '.koncept/README.md'), 'utf-8')
    expect(readme.length).toBeGreaterThan(50)
    expect(readme).toMatch(/koncept/i)
    expect(readme).toMatch(/source_of_truth/)
    expect(readme).toMatch(/participants/)
    expect(readme).toMatch(/related_concepts/)
  })

  it('writes EXAMPLE.yaml outside concepts/ so it is not indexed', async () => {
    await runInit({ rootDir: tmp, positional: [], flags: {} })
    const example = await readFile(join(tmp, '.koncept/EXAMPLE.yaml'), 'utf-8')
    expect(example).toMatch(/^id: /m)
    expect(example).toMatch(/type: behavioral-invariant/)
    expect(example).toMatch(/source_of_truth:/)
    // Must NOT live under concepts/ (would otherwise be indexed)
    expect(await exists(join(tmp, '.koncept/concepts/EXAMPLE.yaml'))).toBe(false)
  })

  it('is idempotent — re-running does not fail or overwrite hand-edited README', async () => {
    await runInit({ rootDir: tmp, positional: [], flags: {} })

    const readmePath = join(tmp, '.koncept/README.md')
    const customMark = '\n\n## My custom notes\n'
    const original = await readFile(readmePath, 'utf-8')
    await import('node:fs/promises').then((fs) => fs.writeFile(readmePath, original + customMark))

    const code = await runInit({ rootDir: tmp, positional: [], flags: {} })
    expect(code).toBe(0)

    const after = await readFile(readmePath, 'utf-8')
    expect(after).toContain(customMark)
  })

  // index.json records one path per concept and nothing in koncepto ever reads
  // it back — every consumer calls indexConcepts() and re-indexes. Committing it
  // therefore buys nothing and costs a diff on every verify; worse, it used to
  // write the generating machine's home directory into the repo. `init` now says
  // so in the one place guaranteed to be read: a .gitignore next to the file.
  describe('the index is treated as the local cache it is', () => {
    it('writes a .koncept/.gitignore that ignores index.json', async () => {
      await runInit({ rootDir: tmp, positional: [], flags: {} })

      const ignore = await readFile(join(tmp, '.koncept/.gitignore'), 'utf-8')
      expect(ignore).toMatch(/^index\.json$/m)
    })

    it('does not tell the reader to commit the index', async () => {
      await runInit({ rootDir: tmp, positional: [], flags: {} })

      const readme = await readFile(join(tmp, '.koncept/README.md'), 'utf-8')
      // The old text said: "The index is regenerated, but commit it so CI /
      // agents have a fast lookup without re-indexing." No such lookup exists.
      expect(readme).not.toMatch(/commit it/i)
      // ...while the part that IS true must survive the edit.
      expect(readme).toMatch(/concepts MUST be version-controlled/i)
    })

    it('leaves a hand-edited .gitignore alone on re-run', async () => {
      await runInit({ rootDir: tmp, positional: [], flags: {} })
      const ignorePath = join(tmp, '.koncept/.gitignore')
      const fs = await import('node:fs/promises')
      await fs.writeFile(ignorePath, 'index.json\nmy-own-entry\n')

      await runInit({ rootDir: tmp, positional: [], flags: {} })

      expect(await readFile(ignorePath, 'utf-8')).toContain('my-own-entry')
    })
  })
})
