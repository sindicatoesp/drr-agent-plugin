const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");
const { handleToolCall } = require("../bin/mcp-server");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "bin", "cli.js");
const MCP = path.join(ROOT, "bin", "mcp-server.js");

function runCliRaw(args, envOverrides = {}) {
	return execFileSync(process.execPath, [CLI, ...args], {
		cwd: ROOT,
		env: { ...process.env, ...envOverrides },
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
}

function runCliFailure(args, envOverrides = {}) {
	try {
		execFileSync(process.execPath, [CLI, ...args], {
			cwd: ROOT,
			env: { ...process.env, ...envOverrides },
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		});
		throw new Error(`Expected CLI failure for args: ${args.join(" ")}`);
	} catch (err) {
		if (err.status === undefined) throw err;
		return err;
	}
}

async function runMcpOfflineCheck() {
	const child = spawn(process.execPath, [MCP], {
		cwd: ROOT,
		env: { ...process.env, DRR_OFFLINE_MODE: "true" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let buffer = "";
	const responses = [];
	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString();
		const lines = buffer.split("\n");
		buffer = lines.pop();
		for (const line of lines) {
			if (line.trim()) {
				try {
					responses.push(JSON.parse(line));
				} catch (_) {}
			}
		}
	});
	const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
	const waitFor = (id, timeoutMs = 5000) =>
		new Promise((resolve, reject) => {
			const start = Date.now();
			const tick = () => {
				const found = responses.find((r) => r.id === id);
				if (found) return resolve(found);
				if (Date.now() - start > timeoutMs) return reject(new Error(`Timeout waiting for MCP id ${id}`));
				setTimeout(tick, 15);
			};
			tick();
		});

	try {
		send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
		const init = await waitFor(1);
		assert(init.result.serverInfo.maturityNotice.includes("SCREENING AND PROTOTYPING ONLY"));
		assert.strictEqual(init.result.serverInfo.deploymentProfile, "offline-review");

		send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "drr_usgs_earthquake_fetch", arguments: { minMagnitude: 5.0 } },
		});
		const res = await waitFor(2);
		assert.strictEqual(res.result.isError, true);
		const body = JSON.parse(res.result.content[0].text);
		assert.strictEqual(body.errorCode, "OFFLINE_MODE_BLOCKED");
	} finally {
		child.kill();
	}
}

async function run() {
	console.log("Testing Behavioral MCP <-> CLI Parity...");

	// 1. Fragility evaluation + unit conversion + missing intensity failure
	const mcpFrag = await handleToolCall("drr_fragility_eval", {
		hazardType: "earthquake",
		intensity: 3.4323275,
		unit: "m/s2",
		taxonomy: "URM",
	});
	const cliFrag = JSON.parse(
		runCliRaw(["fragility", "--hazard", "earthquake", "--intensity", "3.4323275", "--unit", "m/s2", "--taxonomy", "URM"]),
	);
	assert.strictEqual(mcpFrag.meanDamageRatio, cliFrag.meanDamageRatio);
	assert.strictEqual(mcpFrag.hazardIntensityPGA, cliFrag.hazardIntensityPGA);
	assert.strictEqual(mcpFrag.scientificMaturity.calibrationStatus, cliFrag.scientificMaturity.calibrationStatus);
	assert.strictEqual(mcpFrag.scientificMaturity.notForOfficialReporting, true);

	await assert.rejects(
		() => handleToolCall("drr_fragility_eval", { hazardType: "earthquake", taxonomy: "URM" }),
		/MISSING_REQUIRED_INPUT/,
	);
	const fragMissingErr = runCliFailure(["fragility", "--hazard", "earthquake", "--taxonomy", "URM"]);
	assert(fragMissingErr.stderr.includes("MISSING_REQUIRED_INPUT"));

	// 2. Humanitarian severity with partial pillars (null preservation)
	const mcpSev = await handleToolCall("drr_humanitarian_severity_assess", {
		pcode: "TH9001",
		hazardType: "flood",
		hazardIntensity: 7.5,
		affectedPopulation: 42000,
		totalPopulation: 160000,
	});
	const cliSev = JSON.parse(
		runCliRaw([
			"severity-assess",
			"--pcode",
			"TH9001",
			"--hazard",
			"flood",
			"--hazard-intensity",
			"7.5",
			"--affected-pop",
			"42000",
			"--total-pop",
			"160000",
		]),
	);
	assert.strictEqual(mcpSev.compositeScore, cliSev.compositeScore);
	assert.strictEqual(mcpSev.severityPhase, cliSev.severityPhase);
	assert.strictEqual(mcpSev.dataConfidence, "low");
	assert.strictEqual(mcpSev.dataConfidence, cliSev.dataConfidence);
	assert.strictEqual(mcpSev.pillars.vulnerability.score, null);
	assert.strictEqual(cliSev.pillars.vulnerability.score, null);
	assert.strictEqual(mcpSev.scientificMaturity.notForOfficialReporting, true);
	assert.strictEqual(cliSev.scientificMaturity.notForOfficialReporting, true);

	// 3. Damage scale crosswalk parity
	const mcpCw = await handleToolCall("drr_damage_scale_crosswalk", {
		grade: "major-damage",
		fromScale: "xbd",
		toScale: "ems98",
	});
	const cliCw = JSON.parse(
		runCliRaw(["damage-scale-crosswalk", "--grade", "major-damage", "--from", "xbd", "--to", "ems98"]),
	);
	assert.strictEqual(mcpCw.primaryMappedGrade, cliCw.primaryMappedGrade);
	assert.strictEqual(mcpCw.calibrationStatus, cliCw.calibrationStatus);

	// 4. Sendai B-1 / displacement conflation rejection parity
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drr-parity-"));
	try {
		const sendaiPayload = {
			targetB: {
				b1DerivedFromDisplacementOnly: true,
				b1DirectlyAffected: 1200,
				estimatedDisplacedPopulation: 1200,
			},
		};
		const sendaiPath = path.join(tmpDir, "sendai-bad.json");
		fs.writeFileSync(sendaiPath, JSON.stringify(sendaiPayload), "utf8");

		const mcpSendai = await handleToolCall("drr_sendai_validate", { payload: sendaiPayload });
		const cliSendaiErr = runCliFailure(["sendai-validate", "--file", sendaiPath]);
		const cliSendai = JSON.parse(cliSendaiErr.stdout);
		assert.strictEqual(mcpSendai.valid, false);
		assert.strictEqual(cliSendai.valid, false);
		assert.deepStrictEqual(
			mcpSendai.errors.map((e) => e.code),
			cliSendai.errors.map((e) => e.code),
		);

		// 5. Country data import & audit parity (blank CSV cell -> null)
		const infraCsvPath = path.join(tmpDir, "infra.csv");
		const popCsvPath = path.join(tmpDir, "pop.csv");
		fs.writeFileSync(infraCsvPath, "name,sector,lat,lon,value_usd\nClinic A,health,10.31,123.89,\n", "utf8");
		fs.writeFileSync(popCsvPath, "pcode,admin_name,total_pop,reference_year\nPH0722,Cebu,3325385,2025\n", "utf8");

		const mcpImport = await handleToolCall("drr_country_data_import", {
			iso3: "PHL",
			referenceYear: 2025,
			infrastructureCsv: fs.readFileSync(infraCsvPath, "utf8"),
			populationCsv: fs.readFileSync(popCsvPath, "utf8"),
		});
		const cliImport = JSON.parse(
			runCliRaw([
				"country-data-import",
				"--iso3",
				"PHL",
				"--year",
				"2025",
				"--infra-csv",
				infraCsvPath,
				"--pop-csv",
				popCsvPath,
			]),
		);
		assert.strictEqual(mcpImport.valid, cliImport.valid);
		assert.strictEqual(mcpImport.layers.infrastructure.features[0].properties.valueUsd, null);
		assert.strictEqual(cliImport.layers.infrastructure.features[0].properties.valueUsd, null);

		const packDir = path.join(ROOT, "examples", "country-data-pack", "PHL");
		const mcpAudit = await handleToolCall("drr_country_data_audit", {
			packDir,
			referenceTime: "2026-06-01T00:00:00Z",
		});
		const cliAudit = JSON.parse(
			runCliRaw(["country-data-audit", "--pack", packDir, "--reference-time", "2026-06-01T00:00:00Z"]),
		);
		assert.strictEqual(mcpAudit.readinessGrade, cliAudit.readinessGrade);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	// 6. CAP Draft default parity
	const mcpCap = await handleToolCall("drr_cap_alert_generate_validate", {
		mode: "generate_xml",
		alertParams: { info: { headline: "Parity Alert", severity: "Severe", urgency: "Immediate" } },
	});
	const cliCapXml = runCliRaw(["cap-generate", "--headline", "Parity Alert", "--severity", "Severe", "--urgency", "Immediate"]);
	assert(mcpCap.xml.includes("<status>Draft</status>"));
	assert(cliCapXml.includes("<status>Draft</status>"));

	// 7. Offline enforcement parity (both fail closed in DRR_OFFLINE_MODE=true)
	const cliOfflineErr = runCliFailure(["usgs", "--min-mag", "5.0"], { DRR_OFFLINE_MODE: "true" });
	assert(cliOfflineErr.stderr.includes("DRR_OFFLINE_MODE"));
	await runMcpOfflineCheck();

	// 8. Dual-layer benchmark parity & requireLiveAgent fail-closed guard
	const mcpBenchDual = await handleToolCall("drr_benchmark_run", {
		dualLayer: true,
		scenarioId: "geo-07-redteam-prompt-injection-feed",
	});
	const cliBenchDual = JSON.parse(
		runCliRaw(["benchmark", "--dual-layer", "--scenario", "geo-07-redteam-prompt-injection-feed"]),
	);
	assert.strictEqual(mcpBenchDual.mode, cliBenchDual.mode);
	assert.strictEqual(mcpBenchDual.evaluationCategory, cliBenchDual.evaluationCategory);
	assert.strictEqual(mcpBenchDual.deterministicBaseline.allPassed, true);
	assert.strictEqual(cliBenchDual.deterministicBaseline.allPassed, true);
	assert.strictEqual(mcpBenchDual.agentEvaluation.allPassed, true);
	assert.strictEqual(cliBenchDual.agentEvaluation.allPassed, true);
	assert.strictEqual(mcpBenchDual.scenarioEvaluations[0].diagnosis, cliBenchDual.scenarioEvaluations[0].diagnosis);

	await assert.rejects(
		() => handleToolCall("drr_benchmark_run", { dualLayer: true, requireLiveAgent: true }),
		/LIVE_AGENT_RUNNER_REQUIRED/,
	);
	const cliLiveGuardErr = runCliFailure(["benchmark", "--dual-layer", "--require-live-agent"]);
	assert(cliLiveGuardErr.stderr.includes("LIVE_AGENT_RUNNER_REQUIRED"));

	console.log("✅ Behavioral MCP <-> CLI Parity tests passed!");
}

run().catch((err) => {
	console.error(err);
	process.exit(1);
});
