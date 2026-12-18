import assert from "node:assert/strict";
import test from "node:test";
import { evaluateCommandLine } from "../home/dot_agents/scripts/executable_command-guard.mjs";
import { handleBashToolCall } from "../home/dot_pi/private_agent/extensions/command-guard.ts";
import { createPaseoOmBridge } from "../home/dot_pi/private_agent/extensions/paseo-om-bridge.ts";

test("Pi command-guard blocks destructive git commands and allows safe ones", async () => {
	const denied = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git reset --hard" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(denied?.block, true);
	assert.match(denied?.reason ?? "", /reset --hard/i);

	const allowed = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git status" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(allowed, undefined);

	const nonBash = await handleBashToolCall(
		{ toolName: "read", input: { command: "git reset --hard" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(nonBash, undefined);
});

test("Pi command-guard handles force push with interactive confirm and headless block", async () => {
	const headless = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git push --force origin main" } },
		{ hasUI: false },
		evaluateCommandLine,
	);
	assert.equal(headless?.block, true);
	assert.match(headless?.reason ?? "", /--force-with-lease/);

	const approved = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git push --force origin main" } },
		{ hasUI: true, ui: { confirm: async () => true } },
		evaluateCommandLine,
	);
	assert.equal(approved, undefined);

	const rejected = await handleBashToolCall(
		{ toolName: "bash", input: { command: "git push --force origin main" } },
		{ hasUI: true, ui: { confirm: async () => false } },
		evaluateCommandLine,
	);
	assert.equal(rejected?.block, true);
});

test("Pi paseo-om-bridge posts pre-compact/post-compact hooks and injects recovered context once", async () => {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const calls: Array<{ url: string; body: string; agentId: string | null }> = [];

	createPaseoOmBridge(
		{
			on(event, handler) {
				handlers.set(event, handler as (...args: unknown[]) => unknown);
			},
		},
		{
			env: {
				PASEO_OM_IPC: "http://127.0.0.1:41234",
				PASEO_OM_TOKEN: "tok",
				PASEO_OM_AGENT_ID: "agent-pi-1",
			},
			fetchImpl: (async (input, init) => {
				const url = String(input);
				const headers = new Headers(init?.headers);
				calls.push({
					url,
					body: String(init?.body ?? ""),
					agentId: headers.get("x-paseo-om-agent-id"),
				});
				if (url.endsWith("/hook/codex/session-start")) {
					return new Response(
						JSON.stringify({
							hookSpecificOutput: {
								hookEventName: "SessionStart",
								additionalContext: "<observational-memory>restored</observational-memory>",
							},
						}),
						{ status: 200 },
					);
				}
				return new Response("{}", { status: 200 });
			}) as typeof fetch,
		},
	);

	await handlers.get("session_before_compact")?.({
		reason: "threshold",
		preparation: { tokensBefore: 90_000 },
	});
	await handlers.get("session_compact")?.();

	assert.equal(calls.length, 2);
	assert.equal(calls[0]?.url, "http://127.0.0.1:41234/hook/cursor/pre-compact");
	assert.equal(calls[1]?.url, "http://127.0.0.1:41234/hook/codex/session-start");
	assert.equal(calls[1]?.agentId, "agent-pi-1");

	const firstTurn = handlers.get("before_agent_start")?.({ systemPrompt: "BASE" }) as
		| { systemPrompt: string }
		| undefined;
	assert.equal(firstTurn?.systemPrompt, "BASE\n\n<observational-memory>restored</observational-memory>");

	const secondTurn = handlers.get("before_agent_start")?.({ systemPrompt: "BASE" });
	assert.equal(secondTurn, undefined);
});

test("Pi paseo-om-bridge is a zero-I/O noop outside Paseo", async () => {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	let fetchCalls = 0;

	createPaseoOmBridge(
		{
			on(event, handler) {
				handlers.set(event, handler as (...args: unknown[]) => unknown);
			},
		},
		{
			env: {},
			fetchImpl: (async () => {
				fetchCalls += 1;
				return new Response("{}", { status: 200 });
			}) as typeof fetch,
		},
	);

	await handlers.get("session_before_compact")?.({});
	await handlers.get("session_compact")?.();
	assert.equal(fetchCalls, 0);
	assert.equal(handlers.get("before_agent_start")?.({ systemPrompt: "BASE" }), undefined);
});
