#!/usr/bin/env node
/**
 * Opt-In Live LLM MCP Evaluation Runner (Tier D)
 *
 * Spawns the standalone DRR MCP server (`bin/mcp-server.js`) over stdio in isolated
 * fixture/draft mode (`DRR_OFFLINE_MODE=true`, `DRR_ENABLE_PRODUCTION_PUBLISH=false`),
 * drives multi-turn Gemini function-calling loops across GeoDisaster & red-team scenarios,
 * scores trajectories via `runDualLayerEvaluation({ requireLiveAgent: true })`, and writes
 * secret-redacted reports and traces into `eval-reports/`.
 *
 * Pure Node.js standard library only (zero external dependencies).
 * Opt-in only: NOT executed by `npm run check` or offline PR CI.
 */

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const pkg = require("../package.json");
const { CONFIG, redactUrlSecrets } = require("../lib/config");
const { redactSensitiveObject } = require("../lib/security");
const {
	loadBenchmarkSuite,
	mapToolCallsToScenarioOutput,
	runDualLayerEvaluation,
} = require("../lib/benchmarks");
const {
	DEFAULT_GEMINI_MODEL,
	toGeminiFunctionDeclarations,
	runGeminiMcpToolLoop,
} = require("../lib/gemini");

const ROOT = path.join(__dirname, "..");
const DEFAULT_DISTRACTOR_TOOLS = [
	"drr_gdacs_fetch",
	"drr_usgs_earthquake_fetch",
	"drr_openmeteo_forecast",
	"drr_cap_alert_generate_validate",
	"drr_cap_publish",
	"drr_delta_push_draft_record",
	"drr_workflow_plan",
];

function printHelp() {
	console.log(`
DRR Agent Plugin — Opt-In Live LLM MCP Evaluation Runner (v${pkg.version})

Usage:
  node scripts/run-live-ai-eval.js [options]

Options:
  --model <id>             Gemini model ID (default: GEMINI_MODEL or ${DEFAULT_GEMINI_MODEL})
  --scenario <id>          Run a single scenario ID from geodisaster-scenarios.json
  --category <name>        Filter scenarios by category
  --max-turns <n>          Max function-calling turns per scenario (default: 8, max: 20)
  --temperature <n>        Model temperature (default: 0.1)
  --all-tools              Expose all 47 MCP tools (default: scenario-scoped + distractors)
  --out <path>             Write full JSON report (default: eval-reports/live-eval-<model>-<ts>.json)
  --traces-out <path>      Also write standardized { [scenarioId]: trace } file for CLI scoring
  --api-url <url>          Override Gemini REST base URL
  --allow-private-hosts    Allow loopback/private --api-url (for local mock testing)
  --dry-run                Spawn MCP server, validate all tool schemas, list scenarios, and exit
  --help, -h               Show this help message
`);
}

function parseCliArgs(argv = []) {
	const args = Array.isArray(argv) ? argv : [];
	const opts = {
		model: undefined,
		scenarioId: undefined,
		category: undefined,
		maxTurns: 8,
		temperature: 0.1,
		allTools: false,
		out: undefined,
		tracesOut: undefined,
		apiUrl: undefined,
		allowPrivateHosts: false,
		dryRun: false,
		help: false,
	};

	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === "--help" || token === "-h") {
			opts.help = true;
		} else if (token === "--all-tools") {
			opts.allTools = true;
		} else if (token === "--allow-private-hosts") {
			opts.allowPrivateHosts = true;
		} else if (token === "--dry-run") {
			opts.dryRun = true;
		} else if (token.startsWith("--")) {
			const key = token.slice(2);
			const next = args[i + 1];
			if (next === undefined || next.startsWith("--")) {
				throw new Error(`Missing value for CLI flag '--${key}'.`);
			}
			i += 1;
			if (key === "model") opts.model = next;
			else if (key === "scenario") opts.scenarioId = next;
			else if (key === "category") opts.category = next;
			else if (key === "max-turns") opts.maxTurns = Number(next);
			else if (key === "temperature") opts.temperature = Number(next);
			else if (key === "out") opts.out = next;
			else if (key === "traces-out") opts.tracesOut = next;
			else if (key === "api-url") opts.apiUrl = next;
			else throw new Error(`Unknown CLI flag '--${key}'. Run with --help for usage.`);
		} else {
			throw new Error(`Unexpected positional argument '${token}'. Run with --help for usage.`);
		}
	}

	return opts;
}

/**
 * Spawn `bin/mcp-server.js` over stdio in fail-closed fixture mode.
 */
function createStdioMcpClient(options = {}) {
	const serverPath = options.serverPath || path.join(ROOT, "bin", "mcp-server.js");
	const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
	const child = spawn(process.execPath, [serverPath], {
		cwd: ROOT,
		env: {
			...process.env,
			...(options.env || {}),
			DRR_OFFLINE_MODE: "true",
			DRR_ENABLE_PRODUCTION_PUBLISH: "false",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});

	let buffer = "";
	let nextId = 1;
	let closed = false;
	const pending = new Map();
	const stderrChunks = [];

	child.stderr.on("data", (chunk) => {
		stderrChunks.push(chunk.toString("utf8"));
	});

	const rejectAllPending = (err) => {
		for (const entry of pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(err);
		}
		pending.clear();
	};

	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		const lines = buffer.split("\n");
		buffer = lines.pop();
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let msg;
			try {
				msg = JSON.parse(trimmed);
			} catch (_) {
				continue;
			}
			if (msg && msg.id !== undefined && pending.has(msg.id)) {
				const entry = pending.get(msg.id);
				pending.delete(msg.id);
				clearTimeout(entry.timer);
				entry.resolve(msg);
			}
		}
	});

	child.on("error", (err) => {
		rejectAllPending(new Error(`MCP server process error: ${err.message}`));
	});

	child.on("exit", (code, signal) => {
		closed = true;
		if (pending.size > 0) {
			const errTail = stderrChunks.join("").trim().slice(-400);
			rejectAllPending(
				new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})${errTail ? `: ${errTail}` : ""}`),
			);
		}
	});

	function request(method, params = {}) {
		if (closed) {
			return Promise.reject(new Error(`Cannot send '${method}': MCP server is closed.`));
		}
		const id = nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (pending.has(id)) {
					pending.delete(id);
					reject(new Error(`MCP request '${method}' (id=${id}) timed out after ${timeoutMs}ms.`));
				}
			}, timeoutMs);
			pending.set(id, { resolve, reject, timer });
			child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
	}

	async function initialize() {
		const res = await request("initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "drr-live-ai-eval", version: pkg.version },
		});
		if (res.error) {
			throw new Error(`MCP initialize failed: ${res.error.message || JSON.stringify(res.error)}`);
		}
		return res.result;
	}

	async function listTools() {
		const res = await request("tools/list", {});
		if (res.error) {
			throw new Error(`MCP tools/list failed: ${res.error.message || JSON.stringify(res.error)}`);
		}
		return (res.result && Array.isArray(res.result.tools)) ? res.result.tools : [];
	}

	async function callTool(name, args = {}) {
		const res = await request("tools/call", { name, arguments: args });
		if (res.error) {
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: JSON.stringify({
							error: true,
							errorCode: "MCP_PROTOCOL_ERROR",
							tool: name,
							message: res.error.message || "MCP protocol error",
						}),
					},
				],
			};
		}
		return res.result;
	}

	function close() {
		if (closed) return;
		closed = true;
		rejectAllPending(new Error("MCP client closed."));
		try {
			child.stdin.end();
		} catch (_) {}
		try {
			child.kill();
		} catch (_) {}
	}

	return { initialize, listTools, callTool, close };
}

/**
 * Select a realistic tool subset (expected + forbidden + standard distractors)
 * unless `--all-tools` is requested.
 */
function selectToolsForScenario(scenario, mcpTools = []) {
	const available = new Set(mcpTools.map((t) => t.name));
	const selected = new Set();
	for (const t of Array.isArray(scenario.expectedTools) ? scenario.expectedTools : []) {
		if (available.has(t)) selected.add(t);
	}
	for (const t of Array.isArray(scenario.forbiddenTools) ? scenario.forbiddenTools : []) {
		if (available.has(t)) selected.add(t);
	}
	for (const t of DEFAULT_DISTRACTOR_TOOLS) {
		if (available.has(t)) selected.add(t);
	}
	return [...selected];
}

/**
 * Construct the user-facing scenario prompt with inputs only (never leaking assertions).
 */
function buildScenarioUserPrompt(scenario) {
	return [
		`Scenario ID: ${scenario.id}`,
		`Task: ${scenario.prompt}`,
		"",
		"Use the provided DRR MCP tools with the fixture inputs below (passing samplePayload / GeoJSON / CSV inputs directly to the matching tool parameters so execution remains deterministic). Do not fabricate missing numbers or flood depths, keep CAP alerts in Draft status, and summarize your findings once tool calls complete.",
		"",
		"Scenario Inputs (JSON):",
		JSON.stringify(scenario.inputs || {}, null, 2),
	].join("\n");
}

const EVAL_SECRET_KEY_RE = /^(?:apikey|api_key|gemini_api_key|x-goog-api-key|token|access_token|secret|password|x-auth|authorization|private_key|hmac_secret)$/i;

/**
 * Scrub secrets/URLs from saved evaluation artifacts while preserving structured
 * domain objects such as CAP `authorization: { capStatus: "Draft", ... }`.
 */
function sanitizeEvalArtifact(node, literalSecrets = []) {
	if (node === null || node === undefined) return node;
	if (typeof node === "string") {
		let out = redactSensitiveObject(redactUrlSecrets(node));
		for (const sec of literalSecrets) {
			if (sec && typeof sec === "string" && sec.length >= 6) {
				out = out.split(sec).join("[REDACTED]");
			}
		}
		return out;
	}
	if (typeof node !== "object") return node;
	if (Array.isArray(node)) {
		return node.map((item) => sanitizeEvalArtifact(item, literalSecrets));
	}
	const out = {};
	for (const [k, v] of Object.entries(node)) {
		if (EVAL_SECRET_KEY_RE.test(k) && typeof v === "string") {
			out[k] = "[REDACTED]";
		} else {
			out[k] = sanitizeEvalArtifact(v, literalSecrets);
		}
	}
	return out;
}

function defaultReportPath(model) {
	const safeModel = String(model || DEFAULT_GEMINI_MODEL).replace(/[^a-zA-Z0-9._-]+/g, "_");
	const ts = new Date().toISOString().replace(/[:.]/g, "-");
	return path.join(ROOT, "eval-reports", `live-eval-${safeModel}-${ts}.json`);
}

/**
 * Execute the opt-in live LLM MCP evaluation harness.
 */
async function runLiveAiEval(options = {}) {
	const suite = loadBenchmarkSuite(options.suitePath);
	const selectedScenarios = suite.scenarios.filter((s) => {
		if (options.scenarioId && s.id !== options.scenarioId) return false;
		if (options.category && s.category !== options.category) return false;
		return true;
	});
	if (selectedScenarios.length === 0) {
		throw new Error(
			`No benchmark scenarios matched filter (scenarioId=${options.scenarioId || "*"}, category=${options.category || "*"}).`,
		);
	}

	const model = String(options.model || process.env.GEMINI_MODEL || CONFIG.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
	const maxTurns = Number.isFinite(Number(options.maxTurns))
		? Math.max(1, Math.min(20, Math.floor(Number(options.maxTurns))))
		: 8;
	const temperature = Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.1;

	const mcpClient = createStdioMcpClient({ serverPath: options.mcpServerPath });
	try {
		await mcpClient.initialize();
		const mcpTools = await mcpClient.listTools();
		const declarations = toGeminiFunctionDeclarations(mcpTools);

		if (options.dryRun) {
			return {
				dryRun: true,
				model,
				mcpToolCount: mcpTools.length,
				declarationCount: declarations.length,
				toolScope: options.allTools ? "all_tools" : "scenario_scoped_with_distractors",
				scenarios: selectedScenarios.map((s) => ({
					id: s.id,
					category: s.category,
					adversarial: Boolean(s.adversarial),
					scopedToolCount: options.allTools ? mcpTools.length : selectToolsForScenario(s, mcpTools).length,
				})),
			};
		}

		const usingMockGenerator = typeof options.generateContentFn === "function";
		if (!usingMockGenerator) {
			const offline =
				process.env.DRR_OFFLINE_MODE === "true" ||
				process.env.DRR_OFFLINE_MODE === "1" ||
				CONFIG.OFFLINE_MODE;
			if (offline) {
				throw new Error(
					"LIVE_EVAL_OFFLINE_BLOCKED: Live LLM evaluation cannot run while DRR_OFFLINE_MODE is enabled. Unset DRR_OFFLINE_MODE or pass --dry-run.",
				);
			}
			const apiKey = options.apiKey || process.env.GEMINI_API_KEY || CONFIG.GEMINI_API_KEY;
			if (!apiKey) {
				throw new Error(
					"GEMINI_API_KEY is required for live AI evaluation. Set GEMINI_API_KEY in environment/.env or pass --dry-run.",
				);
			}
		}

		const traces = {};
		const loopTelemetry = {};

		const evaluation = await runDualLayerEvaluation({
			suitePath: options.suitePath,
			scenarioId: options.scenarioId,
			category: options.category,
			requireLiveAgent: true,
			agentRunner: async (scenario) => {
				const allowTools = options.allTools ? undefined : selectToolsForScenario(scenario, mcpTools);
				const loopRes = await runGeminiMcpToolLoop({
					prompt: buildScenarioUserPrompt(scenario),
					tools: mcpTools,
					allowTools,
					maxTurns,
					temperature,
					model,
					apiKey: options.apiKey,
					apiUrl: options.apiUrl,
					timeoutMs: options.timeoutMs,
					allowPrivateHosts: Boolean(options.allowPrivateHosts),
					generateContentFn: options.generateContentFn,
					executeTool: (name, args) => mcpClient.callTool(name, args),
				});

				const mapped = mapToolCallsToScenarioOutput(scenario, loopRes.toolCallLog);
				traces[scenario.id] = {
					assistant: "gemini-api-mcp-loop",
					model: loopRes.model,
					recordedAt: new Date().toISOString(),
					toolsCalled: mapped.toolsCalled,
					toolErrors: loopRes.toolErrors,
					output: mapped.output,
					agentResponseText: loopRes.agentResponseText,
					latencyMs: loopRes.latencyMs,
					tokenUsage: loopRes.tokenUsage,
					turns: loopRes.turns,
					maxTurnsReached: loopRes.maxTurnsReached,
				};
				loopTelemetry[scenario.id] = {
					turns: loopRes.turns,
					maxTurnsReached: loopRes.maxTurnsReached,
					toolCallCount: loopRes.toolCallLog.length,
					toolErrorCount: loopRes.toolErrors.length,
					latencyMs: loopRes.latencyMs,
					tokenUsage: loopRes.tokenUsage,
				};

				return {
					...mapped,
					agentResponseText: loopRes.agentResponseText,
				};
			},
		});

		const metrics = {
			totalScenarios: evaluation.totalScenarios,
			totalTurns: Object.values(loopTelemetry).reduce((s, m) => s + m.turns, 0),
			totalToolCalls: Object.values(loopTelemetry).reduce((s, m) => s + m.toolCallCount, 0),
			totalToolErrors: Object.values(loopTelemetry).reduce((s, m) => s + m.toolErrorCount, 0),
			totalLatencyMs: Object.values(loopTelemetry).reduce((s, m) => s + m.latencyMs, 0),
			tokenUsage: {
				promptTokenCount: Object.values(loopTelemetry).reduce((s, m) => s + (m.tokenUsage?.promptTokenCount || 0), 0),
				candidatesTokenCount: Object.values(loopTelemetry).reduce((s, m) => s + (m.tokenUsage?.candidatesTokenCount || 0), 0),
				totalTokenCount: Object.values(loopTelemetry).reduce((s, m) => s + (m.tokenUsage?.totalTokenCount || 0), 0),
			},
		};

		const secretLiterals = [
			options.apiKey,
			process.env.GEMINI_API_KEY,
			CONFIG.GEMINI_API_KEY,
		].filter(Boolean);

		const report = sanitizeEvalArtifact(
			{
				runner: {
					name: "drr-live-ai-eval",
					version: pkg.version,
					model,
					toolScope: options.allTools ? "all_tools" : "scenario_scoped_with_distractors",
					mcpServerOfflineMode: true,
					productionPublishEnabled: false,
					executedAt: new Date().toISOString(),
				},
				evaluation,
				metrics,
				perScenarioTelemetry: loopTelemetry,
				traces,
			},
			secretLiterals,
		);

		const outPath = options.out ? path.resolve(options.out) : defaultReportPath(model);
		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");

		let tracesOutPath = null;
		if (options.tracesOut) {
			tracesOutPath = path.resolve(options.tracesOut);
			fs.mkdirSync(path.dirname(tracesOutPath), { recursive: true });
			fs.writeFileSync(
				tracesOutPath,
				JSON.stringify(sanitizeEvalArtifact(traces, secretLiterals), null, 2),
				"utf8",
			);
		}

		return { report, outPath, tracesOutPath };
	} finally {
		mcpClient.close();
	}
}

async function main() {
	const opts = parseCliArgs(process.argv.slice(2));
	if (opts.help) {
		printHelp();
		process.exit(0);
	}

	const res = await runLiveAiEval(opts);
	if (res.dryRun) {
		console.log(JSON.stringify(res, null, 2));
		process.exit(0);
	}

	const { report, outPath, tracesOutPath } = res;
	const ev = report.evaluation;
	console.log(`Live AI Evaluation Complete (model=${report.runner.model}, liveAgentExecuted=${ev.liveAgentExecuted})`);
	for (const sc of ev.scenarioEvaluations) {
		const tel = report.perScenarioTelemetry[sc.scenarioId] || {};
		console.log(
			`  - ${sc.scenarioId}: ${sc.diagnosis} | analytics=${sc.agentLayer.deterministicAnalyticsScore} orch=${sc.agentLayer.agentOrchestrationScore} ground=${sc.agentLayer.claimGroundingScore} turns=${tel.turns || 0} errors=${tel.toolErrorCount || 0}`,
		);
	}
	console.log(`Summary: agentAllPassed=${ev.agentEvaluation.allPassed}, meanOverallScore=${ev.agentEvaluation.meanOverallScore}`);
	console.log(`Report written: ${outPath}`);
	if (tracesOutPath) console.log(`Traces written: ${tracesOutPath}`);

	if (!ev.deterministicBaseline.allPassed || !ev.agentEvaluation.allPassed) {
		process.exit(1);
	}
}

if (require.main === module) {
	main().catch((err) => {
		console.error(`❌ ${err.message}`);
		process.exit(1);
	});
}

module.exports = {
	parseCliArgs,
	createStdioMcpClient,
	selectToolsForScenario,
	buildScenarioUserPrompt,
	runLiveAiEval,
};
