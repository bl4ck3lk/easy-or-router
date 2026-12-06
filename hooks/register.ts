import type { EngineInterface, Register } from 'claude-code'
import { fetchInventory } from './inventory'

import {
  type Filters,
  type Mode,
  type Model,
  type ModelData,
  type Parsed,
  type Pick,
  DIFF_ARGS,
  DIFF_GIT,
  SANDBOX_EXEC,
  allMatches,
  cacheKey,
  apiError,
  choiceBody,
  decisionBody,
  isDecisionsModelRefusal,
  parseChoice,
  describeFilters,
  editFilters,
  exposesHome,
  parseData,
  parseDecision,
  parseWorkerOutput,
  readFilters,
  sandboxProfile,
  WORKER,
  shortlist,
  touchesGitFolder,
  workerArgv,
  validLimits,
} from './route'

const TOOL = 'mcp__model-router__delegate'
const DECISION_URL = 'https://openrouter.ai/api/v1/chat/completions'
const CHOICE_URL = 'https://openrouter.ai/api/alpha/decisions'
const DECISION_TIMEOUT_MS = 8000
const GIT_TIMEOUT_MS = 60_000
/** A patch longer than this is returned as its file path alone. */
const INLINE_PATCH_CHARS = 12_000
const RESULT_CHARS = 20_000
const LOG_ROTATE_BYTES = 2 * 1024 * 1024
const SELF = 'Do this task yourself.'

const DESCRIPTION = [
  'Runs one self-contained subtask on a cheaper OpenRouter model and returns its answer. The worker cannot see this conversation, so the brief must name the paths and state exactly what to do or answer.',
  'mode "read" (default): the worker reads and searches files in the working directory. Use it to find where something is implemented, summarise files, review a named file, or extract facts.',
  'mode "write" requires a clean working tree. The worker edits a private copy of the committed files at HEAD and returns a patch file. Nothing in the working directory changes. Use paths relative to the repository top. The worker cannot run commands or tests. Read the patch, apply it with git apply, then run the checks yourself.',
  'When several subtasks are independent, send the calls in one message so they run at the same time.',
  'Check every answer and patch before you rely on it. If the call fails, do the task yourself.',
].join(' ')

type Loaded = { path: string; source: string; version: number; data: ModelData }

/** The settings of this load, and what the module keeps between calls. A reload starts it over. */
type State = {
  dataPathOption: string
  maxAgeHours: number
  loading?: Promise<Parsed<Loaded>>
  retryAfter: number
  refreshError?: string
  decisionModel: string
  keyOption: string
  defaultOutputPrice: number
  workerMaxCost: string
  loaded?: Loaded
  registeredTypes?: string
  registration?: { dispose: () => Promise<unknown> }
  configError?: string
  logId: string
  lifecycle: Promise<unknown>
  logQueue: Promise<unknown>
  /** True once OpenRouter has said that the decision model is a Decisions-class model. */
  isChoiceModel: boolean
  picks: Map<string, Pick>
  session: { delegations: number; models: Map<string, number>; decisionCost: number; workerCost: number; unreported: number }
}

type Engine = EngineInterface

function usageLines({ session, workerMaxCost }: State): string[] {
  return [
    `This session: ${session.delegations} routed.`,
    ...(session.models.size === 0 ? ['Models used: none.'] : [
      'Models used:',
      ...Array.from(session.models, ([id, count]) => `  ${id} × ${count}`),
    ]),
    `Decision calls cost $${session.decisionCost.toFixed(4)}. Reported worker cost: $${session.workerCost.toFixed(4)} (${session.unreported} without a cost report). Worker limit: $${workerMaxCost} each.`,
  ]
}

/** Concurrent delegations share the refresh and the loaded data version. */
async function loadData($: Engine, state: State, refresh = false): Promise<Parsed<Loaded>> {
  if (state.loading) {
    const result = await state.loading
    // A read while off must not suppress a concurrent request to enable refresh.
    return refresh ? loadData($, state, true) : result
  }
  const loading = readData($, state, refresh)
  state.loading = loading
  try { return await loading } finally { state.loading = undefined }
}

async function readData($: Engine, state: State, refresh: boolean): Promise<Parsed<Loaded>> {
  const home = await $.env.get('HOME')
  const path = state.dataPathOption || (home ? `${home}/.claude/model-router/models.json` : '')
  if (!path) return { ok: false, error: 'HOME is required for the managed model cache' }
  let source = ''
  try { source = await $.fs.read(path) } catch { /* A missing cache is built on first use. */ }
  let parsed = state.loaded?.path === path && state.loaded.source === source
    ? { ok: true as const, value: state.loaded.data } : parseData(source)
  const now = await $.clock.now()
  const age = parsed.ok ? now - Date.parse(parsed.value.generatedAt) : Infinity
  if (!state.dataPathOption && refresh && (!parsed.ok || age < 0 || age >= state.maxAgeHours * 3_600_000) && now >= state.retryAfter) {
    const temporary = `${path}.${crypto.randomUUID()}.tmp`
    try {
      const fresh = await fetchInventory($)
      const checked = parseData(fresh)
      if (!checked.ok) throw new Error(checked.error)
      const made = await $.process.run(['mkdir', '-p', `${home}/.claude/model-router`])
      if (made.exitCode !== 0) throw new Error('cache directory could not be created')
      await $.fs.write(temporary, fresh)
      await $.fs.rename(temporary, path)
      source = fresh
      parsed = checked
      state.refreshError = undefined
      state.retryAfter = 0
    } catch {
      state.retryAfter = now + 5 * 60_000
      state.refreshError = 'model inventory refresh failed; retry after five minutes on next use'
      $.ui.toast(`router: ${state.refreshError}${parsed.ok ? '; using the last valid cache' : ''}`)
      try { await $.process.run(['rm', '-f', temporary]) } catch { /* Only our temporary file. */ }
    }
  }
  if (!parsed.ok) return { ok: false, error: `${path}: ${state.refreshError || parsed.error}` }
  if (state.loaded?.path === path && state.loaded.source === source) return { ok: true, value: state.loaded }
  state.loaded = { path, source, version: (state.loaded?.version ?? 0) + 1, data: parsed.value }
  state.picks.clear()
  return { ok: true, value: state.loaded }
}

async function loadFilters($: Engine, state: State): Promise<Filters> {
  return readFilters(await $.store.get('filters'), state.defaultOutputPrice)
}

async function enable($: Engine, state: State): Promise<string | undefined> {
  const got = await loadData($, state, true)
  if (!got.ok) return got.error
  const types = JSON.stringify(got.value.data.taskTypes)
  if (state.registration && state.registeredTypes === types) return
  await state.registration?.dispose()
  state.registration = undefined
  state.registration = await $.tool.register({
    name: 'delegate',
    description: DESCRIPTION,
    title: 'Delegate (model router)',
    isDeferred: false,
    isConcurrencySafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'The whole task for the worker: paths, the exact question, and what to return.' },
        taskType: { type: 'string', enum: [...got.value.data.taskTypes], description: 'The kind of task. It selects the shortlist of models.' },
        mode: { type: 'string', enum: ['read', 'write'], description: 'read (default): answer from the files. write: edit a private copy and return a patch.' },
        model: { type: 'string', description: 'Optional. An exact model ID from the data file, to skip the pick. It must pass the active filters.' },
      },
      required: ['brief', 'taskType'],
      additionalProperties: false,
    },
  })
  state.registeredTypes = types
  $.ui.status(`router: on · ${state.session.delegations} routed`)
  return undefined
}

async function disable($: Engine, state: State) {
  await state.registration?.dispose()
  state.registration = undefined
  $.ui.status(undefined)
}

/** One JSON line per delegation. The brief's text is never written. */
function log($: Engine, state: State, entry: Record<string, unknown>) {
  state.logQueue = state.logQueue
    .then(async () => {
      const home = await $.env.get('HOME')
      if (!home) return
      const dir = `${home}/.claude/model-router`
      const path = `${dir}/decisions-${state.logId}.jsonl`
      let before = ''
      if (await $.fs.exists(path)) {
        if ((await $.fs.stat(path)).size > LOG_ROTATE_BYTES) await $.fs.rename(path, `${dir}/decisions-${state.logId}-${crypto.randomUUID()}.jsonl`)
        else before = await $.fs.read(path)
      } else {
        await $.process.run(['mkdir', '-p', dir])
      }
      await $.fs.write(path, `${before}${JSON.stringify(entry)}\n`)
    })
    .catch(() => $.ui.toast('router: the decision log could not be written'))
  return state.logQueue
}

/** Asks the decision model for one of the offered models. No decision model or key: the first of the shortlist. */
async function decide($: Engine, state: State, offered: readonly Model[], taskType: string, brief: string): Promise<Parsed<Pick & { cost: number | null }>> {
  const first = offered[0]
  if (!first) return { ok: false, error: 'no model was offered' }
  const key = state.keyOption || (await $.env.get('OPENROUTER_API_KEY')) || ''
  if (!state.decisionModel || !key) {
    const why = state.decisionModel ? 'no OpenRouter key' : 'no decision model set'
    return { ok: true, value: { model: first.id, reason: `first of the pre-computed shortlist (${why})`, cost: null } }
  }
  const init = { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, timeoutMs: DECISION_TIMEOUT_MS } as const
  try {
    if (!state.isChoiceModel) {
      if ((await $.store.get('on')) !== true) return { ok: false, error: 'the router is off' }
      const reply = await $.http.fetch(DECISION_URL, { ...init, body: JSON.stringify(decisionBody(state.decisionModel, offered, taskType, brief)) })
      if (reply.ok) return parseDecision(reply.text, offered)
      if (!isDecisionsModelRefusal(reply.status, reply.text)) {
        return { ok: false, error: `the decision call answered HTTP ${reply.status}${apiError(reply.text)}` }
      }
      // A Decisions-class model has its own endpoint. The refusal costs nothing, and it happens once in a session.
      state.isChoiceModel = true
    }
    if ((await $.store.get('on')) !== true) return { ok: false, error: 'the router is off' }
    const reply = await $.http.fetch(CHOICE_URL, { ...init, body: JSON.stringify(choiceBody(state.decisionModel, offered, taskType, brief)) })
    if (!reply.ok) return { ok: false, error: `the decision call answered HTTP ${reply.status}${apiError(reply.text)}` }
    return parseChoice(reply.text, offered)
  } catch {
    return { ok: false, error: 'the decision call failed or timed out' }
  }
}

type WorkerRun = { outcome: string; text: string; cost?: number | null }
type WorkerPick = { model: Model; reason: string }
type RunInit = { cwd?: string; env?: Record<string, string>; okCodes?: readonly number[] }

/** Runs a host command and answers what it printed, or undefined when it failed or printed more than can be read. */
async function run($: Engine, argv: readonly string[], init: RunInit = {}): Promise<string | undefined> {
  try {
    const ran = await $.process.run(argv, {
      ...(init.cwd ? { cwd: init.cwd } : {}),
      ...(init.env ? { env: init.env } : {}),
      stdin: '',
      timeoutMs: GIT_TIMEOUT_MS,
    })
    return (init.okCodes ?? [0]).includes(ran.exitCode) && !ran.isStdoutTruncated ? ran.stdout : undefined
  } catch {
    return undefined
  }
}

/** Runs the omp worker once, inside the sandbox profile. `outcome` is "ok" or the reason it failed. */
async function runOmp($: Engine, state: State, { model, reason }: WorkerPick, brief: string, mode: Mode, profile: string, executable: string, env: Record<string, string>, cwd?: string): Promise<WorkerRun> {
  try {
    const { session } = state
    const argv = [SANDBOX_EXEC, '-p', profile, ...workerArgv(model.id, brief, state.workerMaxCost, mode, executable)]
    // omp waits for piped input while its standard input is open, so it is closed empty.
    if ((await $.store.get('on')) !== true) return { outcome: 'the router is off', text: '' }
    session.delegations += 1
    session.models.set(model.id, (session.models.get(model.id) ?? 0) + 1)
    session.unreported += 1
    $.ui.status(`router: on · ${session.delegations} routed`)
    $.ui.toast(`router #${session.delegations}: ${model.id} ($${model.price.in}/$${model.price.out} per M) · ${reason}`)
    const ran = await $.process.run(argv, { ...(cwd ? { cwd } : {}), env, stdin: '', timeoutMs: WORKER[mode].timeoutMs })
    if (ran.isStdoutTruncated) return { outcome: 'the worker printed more than can be read', text: '' }
    const { text, cost } = parseWorkerOutput(ran.stdout)
    if (cost !== null) {
      session.workerCost += cost
      session.unreported -= 1
    }
    if (ran.exitCode === 3) return { outcome: 'worker cost limit reached', text, cost }
    if (ran.exitCode !== 0) return { outcome: `exit ${ran.exitCode}`, text: '', cost }
    if (text === '') return { outcome: 'the worker returned no text', text, cost }
    return { outcome: 'ok', text, cost }
  } catch {
    return { outcome: 'the worker did not start or ran past its time limit', text: '' }
  }
}

/**
 * Runs a worker that may edit. It works on a plain export of HEAD with no `.git`, and the sandbox lets it
 * write nowhere else. Its edits are answered as a patch file, computed against a second export that the
 * worker could not write. The person's working tree is never written: the main agent applies the patch itself.
 */
async function runWriteWorker($: Engine, state: State, pick: WorkerPick, brief: string, home: string, top: string, key: string, executable: string): Promise<WorkerRun> {
  const base = `${home}/.claude/model-router`
  const id = crypto.randomUUID()
  const work = `${base}/work/${id}`
  const pristine = `${work}/a`
  const copy = `${work}/b`
  const ompState = `${work}/state`
  const patchPath = `${base}/patches/${id}.patch`
  const head = async () => (await run($, ['git', 'rev-parse', '--verify', 'HEAD'], { cwd: top }))?.trim()
  const status = () => run($, ['git', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { cwd: top })
  const commit = await head()
  if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || (await status()) !== '') {
    return { outcome: 'write mode requires a clean working tree and a committed HEAD', text: '' }
  }
  const made =
    (await run($, ['mkdir', '-p', pristine, copy, `${ompState}/tmp`, `${base}/patches`])) !== undefined &&
    (await run($, ['git', 'archive', '--format=tar', '-o', `${work}/head.tar`, commit], { cwd: top })) !== undefined &&
    (await run($, ['tar', '-xf', `${work}/head.tar`, '-C', pristine])) !== undefined &&
    (await run($, ['tar', '-xf', `${work}/head.tar`, '-C', copy])) !== undefined
  try {
    if (!made) return { outcome: 'the private copy of HEAD could not be made (write mode needs a git repository with a commit)', text: '' }
    const worker = await runOmp($, state, pick, brief, 'write', sandboxProfile(home, copy, ompState, copy, executable), executable, workerEnv(ompState, key), copy)
    if (worker.outcome !== 'ok') return worker
    // The copy is the worker's output, so nothing in it may steer git: no configuration is read and no program is run.
    const diff = { cwd: work, okCodes: [0, 1], env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: `${base}/work` } }
    const patch = await run($, [...DIFF_GIT, ...DIFF_ARGS, 'a', 'b'], diff)
    const stat = await run($, [...DIFF_GIT, ...DIFF_ARGS, '--stat', 'a', 'b'], diff)
    if (patch === undefined) return { outcome: 'the patch could not be computed', text: '', cost: worker.cost }
    if (patch.trim() === '') return { outcome: `the worker changed no file; it said: ${worker.text.slice(0, 600)}`, text: '', cost: worker.cost }
    if (touchesGitFolder(patch)) return { outcome: 'the worker wrote under a .git folder, so its patch is withheld', text: '', cost: worker.cost }
    if ((await status()) !== '' || (await head()) !== commit) {
      return { outcome: 'the working tree or HEAD changed, so its patch is withheld', text: '', cost: worker.cost }
    }
    // Only expire generated patch files. A concurrent run may already have removed one.
    const patches = `${base}/patches`
    if (await run($, ['/usr/bin/find', '-E', patches, '-maxdepth', '1', '-type', 'f', '-regex', '.*/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.]patch', '-mtime', '+7d', '-delete']) === undefined) {
      return { outcome: 'expired patches could not be cleared', text: '', cost: worker.cost }
    }
    await $.fs.write(patchPath, patch)
    const lines = [
      `Patch file: ${patchPath}`,
      `Base commit: ${commit}. Check HEAD and the clean working tree again before applying. Review the patch file before using git apply from ${top}.`,
      worker.text,
      'Files changed in the private copy:',
      (stat ?? '').trimEnd(),
    ]
    if (patch.length <= INLINE_PATCH_CHARS) lines.push('', patch.trimEnd())
    return { outcome: 'ok', text: lines.join('\n'), cost: worker.cost }
  } finally {
    // The folder name was made above from the home folder and a fresh UUID.
    if (await run($, ['rm', '-rf', work]) === undefined) $.ui.toast(`router: could not remove private worker folder ${work}`)
  }
}

/**
 * The worker's environment: a fresh omp state folder made for this run, and the OpenRouter key.
 * The key goes in the environment and never on the command line, where other processes could read it.
 * omp must not encrypt this throwaway state: encryption keeps a key in the macOS keychain, which the
 * sandbox hides, so omp would wait about 20 seconds and macOS would show a "Keychain Not Found" dialog.
 */
function workerEnv(ompState: string, key: string): Record<string, string> {
  // Temporary files go inside the state folder, so the shared temporary area can stay closed to the worker.
  return { PI_CODING_AGENT_DIR: ompState, TMPDIR: `${ompState}/tmp`, OPENROUTER_API_KEY: key, OMP_AUTH_ENCRYPT: '0' }
}

/** The physical path of a folder, with symbolic links resolved, as the sandbox compares paths. */
async function physical($: Engine, folder: string): Promise<string | undefined> {
  const path = (await run($, ['/bin/pwd', '-P'], { cwd: folder }))?.trim().replace(/(.)\/$/, '$1')
  return path?.startsWith('/') ? path : undefined
}

/** Runs the worker for one delegation, always inside the sandbox. */
async function runWorker($: Engine, state: State, pick: WorkerPick, brief: string, mode: Mode): Promise<WorkerRun> {
  const homeVar = await $.env.get('HOME')
  if (!homeVar || !(await $.fs.exists(SANDBOX_EXEC))) {
    return { outcome: 'the worker runs only inside the macOS sandbox, which this machine does not have', text: '' }
  }
  // The sandbox compares physical paths, so a home folder reached through a symbolic link must be resolved first.
  const home = await physical($, homeVar)
  if (!home || home === '/') return { outcome: 'the home folder could not be resolved, so the sandbox cannot be set', text: '' }
  const key = state.keyOption || (await $.env.get('OPENROUTER_API_KEY')) || ''
  if (!key) return { outcome: 'the worker needs an OpenRouter key: set OPENROUTER_API_KEY or the key in the mod settings', text: '' }
  const binary = (await run($, ['/usr/bin/which', 'omp']))?.trim()
  const executable = binary?.startsWith('/') ? (await run($, ['/bin/realpath', binary]))?.trim() : undefined
  if (!executable?.startsWith('/')) return { outcome: 'the omp executable could not be resolved', text: '' }
  const shown = (await run($, ['git', 'rev-parse', '--show-toplevel']))?.trim()
  const top = shown ? await physical($, shown) : undefined
  if (mode === 'write') {
    if (!top) return { outcome: 'write mode needs a git repository with a commit in the session folder', text: '' }
    return runWriteWorker($, state, pick, brief, home, top, key, executable)
  }
  // A read worker may read the repository and nothing else of the home folder. A session folder outside a
  // repository could hold unrelated projects, so read mode refuses it.
  if (!top) return { outcome: 'read mode needs a git repository in the session folder', text: '' }
  const readable = top
  if (exposesHome(home, readable)) {
    return { outcome: `the session folder ${readable} holds the whole home folder; start the session in a project folder`, text: '' }
  }
  const work = `${home}/.claude/model-router/work/${crypto.randomUUID()}`
  const ompState = `${work}/state`
  try {
    if ((await run($, ['mkdir', '-p', `${ompState}/tmp`])) === undefined) return { outcome: 'the worker state folder could not be made', text: '' }
    return await runOmp($, state, pick, brief, 'read', sandboxProfile(home, readable, ompState, undefined, executable), executable, workerEnv(ompState, key))
  } finally {
    // The folder name was made above from the home folder and a fresh UUID.
    if (await run($, ['rm', '-rf', work]) === undefined) $.ui.toast(`router: could not remove private worker folder ${work}`)
  }
}

function setEnabled($: Engine, state: State, enabled: boolean, restore = false) {
  const change = state.lifecycle.then(async () => {
    if (enabled) {
      if (restore && (await $.store.get('on')) !== true) return
      if (state.configError) return state.configError
      const error = await enable($, state)
      if (error) return error
      if (!restore) await $.store.set('on', true)
    } else {
      await $.store.set('on', false)
      await disable($, state)
    }
  }).catch(() => 'the router could not update the delegate tool or its saved state')
  state.lifecycle = change
  return change
}

export const register: Register = (on, options) => {
  const price = String(options.defaultMaxOutputPrice ?? '2').trim()
  const limit = String(options.workerMaxCost ?? '0.25').trim()
  const maxAgeHours = Number(String(options.modelDataMaxAgeHours ?? '24').trim())
  const validConfig = validLimits(price, limit) && Number.isFinite(maxAgeHours) && maxAgeHours > 0
  const configError = 'set a finite nonnegative output price and a worker limit greater than $0 and at most $2, and a finite model data age greater than zero hours'
  const state: State = {
    dataPathOption: String(options.modelDataPath ?? '').trim(),
    maxAgeHours,
    retryAfter: 0,
    decisionModel: String(options.decisionModel ?? '').trim(),
    keyOption: String(options.openrouterKey ?? '').trim(),
    defaultOutputPrice: Number(price),
    workerMaxCost: String(Number(limit)),
    configError: validConfig ? undefined : configError,
    logId: crypto.randomUUID(),
    lifecycle: Promise.resolve(),
    logQueue: Promise.resolve(),
    isChoiceModel: false,
    picks: new Map(),
    session: { delegations: 0, models: new Map(), decisionCost: 0, workerCost: 0, unreported: 0 },
  }
  const { dataPathOption, decisionModel, defaultOutputPrice, picks, session } = state

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'router',
      description: 'Model router: on, off, status, filters, filter <name> <value>',
      argumentHint: '[on|off|status|filters|filter <name> <value>]',
    })
    const error = await setEnabled($, state, true, true)
    if (error) $.ui.toast(`router: ${error}`)
    return next(e)
  })

  on('command.run', { command: 'router' }, async ($, e) => {
    const [first, ...rest] = e.args.trim().split(/\s+/)
    const verb = first || 'status'

    if (verb === 'on') {
      const error = await setEnabled($, state, true)
      if (error) return { text: `Router stays off: ${error}.` }
      return { text: 'Router on. The delegate tool is available from the next turn.' }
    }
    if (verb === 'off') {
      const error = await setEnabled($, state, false)
      if (error) return { text: error }
      return { text: 'Router off. The delegate tool is removed and running requests can finish.' }
    }
    const filters = await loadFilters($, state)
    if (verb === 'filter') {
      const edited = editFilters(filters, rest.join(' '), defaultOutputPrice)
      if (!edited.ok) return { text: edited.error }
      await $.store.set('filters', edited.value)
      const got = await loadData($, state, (await $.store.get('on')) === true)
      const count = got.ok ? allMatches(got.value.data, edited.value, await $.clock.now()).length : 0
      const total = got.ok ? got.value.data.models.length : 0
      $.ui.toast(`router: ${count} of ${total} models match`)
      return { text: `Filters: ${describeFilters(edited.value)}. ${count} of ${total} models match.` }
    }

    const isOn = (await $.store.get('on')) === true
    const got = await loadData($, state, isOn)
    if (!got.ok) return {
      text: [
        `Router ${isOn ? 'on' : 'off'}. Model data: ${got.error}.`,
        ...(verb === 'status' ? usageLines(state) : []),
      ].join('\n'),
    }
    const { data, path } = got.value
    const now = await $.clock.now()
    const matching = allMatches(data, filters, now)
    if (verb === 'filters') {
      return {
        text: [
          `Filters: ${describeFilters(filters)}.`,
          `${matching.length} of ${data.models.length} models match. Tool calling is always required.`,
          ...matching.slice(0, 8).map(model => `  ${model.line}`),
        ].join('\n'),
      }
    }
    if (verb !== 'status') return { text: 'Usage: /router on | off | status | filters | filter <name> <value> | filter clear [name]' }
    const ageDays = Math.floor((now - Date.parse(data.generatedAt)) / 86_400_000)
    return {
      text: [
        `Router ${isOn ? 'on' : 'off'}.`,
        `Model data: ${path}${dataPathOption ? '' : ' (managed cache)'}, ${data.models.length} models, ${ageDays} days old.`,
        ...(!dataPathOption ? [`Inventory refresh: after ${state.maxAgeHours} hours on next use.${state.refreshError ? ` ${state.refreshError}.` : ''}`] : []),
        `Decision model: ${decisionModel || 'none (first of the shortlist is used)'}.`,
        `Filters: ${describeFilters(filters)}. ${matching.length} models match.`,
        ...usageLines(state),
      ].join('\n'),
    }
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    let stage = 'reading settings and model data'
    try {
      if (!validConfig) return { deny: `model-router: ${configError}.` }
      const input = e as unknown as Record<string, unknown>
      const brief = typeof input.brief === 'string' ? input.brief.trim() : ''
      const taskType = typeof input.taskType === 'string' ? input.taskType : ''
      const asked = typeof input.model === 'string' ? input.model.trim() : ''
      const mode: Mode = input.mode === 'write' ? 'write' : 'read'
      if ((await $.store.get('on')) !== true) return { deny: `model-router: the router is off. ${SELF}` }
      if (brief === '') return { deny: `model-router: the brief is empty. ${SELF}` }

      const got = await loadData($, state, (await $.store.get('on')) === true)
      if (!got.ok) return { deny: `model-router: ${got.error}. ${SELF}` }
      const { data, version } = got.value
      if (!data.taskTypes.includes(taskType)) return { deny: `model-router: taskType must be one of ${data.taskTypes.join(', ')}.` }
      const filters = await loadFilters($, state)
      const now = await $.clock.now()
      const startedAt = now

      let pick: Pick
      let cache: 'hit' | 'miss' | 'explicit' = 'miss'
      let decisionMs = 0
      let decisionCost: number | null = null
      if (asked) {
        // A model the caller names passes the same checks as a picked one.
        const model = data.byId.get(asked)
        if (!model || !allMatches(data, filters, now).includes(model)) {
          return { deny: `model-router: ${asked.slice(0, 80)} is not in the model data or does not pass the filters (${describeFilters(filters)}). ${SELF}` }
        }
        pick = { model: model.id, reason: 'named by the caller' }
        cache = 'explicit'
      } else {
        const offered = shortlist(data, taskType, filters, now)
        if (offered.length === 0) {
          return { deny: `model-router: no model for ${taskType} passes the filters (${describeFilters(filters)}). ${SELF}` }
        }
        const key = cacheKey(taskType, brief, filters, version)
        const cached = picks.get(key)
        if (cached && offered.some(model => model.id === cached.model)) {
          pick = cached
          cache = 'hit'
        } else {
          stage = 'selecting the model'
          const decided = await decide($, state, offered, taskType, brief)
          decisionMs = (await $.clock.now()) - startedAt
          if (!decided.ok) return { deny: `model-router: ${decided.error}. ${SELF}` }
          pick = { model: decided.value.model, reason: decided.value.reason }
          decisionCost = decided.value.cost
          session.decisionCost += decisionCost ?? 0
          if (picks.size >= 128) picks.clear()
          picks.set(key, pick)
        }
      }

      // The ID reaches the command line only after it was found in the data file.
      const model = data.byId.get(pick.model)
      if (!model) return { deny: `model-router: ${pick.model} is not in the model data. ${SELF}` }
      stage = 'running the worker'
      const workerStartedAt = await $.clock.now()
      const { outcome, text, cost } = await runWorker($, state, { model, reason: pick.reason }, brief, mode)
      const workerMs = (await $.clock.now()) - workerStartedAt
      void log($, state, {
        time: new Date(startedAt).toISOString(),
        taskType,
        mode,
        briefChars: brief.length,
        model: model.id,
        priceIn: model.price.in,
        priceOut: model.price.out,
        cache,
        decisionModel: cache === 'miss' ? decisionModel || null : null,
        decisionMs,
        decisionCost,
        workerMs,
        workerCost: cost ?? null,
        isOk: outcome === 'ok',
      })
      if (outcome === 'worker cost limit reached' && text.trim()) {
        return { result: `[model-router: partial answer, worker cost limit reached; no patch returned]\n\n${text.slice(0, RESULT_CHARS)}` }
      }
      if (outcome !== 'ok') return { deny: `model-router: the worker on ${model.id} failed (${outcome}). ${SELF}` }
      const answer = text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}\n[cut at ${RESULT_CHARS} characters]` : text
      return { result: `[model-router: ${model.id}; ${mode}; ${pick.reason}; ${Math.round(workerMs / 1000)} s]\n\n${answer}` }
    } catch {
      void log($, state, { isOk: false, error: 'internal delegation error', stage })
      return { deny: `model-router: an internal delegation error occurred while ${stage}. ${SELF}` }
    }
  }).catch(() => ({ deny: `model-router: the delegate hook failed to finish. ${SELF}` }))
}
