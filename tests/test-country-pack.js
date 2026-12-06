const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
	parseCsvText,
	importCountryDataPack,
	loadCountryDataPack,
	resolveBaselineLayer,
	registerCountryPackFragilityOverrides,
	auditCountryDataPack,
} = require("../lib/country-pack");
const { registerLocalMethod, unregisterLocalMethod, getRegisteredMethod } = require("../lib/registry");
const { evaluateSeismicFragility } = require("../lib/fragility");
const { processQualifyingEvent } = require("../lib/monitor");

console.log("Testing Country Baseline Data Pack (CSV Import, Precedence, Local Calibration & Readiness Audit)...");

const PHL_PACK_DIR = path.join(__dirname, "..", "examples", "country-data-pack", "PHL");

async function runTests() {
	// 1. RFC 4180 CSV parser preserving missing/N/A as null (never 0)
	const parsedCsv = parseCsvText(
		'name,sector,lat,lon,value_usd,capacity\n"Central Hospital, Main",health,10.3,123.9,,N/A\nSchool A,education,10.31,123.88,500000,1200\n',
	);
	assert.strictEqual(parsedCsv.rows.length, 2);
	assert.strictEqual(parsedCsv.rows[0].name, "Central Hospital, Main");
	assert.strictEqual(parsedCsv.rows[0].value_usd, null);
	assert.strictEqual(parsedCsv.rows[0].capacity, null);

	// 2. Import CSV + GeoJSON with invalid coord warning, unmatched P-code warning, and null preservation
	const boundariesSample = JSON.parse(fs.readFileSync(path.join(PHL_PACK_DIR, "boundaries.geojson"), "utf8"));
	const imported = importCountryDataPack({
		iso3: "PHL",
		countryName: "Philippines",
		custodianAgency: "OCD / PSA / PHIVOLCS",
		referenceYear: 2025,
		infrastructureCsv: [
			"id,name,sector,lat,lon,capacity,value_usd,taxonomy",
			"a1,District Hospital,health,10.31,123.89,500,,C2",
			"a2,Bad Row,water,999,123.9,100,1000,C2",
		].join("\n"),
		populationCsv: [
			"pcode,admin_name,total_pop,vulnerable_pop,reference_year",
			"PH0722,Cebu,3325385,485000,2025",
			"PH9999,Unknown Municipality,10000,,2025",
		].join("\n"),
		boundariesGeoJSON: boundariesSample,
	});

	assert.strictEqual(imported.valid, true);
	assert.strictEqual(imported.layers.infrastructure.features.length, 1, "Invalid coordinate row must be skipped");
	assert.strictEqual(imported.layers.infrastructure.features[0].properties.valueUsd, null, "Blank value_usd must remain null");
	assert.strictEqual(imported.layers.infrastructure.features[0].properties.sendaiTargetC, undefined);
	assert.strictEqual(imported.layers.infrastructure.features[0].properties.sendaiSector, "C-5");
	assert(imported.warnings.some((w) => w.code === "INVALID_COORDINATE_ROW"));
	assert(imported.warnings.some((w) => w.code === "UNMATCHED_POPULATION_PCODES"));
	assert.strictEqual(imported.pcodeJoinSummary.matchedPcodes, 1);
	assert.deepStrictEqual(imported.pcodeJoinSummary.unmatchedPopulationPcodes, ["PH9999"]);

	// 3. Round-trip writeFiles -> loadCountryDataPack -> SHA-256 verification -> cleanup
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drr-country-pack-"));
	try {
		const written = importCountryDataPack({
			iso3: "PHL",
			countryName: "Philippines",
			custodianAgency: "Test Municipal DRRMO",
			referenceYear: 2025,
			infrastructureCsvFile: path.join(PHL_PACK_DIR, "infrastructure.csv"),
			populationCsvFile: path.join(PHL_PACK_DIR, "population.csv"),
			boundariesGeoJSON: boundariesSample,
			fragilityOverridesFile: path.join(PHL_PACK_DIR, "fragility-overrides.json"),
			outputDir: tmpDir,
			writeFiles: true,
		});
		assert.strictEqual(written.filesWritten.length, 5);

		const loaded = loadCountryDataPack(tmpDir, { referenceTime: "2026-12-05T00:00:00Z" });
		assert.strictEqual(loaded.valid, true);
		assert.strictEqual(loaded.integrityChecks.infrastructure.verified, true);
		assert.strictEqual(loaded.integrityChecks.population.verified, true);
		assert.strictEqual(loaded.integrityChecks.boundaries.verified, true);
		assert.strictEqual(loaded.integrityChecks.fragilityOverrides.verified, true);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	// 4. Path-traversal protection inside loadCountryDataPack
	const traversalDir = fs.mkdtempSync(path.join(os.tmpdir(), "drr-traversal-"));
	try {
		fs.writeFileSync(
			path.join(traversalDir, "manifest.json"),
			JSON.stringify({
				iso3: "PHL",
				layers: { infrastructure: { file: "../../etc/passwd" } },
			}),
			"utf8",
		);
		assert.throws(() => loadCountryDataPack(traversalDir), /PATH_TRAVERSAL_BLOCKED/);
	} finally {
		fs.rmSync(traversalDir, { recursive: true, force: true });
	}

	// 5. Audit bundled PHL Country Pack (production_ready) vs. degraded/stale pack
	const phlAudit = auditCountryDataPack(PHL_PACK_DIR, { referenceTime: "2026-06-01T00:00:00Z" });
	assert.strictEqual(phlAudit.iso3, "PHL");
	assert.strictEqual(phlAudit.readinessGrade, "production_ready");
	assert(phlAudit.overallScore >= 85, `Expected overallScore >= 85, got ${phlAudit.overallScore}`);
	assert.strictEqual(phlAudit.dimensions.infrastructure.coveredSectorCount, 9);
	assert.deepStrictEqual(phlAudit.dimensions.infrastructure.blindSpotSectors, []);
	assert.strictEqual(phlAudit.dimensions.vulnerabilityCalibration.productionStatus, "calibrated_local");

	const degradedPack = importCountryDataPack({
		iso3: "PHL",
		referenceYear: 2015,
		infrastructureCsv: "name,sector,lat,lon\nClinic 1,health,10.31,123.89\n",
		populationCsv: "pcode,admin_name,total_pop,reference_year\nPH0722,Cebu,3000000,2015\n",
		boundariesGeoJSON: boundariesSample,
	});
	const degradedAudit = auditCountryDataPack(degradedPack, { referenceTime: "2026-12-05T00:00:00Z" });
	assert(degradedAudit.dimensions.infrastructure.blindSpotSectors.length === 8);
	assert.strictEqual(degradedAudit.dimensions.population.freshnessStatus, "stale");
	assert.strictEqual(degradedAudit.dimensions.vulnerabilityCalibration.productionStatus, "illustrative_baseline_fallback");
	assert(degradedAudit.recommendations.length >= 4);

	// 6. Local calibrated fragility registration unlocks mode: 'production', while built-in illustrative stays blocked
	const localMethodId = "fragility.seismic.phl_cebu_calibrated_v1";
	try {
		assert.throws(
			() =>
				registerLocalMethod({
					id: "fragility.seismic.gem_hazus_baseline",
					version: "1.0",
					reference: "Attempted override",
					geography: "PHL",
					inputUnit: "g",
					validRange: { minExclusive: 0, max: 2 },
					calibrationEvidence: "test",
					productionStatus: "calibrated_local",
				}),
			/CANNOT_OVERRIDE_BUILTIN_METHOD/,
		);

		assert.throws(
			() => evaluateSeismicFragility("C2", 0.35, { mode: "production" }),
			/ILLUSTRATIVE_METHOD_BLOCKED_IN_PRODUCTION/,
		);

		const overrides = JSON.parse(fs.readFileSync(path.join(PHL_PACK_DIR, "fragility-overrides.json"), "utf8"));
		const regOut = registerCountryPackFragilityOverrides(overrides);
		assert.deepStrictEqual(regOut.registeredIds, [localMethodId]);
		assert.ok(getRegisteredMethod(localMethodId));

		const prodEval = evaluateSeismicFragility("C2", 0.35, {
			methodId: localMethodId,
			mode: "production",
		});
		assert.strictEqual(prodEval.method.id, localMethodId);
		assert.strictEqual(prodEval.method.productionStatus, "calibrated_local");
		assert(prodEval.meanDamageRatio > 0);
	} finally {
		unregisterLocalMethod(localMethodId);
	}

	// 7. Monitor authority-first precedence cascade (national_local_pack prioritized over fallback)
	const alertsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "drr-monitor-pack-"));
	try {
		const monitorPack = loadCountryDataPack(PHL_PACK_DIR, { referenceTime: "2026-06-01T00:00:00Z" });
		const mockEvent = {
			id: "eq_phl_cebu_test",
			source: "USGS",
			eventType: "EQ",
			hazardType: "earthquake",
			title: "M6.5 Cebu Test Earthquake",
			place: "Cebu, Philippines",
			country: "Philippines",
			magnitude: 6.5,
			mmi: 7.2,
			coordinates: [123.90, 10.31],
			time: "2026-06-01T00:00:00Z",
		};
		const monitorRes = await processQualifyingEvent(
			mockEvent,
			{
				outputDirectory: alertsTmp,
				countryPackDir: PHL_PACK_DIR,
				reportPolicy: { minReportAlertLevel: "Yellow", writeFullPackageOnYellow: false },
				enrichment: { autoOsmInterimInfra: false, autoHdxPolygonPop: true, autoHdxCatalogDiscovery: false },
			},
			{ readOnly: true, writeLocalArtifacts: false, mock: true },
		);

		assert.strictEqual(monitorRes.baselineDataProvenance.infrastructure.dataSourceTier, "national_local_pack");
		assert.strictEqual(monitorRes.baselineDataProvenance.boundaries.dataSourceTier, "national_local_pack");
		assert.strictEqual(monitorRes.baselineDataProvenance.population.dataSourceTier, "national_local_pack");
		assert(monitorRes.spatialReport.summary.totalExposedAssets > 0, "Country pack infrastructure should be joined");
		assert(monitorRes.hdxPopulationReport.summary.totalAreaWeightedExposedPopulation > 0, "Country pack population should be joined");

		const fallbackCheck = resolveBaselineLayer({ layers: {} }, "infrastructure", {
			data: { type: "FeatureCollection", features: [] },
			custodianAgency: "OSM Overpass",
		});
		assert.strictEqual(fallbackCheck.dataSourceTier, "global_open_fallback");
		assert(monitorPack.manifest.iso3 === "PHL");
	} finally {
		unregisterLocalMethod(localMethodId);
		fs.rmSync(alertsTmp, { recursive: true, force: true });
	}

	console.log("✅ Country Baseline Data Pack tests passed!");
}

runTests().catch((err) => {
	console.error("❌ Country Baseline Data Pack tests failed:", err);
	process.exit(1);
});
