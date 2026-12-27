# Changelog

Release notes are generated from the matching version section; newest first.
For Chinese, see [CHANGELOG.md](CHANGELOG.md).

## 0.6.0 - 2026-12-27

### Changed

- Raise the minimum supported DSH version to `0.4.0-rc.1` and move the CI host matrix to that version.
- Register foreground commands as attached jobs when the host provides a job registry. Remove the record after a normal finish, hard timeout, or cancellation.
- Keep the default hard timeout. Passing `detach_on_timeout: true` explicitly moves a timed-out command to a background job that `job_output` can continue reading.
- Add the command description and tool-call identity to background job records while keeping session ownership and structured error codes.

## 0.5.1 - 2026-12-27

### Fixed

- Invalid arguments, unavailable context, spawn failures and cancellation keep DSH's structured error codes.
- Background jobs report stdout and stderr through the host job output streams so `job_output` can read them.

## 0.5.0 - 2026-12-27

### Changed

- Background jobs use session IDs on DSH 0.3 and later. Invalid arguments, unavailable background services and spawn failures carry structured error codes.

## 0.4.1 - 2026-10-24

### Fixed

- The `winbash` tool's output schema is now standard JSON Schema: required members move from a per-property `required: true` into an object-level `required: [...]`. 0.4.0's local `defineTool` converted only `parameters` and passed `output.schema` through untouched; dsh 0.2.1's `assertSupportedJsonSchema` rejects boolean `required` and `required` beside `oneOf`, so registration threw `JsonSchemaError` and the tool never appeared in a session.

## 0.4.0 - 2026-10-24

### Fixed

- **No longer installs the host's core packages into the profile**; those helpers are now implemented in `lib/tool/kit.js`. A second copy of `@deepseek-ai/dsh-tools` in the profile disables dsh's own tool scheduling: the host keys its scheduler by a plain `Symbol()`, two module instances carry different symbols, and under PTC mode every tool call fails with `Cannot read properties of undefined (reading 'prepare')` — **all** tools break, not just this one. The two earlier attempts (0.2.0 resolving from the runtime, 0.2.1 reverting) both left a copy in the profile, so neither fixed it.

### Changed

- `dependencies` now holds only `@deepseek-ai/schemastery`. `defineTool`, `HarnessError`, `parseExitStatus`, `clampTimeout`, `deadline`, `timeoutOf`, `scrubbedParentEnv` and `TOOL_ABORTED` come from `lib/tool/kit.js`, behaviour-compatible with the originals — including the exact wording of argument-validation messages, which the model reads.

## 0.3.0 - 2026-10-24

### Changed

- The lowest supported DSH version becomes `0.2.0-rc.1`: `engines.dsh`, `peerDependencies`, the README badge and the version table move together, and the compatibility matrix no longer boots `0.1.x` hosts.
- The five host core packages (`dsh-llm`, `dsh-shell`, `dsh-subprocess`, `dsh-timeout`, `dsh-tools`) narrow to `^0.2.0-0`. The previous range, `^0.1.5-0 || ^0.1.6-0 || ^0.1.7-0 || ^0.2.0-0`, let pnpm resolve the profile's copy to the 0.1 generation — and that copy has to match the runtime exactly, or dsh disables the `tools` row.

## 0.2.1 - 2026-10-24

### Fixed

- Reverted 0.2.0's "resolve the core packages from the running dsh". That approach **split the module instances**: every winbash call failed with `Cannot read properties of undefined (reading 'prepare')`. The cause is that `@deepseek-ai/dsh-tools` keys its tool registry by `Symbol("@deepseek-ai/dsh-tools.scheduler")`, and a plain `Symbol()` is unique per module instance — a copy loaded from somewhere else carries its own symbol, so looking up the scheduler in dsh's registry always comes back undefined. The core packages go back to ordinary dependencies installed into the profile, sharing one instance with dsh; their versions stay pinned by the profile's `overrides`.

### Changed

- `@deepseek-ai/dsh-llm`, `dsh-shell`, `dsh-subprocess`, `dsh-timeout` and `dsh-tools` return to `dependencies`, and the extra `devDependencies` kept only for tests are gone.

## 0.1.7 - 2026-09-29

### Fixed

- The `@deepseek-ai/dsh-llm`, `dsh-shell`, `dsh-subprocess`, `dsh-timeout` and `dsh-tools` dependency ranges add `^0.2.0-0`, so installing this plugin on a 0.2 host resolves the host's own generation instead of a 0.1 one.

### Changed

- The lowest supported DSH version becomes `0.1.5-rc.3`, in the README badge, `engines.dsh` and `peerDependencies` together.

### Maintenance

- The lockfile resolves to `0.2.0-rc.2` and both test layers pass against it; ci gains a job that registers this bundle in a temporary profile and boots `@0.1.5-rc.3` and `@0.2.0-rc.1` hosts until the shell answers 200.

## 0.1.6 - 2026-09-29

### Changed

- `CHANGELOG.md`, `CHANGELOG.en.md` and `RELEASING.md` move into `docs/`; the repository root keeps the two READMEs, `LICENSE` and `AGENTS.md`. The npm package ships the two changelogs at their new paths.

## 0.1.5 - 2026-09-28

### Fixed

- Argument validation checks types first: a non-string `command` / `description` returns a validation error instead of a `TypeError`, and the `enableRunInBackground: false` refusal is covered by a unit test.
- On `SIGINT` / `SIGBREAK` the plugin terminates its Git Bash process trees before exiting, and takes over only while it is that signal's sole listener; on Windows the process ends itself once the cleanup is done.

### Changed

- Tests are split into `test/unit/` (`npm test`, spawns nothing) and `test/e2e/` (`npm run test:e2e`, spawns real Git Bash), with one check that rejects a test file collected by neither script.
- The tree-termination unit cases cover a tree whose descendants survive, the e2e case asserts that a grandchild process is terminated with its tree, and one further case verifies exit cleanup against a real host process.
- `docs:check` runs this repository's own `scripts/check-docs.mjs` with no external dependency; the comparison covers per-section item counts in both CHANGELOGs and the `Unreleased` section, and an all-zero `--base` skips the pair check.
- `RELEASING.md` matches the actual flow: a `v*` tag triggers OIDC Trusted Publishing, and there is no manual `npm publish` step.

### Maintenance

- The npm package excludes `RELEASING.md`; `package.json` adds `homepage` and `bugs` and a bilingual `description`; `.gitattributes` is added and `.gitignore` completed.
- The publish CI uses `npm ci --ignore-scripts` with an npm cache, requires the tag to point at a commit on `main`, and splits into checks / npm / GitHub release jobs, only the one that runs no tests holding repository write access.

## 0.1.4 - 2026-09-25

### Changed

- Declare host compatibility: `peerDependencies` and `engines.dsh` both require `>=0.1.5-rc.1`, with the peer optional so npm never installs the host. The host's startup preflight uses that range to decide whether to disable this plugin.
- Six `@deepseek-ai/*` packages and `schemastery` move from `dependencies` to optional `peerDependencies` plus `devDependencies`, so the host supplies them and this package no longer resolves a private older copy.

## 0.1.3 - 2026-09-20

### Fixed

- `inject` now travels on the plugin's default export: dsh reads a plugin's metadata from that value, and without it the whole boot failed ("cannot get property systemPrompt without inject").
- **Installing 0.1.1 or 0.1.2 breaks the dsh boot**; use 0.1.3. 0.1.0 is unaffected.

## 0.1.2 - 2026-09-20

### Fixed

- On a host without `ProgramFiles`, Git Bash discovery now falls back to a valid Windows path, so all six candidates resolve again. An assertion pins the composed candidates and their order.

### Changed

- The module documentation no longer names an unpublished package in an `@module` tag.

## 0.1.1 - 2026-09-18

### Changed

- The root entry exports the plugin function itself (`export default apply`); a module that offers named exports only is not recognised as a plugin by tooling that checks a plugin's default shape.

## 0.1.0 - 2026-09-18

### Added

- Add the `winbash` tool: runs `bash -c` through Git for Windows bash on Windows and returns stdout, stderr and the exit code.
- Git Bash auto-discovery (`usr\bin` before the `bin` wrapper) and PATH repair (Git `usr\bin`, `mingw64\bin` and `cmd` prepended).
- Bounded output window with a spill file, environment scrubbing, deadline-driven tree termination, and background tasks registered with the host `ctx.jobs`.
- The package declares `dsh.bundle`, so the tool row mounts on install.

### Security

- The command runs outside the file sandbox (MSYS cannot start under an ACL-restricted token). The tool description states this, and no `sandbox_permissions` escalation surface is offered.
- No service is replaced: the sandbox and approval policy of `pwsh`, the permission presets and the `fs` tools are unaffected.
