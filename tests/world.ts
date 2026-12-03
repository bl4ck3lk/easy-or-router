import type { On, ProcessRunResult } from 'claude-code'
import { type Engine, mock } from 'claude-code/testing'

export const TOOL = 'mcp__model-router__delegate'
const SANDBOX = '/usr/bin/sandbox-exec'
export const DAY = 86_400_000
/** The mock clock's start: 2026-12-02T00:00:00Z. */
export const NOW = Date.parse('2026-12-02T00:00:00Z')
export const DATA_PATH = '/data/models.json'
const logFiles = (files: Map<string, string>) => [...files].filter(([path]) => path.includes('/decisions-')).map(([, text]) => text).join('')

type RawModel = Record<string, unknown> & { id: string }

const model = (id: string, priceOut: number, extra: Record<string, unknown> = {}): RawModel => ({
  id,
  author: id.split('/')[0],
  released: '2026-11-01',
  expires: null,
  ctx: 200_000,
  max_out: 8000,
  in: ['text'],
  price: { in: priceOut / 4, out: priceOut },
  structured: true,
  zdr: null,
  providers: ['Alpha'],
  tps: null,
  latency_ms: null,
  uptime: 100,
  scores: { intelligence: 50 },
  fit: { code_read: 0.5 },
  strengths: 'test model',
  line: `${id} | $${priceOut / 4}/$${priceOut} | 200k | int 50 | test model`,
  ...extra,
})

/** Four models. `cheap/a` leads the code_read shortlist; `dear/d` is over the default $2 ceiling. */
export const rawData = (overrides: Record<string, unknown> = {}) => ({
  schema_version: 1,
  generated_at: '2026-12-01T00:00:00Z',
  sources: {},
  task_types: ['code_read', 'summarise'],
  shortlists: { code_read: ['dear/d', 'cheap/a', 'mid/b', 'fast/c'], summarise: ['mid/b'] },
  models: [
    model('cheap/a', 0.4),
    model('mid/b', 1.6, { ctx: 1_000_000, in: ['text', 'image'], released: '2026-06-01', zdr: true }),
    model('fast/c', 1, { tps: 300, providers: ['Beta', 'Gamma'], zdr: false }),
    model('dear/d', 40),
  ],
  ...overrides,
})

const EXITED: ProcessRunResult = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }

/** The two JSON lines omp prints under `--mode=json`: one model turn and the final agent message. */
export function workerJson(text: string, cost = 0.0123): string {
  return [
    JSON.stringify({
      type: 'turn_end',
      message: { role: 'assistant', content: [{ type: 'text', text }], usage: { cost: { total: cost } } },
      toolResults: [],
    }),
    JSON.stringify({
      type: 'agent_end',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Task' }] },
        { role: 'assistant', content: [{ type: 'text', text }], usage: { cost: { total: cost } } },
      ],
    }),
  ].join('\n')
}

export type World = {
  /** The model data file's text; a test may replace it. */
  dataText: string
  /** The model data file's modification time; a test changes it to stand for a new file. */
  mtimeMs: number
  /** The store at the start: `on` and `filters`. */
  store?: Readonly<Record<string, unknown>>
  /** Public catalog responses, optionally split across pages. */
  catalogPages?: { data: unknown[]; total_count: number }[]
  catalog?: { data: unknown[]; total_count?: number } | 'fail'
  failCacheRename?: boolean
  /** What the decision call answers, or a simulated failure. */
  decision?: { pick: string } | { status: number; text?: string } | 'fail'
  /** True when the decision model is a Decisions-class model, which the chat endpoint refuses. */
  isChoiceModel?: boolean
  turnOffDuringDecision?: boolean
  /** What the omp worker answers; absent, a success that prints "worker answer". */
  worker?: Partial<ProcessRunResult> | 'fail'
  /** False when the session folder is not a git repository. */
  isRepo?: boolean
  /** False on a machine without the macOS sandbox. */
  hasSandbox?: boolean
  /** The session folder's physical path, for a session outside a repository. */
  cwd?: string
  /** Environment values that differ from the usual ones. */
  env?: Record<string, string>
  /** Folders that are symbolic links, with the physical path of each. */
  links?: Record<string, string>
  /** What `git status --porcelain` answers, call by call; then an empty answer. */
  heads?: string[]
  gitStatus?: string[]
  /** The patch `git diff` answers in the private copy; absent, PATCH. */
  patch?: string
}

export const PATCH = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n'

/** Stands for the engine beneath the mod, and records every call that leaves it. */
export function setup(on: On, world: Partial<World> = {}) {
  const state: World = { dataText: JSON.stringify(rawData()), mtimeMs: 1, ...world }
  const clock = mock.clock(on, { now: NOW })
  const store = new Map<string, unknown>(Object.entries(state.store ?? {}))
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  mock.env(on, { HOME: '/home/u', OPENROUTER_API_KEY: 'test-key', ...state.env })

  const registered: string[] = []
  const toasts: string[] = []
  const statuses: (string | undefined)[] = []
  const fetched: { url: string; body: Record<string, unknown>; authorization: string | undefined }[] = []
  const workers: string[][] = []
  const workerStdin: (string | undefined)[] = []
  const workerCwd: (string | undefined)[] = []
  const gits: { args: string[]; cwd: string | undefined; env: Record<string, string> | undefined }[] = []
  const profiles: string[] = []
  const workerEnv: (Record<string, string> | undefined)[] = []
  const commands: string[][] = []
  const files = new Map<string, string>()
  let dataReads = 0

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('tool.register', ($, e) => {
    registered.push(e.name)
    return { value: { tool: TOOL } }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('fs.stat', ($, e) =>
    e.path === DATA_PATH
      ? { value: { kind: 'file', size: state.dataText.length, mtimeMs: state.mtimeMs, isLink: false, version: 1 } }
      : { value: { kind: 'file', size: files.get(e.path)?.length ?? 0, mtimeMs: 1, isLink: false, version: 1 } },
  )
  on('fs.read', ($, e) => {
    if (e.path === DATA_PATH) {
      dataReads += 1
      return { value: state.dataText }
    }
    return { value: files.get(e.path) ?? '' }
  })
  on('fs.exists', ($, e) => ({ value: e.path === SANDBOX ? state.hasSandbox !== false : files.has(e.path) }))
  on('fs.write', ($, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.rename', ($, e) => {
    if (state.failCacheRename) return { deny: 'disk failure' }
    files.set(e.to, files.get(e.from) ?? '')
    files.delete(e.from)
    return { value: undefined }
  })
  on('http.fetch', ($, e) => {
    const body = JSON.parse(typeof e.init?.body === 'string' ? e.init.body : '{}') as Record<string, unknown>
    fetched.push({ url: e.url, body, authorization: e.init?.headers?.authorization })
    if (e.url.includes('/api/v1/models?')) {
      if (state.catalog === 'fail') return { deny: 'catalog timeout' }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(state.catalogPages?.shift() ?? state.catalog ?? { data: [] }) } }
    }
    if (state.turnOffDuringDecision) store.set('on', false)
    const decision = state.decision ?? { pick: 'mid/b' }
    if (decision === 'fail') return { deny: 'the request timed out' }
    if ('status' in decision) return { value: { status: decision.status, ok: false, headers: {}, text: decision.text ?? 'error' } }
    if (state.isChoiceModel) {
      if (!e.url.endsWith('/api/alpha/decisions')) {
        const refusal = { error: { message: 'x/choice is a decisions model and cannot be used with the chat/completions endpoint.', code: 400 } }
        return { value: { status: 400, ok: false, headers: {}, text: JSON.stringify(refusal) } }
      }
      const answers = { pick: { type: 'choice', choice: decision.pick, probabilities: { [decision.pick]: 0.81 }, confidence: 0.6 } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ answers, usage: { cost: 0.000004 } }) } }
    }
    const content = `{"model": "${decision.pick}", "reason": "fits the task"}`
    const text = JSON.stringify({ choices: [{ message: { content } }], usage: { cost: 0.0002 } })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  on('process.run', ($, e) => {
    const [program, ...args] = e.argv
    if (program === '/usr/bin/which' || program === '/bin/realpath') return { value: { ...EXITED, stdout: '/bin/omp' } }
    if (program === 'git') {
      gits.push({ args, cwd: e.init?.cwd, env: e.init?.env })
      if (args.includes('--verify')) return { value: { ...EXITED, stdout: state.heads?.shift() ?? 'a'.repeat(40) } }
      if (args[0] === 'rev-parse') return { value: state.isRepo === false ? { ...EXITED, exitCode: 128 } : { ...EXITED, stdout: '/proj\n' } }
      if (args[0] === 'status') return { value: { ...EXITED, stdout: state.gitStatus?.shift() ?? '' } }
      if (args.includes('diff')) {
        const stdout = args.includes('--stat') ? ' src/a.ts | 2 +-\n' : (state.patch ?? PATCH)
        // As git does, `diff --no-index` exits 1 when the two folders differ.
        return { value: { ...EXITED, stdout, exitCode: stdout === '' ? 0 : 1 } }
      }
      return { value: EXITED }
    }
    if (program === '/bin/pwd') {
      const asked = e.init?.cwd
      return { value: { ...EXITED, stdout: `${asked ? (state.links?.[asked] ?? asked) : (state.cwd ?? '/work/proj')}\n` } }
    }
    if (program !== SANDBOX) {
      // The decision log makes its own folder; that call is not part of a worker's run.
      if (e.argv.join(' ') !== 'mkdir -p /home/u/.claude/model-router') commands.push([...e.argv])
      return { value: EXITED }
    }
    // The worker: sandbox-exec -p <profile> omp ...
    profiles.push(args[1] ?? '')
    workers.push(args.slice(2))
    workerStdin.push(e.init?.stdin)
    workerCwd.push(e.init?.cwd)
    workerEnv.push(e.init?.env)
    if (state.worker === 'fail') return { deny: 'omp could not start' }
    // A test may ask for plain text; the worker always prints JSON lines under --mode=json.
    const asked = state.worker?.stdout
    const stdout = typeof asked === 'string' && !asked.startsWith('{') ? workerJson(asked) : undefined
    return { value: { ...EXITED, stdout: workerJson('worker answer'), ...state.worker, ...(stdout === undefined ? {} : { stdout }) } }
  })

  return {
    state,
    clock,
    store,
    registered,
    toasts,
    statuses,
    fetched,
    workers,
    workerStdin,
    workerCwd,
    gits,
    profiles,
    workerEnv,
    commands,
    files,
    dataReads: () => dataReads,
    logLines: () =>
      logFiles(files)
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as Record<string, unknown>),
  }
}

export const OPTIONS = { modelDataPath: DATA_PATH } as const
export const WITH_DECIDER = { modelDataPath: DATA_PATH, decisionModel: 'test/decider' } as const
export const SESSION = { cwd: '/proj', surface: 'terminal', isInteractive: true } as const

export const READ = { tool: TOOL, brief: 'Where is the retry limit set? Look in src/net.', taskType: 'code_read' } as const

/** Runs the delegate tool as an allowed call of the model's, with READ's arguments unless given. */
export const delegate = ($: Engine, input: Record<string, unknown> = {}) => $.tool.run({ ...READ, tool_use_id: 'call-1', ...input })

/** Runs `/router <args>` as the person typed it. */
export const router = ($: Engine, args: string) =>
  $.command.run({ command: 'router', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
