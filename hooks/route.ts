// Pure selection logic for the model router. Nothing here calls the engine,
// so every rule can be tested with plain values.

export const SCHEMA_VERSION = 1
export const SHORTLIST_SIZE = 10
/** The decision model reads at most this much of the brief. The worker gets all of it. */
export const DECISION_BRIEF_CHARS = 4000
const DAY_MS = 86_400_000

export type Model = {
  id: string
  author: string
  released: string
  expires: string | null
  ctx: number
  in: readonly string[]
  price: { in: number; out: number }
  zdr: boolean | null
  providers: readonly string[]
  tps: number | null
  line: string
}

export type ModelData = {
  generatedAt: string
  taskTypes: readonly string[]
  shortlists: Readonly<Record<string, readonly string[]>>
  models: readonly Model[]
  byId: ReadonlyMap<string, Model>
}

export type Filters = {
  outputPrice?: number
  inputPrice?: number
  context?: number
  ageDays?: number
  modality?: readonly string[]
  authors?: readonly string[]
  throughput?: number
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(one => typeof one === 'string')
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const orNull = <T>(v: unknown, is: (v: unknown) => v is T): v is T | null => v === null || is(v)

function parseModel(raw: unknown): Model | string {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') {
    return 'an entry has no id'
  }
  const { id, author, released, ctx, price, zdr, providers, tps, line } = raw
  const bad = (field: string) => `model ${id}: bad ${field}`
  if (typeof author !== 'string') return bad('author')
  if (typeof released !== 'string' || Number.isNaN(Date.parse(released))) return bad('released')
  const expires = raw.expires ?? null
  if (expires !== null && (typeof expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expires)
    || !Number.isFinite(Date.parse(expires)) || new Date(expires).toISOString().slice(0, 10) !== expires)) return bad('expires')
  if (!isCount(ctx)) return bad('ctx')
  if (!isStrings(raw.in)) return bad('in')
  // A negative price is the sentinel of a router meta-model: refuse the file.
  if (!isRecord(price) || !isCount(price.in) || !isCount(price.out)) return bad('price')
  if (!orNull(zdr, (v): v is boolean => typeof v === 'boolean')) return bad('zdr')
  if (!isStrings(providers)) return bad('providers')
  if (!orNull(tps, isCount)) return bad('tps')
  if (typeof line !== 'string' || line === '' || line.includes('\n')) return bad('line')
  return { id, author, released, expires, ctx, in: raw.in, price: { in: price.in, out: price.out }, zdr, providers, tps, line }
}

/** Reads the model data file. Any malformed part refuses the whole file, with the reason. */
export function parseData(text: string): Parsed<ModelData> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return fail('the file is not JSON')
  }
  if (!isRecord(raw)) return fail('the file is not a JSON object')
  if (raw.schema_version !== SCHEMA_VERSION) {
    return fail(`schema_version is ${JSON.stringify(raw.schema_version)}; this mod reads version ${SCHEMA_VERSION}`)
  }
  if (typeof raw.generated_at !== 'string' || Number.isNaN(Date.parse(raw.generated_at))) return fail('bad generated_at')
  if (!isStrings(raw.task_types) || raw.task_types.length === 0) return fail('bad task_types')
  if (!Array.isArray(raw.models)) return fail('bad models')
  const byId = new Map<string, Model>()
  for (const entry of raw.models) {
    const model = parseModel(entry)
    if (typeof model === 'string') return fail(model)
    if (byId.has(model.id)) return fail(`model ${model.id} is listed twice`)
    byId.set(model.id, model)
  }
  if (!isRecord(raw.shortlists)) return fail('bad shortlists')
  // No prototype: a task type named "__proto__" is stored as an entry like any other.
  const shortlists: Record<string, readonly string[]> = Object.create(null)
  for (const task of raw.task_types) {
    const ids = raw.shortlists[task]
    if (!isStrings(ids)) return fail(`no shortlist for task type ${task}`)
    const unknown = ids.find(id => !byId.has(id))
    if (unknown !== undefined) return fail(`shortlist ${task} names ${unknown}, which is not in models`)
    shortlists[task] = ids
  }
  return {
    ok: true,
    value: { generatedAt: raw.generated_at, taskTypes: raw.task_types, shortlists, models: [...byId.values()], byId },
  }
}

/** A model whose field is null fails that filter: a filter never passes a model on missing data. */
export function matches(model: Model, filters: Filters, nowMs: number): boolean {
  if (model.expires !== null && nowMs >= Date.parse(model.expires)) return false
  const { outputPrice, inputPrice, context, ageDays, modality, authors, throughput } = filters
  if (outputPrice !== undefined && model.price.out > outputPrice) return false
  if (inputPrice !== undefined && model.price.in > inputPrice) return false
  if (context !== undefined && model.ctx < context) return false
  if (ageDays !== undefined && nowMs - Date.parse(model.released) > ageDays * DAY_MS) return false
  if (modality && !modality.every(kind => model.in.includes(kind))) return false
  if (authors && !authors.includes(model.author.toLowerCase())) return false
  if (throughput !== undefined && (model.tps === null || model.tps < throughput)) return false
  return true
}

export const allMatches = (data: ModelData, filters: Filters, nowMs: number): Model[] =>
  data.models.filter(model => matches(model, filters, nowMs))

/** The ranked models the decision model may pick from for one task type. */
export function shortlist(data: ModelData, taskType: string, filters: Filters, nowMs: number): Model[] {
  const picked: Model[] = []
  // An own property only: a task type such as "constructor" must not reach Object.prototype.
  for (const id of Object.hasOwn(data.shortlists, taskType) ? (data.shortlists[taskType] ?? []) : []) {
    const model = data.byId.get(id)
    if (model && matches(model, filters, nowMs)) picked.push(model)
    if (picked.length === SHORTLIST_SIZE) break
  }
  return picked
}

function parseNumber(text: string, scales: Readonly<Record<string, number>>): number | undefined {
  const found = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(text.toLowerCase())
  if (!found) return undefined
  const scale = found[2] === '' ? 1 : scales[found[2] ?? '']
  const value = scale === undefined ? undefined : Number(found[1]) * scale
  // A number too large to hold becomes Infinity, which as a price ceiling would limit nothing.
  return value !== undefined && Number.isFinite(value) ? value : undefined
}

const parsePrice = (text: string) => parseNumber(text.replace(/^\$/, ''), {})
const parseSize = (text: string) => parseNumber(text, { k: 1000, m: 1_000_000 })
const parseDays = (text: string) => parseNumber(text, { d: 1, w: 7, mo: 30, y: 365 })
const parseList = (text: string) =>
  text
    .toLowerCase()
    .split(/[,\s]+/)
    .filter(Boolean)

export const FILTER_NAMES = [
  'output-price',
  'input-price',
  'context',
  'age',
  'modality',
  'authors',
  'throughput',
] as const

/**
 * Filters this mod refuses: omp cannot bind the worker's request to a provider or a data policy,
 * so a filter on either would choose a model and then guarantee nothing about where the task runs.
 */
const UNENFORCED: Readonly<Record<string, string>> = {
  zdr: 'zero data retention',
  providers: 'a provider list',
}

/**
 * Applies `/router filter <name> <value>` or `/router filter clear [name]`.
 * Clearing the output price puts the default ceiling back: there is always one.
 */
export function editFilters(filters: Filters, args: string, defaultOutputPrice: number): Parsed<Filters> {
  const [name = '', ...rest] = args.trim().split(/\s+/)
  const value = rest.join(' ')
  const next: { -readonly [K in keyof Filters]: Filters[K] } = { ...filters }
  const set = <K extends keyof Filters>(key: K, parsed: Filters[K], hint: string): Parsed<Filters> => {
    if (parsed === undefined || (Array.isArray(parsed) && parsed.length === 0)) {
      return fail(`${name} needs ${hint}.`)
    }
    next[key] = parsed
    return { ok: true, value: next }
  }
  switch (name) {
    case 'clear': {
      if (value === '') return { ok: true, value: { outputPrice: defaultOutputPrice } }
      const key = Object.hasOwn(FILTER_KEYS, value) ? FILTER_KEYS[value] : undefined
      if (!key) return fail(`No filter named ${value}. Filters: ${FILTER_NAMES.join(', ')}.`)
      delete next[key]
      if (key === 'outputPrice') next.outputPrice = defaultOutputPrice
      return { ok: true, value: next }
    }
    case 'output-price':
      return set('outputPrice', parsePrice(value), 'a price in USD per million tokens, such as 2')
    case 'input-price':
      return set('inputPrice', parsePrice(value), 'a price in USD per million tokens, such as 0.5')
    case 'context':
      return set('context', parseSize(value), 'a size, such as 200k or 1m')
    case 'age':
      return set('ageDays', parseDays(value), 'a period, such as 30d or 3mo')
    case 'throughput':
      return set('throughput', parseNumber(value, {}), 'tokens per second, such as 100')
    case 'modality':
      return set('modality', parseList(value), 'a list, such as text,image')
    case 'authors':
      return set('authors', parseList(value), 'a list, such as openai,google')
    default:
      if (UNENFORCED[name]) {
        return fail(
          `There is no ${name} filter: the worker runs through omp, which cannot enforce ${UNENFORCED[name]} on its request. Set the data policy in your OpenRouter account privacy settings; it applies to every request.`,
        )
      }
      return fail(`No filter named ${name || '(none)'}. Filters: ${FILTER_NAMES.join(', ')}, clear.`)
  }
}

const FILTER_KEYS: Readonly<Record<string, keyof Filters>> = {
  'output-price': 'outputPrice',
  'input-price': 'inputPrice',
  context: 'context',
  age: 'ageDays',
  modality: 'modality',
  authors: 'authors',
  throughput: 'throughput',
}

export function describeFilters(filters: Filters): string {
  const parts: string[] = []
  if (filters.outputPrice !== undefined) parts.push(`output-price <= $${filters.outputPrice}`)
  if (filters.inputPrice !== undefined) parts.push(`input-price <= $${filters.inputPrice}`)
  if (filters.context !== undefined) parts.push(`context >= ${filters.context}`)
  if (filters.ageDays !== undefined) parts.push(`age <= ${filters.ageDays}d`)
  if (filters.modality) parts.push(`modality ${filters.modality.join(',')}`)
  if (filters.authors) parts.push(`authors ${filters.authors.join(',')}`)
  if (filters.throughput !== undefined) parts.push(`throughput >= ${filters.throughput}`)
  return parts.length === 0 ? 'none' : parts.join('; ')
}

/** Filters as the store gave them back: anything of the wrong type is dropped, and the price ceiling always stands. */
export function readFilters(stored: unknown, defaultOutputPrice: number): Filters {
  const raw = isRecord(stored) ? stored : {}
  const filters: { -readonly [K in keyof Filters]: Filters[K] } = {}
  filters.outputPrice = isCount(raw.outputPrice) ? raw.outputPrice : defaultOutputPrice
  if (isCount(raw.inputPrice)) filters.inputPrice = raw.inputPrice
  if (isCount(raw.context)) filters.context = raw.context
  if (isCount(raw.ageDays)) filters.ageDays = raw.ageDays
  if (isCount(raw.throughput)) filters.throughput = raw.throughput
  if (isStrings(raw.modality)) filters.modality = raw.modality
  if (isStrings(raw.authors)) filters.authors = raw.authors
  return filters
}

export function validLimits(price: string, limit: string): boolean {
  return price.trim() !== '' && Number.isFinite(Number(price)) && Number(price) >= 0 &&
    Number(limit) > 0 && Number(limit) <= 2
}

/** Cache only identical inputs to the model selection. */
export const cacheKey = (taskType: string, brief: string, filters: Filters, dataVersion: number) =>
  JSON.stringify([taskType, brief, dataVersion, filters])

const INSTRUCTIONS = [
  'You pick one model to run a read-only subtask for a coding agent.',
  'Each line below is one model: id | input/output price in USD per million tokens | context size | benchmark scores | strengths.',
  'Pick the cheapest model that can do the task well. Prefer a higher score for hard reasoning or review.',
  'Answer with JSON only: {"model": "<id from the list>", "reason": "<15 words or fewer>"}',
].join('\n')

/** The chat-completions body. The fixed text and the table come first, so a provider's prompt cache can serve them. */
export function decisionBody(decisionModel: string, models: readonly Model[], taskType: string, brief: string) {
  return {
    model: decisionModel,
    max_tokens: 300,
    temperature: 0,
    provider: { data_collection: 'deny' },
    messages: [
      { role: 'system', content: `${INSTRUCTIONS}\n\nModels:\n${models.map(model => model.line).join('\n')}` },
      { role: 'user', content: `Task type: ${taskType}\nBrief:\n${brief.slice(0, DECISION_BRIEF_CHARS)}` },
    ],
  }
}

export type Pick = { model: string; reason: string }

/** Reads the decision model's reply. A model outside the offered list is an error, never a pick. */
export function parseDecision(replyText: string, offered: readonly Model[]): Parsed<Pick & { cost: number | null }> {
  let reply: unknown
  try {
    reply = JSON.parse(replyText)
  } catch {
    return fail('the decision reply is not JSON')
  }
  const choices = isRecord(reply) ? reply.choices : undefined
  const message = Array.isArray(choices) && isRecord(choices[0]) ? choices[0].message : undefined
  const content = isRecord(message) && typeof message.content === 'string' ? message.content : ''
  let answer: unknown
  try {
    answer = JSON.parse(content)
  } catch {
    answer = undefined
  }
  if (!isRecord(answer) || typeof answer.model !== 'string') return fail('the decision reply names no model')
  const model = answer.model
  if (!offered.some(one => one.id === model)) return fail(`the decision model picked ${model.slice(0, 80)}, which was not offered`)
  const usage = isRecord(reply) && isRecord(reply.usage) ? reply.usage : {}
  const reason = typeof answer.reason === 'string' ? answer.reason.replace(/\s+/g, ' ').slice(0, 160) : ''
  return { ok: true, value: { model, reason, cost: isCount(usage.cost) ? usage.cost : null } }
}

/**
 * The request for a Decisions-class model (OpenRouter `/api/alpha/decisions`). Such a model writes no text:
 * it answers one of the listed choices with a probability for each. Shape checked against the live API on 2026-12-02.
 */
export function choiceBody(decisionModel: string, models: readonly Model[], taskType: string, brief: string) {
  return {
    model: decisionModel,
    provider: { data_collection: 'deny' },
    state: `Task type: ${taskType}\nBrief:\n${brief.slice(0, DECISION_BRIEF_CHARS)}`,
    questions: {
      pick: {
        type: 'choice',
        instructions:
          'Pick the model that should run this subtask for a coding agent: the cheapest one that can do the task well. Prefer a higher score for hard reasoning or review. Each choice reads: id | input/output price in USD per million tokens | context size | benchmark scores | strengths.',
        criteria: Object.fromEntries(models.map(model => [model.id, model.line])),
      },
    },
  }
}

/** Reads a Decisions-class reply. A choice outside the offered list is an error, never a pick. */
export function parseChoice(replyText: string, offered: readonly Model[]): Parsed<Pick & { cost: number | null }> {
  let reply: unknown
  try {
    reply = JSON.parse(replyText)
  } catch {
    return fail('the decision reply is not JSON')
  }
  const answers = isRecord(reply) && isRecord(reply.answers) ? reply.answers : {}
  const pick = isRecord(answers.pick) ? answers.pick : {}
  const model = pick.choice
  if (typeof model !== 'string') return fail('the decision reply names no model')
  if (!offered.some(one => one.id === model)) return fail(`the decision model picked ${model.slice(0, 80)}, which was not offered`)
  const share = isRecord(pick.probabilities) ? pick.probabilities[model] : undefined
  const reason = isCount(share) ? `chosen with probability ${share.toFixed(2)}` : 'chosen by the decision model'
  const usage = isRecord(reply) && isRecord(reply.usage) ? reply.usage : {}
  return { ok: true, value: { model, reason, cost: isCount(usage.cost) ? usage.cost : null } }
}

/** True when OpenRouter refused a chat request because the model is a Decisions-class model. */
export const isDecisionsModelRefusal = (status: number, text: string) => status === 400 && /decisions model/i.test(text)

/** The API's own error message, cut short, for the failure the main agent reads. */
export function apiError(text: string): string {
  try {
    const reply: unknown = JSON.parse(text)
    const error = isRecord(reply) && isRecord(reply.error) ? reply.error.message : undefined
    return typeof error === 'string' ? `: ${error.replace(/\s+/g, ' ').slice(0, 160)}` : ''
  } catch {
    return ''
  }
}

export type Mode = 'read' | 'write'

/**
 * What the worker may do in each mode. Neither mode has a tool that runs a command.
 * A write worker edits a private copy of the repository; its edits reach the person's files only as a patch.
 */
export const WORKER = {
  read: {
    tools: 'read,grep,glob',
    maxTime: '4m',
    timeoutMs: 270_000,
    ending:
      'You have read-only tools. Answer in 400 words or fewer. Give file paths and line numbers for each claim. Say plainly what you could not determine.',
  },
  write: {
    tools: 'read,grep,glob,edit,write',
    maxTime: '9m',
    timeoutMs: 570_000,
    ending:
      'Make the change by editing files under the current directory only. You cannot run commands or tests. When you finish, answer in 150 words or fewer: what you changed, file by file, and what you did not finish.',
  },
} as const

/** The text parts of one message, ignoring tool calls and other non-text parts. */
function messageText(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) return ''
  const parts: string[] = []
  for (const part of message.content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n').trim()
}

/**
 * Reads the JSON lines omp prints under `--mode=json`: the answer text comes from the last assistant
 * message of the final `agent_end` event, or of the last `turn_end` event when there is none, and the
 * cost is the sum of every `turn_end` cost. A line that is not a JSON object is skipped.
 */
export function parseWorkerOutput(stdout: string): { text: string; cost: number | null } {
  const events: Record<string, unknown>[] = []
  for (const line of stdout.split('\n')) {
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) events.push(parsed)
    } catch {
      // Not a JSON line: omp or the host printed something else.
    }
  }
  let agentEnd: Record<string, unknown> | undefined
  let lastTurnText = ''
  let cost = 0
  let sawCost = false
  for (const event of events) {
    if (event.type === 'agent_end') {
      agentEnd = event
      continue
    }
    if (event.type !== 'turn_end') continue
    const turnText = messageText(event.message)
    if (turnText) lastTurnText = turnText
    const message = isRecord(event.message) ? event.message : undefined
    const usage = message && isRecord(message.usage) ? message.usage : undefined
    const total = usage && isRecord(usage.cost) ? usage.cost.total : undefined
    if (isCount(total)) {
      cost += total
      sawCost = true
    }
  }
  const messages = agentEnd && Array.isArray(agentEnd.messages) ? agentEnd.messages : undefined
  let text = ''
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (isRecord(message) && message.role === 'assistant') {
        text = messageText(message)
        if (!text) text = lastTurnText
        if (text) break
      }
    }
  }
  if (!text) text = lastTurnText
  return { text, cost: sawCost ? cost : null }
}

export const workerArgv = (modelId: string, brief: string, maxCost: string, mode: Mode, executable = 'omp'): string[] => [
  executable,
  '--print',
  '--mode=json',
  '--no-session',
  '--no-title',
  '--no-skills',
  '--no-extensions',
  '--no-rules',
  '--no-context-files',
  // Only the built-in tools named below: no MCP server, language server, custom tool or memory.
  '--no-tools',
  // Helper calls stay on the picked model's provider.
  '--no-judge',
  '--no-spotlight',
  `--model=openrouter/${modelId}`,
  `--tools=${WORKER[mode].tools}`,
  '--thinking=low',
  `--max-time=${WORKER[mode].maxTime}`,
  `--max-cost=${maxCost}`,
  // The fixed first word keeps a brief that starts with a dash from being read as a flag.
  `Task:\n${brief}\n\n${WORKER[mode].ending}`,
]

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

const quoted = (path: string) => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/**
 * The macOS sandbox profile the worker runs under. The worker model, or text in a file it reads,
 * may try anything its tools allow, so the limits are set here and not in the prompt:
 * it writes only in `writable` (nowhere in read mode), in `state`, a fresh omp state folder made
 * for this run that also holds its temporary files, and to three device files. Read access includes
 * the selected folder, the runtime files below, and file metadata.
 * It can neither read nor write the person's own omp folder, which holds credentials, configuration
 * and extensions. Paths must be physical paths.
 */
export function sandboxProfile(home: string, readable: string, state: string, writable?: string, executable?: string): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writable ? `(subpath ${quoted(writable)}) ` : ''}(subpath ${quoted(state)}) (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
    '(deny file-read*)',
    '(allow file-read-metadata)',
    '(allow file-read* (literal "/") (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/private/var/db/timezone") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/resolv.conf") (literal "/private/etc/hosts") (literal "/private/etc/ssl/cert.pem"))',
    ...(executable ? [`(allow file-read* (literal ${quoted(executable)}))`] : []),
    `(allow file-read* (subpath ${quoted(readable)}) (subpath ${quoted(state)}) (subpath ${quoted(`${home}/.omp/natives`)}))`,
  ].join('\n')
}

/** True when the worker's readable folder would expose the whole home folder. */
export const exposesHome = (home: string, readable: string) => readable === home || home.startsWith(`${readable.replace(/\/$/, '')}/`) || readable === '/'

/** A patch must not create or change a path with a `.git` component: a folder, or a file that points git at another folder. */
export const touchesGitFolder = (patch: string) => /^(?:diff --git|---|\+\+\+) (?:.*[ \/"])?\.git(?:[\/ \t"]|$)/m.test(patch)

/** git for the patch: no system, user or repository configuration, no hook, no filter, no external program. */
export const DIFF_GIT = ['git', '-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null'] as const
export const DIFF_ARGS = ['diff', '--no-index', '--no-prefix', '--binary', '--no-ext-diff', '--no-textconv'] as const
