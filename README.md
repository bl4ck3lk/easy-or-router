# model-router

A Claude Code mod. It picks an OpenRouter model for a subtask from a cached
OpenRouter model inventory, then runs the subtask on that model through a headless `omp`
worker. The main agent gets back an answer (read mode) or a patch (write mode).

A Claude Code subagent can run Claude models only. The worker is therefore a
separate `omp` process, not a subagent.

## Install

Requirements: macOS (the worker runs under `sandbox-exec`), the `omp` CLI on
your `PATH`, and an OpenRouter API key in `OPENROUTER_API_KEY` or in the mod's
settings.

At the prompt of a Claude Code terminal session:

```
/plugin install model-router --marketplace bl4ck3lk/easy-or-router
```

Answer `y` to add the marketplace, then pick a scope. From a shell:

```
claude plugin install model-router --marketplace bl4ck3lk/easy-or-router
```

In the desktop app: click + next to the prompt box, then Plugins, Add
marketplace with `bl4ck3lk/easy-or-router`, then Add plugin.

## Use

| Command | Effect |
| --- | --- |
| `/router on` | Adds the `delegate` tool. Holds across sessions. |
| `/router off` | Removes the tool and blocks new decision calls and worker launches. A running request or worker can finish and incur cost. |
| `/router` or `/router status` | State, data file age, filters, routed count, uses per worker model, and costs for this session. |
| `/router filters` | Active filters, match count, first matches. |
| `/router filter <name> <value>` | Sets one filter. |
| `/router filter clear [name]` | Clears one filter, or all. |

While the router is on, the main agent decides when to delegate. It calls
`delegate` with a `brief`, a `taskType`, a `mode` (`read` or `write`), and
optionally an exact `model`. When a worker launches, a toast shows the routing
number, model, prices, and selection reason. The status line shows the running
count while the router is on. The count includes launches that fail and
excludes requests refused before the worker launch. Use `/router status` to
see model counts for the current session, including while the router is off.

## What one delegation does

1. Refreshes the managed model inventory if missing or stale, then reads it.
   The file is parsed once for each change. Custom files are read without refresh.
2. Takes the shortlist for the task type, applies the filters, keeps the first 10.
3. Asks the decision model for one of them. A pick for the same task type, exact brief,
   filters and model data is reused in the session.
4. Checks that the answer is one of the offered models. Any other answer, an HTTP
   error or a timeout fails the call, and the main agent does the task itself.
5. Runs `omp --print` on the picked model with a time limit and a cost limit.
6. Returns the worker's result and writes one log line. At the worker cost limit, any available text is marked partial and write mode withholds the patch.

With no decision model set, or no OpenRouter key, step 3 takes the first model of
the shortlist. With no key, step 5 then refuses to run the worker.

The decision model can be a chat model or one of OpenRouter's Decisions-class
models (for example `liquid/d1.3-ultra`). A Decisions-class model answers on
`/api/alpha/decisions` with one of the offered models and a probability, and
writes no text. The mod learns the class from the API's first refusal in a
session and then uses that endpoint. The endpoint is marked alpha by
OpenRouter, so its request shape can change.

## Read mode and write mode

| | Read (default) | Write |
| --- | --- | --- |
| Worker tools | `read`, `grep`, `glob` | `read`, `grep`, `glob`, `edit`, `write` |
| Runs in | the session's git repository | a private export of `HEAD` |
| May write | nothing in any project | the private export only (plus the run's own `omp` state folder, see below) |
| Returns | the answer | the worker's summary, the changed files, and a patch file |
| Time limit | 4 minutes | 9 minutes |

Write mode never changes the session folder:

1. The mod checks for a clean tree, records the commit ID, and unpacks one archive of that commit twice into
   `~/.claude/model-router/work/<id>/`: `a` stays pristine, the worker gets `b`.
   Neither has a `.git` folder.
2. The worker edits files in `b`. It has no tool that runs a command or a test.
3. The mod computes the patch with `git diff --no-index a b`, run outside the
   export with no system, user or repository configuration, and saves it as
   `~/.claude/model-router/patches/<id>.patch`.
4. The mod removes both exports, also when the worker fails.
5. The main agent reviews the patch, checks that HEAD still matches its base and the tree is clean, and applies it with `git apply`. That step
   passes Claude Code's permission prompts and any mod that guards shell commands.

The patch is withheld, and the call fails, when the final check finds a different HEAD or a dirty tree, or when the patch writes under a `.git` folder.

Limits of write mode:

- It needs a git repository with at least one commit.
- Commit or move staged changes, unstaged changes and untracked files before starting. Ignored files are absent from the export.
- Submodule content and Git LFS content are not in the export.
- When saving a patch, the router removes generated patch files older than seven days. Copy a patch elsewhere to keep it longer.

## The sandbox

Every worker, in both modes, runs under the macOS sandbox (`sandbox-exec`). The
prompt does not set these limits; the sandbox does:

- **Writes:** the private export in write mode, and nowhere in read mode. A
  fresh `omp` state folder made for the run, which also holds its temporary
  files, and three device files (`/dev/null`, `/dev/tty`, `/dev/dtracehelper`)
  stay writable.
- **File contents:** the worker can read the repository in read mode and the private export in write mode. It can also read its fresh state, the resolved `omp` executable, `~/.omp/natives`, and the system libraries, shared resources, devices and network configuration listed in `hooks/route.ts`. The profile allows file metadata elsewhere. Files inside the selected project, including local secrets, are readable in read mode.
- **Worker state:** `PI_CODING_AGENT_DIR` points to the fresh folder. The mod removes it after the run.
- **Network:** the worker can reach any host. The manifest lists the host used by the mod's decision and inventory APIs.
- **Keychain:** the worker's `omp` runs with `OMP_AUTH_ENCRYPT=0`, so it does
  not ask the macOS keychain for a key. The state folder holds no credential.

The mod resolves the home folder to its physical path before it writes the
profile, because the sandbox compares physical paths.

The mod refuses to run a worker when `sandbox-exec` is missing, when read mode
runs outside a git repository, and when the repository is the home folder or
one of its parents. It therefore works on
macOS only.

## Filters

A filter narrows the models in code, before the decision model sees them.

| Name | Keeps models with | Example |
| --- | --- | --- |
| `output-price` | output price at or under the value (USD per million tokens) | `2` |
| `input-price` | input price at or under the value | `0.5` |
| `context` | context size at or over the value | `200k`, `1m` |
| `age` | a release date inside the period | `30d`, `3mo` |
| `modality` | every listed input type | `text,image` |
| `authors` | an author in the list | `openai,google` |
| `throughput` | tokens per second at or over the value | `100` |

- There is always an output-price ceiling. Clearing it puts the default back.
- A model whose field is `null` fails that filter.
- A model the caller names must pass the filters too.
- There is no `zdr` or `providers` filter. `omp` cannot bind the worker's
  request to a provider or a data policy, so such a filter would promise what
  the mod cannot enforce. Set the data policy in your OpenRouter account privacy
  settings; it applies to every request, the worker's included.

## Settings

Set them in `/config`, under the mod's name.

| Setting | Meaning | Default |
| --- | --- | --- |
| Model data file | Absolute path of the data file | `~/.claude/model-router/models.json` (managed cache) |
| Model inventory maximum age (hours) | Refresh the managed cache on next use at this age | `24` |
| Decision model | OpenRouter model ID that makes the pick | none |
| OpenRouter API key | Key for the decision call | `OPENROUTER_API_KEY` |
| Default output price ceiling | Starting value of `output-price` | `2` |
| Worker cost limit | USD limit for one delegation | `0.25` |

The inventory age must be finite and greater than zero; fractional hours are allowed.
An explicit Model data file path disables automatic refresh for that file.

The output price must be finite and nonnegative. The worker limit must be greater than zero and at most $2. Claude Code substitutes the picker default for an unlisted value. The hook rejects invalid limits it receives.

The worker gets the same key in its environment, never on its command line.
It does not use the credentials that `omp` stores. With no key, no worker runs.

## What leaves the machine

- **Inventory refresh**, to `openrouter.ai`: a public catalog GET request, with
  pagination if needed. It sends no API key, brief or project content.
- **Decision call**, to `openrouter.ai`: the task type, the first 4000 characters
  of the brief, and the shortlist lines. The request sets
  `provider.data_collection: "deny"`.
- **Worker**, through `omp` to OpenRouter and the provider behind the picked
  model: the brief, and the content of every file the worker reads. The sandbox
  permits the project and runtime reads listed above. Your
  OpenRouter account privacy settings decide the data policy of this traffic;
  the mod cannot set it.
- Turning the router off blocks new decision calls, workers and automatic inventory checks. An inventory refresh already in progress can finish. A worker already running can continue sending requests until it exits.

The worker runs outside Claude Code's permission prompts. It has only the tools
of its mode, with no MCP server, extension, custom tool or shell, and it runs
inside the sandbox described above.

## Decision log

Each session writes `~/.claude/model-router/decisions-<session-id>.jsonl`. When the file exceeds 2 MiB, the next entry starts a new segment. Completed segments have a unique suffix. Existing `decisions.jsonl` logs remain readable. Each worker attempt records:
time, task type, mode, brief length, model, prices, cache state, decision time and
cost, worker time, worker cost, and whether the worker succeeded. The brief's text is not
logged.

## Model data file

`schema/model-data.schema.json` defines the format. `fixtures/models.json` is a
15-model example cut from the public OpenRouter API by
`scripts/build_fixture.py`. Model IDs after its two arguments are added to the
sample whatever their rank, for example
`python3 scripts/build_fixture.py models.json fixtures/models.json meta/muse-ember`.

With Model data file empty, the plugin fetches the public
`/api/v1/models` catalog and saves schema version 1 to
`~/.claude/model-router/models.json`. No external build step or API key is needed.
It checks `generated_at` when you enable the router, restore an enabled session,
delegate, or inspect status or filters while enabled. At the configured age
(default 24 hours), the next use refreshes the file. There is no background timer.

A refresh validates the complete result before an atomic file replacement.
Concurrent calls in one session share the refresh. A failed fetch or save keeps
the last valid cache, shows a warning, and waits five minutes before retrying on
next use. With no valid cache, the router stays off. Status shows refresh failures.
Separate sessions can each fetch; each writes a complete file.

The inventory uses the existing format:

- Prices are numbers in USD per million tokens. Dates are ISO days.
- The file holds only models that support tools and text output. It leaves out
  alias entries, router meta-models and expired entries. The catalog converter
  skips negative-price router entries. A negative price in a custom file refuses
  that file.
- `line` is the text the decision model reads for a model, already rendered.
- `shortlists` gives, for each task type, the model IDs from best to worst.
- A model becomes ineligible at 00:00 UTC on its `expires` date, even when the
  cache is fresh or a failed refresh leaves stale data in use. This applies to
  ranked picks and exact model IDs. An absent or null date sets no expiration.
- A custom file with another `schema_version` keeps the router off. An invalid
  managed cache triggers a rebuild.

In the fixture, `fit` is a benchmark index divided by 100, `strengths` is the
first 12 words of the API description, and `zdr`, `tps` and `latency_ms` are
`null`, because the public API did not return them.

The managed inventory includes all eligible catalog models, including free
models and models without benchmarks. Its shortlists use the fixture's benchmark
fallback order and output-price tie break. Models without a usable benchmark
remain available by exact ID but are absent from ranked shortlists. The
`long_context` shortlist requires at least 200,000 context tokens. The managed
inventory does not fetch per-provider endpoints: `providers` is empty, and
`zdr`, `tps`, `latency_ms` and `uptime` are `null`. A throughput filter therefore
matches no managed-inventory models.

## Checks

```
claude plugin validate .
claude plugin test .
```

The `tests` workflow runs both commands on each pull request.
