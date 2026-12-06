const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { runDpgAudit } = require("../scripts/dpg-audit");
const { detectAndRedactPii } = require("../lib/security");
const {
	FileCasStateStore,
	exportLedgerState,
	purgeLedgerState,
	createEmptyLedgerState,
} = require("../lib/state-store");

console.log("Testing Digital Public Goods (DPG) Standard Compliance, PII Redaction & Data Portability...");

// 1. Automated 9-indicator DPG Standard audit
const audit = runDpgAudit();
assert.strictEqual(
	audit.valid,
	true,
	`DPG audit failed: ${JSON.stringify(audit.checks.filter((c) => !c.passed), null, 2)}`,
);
assert.strictEqual(audit.totalChecks, 11, "Expected 11 DPG indicator checks (1..8, 9A, 9B, 9C)");
assert.strictEqual(audit.passedCount, 11);

// 2. Indicator 7 & 9A: Incidental PII detection and redaction (preserving institutional emails)
const piiInput = {
	note: "Contact citizen jane.doe@gmail.com or +1 (555) 234-5678, ID 123-45-6789; official desk eoc@ndma.gov",
	nested: {
		personal: "user@example.com",
		agency: "alerts@undrr.org",
	},
};
const piiRes = detectAndRedactPii(piiInput);
assert.strictEqual(piiRes.piiDetectedCount, 4, `Expected 4 PII redactions, got ${piiRes.piiDetectedCount}`);
assert(piiRes.sanitized.note.includes("[REDACTED_EMAIL]"));
assert(piiRes.sanitized.note.includes("[REDACTED_PHONE]"));
assert(piiRes.sanitized.note.includes("[REDACTED_ID]"));
assert(piiRes.sanitized.note.includes("eoc@ndma.gov"), "Institutional .gov email should be preserved by default");
assert(piiRes.sanitized.nested.agency === "alerts@undrr.org", "Institutional .org email should be preserved by default");
assert(piiRes.sanitized.nested.personal === "[REDACTED_EMAIL]");

// Strict mode redacts all emails including institutional ones
const strictPii = detectAndRedactPii("eoc@ndma.gov", { preserveInstitutionalEmails: false });
assert.strictEqual(strictPii.sanitized, "[REDACTED_EMAIL]");
assert.strictEqual(strictPii.piiDetectedCount, 1);

// 3. Indicator 6: Non-proprietary state export (JSON, GeoJSON, CSV) with secret & PII redaction
const sampleState = createEmptyLedgerState("test-dpg");
sampleState.events["usgs::us12345"] = {
	sourceId: "usgs",
	externalEventId: "us12345",
	hazardType: "earthquake",
	alertLevel: "Orange",
	magnitude: 6.4,
	country: "Nepal",
	lat: 27.7,
	lon: 85.3,
	apiKey: "super-secret-token-xyz",
	operatorNote: "Reported by witness john.smith@yahoo.com",
	updatedAt: "2026-11-23T00:00:00+00:00",
};

const jsonExp = exportLedgerState(sampleState, { format: "json", scopeId: "test-dpg" });
assert.strictEqual(jsonExp.mimeType, "application/json");
const parsedJson = JSON.parse(jsonExp.content);
assert.strictEqual(parsedJson.dpgExportManifest.piiExcluded, true);
assert.strictEqual(parsedJson.dpgExportManifest.counts.events, 1);
assert(!jsonExp.content.includes("super-secret-token-xyz"), "Export must redact secrets");
assert(!jsonExp.content.includes("john.smith@yahoo.com"), "Export must redact incidental personal emails");

const geoExp = exportLedgerState(sampleState, { format: "geojson", scopeId: "test-dpg" });
assert.strictEqual(geoExp.mimeType, "application/geo+json");
const parsedGeo = JSON.parse(geoExp.content);
assert.strictEqual(parsedGeo.type, "FeatureCollection");
assert.strictEqual(parsedGeo.features.length, 1);
assert.deepStrictEqual(parsedGeo.features[0].geometry, { type: "Point", coordinates: [85.3, 27.7] });

const csvExp = exportLedgerState(sampleState, { format: "csv", scopeId: "test-dpg" });
assert.strictEqual(csvExp.mimeType, "text/csv");
assert(csvExp.content.includes("eventKey,sourceId,externalEventId"));
assert(csvExp.content.includes("usgs::us12345,usgs,us12345,earthquake,Orange,6.4,Nepal,27.7,85.3"));

// Reject unsupported proprietary formats
assert.throws(() => exportLedgerState(sampleState, { format: "xlsx" }), /UNSUPPORTED_EXPORT_FORMAT/);

// 4. Indicator 7 & 9A: Privacy-by-Design Retention Pruning & Full Erasure (purgeLedgerState + CLI)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drr-dpg-test-"));
try {
	const store = new FileCasStateStore({ storageDir: tmpDir, scopeId: "dpg-scope", retentionPolicy: "minimal-7d" });
	const ledgerFile = "ledger-dpg-scope-v1.json";
	const stateWithExpired = createEmptyLedgerState("dpg-scope");
	stateWithExpired.events["gdacs::FL-1"] = {
		sourceId: "gdacs",
		externalEventId: "FL-1",
		hazardType: "flood",
		alertLevel: "Red",
		lat: 7.0,
		lon: 100.45,
	};
	stateWithExpired.rawSnapshots["snap-old"] = {
		snapshotId: "snap-old",
		expiresAt: "2020-01-01T00:00:00+00:00",
	};
	stateWithExpired.rawSnapshots["snap-fresh"] = {
		snapshotId: "snap-fresh",
		expiresAt: "2099-01-01T00:00:00+00:00",
	};
	fs.writeFileSync(path.join(tmpDir, ledgerFile), JSON.stringify(stateWithExpired, null, 2), "utf8");
	fs.writeFileSync(
		path.join(tmpDir, "pointer-dpg-scope.json"),
		JSON.stringify({ scopeId: "dpg-scope", ledgerFile, stateVersion: 1 }, null, 2),
		"utf8",
	);
	assert(store.scopeId === "dpg-scope");

	// CLI export test
	const cliPath = path.join(__dirname, "..", "scripts", "dpg-data-portability.js");
	const cliGeoJson = execFileSync(
		process.execPath,
		[cliPath, "export", "--dir", tmpDir, "--scope", "dpg-scope", "--format", "geojson"],
		{ encoding: "utf8" },
	);
	const cliParsed = JSON.parse(cliGeoJson);
	assert.strictEqual(cliParsed.type, "FeatureCollection");
	assert.strictEqual(cliParsed.features.length, 1);

	// Expired snapshot pruning
	const pruneRes = purgeLedgerState(tmpDir, { mode: "expired", scopeId: "dpg-scope" });
	assert.strictEqual(pruneRes.purged, true);
	assert.strictEqual(pruneRes.prunedSnapshots, 1, "Expected 1 expired snapshot pruned");
	const afterPrune = JSON.parse(fs.readFileSync(path.join(tmpDir, ledgerFile), "utf8"));
	assert.strictEqual(afterPrune.rawSnapshots["snap-old"], undefined);
	assert(afterPrune.rawSnapshots["snap-fresh"], "Non-expired snapshot must be preserved");

	// Full erasure must fail without confirm: true
	assert.throws(() => purgeLedgerState(tmpDir, { mode: "all", scopeId: "dpg-scope" }), /CONFIRMATION_REQUIRED/);

	// Confirmed full erasure via CLI
	const cliPurge = execFileSync(
		process.execPath,
		[cliPath, "purge", "--dir", tmpDir, "--scope", "dpg-scope", "--mode", "all", "--confirm"],
		{ encoding: "utf8" },
	);
	const purgeParsed = JSON.parse(cliPurge);
	assert.strictEqual(purgeParsed.purged, true);
	assert(purgeParsed.removedFiles.length >= 2, "Expected ledger and pointer files to be erased");
	assert.strictEqual(fs.existsSync(path.join(tmpDir, "pointer-dpg-scope.json")), false);
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 5. End-to-end FileCasStateStore portability & purge test (objects/ layout + multi-scope safety)
async function runRealCasPortabilityTest() {
	const casDir = fs.mkdtempSync(path.join(os.tmpdir(), "drr-cas-dpg-test-"));
	try {
		const storeReal = new FileCasStateStore({
			storageDir: casDir,
			scopeId: "real-cas-scope",
			retentionPolicy: "minimal-7d",
		});
		const storeOther = new FileCasStateStore({
			storageDir: casDir,
			scopeId: "other-scope",
			retentionPolicy: "minimal-7d",
		});

		const nowMs = Date.parse("2026-12-01T00:00:00Z");
		const pastCommitMs = Date.parse("2020-01-01T00:00:00Z");

		// Commit an expired snapshot (2020-01-01, expires 2020-01-08) and a fresh snapshot (2020-01-02, expires 2020-01-09)
		const lease1 = await storeReal.acquireLease({ ownerId: "w1", nowFn: () => pastCommitMs });
		assert.strictEqual(lease1.acquired, true);
		await storeReal.commitRunTransaction({
			ownerId: "w1",
			fencingToken: lease1.lease.fencingToken,
			nowFn: () => pastCommitMs,
			runRecord: {
				runId: "run_old",
				status: "success",
				scopeId: "real-cas-scope",
				commitSha: "abc1234",
				configHash: "sha256:test",
				startedAt: "2020-01-01T00:00:00+00:00",
			},
			normalizedEvents: [
				{ source: "usgs", externalId: "us_cas_1", hazardType: "earthquake", magnitude: 6.1, lat: 14.5, lon: 121.0 },
			],
			rawSnapshots: [{ sourceId: "usgs", payload: { old: true } }],
		});
		await storeReal.releaseLease({ ownerId: "w1", fencingToken: lease1.lease.fencingToken, nowFn: () => pastCommitMs + 1000 });
		const day2Ms = Date.parse("2020-01-02T00:00:00Z");
		const lease2 = await storeReal.acquireLease({ ownerId: "w1", nowFn: () => day2Ms });
		assert.strictEqual(lease2.acquired, true);
		await storeReal.commitRunTransaction({
			ownerId: "w1",
			fencingToken: lease2.lease.fencingToken,
			nowFn: () => day2Ms,
			runRecord: {
				runId: "run_fresh",
				status: "success",
				scopeId: "real-cas-scope",
				commitSha: "abc1234",
				configHash: "sha256:test",
				startedAt: "2020-01-02T00:00:00+00:00",
			},
			rawSnapshots: [{ sourceId: "gdacs", payload: { fresh: true } }],
		});
		await storeReal.releaseLease({ ownerId: "w1", fencingToken: lease2.lease.fencingToken, nowFn: () => day2Ms + 1000 });

		// Commit other-scope to ensure purge mode: "all" is strictly scoped
		const leaseOther = await storeOther.acquireLease({ ownerId: "w_other", nowFn: () => nowMs });
		await storeOther.commitRunTransaction({
			ownerId: "w_other",
			fencingToken: leaseOther.lease.fencingToken,
			nowFn: () => nowMs,
			runRecord: {
				runId: "run_other",
				status: "success",
				scopeId: "other-scope",
				commitSha: "abc1234",
				configHash: "sha256:test",
				startedAt: "2026-12-01T00:00:00+00:00",
			},
			normalizedEvents: [{ source: "usgs", externalId: "us_other_1", hazardType: "earthquake", magnitude: 5.5 }],
		});
		await storeOther.releaseLease({ ownerId: "w_other", fencingToken: leaseOther.lease.fencingToken, nowFn: () => nowMs });

		// CLI export on real FileCasStateStore directory
		const cliPath = path.join(__dirname, "..", "scripts", "dpg-data-portability.js");
		const exportedJson = execFileSync(
			process.execPath,
			[cliPath, "export", "--dir", casDir, "--scope", "real-cas-scope", "--format", "json"],
			{ encoding: "utf8" },
		);
		const exportedParsed = JSON.parse(exportedJson);
		assert.strictEqual(exportedParsed.dpgExportManifest.counts.events, 1, "CLI export must read FileCasStateStore objectFile");
		assert(exportedParsed.data.events["usgs::us_cas_1"], "Exported JSON must include committed event");

		// Expired snapshot pruning on real FileCasStateStore (recomputes pointer sha256)
		const pruneRes = purgeLedgerState(casDir, {
			mode: "expired",
			scopeId: "real-cas-scope",
			nowMs: Date.parse("2020-01-08T12:00:00Z"),
		});
		assert.strictEqual(pruneRes.prunedSnapshots, 1, "Expected 1 expired snapshot pruned from FileCasStateStore");
		const reloaded = await storeReal.loadState();
		assert.strictEqual(Object.keys(reloaded.state.rawSnapshots).length, 1, "Fresh snapshot must survive and SHA-256 must verify");

		// Full erasure of real-cas-scope must remove its objects/ files without touching other-scope
		const purgeAll = purgeLedgerState(casDir, { mode: "all", scopeId: "real-cas-scope", confirm: true });
		assert.strictEqual(purgeAll.purged, true);
		assert(purgeAll.removedFiles.some((f) => f.startsWith("objects/")), "Full purge must remove scope object files");
		const otherLoaded = await storeOther.loadState();
		assert(otherLoaded.state.events["usgs::us_other_1"], "Other scope state must remain completely intact");
	} finally {
		fs.rmSync(casDir, { recursive: true, force: true });
	}
}

runRealCasPortabilityTest()
	.then(() => {
		console.log("✅ Digital Public Goods (DPG) Standard compliance, PII redaction & data portability tests passed!");
	})
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
