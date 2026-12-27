# dsh-unsandboxed-winbash

[中文](./README.md) | [English](./README.en.md)

[![ci](https://github.com/xswt442-cmd/dsh-unsandboxed-winbash/actions/workflows/ci.yml/badge.svg)](https://github.com/xswt442-cmd/dsh-unsandboxed-winbash/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/static/v1?label=DSH&message=plugin&color=4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![npm](https://img.shields.io/npm/v/dsh-unsandboxed-winbash?label=npm&color=4d6bfe)](https://www.npmjs.com/package/dsh-unsandboxed-winbash)
[![release](https://img.shields.io/github/v/release/xswt442-cmd/dsh-unsandboxed-winbash?label=release&color=16a3a3)](https://github.com/xswt442-cmd/dsh-unsandboxed-winbash/releases)
[![DSH](https://img.shields.io/static/v1?label=DSH&message=%3E%3D0.4.0-rc.1&color=4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![node](https://img.shields.io/static/v1?label=node&message=%3E%3D20&color=339933&logo=node.js&logoColor=white)](https://nodejs.org)
[![downloads](https://img.shields.io/npm/d18m/dsh-unsandboxed-winbash?label=downloads&logo=npm&color=cb3837)](https://www.npmjs.com/package/dsh-unsandboxed-winbash)
[![license](https://img.shields.io/badge/license-MIT-22c55e.svg)](./LICENSE)

A Git Bash (MSYS2) tool plugin for Windows. It adds one `winbash` tool that runs commands through Git for Windows bash with the MSYS PATH repaired; the command runs **outside the file sandbox**, which the tool description also states.

## Why this exists

dsh on Windows ships no bash tool: `@deepseek-ai/dsh-base` disables `dsh-bash-sandbox` and `dsh-tool-bash` on `win32`.

Git Bash does not start inside the dsh file sandbox either. The restricted token refuses the named pipe MSYS creates for signal handling.

Results of calls made inside a sandbox (Windows 11, restricted token):

| Attempt | Result |
| --- | --- |
| `bash -c` (PATH resolves to `C:\Windows\System32\bash.exe`) | `Bash/Service/CreateInstance/E_ACCESSDENIED` |
| `wsl.exe -e bash -c` | `Wsl/Service/CreateInstance/E_ACCESSDENIED` |
| `C:\Program Files\Git\usr\bin\bash.exe -c` | `fatal error - couldn't create signal pipe, Win32 error 5` |

## Features

- Adds the `winbash` tool: a command runs through `bash -c`, and stdout, stderr and the exit code are returned.
- A non-zero exit code is returned as the command's result, and the tool call itself does not fail.
- Git Bash is discovered only in the well-known Git for Windows install locations, never through PATH.
- Git's `usr\bin`, `mingw64\bin` and `cmd` directories are prepended to the child PATH.
- The result keeps roughly the last `maxOutputBytes` bytes of output, and anything beyond that goes to a spill file whose path the result reports.
- Truncation happens at character boundaries, so a multi-byte character is never cut into a replacement character.
- The child environment is scrubbed by `scrubbedParentEnv` from `lib/tool/kit.js`.
- A foreground command terminates its whole process tree (`taskkill /T /F`) when its deadline expires, and an abort terminates the tree as well.
- When the host provides `ctx.jobs`, foreground commands register with `attached: true`; a normal finish removes the record, and a timeout is cleaned up or moved to the background only when explicitly requested.
- Passing `detach_on_timeout: true` promotes a still-running foreground command through `registry.detach`, returns its job id, and keeps its output available to `job_output`.
- A run settles on the child's `exit` event, and output keeps draining for at most `drainMs` milliseconds.
- The child is spawned with a hidden window, so no console window appears.
- `run_in_background: true` registers the run by session ID with the host `ctx.jobs` and exposes separate incremental stdout and stderr `JobOutputSource` streams.
- Invalid arguments, unavailable background services, spawn failures and cancellation keep DSH's structured error codes.

## Install

```powershell
# install from npm and register with the web profile (recommended)
dsh plugin --profile web add dsh-unsandboxed-winbash

# install the npm package only
npm install dsh-unsandboxed-winbash

# or install from GitHub
dsh plugin --profile web add github:xswt442-cmd/dsh-unsandboxed-winbash
```

The package declares `dsh.bundle`, so the bundle patch mounts the tool row itself and no `cordis.patch.yml` edit is needed.

Restart DSH Web after installing.

## Configuration

```yaml
- insert:
    - id: tool-winbash
      name: dsh-unsandboxed-winbash/tool
      config:
        bashPath: ''          # explicit Git Bash path (default: auto-discover)
        gitPathPrefix: true   # prepend Git's usr\bin / mingw64\bin / cmd to PATH
        extraPath: ''         # extra PATH prefix, ';'-separated, placed first
        drainMs: 250          # bounded wait for output after the child exits
        graceMs: 3000         # grace before a whole-tree kill escalates to SIGKILL
        timeoutMs: 120000     # default command timeout
        maxTimeoutMs: 600000
        maxOutputBytes: 64000
        maxSpillBytes: 67108864
        enableRunInBackground: true
```

Foreground commands use a hard timeout by default and terminate their process tree on expiry. Passing `detach_on_timeout: true` explicitly keeps a still-running command as a background job and returns its job id so `job_output` can continue reading it. This option requires the host job registry and its control tools.

Git Bash discovery order:

| Order | Path |
| --- | --- |
| 1 | `%ProgramFiles%\Git\usr\bin\bash.exe` |
| 2 | `%ProgramFiles%\Git\bin\bash.exe` |
| 3 | `%LOCALAPPDATA%\Programs\Git\usr\bin\bash.exe` |
| 4 | `%LOCALAPPDATA%\Programs\Git\bin\bash.exe` |
| 5 | `%ProgramFiles(x86)%\Git\usr\bin\bash.exe` |
| 6 | `%ProgramFiles(x86)%\Git\bin\bash.exe` |

An explicit `bashPath` takes precedence over the discovery result.

When nothing is found and `bashPath` is unset, the failure is reported by the `winbash` call. Mounting the plugin is unaffected.

## Safety and limits

- The command runs outside the file sandbox, and destructive commands are not confined either.
- The tool description states this boundary, and the registered parameter list holds no `sandbox_permissions`.
- No service is replaced: the plugin only adds one tool.
- `pwsh`, the permission presets, the `/permission` command and the `fs` tools keep the sandbox and approval policy they already had.
- Use the `fs` tools for file edits that need to stay confined and reviewable.
- Environment variables whose name contains `KEY`, `PASSWORD`, `SECRET` or `TOKEN`, and every `DSH_*` variable of the parent, are not forwarded to the child; the child receives the `DSH_*` facts supplied by `dshEnv` and what Git needs.
- The default hard timeout or an abort terminates the whole process tree; a timeout keeps the command running as a background job only when `detach_on_timeout: true` is passed explicitly.
- A background task cleans up its process tree when the host exits.

## Platform and compatibility

| Item | Requirement |
| --- | --- |
| Platform | Windows (`win32`) |
| DSH | `>=0.4.0-rc.1` |
| Node.js | `>=20` |
| Dependency | Git for Windows (provides Git Bash) |

No other platform needs this plugin. `dsh-tool-bash` and `dsh-bash-sandbox` are enabled by default off `win32`.

## Development and verification

After a change:

```powershell
npm test          # pure units, no process spawned, fine inside the sandbox
npm run test:e2e  # spawns real Git Bash, needs an unsandboxed shell
npm run docs:check
npm pack --dry-run
```

## License

[MIT](./LICENSE)
