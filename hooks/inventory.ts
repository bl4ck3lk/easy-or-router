import type { EngineInterface } from 'claude-code'
import { parseData } from './route'

export const CATALOG_URL = 'https://openrouter.ai/api/v1/models?output_modalities=text&limit=1000'
const TASKS: Record<string, string[]> = {
  code_read: ['coding', 'engineering', 'intelligence'],
  code_review: ['coding', 'engineering', 'intelligence'],
  code_edit: ['coding', 'agentic', 'engineering', 'intelligence'],
  summarise: ['intelligence'], extract: ['intelligence'],
  long_context: ['intelligence'], reason: ['intelligence'],
}
const record = (v: unknown): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('invalid catalog object')
  return v as Record<string, unknown>
}
const strings = (v: unknown): string[] => {
  if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) throw new Error('invalid catalog list')
  return v
}
const count = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error('invalid catalog count')
  return v
}
const price = (v: unknown): number => {
  if (!['string', 'number'].includes(typeof v) || String(v).trim() === '') throw new Error('missing catalog price')
  const n = Number(v) * 1e6
  if (!Number.isFinite(n)) throw new Error('invalid catalog price')
  return Number(n.toPrecision(15))
}

/** Converts the public catalog to schema 1. Missing benchmarks stay unknown. */
export function buildInventory(entries: unknown[], now: number): string {
  const models = entries.flatMap(entry => {
    const m = record(entry)
    if (typeof m.id !== 'string' || !/^[\w.-]+\/[\w./-]+$/.test(m.id) || m.id.startsWith('openrouter/')) return []
    const parameters = strings(m.supported_parameters ?? [])
    const architecture = record(m.architecture)
    if (!parameters.includes('tools') || !strings(architecture.output_modalities).includes('text')) return []
    const p = record(m.pricing)
    const pin = price(p.prompt), pout = price(p.completion)
    // Negative prices identify dynamic routers, not a usable token price.
    if (pin < 0 || pout < 0) return []
    const expires = m.expiration_date ?? null
    if (expires !== null && (typeof expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expires) || !Number.isFinite(Date.parse(expires)))) throw new Error('invalid expiration date')
    if (typeof expires === 'string' && expires <= new Date(now).toISOString().slice(0, 10)) return []
    const ctx = count(m.context_length)
    const created = new Date(count(m.created) * 1000).toISOString().slice(0, 10)
    const aa = record(record(m.benchmarks ?? {}).artificial_analysis ?? {})
    const scores: Record<string, number | null> = {}
    for (const key of ['intelligence', 'coding', 'agentic', 'engineering', 'decision']) {
      const value = aa[`${key}_index`]
      scores[key] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
    }
    const fit: Record<string, number> = {}
    for (const [task, keys] of Object.entries(TASKS)) {
      const score = keys.map(key => scores[key]).find(value => value !== null)
      if (score !== undefined && !(task === 'long_context' && ctx < 200_000)) fit[task] = Math.round(score) / 100
    }
    const strengths = typeof m.description === 'string' ? (m.description.split('. ')[0] ?? '').trim().split(/\s+/).slice(0, 12).join(' ').replace(/[.,;]+$/, '') : ''
    const prices: { in: number; out: number; cache_read?: number } = { in: pin, out: pout }
    if (p.input_cache_read != null) {
      const cached = price(p.input_cache_read)
      if (cached < 0) throw new Error('invalid cache price')
      prices.cache_read = cached
    }
    const top = record(m.top_provider ?? {})
    const sc = [['int', scores.intelligence], ['cod', scores.coding], ['eng', scores.engineering]].filter(([, value]) => value !== null).map(([name, value]) => `${name} ${value}`).join(' ')
    return [{ id: m.id, author: m.id.split('/')[0], released: created, expires, ctx,
      max_out: top.max_completion_tokens == null ? null : count(top.max_completion_tokens),
      in: strings(architecture.input_modalities), price: prices,
      structured: parameters.includes('structured_outputs'), zdr: null, providers: [],
      tps: null, latency_ms: null, uptime: null, scores, fit, strengths,
      line: `${m.id} | $${pin}/$${pout} | ${ctx >= 1e6 ? `${ctx / 1e6}m` : `${Math.round(ctx / 1000)}k`} | ${sc} | ${strengths}` }]
  })
  if (!models.length) throw new Error('catalog has no usable models')
  models.sort((a, b) => (b.scores.intelligence ?? -1) - (a.scores.intelligence ?? -1) || a.price.out - b.price.out || a.id.localeCompare(b.id))
  const shortlists = Object.fromEntries(Object.keys(TASKS).map(task => [task, models.filter(m => task in m.fit).sort((a, b) => (b.fit[task] ?? 0) - (a.fit[task] ?? 0) || a.price.out - b.price.out || a.id.localeCompare(b.id)).map(m => m.id)]))
  const timestamp = new Date(now).toISOString()
  const text = JSON.stringify({ schema_version: 1, generated_at: timestamp, sources: { openrouter_models: timestamp }, task_types: Object.keys(TASKS), shortlists, models }, null, 2) + '\n'
  const parsed = parseData(text)
  if (!parsed.ok) throw new Error(parsed.error)
  return text
}

/** Uses fixed-host pagination; never follows a URL supplied by the catalog. */
export async function fetchInventory($: EngineInterface): Promise<string> {
  const entries: unknown[] = []
  for (let page = 0; page < 20; page++) {
    const reply = await $.http.fetch(`${CATALOG_URL}&offset=${entries.length}`, { method: 'GET', timeoutMs: 15_000 })
    if (!reply.ok) throw new Error(`catalog HTTP ${reply.status}`)
    const body = record(JSON.parse(reply.text))
    if (!Array.isArray(body.data)) throw new Error('catalog has no data array')
    entries.push(...body.data)
    const total = body.total_count === undefined ? undefined : count(body.total_count)
    if (total !== undefined ? entries.length >= total : body.data.length < 1000) return buildInventory(entries, await $.clock.now())
    if (!body.data.length) throw new Error('incomplete catalog')
  }
  throw new Error('catalog exceeds pagination limit')
}
