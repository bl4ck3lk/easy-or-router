import { expect, test } from 'claude-code/testing'
import { buildInventory, CATALOG_URL } from '../hooks/inventory'
import { parseData } from '../hooks/route'
import { NOW, SESSION, delegate, rawData, router, setup } from './world'

const CACHE = '/home/u/.claude/model-router/models.json'
const entry = (extra: Record<string, unknown> = {}) => ({
  id: 'test/model', created: 1733011200, context_length: 200000,
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  supported_parameters: ['tools', 'structured_outputs'],
  pricing: { prompt: '0.0000005', completion: '0.000001', input_cache_read: '0.0000001' },
  top_provider: { max_completion_tokens: 8000 },
  benchmarks: { artificial_analysis: { intelligence_index: 60, coding_index: 70 } },
  description: 'A useful model. More text.', ...extra,
})
const fresh = () => JSON.stringify(rawData({ generated_at: new Date(NOW - 3600000).toISOString() }))

test('catalog conversion preserves units, ranks and unknown fields in schema 1', () => {
  const text = buildInventory([entry(), entry({ id: 'test/unscored', benchmarks: null })], NOW)
  const data = JSON.parse(text)
  expect(parseData(text).ok).toBe(true)
  expect(data.models[0].price).toEqual({ in: 0.5, out: 1, cache_read: 0.1 })
  expect(data.models[0].fit.code_read).toBe(0.7)
  expect(data.models[0].fit.summarise).toBe(0.6)
  expect(data.models[0].released).toBe('2024-12-01')
  expect(data.models[0].tps).toBeNull()
  expect(data.models[0].providers).toEqual([])
  expect(data.models[0].line).toContain('test/model | $0.5/$1 | 200k')
  expect(data.shortlists.code_read).toEqual(['test/model'])
  expect(data.models[1].scores.intelligence).toBeNull()
})

test('catalog excludes aliases, routers, expired entries and models without tools', () => {
  const data = JSON.parse(buildInventory([
    entry(), entry({ id: 'test/model:free' }), entry({ id: 'openrouter/auto' }),
    entry({ id: 'test/dynamic', pricing: { prompt: '-1', completion: '-1' } }),
    entry({ id: 'test/expired', expiration_date: '2026-12-01' }),
    entry({ id: 'test/no-tools', supported_parameters: [] }),
    entry({ id: 'test/free', pricing: { prompt: '0', completion: '0' } }),
  ], NOW))
  expect(data.models.map((m: { id: string }) => m.id)).toEqual(['test/free', 'test/model'])
})

test('empty, duplicate and malformed catalogs cannot replace a cache', () => {
  for (const entries of [[], [entry(), entry()], [entry({ pricing: { prompt: '', completion: '1' } })], [entry({ context_length: -1 })]]) {
    expect(() => buildInventory(entries, NOW)).toThrow()
  }
})

test('first enable fetches and saves the managed inventory without a key', async ($, on) => {
  const world = setup(on, { catalog: { data: [entry()] }, env: { OPENROUTER_API_KEY: '' } })
  await $.session.start(SESSION)
  expect(world.fetched).toEqual([])
  expect((await router($, 'on')).text).toMatch(/^Router on/)
  expect(world.fetched.length).toBe(1)
  expect(world.fetched[0]?.authorization).toBeUndefined()
  expect(world.fetched[0]?.url).toBe(`${CATALOG_URL}&offset=0`)
  expect(parseData(world.files.get(CACHE) ?? '').ok).toBe(true)
  expect([...world.files.keys()].filter(p => p.endsWith('.tmp'))).toEqual([])
  expect((await router($, 'status')).text).toContain('(managed cache)')
  expect(world.fetched.length).toBe(1)
})

test('fresh cache is reused, and a cache exactly k hours old refreshes', { options: { modelDataMaxAgeHours: '2' } }, async ($, on) => {
  const world = setup(on, { catalog: { data: [entry()] } })
  world.files.set(CACHE, fresh())
  await $.session.start(SESSION)
  await router($, 'on')
  expect(world.fetched.length).toBe(0)
  world.files.set(CACHE, JSON.stringify(rawData({ generated_at: new Date(NOW - 2 * 3600000).toISOString() })))
  await delegate($, { model: 'test/model' })
  expect(world.fetched.length).toBe(1)
  expect(world.workers.length).toBe(1)
})

test('concurrent stale-cache delegations share one refresh', async ($, on) => {
  const world = setup(on, { catalog: { data: [entry()] } })
  world.files.set(CACHE, fresh())
  await $.session.start(SESSION)
  await router($, 'on')
  world.files.set(CACHE, JSON.stringify(rawData()))
  await Promise.all([delegate($, { model: 'test/model' }), delegate($, { model: 'test/model' })])
  expect(world.fetched.length).toBe(1)
  expect(world.workers.length).toBe(2)
})

test('failed refresh retains valid bytes, warns and backs off', async ($, on) => {
  const world = setup(on, { catalog: 'fail' })
  const old = JSON.stringify(rawData())
  world.files.set(CACHE, old)
  await $.session.start(SESSION)
  expect((await router($, 'on')).text).toMatch(/^Router on/)
  await router($, 'status')
  await delegate($)
  expect(world.files.get(CACHE)).toBe(old)
  expect(world.fetched.length).toBe(1)
  expect(world.toasts.some(text => text.includes('using the last valid cache'))).toBe(true)
})

test('failed first refresh keeps the router off', async ($, on) => {
  const world = setup(on, { catalog: 'fail' })
  await $.session.start(SESSION)
  expect((await router($, 'on')).text).toContain('Router stays off')
  expect(world.registered).toEqual([])
  expect(world.files.has(CACHE)).toBe(false)
})

test('failed atomic rename keeps the previous cache', async ($, on) => {
  const world = setup(on, { catalog: { data: [entry()] }, failCacheRename: true })
  const old = JSON.stringify(rawData())
  world.files.set(CACHE, old)
  await $.session.start(SESSION)
  await router($, 'on')
  expect(world.files.get(CACHE)).toBe(old)
  expect(world.toasts.some(text => text.includes('refresh failed'))).toBe(true)
})

test('off status reads the cache without network traffic', async ($, on) => {
  const world = setup(on)
  world.files.set(CACHE, JSON.stringify(rawData()))
  await $.session.start(SESSION)
  await router($, 'status')
  expect(world.fetched).toEqual([])
})

test('invalid refresh age prevents enabling and network calls', { options: { modelDataMaxAgeHours: '0' } }, async ($, on) => {
  const world = setup(on)
  await $.session.start(SESSION)
  expect((await router($, 'on')).text).toContain('greater than zero hours')
  expect(world.fetched).toEqual([])
})

test('pagination uses fixed-host offsets and collects every page', async ($, on) => {
  const world = setup(on, { catalogPages: [{ data: [entry()], total_count: 2 }, { data: [entry({ id: 'test/second' })], total_count: 2 }] })
  await $.session.start(SESSION)
  await router($, 'on')
  const result = JSON.parse(world.files.get(CACHE) ?? '{}')
  expect(result.models.length).toBe(2)
  expect(world.fetched.map(call => call.url)).toEqual([`${CATALOG_URL}&offset=0`, `${CATALOG_URL}&offset=1`])
})


for (const stale of [false, true]) {
  test(`expired models cannot run from a ${stale ? 'stale fallback' : 'fresh'} managed cache`, async ($, on) => {
    const world = setup(on, { catalog: 'fail' })
    const cache = JSON.stringify(rawData({
      generated_at: new Date(NOW - (stale ? 48 : 1) * 3600000).toISOString(),
      models: rawData().models.map(m => m.id === 'cheap/a' ? { ...m, expires: '2026-12-02' } : m),
    }))
    world.files.set(CACHE, cache)
    await $.session.start(SESSION)
    await router($, 'on')
    expect((await delegate($, { model: 'cheap/a' })).deny).toContain('does not pass the filters')
    expect(world.workers.length).toBe(0)
    expect((await delegate($)).result).toContain('mid/b')
    expect(world.workers.length).toBe(1)
    expect(world.fetched.length).toBe(stale ? 1 : 0)
    expect(world.files.get(CACHE)).toBe(cache)
  })
}
