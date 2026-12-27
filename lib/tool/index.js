import z from "@deepseek-ai/schemastery";
import { isAbsolute, join, resolve } from "node:path";
// Local harness helpers live in kit.js and HarnessError resolves from the host
// as an optional peer, so the bundle installs no copy of the harness core.
import { SubprocessError, ToolArgsError, ToolContextUnavailableError, clampTimeout, deadline, defineTool, parseExitStatus, timeoutOf, toolAborted } from "./kit.js";
import { resolveGitBashPath, runBash, startBash, installChildTeardown } from "./exec.js";

//#region lib/types/render.js
/**
 * Model-facing result rendering for the winbash tool: stdout, then a marked
 * stderr section, then exit-status markers. Non-zero exits are reported, not
 * errored — the model decides how to react; only infrastructure failures
 * (spawn errors, aborts) surface as isError results.
 */
function streamText(output) {
	if (!output.truncated) return output.text;
	return `${output.text}\n[output truncated; full output: ${output.spillPath ?? "(unavailable)"}]`;
}
function renderResult(result) {
	const out = streamText(result.stdout);
	const err = streamText(result.stderr);
	let body = out;
	if (err.length > 0) {
		if (body.length > 0 && !body.endsWith("\n")) body += "\n";
		body += `[stderr]\n${err}`;
	}
	if (body.length === 0) body = "(no output)";
	const markers = [];
	if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`);
	if (result.signal !== null) markers.push(`[killed by signal: ${result.signal}]`);
	else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`);
	if (markers.length === 0) return body;
	if (!body.endsWith("\n")) body += "\n";
	return body + markers.join("\n");
}
function renderPromoted(promoted) {
	const output = promoted.output.length > 0 ? promoted.output.endsWith("\n") ? promoted.output : `${promoted.output}\n` : "";
	return `${output}[still running after ${promoted.timeoutMs}ms; moved to background job ${promoted.jobId}]`;
}
function ringDelta(chunks) {
	const visible = chunks.filter((chunk) => chunk.channel !== "log");
	const out = visible.filter((chunk) => chunk.channel !== "stderr").map((chunk) => chunk.text).join("");
	const err = visible.filter((chunk) => chunk.channel === "stderr").map((chunk) => chunk.text).join("");
	const separator = out.length > 0 && !out.endsWith("\n") ? "\n" : "";
	return out + (err.length > 0 ? `${separator}[stderr]\n${err}` : "");
}
function renderJobRead(read) {
	const delta = ringDelta(read.chunks);
	if (!read.lossy) return delta;
	const spillPaths = read.job.output.spillPaths ?? [];
	const notice = `[some output was dropped from memory; full output: ${spillPaths.length > 0 ? spillPaths.join(", ") : "(unavailable)"}]`;
	return `${delta}${delta.length > 0 && !delta.endsWith("\n") ? "\n" : ""}${notice}`;
}
//#endregion
//#region lib/types/index.js
/**
 * Small additive Git Bash tool for Windows. Runs `bash -c` through Git Bash
 * using the plugin's own spawner, WITHOUT replacing `ctx.shell`: the pwsh tool,
 * the permission presets, and the file sandbox all stay exactly as composed.
 *
 * The tool also does not route through `ctx.subprocess`. That seam's Windows Job
 * runner is created by a `child_process.spawn()` without `windowsHide`, so a
 * console-less host gets a real, visible console window ("node terminal") for
 * every ordinary spawn; the hidden-console flag is only reachable from a spawner
 * this plugin owns. See `lib/tool/exec.js` for the measurement behind that.
 *
 * The tool itself stays unconfined (Git Bash's MSYS runtime cannot start under
 * the Windows ACL restricted token), so it exposes no `sandbox_permissions`
 * surface and its description says so.
 */
const name = "tool-winbash";
const inject = [
	"tools",
	"systemPrompt",
	"shellEnv"
];
/** Runtime configuration schema for the winbash tool plugin. */
const Config = z.object({
	enableRunInBackground: z.boolean().default(true),
	bashPath: z.string().default(""),
	gitPathPrefix: z.boolean().default(true),
	extraPath: z.string().default(""),
	timeoutMs: z.number().default(12e4),
	maxTimeoutMs: z.number().default(6e5),
	maxOutputBytes: z.number().default(64e3),
	maxSpillBytes: z.number().default(64 * 1024 * 1024),
	graceMs: z.number().default(3e3),
	drainMs: z.number().default(250)
});
/**
 * The tool's own argument guard, run after the host's schema check.
 *
 * Every branch here tests a value before using it. The schema layer in front of
 * `execute` is the host's and this guard is also reachable without it, so a
 * non-string `command` has to come back as a validation error rather than as a
 * `TypeError` from calling `.trim()` on something that is not a string.
 *
 * @param args - raw tool arguments.
 */
export function validateWinbashArgs(args) {
	if (typeof args?.command !== "string" || args.command.trim().length === 0) throw new ToolArgsError(["invalid command: expected a non-empty string"]);
	if (typeof args?.description !== "string" || args.description.trim().length === 0) throw new ToolArgsError(["invalid description: expected a non-empty string"]);
	if (args.timeoutMs !== void 0 && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) throw new ToolArgsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`]);
	if (args.detach_on_timeout !== void 0 && typeof args.detach_on_timeout !== "boolean") throw new ToolArgsError(["invalid detach_on_timeout: expected a boolean"]);
}
function winbashDescription(backgroundEnabled) {
	const background = backgroundEnabled ? "Foreground commands are killed when `timeoutMs` expires. Set `detach_on_timeout: true` to leave a timed-out foreground command running as a background job and continue with `job_output`. Set `run_in_background: true` for long-running commands: the call returns a job id immediately; read its output with `job_output` and stop it with `job_kill`." : "Background execution is not available; long-running commands must finish within the timeout, and foreground commands are killed when it expires.";
	return `Execute a bash command through Git Bash on Windows (\`bash -c\`) and return its stdout/stderr. Each call runs in a fresh bash process: no state (cwd, variables, functions) persists between calls — pass \`workdir\` instead of using \`cd\`. The dialect is Git Bash (MSYS2): POSIX tools (\`ls\`, \`grep\`, \`sed\`, \`awk\`, \`find\`, \`curl\`, ...) are available because the tool puts Git's own \`usr\\bin\`, \`mingw64\\bin\`, and \`cmd\` directories on PATH ahead of the inherited host PATH; both MSYS paths (\`/c/Users/...\`) and forward-slash Windows paths (\`C:/Users/...\`) work; single-quote backslash paths (\`'C:\\\\...'\`). The tool resolves Git Bash itself — never invoke \`bash\` by name inside a command, because Windows resolves bare \`bash\` to the WSL shim. This tool is a small ADDITIVE plugin: it does not replace the pwsh tool, and it runs OUTSIDE the file-effect sandbox (Git Bash's MSYS runtime cannot start under the Windows ACL restricted token), so there is no \`sandbox_permissions\` surface and destructive commands are NOT confined — prefer the fs tools for file changes and keep winbash read-only where possible. Non-zero exits are reported as \`[exit code: N]\`. On Windows a force-killed process settles as \`[exit code: 1]\` without a signal marker — treat a bare exit 1 after an interruption as a termination, not a command failure. Current harness environment facts are exposed through managed \`DSH_*\` variables; inspect them when needed. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. ` + background;
}
function resolveWorkdir(modelWorkdir, exec) {
	const headerCwd = exec.agent?.session.header.cwd;
	if (modelWorkdir === void 0) return headerCwd;
	if (headerCwd !== void 0 && !isAbsolute(modelWorkdir)) return resolve(headerCwd, modelWorkdir);
	return modelWorkdir;
}
/** Canonical background-handle properties shared by the winbash output union. */
const BACKGROUND_OUTPUT_PROPERTIES = {
	kind: {
		type: "string",
		const: "background"
	},
	jobId: {
		type: "string"
	}
};
function jobIdentity(args, exec) {
	return {
		kind: "winbash",
		label: args.command,
		description: args.description,
		...exec.agent ? { owner: exec.agent.id } : {},
		...typeof exec.callId === "string" && typeof exec.rootCallId === "string" ? { toolCall: {
			callId: exec.callId,
			rootCallId: exec.rootCallId
		} } : {}
	};
}
function processOutcome(proc) {
	if (proc.status === "killed") return {
		status: "killed",
		detail: proc.signal !== null ? `signal: ${proc.signal}` : "killed before exit"
	};
	return {
		status: "completed",
		detail: `exit code: ${proc.exitCode ?? 0}`,
		exitCode: proc.exitCode ?? 0
	};
}
function startWinbashJob(registry, args, exec, request, cfg, attached) {
	let proc;
	const output = ["stdout", "stderr"].map((channel) => ({
		channel,
		read: (fromByte) => proc === void 0 ? {
			text: "",
			nextOffset: fromByte,
			lossy: false
		} : proc.read(channel, fromByte)
	}));
	const id = registry.start({
		...jobIdentity(args, exec),
		...attached ? { attached: true } : {},
		output,
		run: () => {
			proc = startBash(request, cfg);
			return {
				cancel: () => void proc.kill(),
				done: proc.done.then(() => processOutcome(proc))
			};
		}
	});
	return {
		id,
		process: () => proc
	};
}
/**
 * Wait on an attached foreground job and either return its foreground result,
 * promote it on timeout, or terminate it when the call is aborted or times out.
 * Kept separate from spawning so the lifecycle policy is unit-testable.
 */
export async function waitForAttachedJob(registry, attached, exec, timeoutMs, detachOnTimeout, cleanupTimeoutMs = Math.max(timeoutMs, 1000)) {
	const owner = exec.agent?.id;
	const stillLive = (view) => view.status === "running" || view.status === "stopping";
	const stop = async (reason) => {
		registry.kill(attached.id, owner, reason);
		const settled = await registry.wait(attached.id, cleanupTimeoutMs, owner);
		if (stillLive(settled)) registry.detach(attached.id, owner);
		else registry.remove(attached.id, owner);
		return settled;
	};
	const processResult = async (view) => {
		const proc = attached.process();
		if (proc === void 0) throw new Error(`winbash: foreground job ${attached.id} settled without a process (${view.detail ?? view.status})`);
		const result = await proc.result();
		if (result.spawnError !== void 0) throw new SubprocessError(result.spawnError.message, { cause: result.spawnError });
		return result;
	};
	let view;
	try {
		view = await registry.wait(attached.id, timeoutMs, owner, exec.signal);
	} catch (error) {
		if (!exec.signal?.aborted) throw error;
		await stop("tool call aborted");
		throw toolAborted();
	}
	if (stillLive(view)) {
		if (detachOnTimeout) {
			registry.detach(attached.id, owner);
			const read = registry.read(attached.id, owner);
			return {
				kind: "promoted",
				jobId: attached.id,
				timeoutMs,
				output: renderJobRead(read)
			};
		}
		const settled = await stop(`timed out after ${timeoutMs}ms`);
		if (stillLive(settled)) {
			const read = registry.read(attached.id, owner);
			return {
				kind: "promoted",
				jobId: attached.id,
				timeoutMs,
				output: renderJobRead(read)
			};
		}
		const result = await processResult(settled);
		return {
			kind: "foreground",
			exitCode: result.exitCode,
			signal: result.signal,
			timedOut: true,
			aborted: false,
			timeoutMs,
			stdout: result.stdout,
			stderr: result.stderr
		};
	}
	registry.remove(attached.id, owner);
	const result = await processResult(view);
	return {
		kind: "foreground",
		exitCode: result.exitCode,
		signal: result.signal,
		timedOut: false,
		aborted: false,
		timeoutMs,
		stdout: result.stdout,
		stderr: result.stderr
	};
}
function apply(ctx, config = {}) {
	const cfg = {
		enableRunInBackground: true,
		bashPath: "",
		gitPathPrefix: true,
		extraPath: "",
		timeoutMs: 12e4,
		maxTimeoutMs: 6e5,
		maxOutputBytes: 64e3,
		maxSpillBytes: 64 * 1024 * 1024,
		graceMs: 3e3,
		drainMs: 250,
		...config
	};
	const backgroundEnabled = cfg.enableRunInBackground;
	let resolvedBashPath;
	const gitBashPath = () => {
		resolvedBashPath ??= resolveGitBashPath(cfg.bashPath);
		return resolvedBashPath;
	};
	ctx.effect(() => installChildTeardown(), "winbash child teardown");
	ctx.systemPrompt.section({
		name: "tool:winbash",
		order: 105,
		text: "Check the [exit code: N] marker on every winbash result; investigate failures before moving on. winbash (Git Bash) is a small additive tool that runs OUTSIDE the file-effect sandbox — keep destructive operations deliberate and prefer the sandboxed fs tools for file changes."
	});

	ctx.tools.register(defineTool({
		name: "winbash",
		description: winbashDescription(backgroundEnabled),
		parameters: {
			command: {
				type: "string",
				required: true,
				description: "The bash command to execute (Git Bash dialect)."
			},
			description: {
				type: "string",
				required: true,
				description: "Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI). Examples: \"ls\" → \"List files in current directory\"; \"git status\" → \"Show working tree status\"; \"npm install\" → \"Install package dependencies\"."
			},
			timeoutMs: {
				type: "number",
				description: "Timeout in milliseconds. The tool applies its configured default and cap. The command is killed on expiry unless `detach_on_timeout` is true."
			},
			workdir: {
				type: "string",
				description: "Working directory for this command. Defaults to the session workspace; a relative path is resolved against it."
			},
			...backgroundEnabled ? { run_in_background: {
				type: "boolean",
				description: "Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies."
			}, detach_on_timeout: {
				type: "boolean",
				description: "When true, a foreground command still running at timeoutMs is moved to a background job and its job id is returned instead of being killed. Defaults to false."
			} } : {}
		},
		output: {
			schema: { oneOf: [{
				type: "object",
				additionalProperties: false,
				required: ["kind", "jobId"],
				properties: BACKGROUND_OUTPUT_PROPERTIES
			}, {
				type: "object",
				additionalProperties: false,
				required: ["kind", "jobId", "timeoutMs", "output"],
				properties: {
					kind: {
						type: "string",
						const: "promoted"
					},
					jobId: {
						type: "string"
					},
					timeoutMs: {
						type: "number"
					},
					output: {
						type: "string"
					}
				}
			}, {
				type: "object",
				additionalProperties: false,
				required: ["kind", "exitCode", "signal", "timedOut", "aborted", "timeoutMs", "stdout", "stderr"],
				properties: {
					kind: {
						type: "string",
						const: "foreground"
					},
					exitCode: {
						oneOf: [{ type: "integer" }, { type: "null" }]
					},
					signal: {
						oneOf: [{ type: "string" }, { type: "null" }]
					},
					timedOut: {
						type: "boolean"
					},
					aborted: {
						type: "boolean"
					},
					timeoutMs: {
						type: "number"
					},
					stdout: {
						type: "object",
						additionalProperties: false,
						required: ["text", "truncated"],
						properties: {
							text: {
								type: "string"
							},
							truncated: {
								type: "boolean"
							},
							spillPath: { type: "string" }
						}
					},
					stderr: {
						type: "object",
						additionalProperties: false,
						required: ["text", "truncated"],
						properties: {
							text: {
								type: "string"
							},
							truncated: {
								type: "boolean"
							},
							spillPath: { type: "string" }
						}
					}
				}
			}] },
			render: (_args, value) => [{
				type: "text",
				text: value.kind === "background" ? `started background job ${value.jobId}` : value.kind === "promoted" ? renderPromoted(value) : renderResult(value)
			}]
		},
		async execute(args, exec) {
			validateWinbashArgs(args);
			const workdir = resolveWorkdir(args.workdir, exec);
			const request = {
				bashPath: gitBashPath(),
				command: args.command,
				...workdir !== void 0 ? { workdir } : {},
				dshEnv: ctx.shellEnv.collect(exec)
			};
			if (args.run_in_background === true) {
				if (!backgroundEnabled) throw new ToolContextUnavailableError("run_in_background is disabled for this deployment (enableRunInBackground: false)");
				const jobs = ctx.get("jobs");
				if (jobs === void 0) throw new ToolContextUnavailableError("background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs");
				if (exec.signal.aborted) throw toolAborted();
				return {
					kind: "background",
					jobId: startWinbashJob(jobs, args, exec, request, cfg, false).id
				};
			}
			const timeoutMs = clampTimeout(args.timeoutMs, cfg.timeoutMs, cfg.maxTimeoutMs, "winbash: request.timeoutMs");
			const detachOnTimeout = args.detach_on_timeout === true;
			if (detachOnTimeout && !backgroundEnabled) throw new ToolContextUnavailableError("detach_on_timeout is disabled for this deployment (enableRunInBackground: false)");
			const jobs = ctx.get("jobs");
			if (detachOnTimeout && jobs === void 0) throw new ToolContextUnavailableError("background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs");
			if (backgroundEnabled && jobs !== void 0) {
				if (exec.signal.aborted) throw toolAborted();
				let attached;
				try {
					attached = startWinbashJob(jobs, args, exec, request, cfg, true);
				} catch (error) {
					if (detachOnTimeout) throw error;
					ctx.logger?.warn?.(`winbash: job registration refused, running with a hard timeout instead: ${String(error)}`);
				}
				if (attached !== void 0) return waitForAttachedJob(jobs, attached, exec, timeoutMs, detachOnTimeout, Math.max(timeoutMs, cfg.graceMs + cfg.drainMs + 1000));
			}
			if (exec.signal.aborted) throw toolAborted();
			const d = deadline(exec.signal, timeoutMs, "BASH_TIMEOUT");
			let result;
			try {
				result = await runBash(request, cfg, d.signal);
			} finally {
				d[Symbol.dispose]?.();
			}
			if (result.spawnError !== void 0) throw new SubprocessError(result.spawnError.message, { cause: result.spawnError });
			const timedOut = timeoutOf(d.signal, "BASH_TIMEOUT") !== void 0;
			const aborted = d.signal.aborted && !timedOut;
			if (aborted) throw toolAborted();
			return {
				kind: "foreground",
				exitCode: result.exitCode,
				signal: result.signal,
				timedOut,
				aborted,
				timeoutMs,
				stdout: result.stdout,
				stderr: result.stderr
			};
		},
		presentCall: (args) => {
			if (args.run_in_background === true) return {
				card: "generic",
				title: args.command,
				kind: "execute",
				rawInput: args.command,
				content: [{
					type: "text",
					text: args.description
				}]
			};
			return {
				card: "terminal",
				title: args.command,
				description: args.description,
				...args.workdir !== void 0 ? { cwd: args.workdir } : {}
			};
		},
		presentResult: (args, result) => {
			const block = result.content.length === 1 ? result.content[0] : void 0;
			if (block === void 0 || block.type !== "text") return void 0;
			const raw = block.text;
			const isPromoted = result.value?.kind === "promoted";
			if (typeof args === "object" && args !== null && args.run_in_background === true || isPromoted || result.isError) return {
				card: "generic",
				content: [{
					type: "text",
					text: `\`\`\`console\n${raw.replace(/\n+$/, "")}\n\`\`\``
				}]
			};
			const { body, ...exit } = parseExitStatus(raw);
			return {
				card: "terminal",
				output: body,
				...exit
			};
		}
	}));
}
//#endregion
// dsh takes a plugin's metadata from the value it uses — the default export — so
// `inject` has to travel with the function, not only beside it. As a named export
// alone it leaves the loader with an undeclared `ctx.systemPrompt`, and that is a
// boot failure rather than a degraded tool: "plugin tree failed to load: … cannot
// get property `systemPrompt` without inject". A bundle row that declares no inject
// of its own is where this surfaces, so the metadata travels on the export below.
apply.inject = inject;
export { Config, apply, inject, name };
export default apply;
