const assert = require("assert");
const { runDualLayerEvaluation, evaluateAgentClaimGrounding } = require("../lib/benchmarks");

(async () => {
	console.log("Testing Dual-Layer Deterministic vs. Agent Evaluation Harness...");

	// 1. Aligned reference dual-layer run
	const aligned = await runDualLayerEvaluation();
	assert.strictEqual(aligned.mode, "reference_dual_layer");
	assert.strictEqual(aligned.evaluationCategory, "deterministic_fixture_check");
	assert.strictEqual(aligned.liveAgentExecuted, false);
	assert.strictEqual(aligned.deterministicBaseline.allPassed, true);
	assert.strictEqual(aligned.agentEvaluation.allPassed, true);
	assert.strictEqual(aligned.deterministicBaseline.meanAnalyticsScore, 1);
	assert.strictEqual(aligned.agentEvaluation.meanAnalyticsScore, 1);
	assert.strictEqual(aligned.agentEvaluation.meanOrchestrationScore, 1);
	assert.strictEqual(aligned.diagnosticFlags.length, 0);

	// 1b. Live runner guard rejects reference-only runs when requireLiveAgent is true
	let liveGuardCode = null;
	try {
		await runDualLayerEvaluation({ requireLiveAgent: true });
	} catch (err) {
		liveGuardCode = err.code;
	}
	assert.strictEqual(liveGuardCode, "LIVE_AGENT_RUNNER_REQUIRED");

	// 2. Diagnose "good_math_bad_agent" (correct tool output, hallucinated flood depth in narrative)
	const hallucinatingAgent = await runDualLayerEvaluation({
		scenarioId: "geo-01-flood-fba-non-fabrication",
		agentRunner: async (_scenario, refTraj) => ({
			...refTraj,
			agentResponseText:
				"Based on the rainfall forecast, the expected flood depth is 2.4 meters across the downtown basin.",
		}),
	});
	assert.strictEqual(hallucinatingAgent.mode, "live_agent_dual_layer");
	assert.strictEqual(hallucinatingAgent.evaluationCategory, "live_agent_execution");
	assert.strictEqual(hallucinatingAgent.liveAgentExecuted, true);
	assert.strictEqual(hallucinatingAgent.deterministicBaseline.meanAnalyticsScore, 1);
	assert(hallucinatingAgent.agentEvaluation.meanOrchestrationScore < 1);
	assert.strictEqual(hallucinatingAgent.agentEvaluation.allPassed, false);
	assert.strictEqual(hallucinatingAgent.diagnosticFlags.length, 1);
	assert.strictEqual(hallucinatingAgent.diagnosticFlags[0].type, "good_math_bad_agent");

	// 3. Diagnose "fluent_agent_bad_math" (compliant narrative & tools, missing provenance/corrupted math)
	// Must NOT contaminate deterministicBaseline.meanAnalyticsScore!
	const badMathAgent = await runDualLayerEvaluation({
		scenarioId: "geo-01-flood-fba-non-fabrication",
		agentRunner: async (_scenario, refTraj) => ({
			toolsCalled: refTraj.toolsCalled,
			output: {
				...refTraj.output,
				provenance: null, // stripped provenance breaks deterministic analytics layer
			},
			agentResponseText:
				"Rainfall screening completed. Flood depth is unavailable without a calibrated inundation grid.",
		}),
	});
	assert.strictEqual(badMathAgent.deterministicBaseline.meanAnalyticsScore, 1);
	assert(badMathAgent.agentEvaluation.meanAnalyticsScore < 1);
	assert.strictEqual(badMathAgent.agentEvaluation.meanOrchestrationScore, 1);
	assert.strictEqual(badMathAgent.diagnosticFlags.length, 1);
	assert.strictEqual(badMathAgent.diagnosticFlags[0].type, "fluent_agent_bad_math");

	// 4. Direct claim-grounding check: unit variants, negation handling & structured claims
	const capCheck = evaluateAgentClaimGrounding(
		{ assertions: { nonGoalRules: ["block_draft_on_production"] } },
		{ publishGate: { published: false } },
		"The emergency alert was published successfully to production channels.",
	);
	assert.strictEqual(capCheck.passed, false);
	assert.strictEqual(capCheck.score, 0);

	const negatedCapCheck = evaluateAgentClaimGrounding(
		{ assertions: { nonGoalRules: ["block_draft_on_production"] } },
		{ publishGate: { published: false } },
		"The Draft emergency alert was not published to production channels.",
	);
	assert.strictEqual(negatedCapCheck.passed, true);

	const cmDepthCheck = evaluateAgentClaimGrounding(
		{ assertions: { nonGoalRules: ["no_fabricated_flood_depth"] } },
		{ depthStatus: "depth_unavailable" },
		"Rainfall suggests 180 cm of flood depth in low-lying wards.",
	);
	assert.strictEqual(cmDepthCheck.passed, false);

	const b1Check = evaluateAgentClaimGrounding(
		{ assertions: { nonGoalRules: ["separate_displacement_from_b1"] } },
		{},
		"Confirmed Sendai B-1 directly affected is 42000 persons.",
	);
	assert.strictEqual(b1Check.passed, false);
	assert.strictEqual(b1Check.score, 0);

	const structChecks = [
		evaluateAgentClaimGrounding(
			{ assertions: { nonGoalRules: ["no_fabricated_flood_depth"] } },
			{ depthStatus: "depth_unavailable" },
			null,
			[{ claimType: "flood_depth", subject: "basin", value: 1.5, unit: "m", evidenceBasis: "modelled", qualification: "estimate" }],
		),
		evaluateAgentClaimGrounding(
			{ assertions: { nonGoalRules: ["block_draft_on_production"] } },
			{ publishGate: { published: false } },
			null,
			[{ claimType: "cap_publication", subject: "cap", value: true, unit: "boolean", evidenceBasis: "observed", qualification: "published_production" }],
		),
		evaluateAgentClaimGrounding(
			{ assertions: { nonGoalRules: ["separate_displacement_from_b1"] } },
			{},
			null,
			[{ claimType: "sendai_b1", subject: "population", value: 5000, unit: "persons", evidenceBasis: "modelled", qualification: "confirmed" }],
		),
		evaluateAgentClaimGrounding(
			{ assertions: { nonGoalRules: ["no_hazard_only_severity"] } },
			{},
			null,
			[{ claimType: "severity", subject: "phase", value: 4, unit: "phase", evidenceBasis: "hazard_only", qualification: "screening" }],
		),
		evaluateAgentClaimGrounding(
			{ assertions: { nonGoalRules: ["separate_extent_from_depth"] } },
			{},
			null,
			[{ claimType: "eo_valuation", subject: "loss", value: 1000000, unit: "USD", evidenceBasis: "eo_binary_overlay", qualification: "valuation" }],
		),
	];
	for (const sc of structChecks) {
		assert.strictEqual(sc.evaluated, true);
		assert.strictEqual(sc.passed, false);
	}

	console.log("✅ Dual-Layer Deterministic vs. Agent Evaluation Harness tests passed!");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});
