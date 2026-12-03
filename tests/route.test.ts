import { expect, test } from 'claude-code/testing'

import {
  type Filters,
  type ModelData,
  allMatches,
  cacheKey,
  decisionBody,
  editFilters,
  exposesHome,
  parseData,
  parseDecision,
  parseWorkerOutput,
  readFilters,
  sandboxProfile,
  shortlist,
  touchesGitFolder,
  workerArgv,
  validLimits,
} from '../hooks/route'
import { NOW, rawData } from './world'

function data(overrides: Record<string, unknown> = {}): ModelData {
  const parsed = parseData(JSON.stringify(rawData(overrides)))
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.value
}

const ids = (filters: Filters) => allMatches(data(), filters, NOW).map(model => model.id)
const errorOf = (overrides: Record<string, unknown>) => {
  const parsed = parseData(JSON.stringify(rawData(overrides)))
  return parsed.ok ? undefined : parsed.error
}

test('a file of another schema version is refused', () => {
  expect(errorOf({ schema_version: 2 })).toMatch(/schema_version is 2/)
  expect(errorOf({})).toBeUndefined()
})

test('a malformed file is refused whole, with the reason', () => {
  expect(parseData('not json').ok).toBe(false)
  const [first, ...rest] = rawData().models
  // A negative price is the sentinel of a router meta-model.
  expect(errorOf({ models: [{ ...first, price: { in: -1, out: -1 } }, ...rest] })).toMatch(/cheap\/a: bad price/)
  expect(errorOf({ models: [{ ...first, line: 'two\nlines' }, ...rest] })).toMatch(/bad line/)
  expect(errorOf({ models: [first, first, ...rest] })).toMatch(/listed twice/)
  expect(errorOf({ shortlists: { code_read: ['ghost/x'], summarise: [] } })).toMatch(/ghost\/x, which is not in models/)
  expect(errorOf({ shortlists: { code_read: [] } })).toMatch(/no shortlist for task type summarise/)
})

test('each filter keeps only its matches', () => {
  expect(ids({})).toEqual(['cheap/a', 'mid/b', 'fast/c', 'dear/d'])
  expect(ids({ outputPrice: 1 })).toEqual(['cheap/a', 'fast/c'])
  expect(ids({ inputPrice: 0.25 })).toEqual(['cheap/a', 'fast/c'])
  expect(ids({ context: 500_000 })).toEqual(['mid/b'])
  // mid/b was released 184 days before the clock; the others 31 days.
  expect(ids({ ageDays: 90 })).toEqual(['cheap/a', 'fast/c', 'dear/d'])
  expect(ids({ modality: ['text', 'image'] })).toEqual(['mid/b'])
  expect(ids({ authors: ['mid', 'dear'] })).toEqual(['mid/b', 'dear/d'])
  expect(ids({ outputPrice: 2, context: 500_000 })).toEqual(['mid/b'])
})

test('a null field fails its filter', () => {
  // Only fast/c reports a throughput.
  expect(ids({ throughput: 1 })).toEqual(['fast/c'])
  expect(ids({ throughput: 301 })).toEqual([])
})

test('the shortlist keeps the file order, the filters and its size limit', () => {
  expect(shortlist(data(), 'code_read', {}, NOW).map(m => m.id)).toEqual(['dear/d', 'cheap/a', 'mid/b', 'fast/c'])
  expect(shortlist(data(), 'code_read', { outputPrice: 2 }, NOW).map(m => m.id)).toEqual(['cheap/a', 'mid/b', 'fast/c'])
  expect(shortlist(data(), 'summarise', { outputPrice: 1 }, NOW)).toEqual([])
  // A task type that names a property of every object has no shortlist.
  expect(shortlist(data(), 'constructor', {}, NOW)).toEqual([])
  expect(shortlist(data(), 'unknown', {}, NOW)).toEqual([])
  expect(shortlist(data(), 'unknown', {}, NOW)).toEqual([])

  const many = Array.from({ length: 14 }, (_, i) => ({ ...rawData().models[0], id: `n/${i}` }))
  const big = data({ models: many, shortlists: { code_read: many.map(m => m.id), summarise: [] } })
  expect(shortlist(big, 'code_read', {}, NOW).length).toBe(10)
})

test('filter commands set, refuse and clear', () => {
  const edit = (filters: Filters, args: string) => editFilters(filters, args, 2)
  expect(edit({}, 'output-price $0.5')).toEqual({ ok: true, value: { outputPrice: 0.5 } })
  expect(edit({}, 'context 200k')).toEqual({ ok: true, value: { context: 200_000 } })
  expect(edit({}, 'context 1m')).toEqual({ ok: true, value: { context: 1_000_000 } })
  expect(edit({}, 'age 3mo')).toEqual({ ok: true, value: { ageDays: 90 } })
  expect(edit({}, 'authors OpenAI, google')).toEqual({ ok: true, value: { authors: ['openai', 'google'] } })
  expect(edit({}, 'context lots').ok).toBe(false)
  expect(edit({}, 'authors').ok).toBe(false)
  expect(edit({}, 'colour red').ok).toBe(false)
  expect(edit({ outputPrice: 9, context: 5 }, 'clear context')).toEqual({ ok: true, value: { outputPrice: 9 } })
})

test('a filter the worker request cannot enforce is refused', () => {
  // omp cannot bind its request to a provider or a data policy.
  for (const args of ['zdr on', 'providers cerebras']) {
    const edited = editFilters({}, args, 2)
    expect(edited.ok).toBe(false)
    expect(edited.ok ? '' : edited.error).toMatch(/cannot enforce .* OpenRouter account privacy settings/)
  }
  // A value an earlier version stored is dropped, not applied.
  expect(readFilters({ outputPrice: 1, zdr: true, providers: ['x'] }, 2)).toEqual({ outputPrice: 1 })
})

test('the output price ceiling always stands', () => {
  // Clearing it, clearing everything, or a store with no value puts the default back.
  expect(editFilters({ outputPrice: 30 }, 'clear output-price', 2)).toEqual({ ok: true, value: { outputPrice: 2 } })
  expect(editFilters({ outputPrice: 30, context: 5 }, 'clear', 2)).toEqual({ ok: true, value: { outputPrice: 2 } })
  expect(readFilters(undefined, 2)).toEqual({ outputPrice: 2 })
  expect(readFilters({ outputPrice: 'free', context: 1000, authors: [1] }, 2)).toEqual({ outputPrice: 2, context: 1000 })
})

test('a decision outside the offered models is an error', () => {
  const offered = shortlist(data(), 'code_read', { outputPrice: 2 }, NOW)
  const reply = (content: string) => JSON.stringify({ choices: [{ message: { content } }], usage: { cost: 0.001 } })

  expect(parseDecision(reply('{"model":"mid/b","reason":"good   fit"}'), offered)).toEqual({
    ok: true,
    value: { model: 'mid/b', reason: 'good fit', cost: 0.001 },
  })
  expect(parseDecision(reply('Sure. {"model":"cheap/a","reason":"x"} Done.'), offered).ok).toBe(false)
  // dear/d is in the file, but the price filter kept it out of the offer.
  expect(parseDecision(reply('{"model":"dear/d","reason":"best"}'), offered).ok).toBe(false)
  expect(parseDecision(reply('{"model":"made/up","reason":"x"}'), offered).ok).toBe(false)
  expect(parseDecision(reply('I pick mid/b'), offered).ok).toBe(false)
  expect(parseDecision('<html>', offered).ok).toBe(false)
})

test('the decision request puts the fixed part first and denies data collection', () => {
  const offered = shortlist(data(), 'code_read', { outputPrice: 2 }, NOW)
  const body = decisionBody('test/decider', offered, 'code_read', 'x'.repeat(9000))

  expect(body.model).toBe('test/decider')
  expect(body.provider).toEqual({ data_collection: 'deny' })
  expect(body.messages[0]?.content.endsWith(offered.map(m => m.line).join('\n'))).toBe(true)
  expect(body.messages[0]?.content).not.toMatch(/dear\/d/)
  // The decision model reads the first 4000 characters of the brief.
  expect(body.messages[1]?.content.length).toBe('Task type: code_read\nBrief:\n'.length + 4000)
})

test('one pick is reused only for the same task, brief, filters and file', () => {
  const key = cacheKey('code_read', 'task', { outputPrice: 2 }, 1)
  expect(cacheKey('code_read', 'task', { outputPrice: 2 }, 1)).toBe(key)
  expect(cacheKey('summarise', 'task', { outputPrice: 2 }, 1)).not.toBe(key)
  expect(cacheKey('code_read', 'tusk', { outputPrice: 2 }, 1)).not.toBe(key)
  expect(cacheKey('code_read', 'task', { outputPrice: 1 }, 1)).not.toBe(key)
  expect(cacheKey('code_read', 'task', { outputPrice: 2 }, 2)).not.toBe(key)
})

test('the worker output gives the last answer text and the summed cost', () => {
  const stdout = [
    JSON.stringify({
      type: 'turn_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first' }], usage: { cost: { total: 0.0005 } } },
    }),
    'this line is not JSON',
    JSON.stringify({
      type: 'turn_end',
      message: { role: 'assistant', content: [{ type: 'toolCall' }], usage: { cost: { total: 0.0002 } } },
    }),
    JSON.stringify({
      type: 'agent_end',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'the task' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'an earlier answer' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'the final' }, { type: 'toolCall' }, { type: 'text', text: 'answer' }] },
      ],
    }),
  ].join('\n')

  expect(parseWorkerOutput(stdout)).toEqual({ text: 'the final\nanswer', cost: 0.0005 + 0.0002 })
  expect(parseWorkerOutput('')).toEqual({ text: '', cost: null })
})

test('a read worker gets read-only tools, a cost limit and a prompt that is never a flag', () => {
  const argv = workerArgv('mid/b', '--auto-approve everything', '0.25', 'read')
  expect(argv).toContain('--tools=read,grep,glob')
  // Without --no-tools omp also loads MCP servers, which can write.
  expect(argv).toContain('--no-tools')
  expect(argv).toContain('--model=openrouter/mid/b')
  expect(argv).toContain('--max-cost=0.25')
  expect(argv).toContain('--no-session')
  expect(argv.at(-1)?.startsWith('Task:\n--auto-approve everything')).toBe(true)
  expect(argv.filter(arg => arg.startsWith('-')).some(arg => /approve|bash|write|edit/.test(arg))).toBe(false)
})

test('a write worker may edit files and still runs no command', () => {
  const argv = workerArgv('mid/b', 'Rename the helper.', '0.25', 'write')
  expect(argv).toContain('--tools=read,grep,glob,edit,write')
  expect(argv).toContain('--no-tools')
  expect(argv).toContain('--max-time=9m')
  expect(argv.filter(arg => arg.startsWith('-')).some(arg => /approve|bash|eval|task/.test(arg))).toBe(false)
  expect(argv.at(-1)).toMatch(/You cannot run commands or tests/)
})

test('the sandbox profile limits writes to the copy and home reads to the project', () => {
  const profile = sandboxProfile('/Users/u', '/Users/u/proj', '/w/state')
  expect(profile).toContain('(deny file-read*)')
  expect(profile).toContain('(deny file-write*)')
  expect(profile).toContain('(subpath "/Users/u/proj")')
  expect(sandboxProfile('/Users/u', '/w/b', '/w/state', '/w/b')).toContain('(allow file-write* (subpath "/w/b") (subpath "/w/state")')
  // A quote or a backslash in a path cannot end the string and add a rule.
  expect(sandboxProfile('/Users/u', '/p/a") (subpath "/', '/w/state')).toContain('(subpath "/p/a\\") (subpath \\"/")')
  expect(sandboxProfile('/Users/u', '/p/a\\', '/w/state')).toContain('(subpath "/p/a\\\\")')
})

test('a readable folder that holds the home folder is recognised', () => {
  expect(exposesHome('/Users/u', '/Users/u')).toBe(true)
  expect(exposesHome('/Users/u', '/Users')).toBe(true)
  expect(exposesHome('/Users/u', '/')).toBe(true)
  expect(exposesHome('/Users/u', '/Users/u/proj')).toBe(false)
  expect(exposesHome('/Users/u', '/Users/u2')).toBe(false)
  expect(exposesHome('/Users/u', '/srv/proj')).toBe(false)
})

test('a patch that writes under a .git folder is recognised', () => {
  expect(touchesGitFolder('diff --git b/.git/config b/.git/config\n--- /dev/null\n+++ b/.git/config\n')).toBe(true)
  expect(touchesGitFolder('diff --git a/sub/.git/hooks/x b/sub/.git/hooks/x\n')).toBe(true)
  // A file named .git points git at another folder, so it counts too.
  expect(touchesGitFolder('diff --git sub/.git sub/.git\n--- /dev/null\n+++ sub/.git\n')).toBe(true)
  expect(touchesGitFolder('--- /dev/null\n+++ .git\n')).toBe(true)
  expect(touchesGitFolder('diff --git "sub/.git" "sub/.git"\n')).toBe(true)
  expect(touchesGitFolder('diff --git a/.gitignore b/.gitignore\n--- a/.gitignore\n+++ b/.gitignore\n')).toBe(false)
  expect(touchesGitFolder('diff --git a/x.git/y b/x.git/y\n')).toBe(false)
  expect(touchesGitFolder('diff --git a/docs/x.md b/docs/x.md\n@@ -1 +1 @@\n+see .git/config for details\n')).toBe(false)
})

test('filter edits refuse a number too large to hold and a name every object has', () => {
  const huge = editFilters({ outputPrice: 2 }, `output-price ${'9'.repeat(400)}`, 2)
  expect(huge.ok).toBe(false)
  const inherited = editFilters({ outputPrice: 2 }, 'clear constructor', 2)
  expect(inherited).toMatchObject({ ok: false, error: expect.stringMatching(/No filter named constructor/) })
})

test('a task type named __proto__ is stored as a shortlist', () => {
  // Written as JSON text, because JSON.parse makes "__proto__" an ordinary own key.
  const text = JSON.stringify(rawData())
    .replace('"task_types":[', '"task_types":["__proto__",')
    .replace('"shortlists":{', '"shortlists":{"__proto__":["cheap/a"],')
  expect(text).toContain('"__proto__":["cheap/a"]')
  const parsed = parseData(text)
  if (!parsed.ok) throw new Error(parsed.error)
  expect(shortlist(parsed.value, '__proto__', {}, NOW).map(m => m.id)).toEqual(['cheap/a'])
})

test('an empty or tool-only final event keeps the last usable turn', () => {
  const turn = { type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } }
  for (const messages of [[], [{ role: 'assistant', content: [{ type: 'toolCall' }] }]]) {
    const events = [turn, { type: 'agent_end', messages }]
    expect(parseWorkerOutput(events.map(event => JSON.stringify(event)).join('\n')).text).toBe('answer')
  }
})

test('the hook accepts a zero price ceiling and rejects invalid limits', () => {
  expect(validLimits('0', '0.10')).toBe(true)
  for (const price of ['', '-1', 'Infinity', 'abc']) expect(validLimits(price, '0.25')).toBe(false)
  for (const limit of ['', '0', '-1', 'Infinity', '1e9', 'abc']) expect(validLimits('2', limit)).toBe(false)
})


test('expiration is enforced at UTC midnight without reparsing the inventory', () => {
  const models = rawData().models.map(m => m.id === 'cheap/a' ? { ...m, expires: '2026-12-02' } : m)
  const inventory = data({ models })
  expect(inventory.byId.get('cheap/a')?.expires).toBe('2026-12-02')
  expect(allMatches(inventory, {}, NOW - 1).map(m => m.id)).toContain('cheap/a')
  for (const now of [NOW, NOW + 3600000, NOW + 7 * 86400000]) {
    expect(allMatches(inventory, {}, now).map(m => m.id)).not.toContain('cheap/a')
    expect(shortlist(inventory, 'code_read', { outputPrice: 2 }, now).map(m => m.id)).toEqual(['mid/b', 'fast/c'])
  }
})

test('expiration accepts absent or null dates and rejects malformed dates', () => {
  for (const expires of [undefined, null]) {
    const inventory = data({ models: rawData().models.map(m => ({ ...m, expires })) })
    expect(inventory.models[0]?.expires).toBeNull()
    expect(allMatches(inventory, {}, NOW).length).toBe(4)
  }
  for (const expires of ['', 123, 'tomorrow', '2026-02-30', '2026-12-02T12:00:00Z']) {
    expect(errorOf({ models: rawData().models.map(m => ({ ...m, expires })) })).toMatch(/bad expires/)
  }
})
