# Repository Guidelines

## Project Structure

This repository contains the model-router plugin for Claude Code.

- `.claude-plugin/` holds the plugin and marketplace manifests. `hooks/hooks.json` wires the plugin hooks.
- `hooks/register.ts` manages the router lifecycle, commands, and worker execution. `hooks/route.ts` holds routing rules and parsing helpers. `hooks/inventory.ts` fetches and converts the OpenRouter catalog.
- `tests/` contains the test suites. `tests/world.ts` supplies shared mocks. `schema/model-data.schema.json` defines the inventory format. `scripts/build_fixture.py` generates the sample in `fixtures/models.json`.

## Local Development

Run these commands from the repository root. The plugin has no separate build step.

- `claude plugin validate .` checks plugin metadata and configuration.
- `claude plugin test .` runs the automated suite.
- `claude --plugin-dir .` loads the local plugin for manual testing. Use `/router status` to inspect its state. Live delegation requires macOS, `omp` on your PATH, and an OpenRouter API key.

## Coding Style

Use two spaces, single quotes, and omit trailing semicolons in TypeScript. Use camelCase for functions and variables, PascalCase for types, and UPPER_SNAKE_CASE for module constants. Keep routing and parsing helpers independent of the Claude Code engine. Match the surrounding style. The repository has no configured formatter or linter.

## Testing

Use `test` and `expect` from `claude-code/testing`. Put tests in `tests/<module>.test.ts` and name each case for the behavior it checks. Reuse the mock clock, filesystem, HTTP responses, and worker process in `tests/world.ts`. Add regression coverage for behavior changes, including relevant failure paths. Automated tests use mocks and need no API key. The suite has no configured coverage threshold.

## Commits and Pull Requests

Use a short imperative commit subject. Recent commits also use `fix:` and `feat:` prefixes. In the PR, state what changed and report the checks you ran and any limits. Link the issue if there is one. Update the README when user-facing behavior changes.

## Credentials and Local Files

Keep API keys in `OPENROUTER_API_KEY` or plugin settings. Keep credentials, local caches, decision logs, and generated patches out of commits. Use a repository with synthetic files for live worker tests because read mode can access local project files.
