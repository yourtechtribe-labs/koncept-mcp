import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { indexConcepts, isIndexClean, writeIndex } from '../src/indexer.js'

let tmpRoot: string

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), 'koncept-idx-'))
  await mkdir(join(tmpRoot, '.koncept', 'concepts'), { recursive: true })
})

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

function yamlConcept(opts: {
  id: string
  participantFile?: string
  related?: string[]
}): string {
  const related = (opts.related ?? []).map((r) => `  - ${r}`).join('\n')
  const participant = opts.participantFile
    ? `participants:
  - file: ${opts.participantFile}
    role: writer
    purpose: implements`
    : 'participants: []'
  return `
id: ${opts.id}
name: Concept ${opts.id}
type: data-flow
description: test
source_of_truth: { file: dummy.ts }
${participant}
related_concepts:
${related || '  []'}
created: 2026-01-01
last_updated: 2026-01-01
`.trim()
}

describe('indexConcepts', () => {
  it('indexes a directory with valid concepts', async () => {
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'a.yaml'),
      yamlConcept({ id: 'a-concept' }),
    )
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'b.yaml'),
      yamlConcept({ id: 'b-concept' }),
    )

    const result = await indexConcepts(tmpRoot)
    expect(result.entries).toHaveLength(2)
    expect(result.entries.map((e) => e.id).sort()).toEqual(['a-concept', 'b-concept'])
    expect(isIndexClean(result)).toBe(true)
  })

  it('reports duplicate ids across two files', async () => {
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'a.yaml'),
      yamlConcept({ id: 'dup' }),
    )
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'b.yaml'),
      yamlConcept({ id: 'dup' }),
    )

    const result = await indexConcepts(tmpRoot)
    expect(result.duplicateIds).toHaveLength(1)
    expect(result.duplicateIds[0]?.id).toBe('dup')
    expect(result.duplicateIds[0]?.files).toHaveLength(2)
    expect(isIndexClean(result)).toBe(false)
  })

  it('reports unresolved related_concepts', async () => {
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'a.yaml'),
      yamlConcept({ id: 'a-concept', related: ['nonexistent-concept'] }),
    )

    const result = await indexConcepts(tmpRoot)
    expect(result.unresolvedRelated).toHaveLength(1)
    expect(result.unresolvedRelated[0]?.conceptId).toBe('a-concept')
    expect(result.unresolvedRelated[0]?.missingRelatedId).toBe('nonexistent-concept')
    expect(isIndexClean(result)).toBe(false)
  })

  it('reports missing participant files', async () => {
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'a.yaml'),
      yamlConcept({ id: 'a-concept', participantFile: 'src/missing.ts' }),
    )

    const result = await indexConcepts(tmpRoot)
    expect(result.missingFiles).toHaveLength(1)
    expect(result.missingFiles[0]?.missingFile).toBe('src/missing.ts')
    expect(isIndexClean(result)).toBe(false)
  })

  it('collects parse errors per file without aborting the rest', async () => {
    await writeFile(join(tmpRoot, '.koncept', 'concepts', 'good.yaml'), yamlConcept({ id: 'ok' }))
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'bad.yaml'),
      'id: bad\nbroken: : :',
    )

    const result = await indexConcepts(tmpRoot)
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.id).toBe('ok')
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]?.errors[0]?.type).toBe('yaml_syntax')
  })

  it('returns empty result for empty concepts dir', async () => {
    const result = await indexConcepts(tmpRoot)
    expect(result.entries).toEqual([])
    expect(isIndexClean(result)).toBe(true)
  })
})

describe('writeIndex', () => {
  it('writes index.json with denormalized entries', async () => {
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'a.yaml'),
      yamlConcept({ id: 'a-concept' }),
    )
    const result = await indexConcepts(tmpRoot)
    await writeIndex(tmpRoot, result.entries)

    const fs = await import('node:fs/promises')
    const raw = await fs.readFile(join(tmpRoot, '.koncept', 'index.json'), 'utf-8')
    const parsed = JSON.parse(raw)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].id).toBe('a-concept')
  })
})

describe('the written index is portable', () => {
  // index.json used to record `file` as an ABSOLUTE path, so every entry carried
  // the home directory of whoever generated it — harmless until somebody
  // committed the file, which the generated README told them to do.
  //
  // The fix belongs at the disk boundary, not in indexConcepts(): in memory,
  // `file` is the handle koncept_get / koncept_for_file /
  // koncept_invariants_at_scope hand to parseConceptFile(). A first attempt
  // relativised it at index time and silently emptied all three tools.
  async function writtenIndex(): Promise<Array<{ file: string }>> {
    const result = await indexConcepts(tmpRoot)
    await writeIndex(tmpRoot, result.entries)
    const fs = await import('node:fs/promises')
    return JSON.parse(await fs.readFile(join(tmpRoot, '.koncept', 'index.json'), 'utf-8'))
  }

  it('records the concept file relative to the root, not absolutely', async () => {
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'a.yaml'),
      yamlConcept({ id: 'a-concept' }),
    )
    expect((await writtenIndex())[0].file).toBe('.koncept/concepts/a.yaml')
  })

  it('leaks no part of the absolute root into the file on disk', async () => {
    // The assertion above pins the exact string; this one is the general claim,
    // and it is the one that would still catch a NEW absolute field being added.
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'b.yaml'),
      yamlConcept({ id: 'b-concept', participantFile: 'dummy.ts' }),
    )
    await writeFile(join(tmpRoot, 'dummy.ts'), '// fixture\n')

    const serialized = JSON.stringify(await writtenIndex())
    expect(serialized).not.toContain(tmpRoot.split('\\').join('/'))
    expect(serialized).not.toContain(tmpRoot)
  })

  it('relativises even when glob returns the Windows long-path prefix', async () => {
    // The order of normalizeForward and relative is load-bearing and nothing
    // above proves it: mkdtemp gives short paths, so the `\\?\` prefix never
    // appears and both orders pass. Past ~260 chars glob emits it, win32 reads
    // `//?/C:/...` as a UNC path, and relative() finds no common base with a
    // `C:\...` root — so it returns the whole absolute path instead of failing,
    // and a late normalizeForward turns that into something that looks perfectly
    // ordinary. Measured: at a 238-char root the prefix appears.
    let deep = tmpRoot
    while (deep.length < 225) deep = join(deep, 'dddddddddddddddddddd')
    await mkdir(join(deep, '.koncept', 'concepts'), { recursive: true })
    await writeFile(join(deep, '.koncept', 'concepts', 'd.yaml'), yamlConcept({ id: 'd-concept' }))

    const result = await indexConcepts(deep)
    await writeIndex(deep, result.entries)
    const fs = await import('node:fs/promises')
    const written = JSON.parse(
      await fs.readFile(join(deep, '.koncept', 'index.json'), 'utf-8'),
    ) as Array<{ file: string }>

    expect(written[0].file).toBe('.koncept/concepts/d.yaml')
  })

  it('keeps the in-memory entry absolute, because the MCP tools reopen it', async () => {
    // The other half of the contract, and the one the first attempt broke.
    await writeFile(
      join(tmpRoot, '.koncept', 'concepts', 'c.yaml'),
      yamlConcept({ id: 'c-concept' }),
    )
    const result = await indexConcepts(tmpRoot)

    const fs = await import('node:fs/promises')
    await expect(fs.readFile(result.entries[0].file, 'utf-8')).resolves.toContain('c-concept')
  })
})
