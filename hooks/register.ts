import type { EngineInterface, Register } from 'claude-code'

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
  'mode "write": the worker edits a private copy of the committed files at HEAD and returns a patch file. Nothing in the working directory changes. Use paths relative to the repository top. The worker cannot run commands or tests. Read the patch, apply it with git apply, then run the checks yourself.',
  'When several subtasks are independent, send the calls in one message so they run at the same time.',
  'Check every answer and patch before you rely on it. If the call fails, do the task yourself.',
].join(' ')

type Loaded = { path: string; mtimeMs: number; data: ModelData }

/** The settings of this load, and what the module keeps between calls. A reload starts it over. */
type State = {
  dataPathOption: string
  decisionModel: string
  keyOption: string
  defaultOutputPrice: number
  workerMaxCost: string
  loaded?: Loaded
  registration?: { dispose: () => Promise<unknown> }
  logQueue: Promise<unknown>
  /** True once OpenRouter has said that the decision model is a Decisions-class model. */
  isChoiceModel: boolean
  picks: Map<string, Pick>
  session: { delegations: number; decisionCost: number }
}

type Engine = EngineInterface

/** The model data, parsed once for each change of the file. */
async function loadData($: Engine, state: State): Promise<Parsed<Loaded>> {
  const path = state.dataPathOption || `${$.plugin.root}/fixtures/models.json`
  try {
    const { mtimeMs } = await $.fs.stat(path)
    if (state.loaded?.path === path && state.loaded.mtimeMs === mtimeMs) return { ok: true, value: state.loaded }
    const parsed = parseData(await $.fs.read(path))
    if (!parsed.ok) return { ok: false, error: `${path}: ${parsed.error}` }
    state.loaded = { path, mtimeMs, data: parsed.value }
    return { ok: true, value: state.loaded }
  } catch {
    return { ok: false, error: `${path} cannot be read` }
  }
}

async function loadFilters($: Engine, state: State): Promise<Filters> {
  return readFilters(await $.store.get('filters'), state.defaultOutputPrice)
}

async function enable($: Engine, state: State): Promise<string | undefined> {
  const got = await loadData($, state)
  if (!got.ok) return got.error
  await state.registration?.dispose()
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
  $.ui.status('router: on')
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
      const path = `${dir}/decisions.jsonl`
      let before = ''
      if (await $.fs.exists(path)) {
        if ((await $.fs.stat(path)).size > LOG_ROTATE_BYTES) await $.fs.rename(path, `${dir}/decisions.1.jsonl`)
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
      const reply = await $.http.fetch(DECISION_URL, { ...init, body: JSON.stringify(decisionBody(state.decisionModel, offered, taskType, brief)) })
      if (reply.ok) return parseDecision(reply.text, offered)
      if (!isDecisionsModelRefusal(reply.status, reply.text)) {
        return { ok: false, error: `the decision call answered HTTP ${reply.status}${apiError(reply.text)}` }
      }
      // A Decisions-class model has its own endpoint. The refusal costs nothing, and it happens once in a session.
      state.isChoiceModel = true
    }
    const reply = await $.http.fetch(CHOICE_URL, { ...init, body: JSON.stringify(choiceBody(state.decisionModel, offered, taskType, brief)) })
    if (!reply.ok) return { ok: false, error: `the decision call answered HTTP ${reply.status}${apiError(reply.text)}` }
    return parseChoice(reply.text, offered)
  } catch {
    return { ok: false, error: 'the decision call failed or timed out' }
  }
}

type WorkerRun = { outcome: string; text: string; cost?: number | null }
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
async function runOmp($: Engine, state: State, modelId: string, brief: string, mode: Mode, profile: string, env: Record<string, string>, cwd?: string): Promise<WorkerRun> {
  try {
    const argv = [SANDBOX_EXEC, '-p', profile, ...workerArgv(modelId, brief, state.workerMaxCost, mode)]
    // omp waits for piped input while its standard input is open, so it is closed empty.
    const ran = await $.process.run(argv, { ...(cwd ? { cwd } : {}), env, stdin: '', timeoutMs: WORKER[mode].timeoutMs })
    if (ran.isStdoutTruncated) return { outcome: 'the worker printed more than can be read', text: '' }
    const { text, cost } = parseWorkerOutput(ran.stdout)
    if (ran.exitCode !== 0) return { outcome: `exit ${ran.exitCode}: ${ran.stderr.trim().slice(-400)}`, text, cost }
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
async function runWriteWorker($: Engine, state: State, modelId: string, brief: string, home: string, top: string, key: string): Promise<WorkerRun> {
  const base = `${home}/.claude/model-router`
  const id = crypto.randomUUID()
  const work = `${base}/work/${id}`
  const pristine = `${work}/a`
  const copy = `${work}/b`
  const ompState = `${work}/state`
  const patchPath = `${base}/patches/${id}.patch`
  const made =
    (await run($, ['mkdir', '-p', pristine, copy, `${ompState}/tmp`, `${base}/patches`])) !== undefined &&
    (await run($, ['git', 'archive', '--format=tar', '-o', `${work}/head.tar`, 'HEAD'], { cwd: top })) !== undefined &&
    (await run($, ['tar', '-xf', `${work}/head.tar`, '-C', pristine])) !== undefined &&
    (await run($, ['tar', '-xf', `${work}/head.tar`, '-C', copy])) !== undefined
  try {
    if (!made) return { outcome: 'the private copy of HEAD could not be made (write mode needs a git repository with a commit)', text: '' }
    const before = await run($, ['git', 'status', '--porcelain'], { cwd: top })
    const worker = await runOmp($, state, modelId, brief, 'write', sandboxProfile(home, copy, ompState, copy), workerEnv(ompState, key), copy)
    const after = await run($, ['git', 'status', '--porcelain'], { cwd: top })
    if (before === undefined || before !== after) {
      return { outcome: 'files in the session folder changed while the worker ran, so its patch is withheld; run git status and check them', text: '' }
    }
    if (worker.outcome !== 'ok') return worker
    // The copy is the worker's output, so nothing in it may steer git: no configuration is read and no program is run.
    const diff = { cwd: work, okCodes: [0, 1], env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: `${base}/work` } }
    const patch = await run($, [...DIFF_GIT, ...DIFF_ARGS, 'a', 'b'], diff)
    const stat = await run($, [...DIFF_GIT, ...DIFF_ARGS, '--stat', 'a', 'b'], diff)
    if (patch === undefined) return { outcome: 'the patch could not be computed', text: '' }
    if (patch.trim() === '') return { outcome: `the worker changed no file; it said: ${worker.text.slice(0, 600)}`, text: '' }
    if (touchesGitFolder(patch)) return { outcome: 'the worker wrote under a .git folder, so its patch is withheld', text: '' }
    await $.fs.write(patchPath, patch)
    const lines = [
      worker.text,
      '',
      'Files changed in the private copy:',
      (stat ?? '').trimEnd(),
      '',
      `Patch file: ${patchPath}`,
      `Nothing is applied yet. Read the patch, then apply it from ${top} with: git apply ${JSON.stringify(patchPath)}`,
    ]
    if (before.trim()) {
      lines.push('The worker started from HEAD and did not see the uncommitted changes in the session folder, so the patch may not apply cleanly.')
    }
    if (patch.length <= INLINE_PATCH_CHARS) lines.push('', patch.trimEnd())
    return { outcome: 'ok', text: lines.join('\n'), cost: worker.cost }
  } finally {
    // The folder name was made above from the home folder and a fresh UUID.
    await run($, ['rm', '-rf', work])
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
async function runWorker($: Engine, state: State, modelId: string, brief: string, mode: Mode): Promise<WorkerRun> {
  const homeVar = await $.env.get('HOME')
  if (!homeVar || !(await $.fs.exists(SANDBOX_EXEC))) {
    return { outcome: 'the worker runs only inside the macOS sandbox, which this machine does not have', text: '' }
  }
  // The sandbox compares physical paths, so a home folder reached through a symbolic link must be resolved first.
  const home = await physical($, homeVar)
  if (!home || home === '/') return { outcome: 'the home folder could not be resolved, so the sandbox cannot be set', text: '' }
  const key = state.keyOption || (await $.env.get('OPENROUTER_API_KEY')) || ''
  if (!key) return { outcome: 'the worker needs an OpenRouter key: set OPENROUTER_API_KEY or the key in the mod settings', text: '' }
  const shown = (await run($, ['git', 'rev-parse', '--show-toplevel']))?.trim()
  const top = shown ? await physical($, shown) : undefined
  if (mode === 'write') {
    if (!top) return { outcome: 'write mode needs a git repository with a commit in the session folder', text: '' }
    return runWriteWorker($, state, modelId, brief, home, top, key)
  }
  // A read worker may read the repository, or the session folder when there is none, and nothing else of the home folder.
  const readable = top || (await run($, ['/bin/pwd', '-P']))?.trim()
  if (!readable) return { outcome: 'the session folder could not be found', text: '' }
  if (exposesHome(home, readable)) {
    return { outcome: `the session folder ${readable} holds the whole home folder; start the session in a project folder`, text: '' }
  }
  const work = `${home}/.claude/model-router/work/${crypto.randomUUID()}`
  const ompState = `${work}/state`
  try {
    if ((await run($, ['mkdir', '-p', `${ompState}/tmp`])) === undefined) return { outcome: 'the worker state folder could not be made', text: '' }
    return await runOmp($, state, modelId, brief, 'read', sandboxProfile(home, readable, ompState), workerEnv(ompState, key))
  } finally {
    // The folder name was made above from the home folder and a fresh UUID.
    await run($, ['rm', '-rf', work])
  }
}

export const register: Register = (on, options) => {
  const state: State = {
    dataPathOption: String(options.modelDataPath ?? '').trim(),
    decisionModel: String(options.decisionModel ?? '').trim(),
    keyOption: String(options.openrouterKey ?? '').trim(),
    defaultOutputPrice: Number(options.defaultMaxOutputPrice ?? '2') || 2,
    workerMaxCost: String(options.workerMaxCost ?? '0.25'),
    logQueue: Promise.resolve(),
    isChoiceModel: false,
    picks: new Map(),
    session: { delegations: 0, decisionCost: 0 },
  }
  const { dataPathOption, decisionModel, defaultOutputPrice, workerMaxCost, picks, session } = state

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'router',
      description: 'Model router: on, off, status, filters, filter <name> <value>',
      argumentHint: '[on|off|status|filters|filter <name> <value>]',
    })
    if ((await $.store.get('on')) === true) {
      const error = await enable($, state)
      if (error) $.ui.toast(`router: off, ${error}`)
    }
    return next(e)
  })

  on('command.run', { command: 'router' }, async ($, e) => {
    const [first, ...rest] = e.args.trim().split(/\s+/)
    const verb = first || 'status'
    const isOn = (await $.store.get('on')) === true
    const filters = await loadFilters($, state)

    if (verb === 'on') {
      const error = await enable($, state)
      if (error) return { text: `Router stays off: ${error}.` }
      await $.store.set('on', true)
      return { text: 'Router on. The delegate tool is available from the next turn.' }
    }
    if (verb === 'off') {
      await $.store.set('on', false)
      await disable($, state)
      return { text: 'Router off. The delegate tool is removed and the mod makes no call.' }
    }
    if (verb === 'filter') {
      const edited = editFilters(filters, rest.join(' '), defaultOutputPrice)
      if (!edited.ok) return { text: edited.error }
      await $.store.set('filters', edited.value)
      const got = await loadData($, state)
      const count = got.ok ? allMatches(got.value.data, edited.value, await $.clock.now()).length : 0
      const total = got.ok ? got.value.data.models.length : 0
      $.ui.toast(`router: ${count} of ${total} models match`)
      return { text: `Filters: ${describeFilters(edited.value)}. ${count} of ${total} models match.` }
    }

    const got = await loadData($, state)
    if (!got.ok) return { text: `Router ${isOn ? 'on' : 'off'}. Model data: ${got.error}.` }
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
        `Model data: ${path}${dataPathOption ? '' : ' (fixture)'}, ${data.models.length} models, ${ageDays} days old.`,
        `Decision model: ${decisionModel || 'none (first of the shortlist is used)'}.`,
        `Filters: ${describeFilters(filters)}. ${matching.length} models match.`,
        `This session: ${session.delegations} delegations, decision calls cost $${session.decisionCost.toFixed(4)}. Worker limit: $${workerMaxCost} each.`,
      ].join('\n'),
    }
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const brief = typeof input.brief === 'string' ? input.brief.trim() : ''
    const taskType = typeof input.taskType === 'string' ? input.taskType : ''
    const asked = typeof input.model === 'string' ? input.model.trim() : ''
    const mode: Mode = input.mode === 'write' ? 'write' : 'read'
    if ((await $.store.get('on')) !== true) return { deny: `model-router: the router is off. ${SELF}` }
    if (brief === '') return { deny: `model-router: the brief is empty. ${SELF}` }

    const got = await loadData($, state)
    if (!got.ok) return { deny: `model-router: ${got.error}. ${SELF}` }
    const { data, mtimeMs } = got.value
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
      const key = cacheKey(taskType, brief.length, filters, mtimeMs)
      const cached = picks.get(key)
      if (cached && offered.some(model => model.id === cached.model)) {
        pick = cached
        cache = 'hit'
      } else {
        const decided = await decide($, state, offered, taskType, brief)
        decisionMs = (await $.clock.now()) - startedAt
        if (!decided.ok) return { deny: `model-router: ${decided.error}. ${SELF}` }
        pick = { model: decided.value.model, reason: decided.value.reason }
        decisionCost = decided.value.cost
        session.decisionCost += decisionCost ?? 0
        picks.set(key, pick)
      }
    }

    // The ID reaches the command line only after it was found in the data file.
    const model = data.byId.get(pick.model)
    if (!model) return { deny: `model-router: ${pick.model} is not in the model data. ${SELF}` }
    $.ui.toast(`router: ${model.id} ($${model.price.in}/$${model.price.out} per M) · ${pick.reason}`)

    const workerStartedAt = await $.clock.now()
    const { outcome, text, cost } = await runWorker($, state, model.id, brief, mode)
    const workerMs = (await $.clock.now()) - workerStartedAt
    session.delegations += 1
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
    if (outcome !== 'ok') return { deny: `model-router: the worker on ${model.id} failed (${outcome}). ${SELF}` }
    const answer = text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}\n[cut at ${RESULT_CHARS} characters]` : text
    return { result: `[model-router: ${model.id}; ${mode}; ${pick.reason}; ${Math.round(workerMs / 1000)} s]\n\n${answer}` }
  }).catch(() => ({ deny: `model-router: the delegate tool failed. ${SELF}` }))
}
