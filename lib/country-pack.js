/**
 * Country Baseline Data Pack Loader, CSV Importer, Precedence Resolver & Readiness Auditor
 *
 * Allows national and municipal DRR agencies to plug in, validate, audit, and prioritize
 * authoritative local datasets (administrative boundaries, census population, critical
 * infrastructure inventories, and locally calibrated fragility curves) with zero external
 * dependencies and full offline/air-gap support.
 *
 * Pure Node.js standard library only.
 */

const fs = require("fs");
const path = require("path");
const { sanitizeUntrustedFeedText } = require("./security");
const { computeSnapshotHash, createProvenanceManifest } = require("./contracts");
const { validateGeoJson, repairGeoJsonGeometry } = require("./spatial");
const { validateCodBoundaries } = require("./hdx");
const { SENDAI_INFRA_SECTORS, classifySendaiInfraSector } = require("./infra-overlay");
const { mapAssetToSendaiTargetC } = require("./vulnerability");
const { registerLocalMethod } = require("./registry");

const COUNTRY_PACK_METHOD_ID = "baseline.country_data_pack_v1";
const ALL_SENDAI_D_SECTORS = Object.keys(SENDAI_INFRA_SECTORS);
const NULL_TOKENS = new Set(["", "n/a", "na", "null", "none", "unknown", "tbd", "-", "--"]);

function resolveInsidePackDir(packDir, relativePath) {
	const base = path.resolve(packDir);
	const target = path.resolve(base, relativePath);
	const rel = path.relative(base, target);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`PATH_TRAVERSAL_BLOCKED: '${relativePath}' escapes pack directory.`);
	}
	return target;
}

function toNullableCell(raw) {
	if (raw === null || raw === undefined) return null;
	const str = String(raw).trim();
	if (NULL_TOKENS.has(str.toLowerCase())) return null;
	return str;
}

function toNullableNumber(raw) {
	const cell = toNullableCell(raw);
	if (cell === null) return null;
	const cleaned = cell.replace(/,/g, "");
	const n = Number(cleaned);
	return Number.isFinite(n) ? n : null;
}

function sanitizeCellString(raw, maxLen = 200) {
	const cell = toNullableCell(raw);
	if (cell === null) return null;
	const res = sanitizeUntrustedFeedText(cell, maxLen);
	return typeof res === "string" ? res : res && typeof res.text === "string" ? res.text : cell;
}

/**
 * Parse RFC 4180 CSV text into normalized header names and row objects.
 * Preserves blank / N/A / null cells as null (never 0).
 */
function parseCsvText(csvText) {
	if (typeof csvText !== "string" || csvText.trim().length === 0) {
		return { headers: [], rows: [] };
	}
	const text = csvText.replace(/^\uFEFF/, "");
	const records = [];
	let currentRow = [];
	let currentField = "";
	let inQuotes = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		const next = text[i + 1];
		if (inQuotes) {
			if (ch === '"' && next === '"') {
				currentField += '"';
				i++;
			} else if (ch === '"') {
				inQuotes = false;
			} else {
				currentField += ch;
			}
		} else if (ch === '"') {
			inQuotes = true;
		} else if (ch === ",") {
			currentRow.push(currentField);
			currentField = "";
		} else if (ch === "\r" && next === "\n") {
			currentRow.push(currentField);
			records.push(currentRow);
			currentRow = [];
			currentField = "";
			i++;
		} else if (ch === "\n" || ch === "\r") {
			currentRow.push(currentField);
			records.push(currentRow);
			currentRow = [];
			currentField = "";
		} else {
			currentField += ch;
		}
	}
	if (currentField.length > 0 || currentRow.length > 0) {
		currentRow.push(currentField);
		records.push(currentRow);
	}

	const nonEmptyRecords = records.filter((r) => r.some((cell) => String(cell).trim() !== ""));
	if (nonEmptyRecords.length === 0) {
		return { headers: [], rows: [] };
	}

	const rawHeaders = nonEmptyRecords[0];
	const headers = rawHeaders.map((h) =>
		String(h || "")
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "_")
			.replace(/^_+|_+$/g, ""),
	);

	const rows = [];
	for (let r = 1; r < nonEmptyRecords.length; r++) {
		const cells = nonEmptyRecords[r];
		const obj = {};
		for (let c = 0; c < headers.length; c++) {
			const key = headers[c] || `col_${c}`;
			obj[key] = toNullableCell(cells[c] ?? null);
		}
		rows.push(obj);
	}

	return { headers, rows };
}

function pickField(row, candidates) {
	for (const k of candidates) {
		if (row[k] !== undefined && row[k] !== null) return row[k];
	}
	return null;
}

/**
 * Convert infrastructure CSV rows into a validated RFC 7946 GeoJSON FeatureCollection.
 */
function convertInfrastructureCsvToGeoJson(csvText) {
	const { rows } = parseCsvText(csvText);
	const features = [];
	const warnings = [];

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		const lat = toNullableNumber(pickField(row, ["lat", "latitude", "y"]));
		const lon = toNullableNumber(pickField(row, ["lon", "lng", "longitude", "x"]));
		if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
			warnings.push({
				code: "INVALID_COORDINATE_ROW",
				rowIndex: i + 1,
				message: `Row ${i + 1} skipped: invalid or missing lat/lon coordinates.`,
			});
			continue;
		}

		const rawName = sanitizeCellString(pickField(row, ["name", "facility_name", "asset_name"])) || `asset_${i + 1}`;
		const rawSector = sanitizeCellString(pickField(row, ["sector", "category", "asset_type", "type"])) || "other_essential";
		const sectorClass = classifySendaiInfraSector({ sector: rawSector });
		const sectorMeta = SENDAI_INFRA_SECTORS[sectorClass.sector] || SENDAI_INFRA_SECTORS.other_essential;
		const rawId = sanitizeCellString(pickField(row, ["id", "asset_id", "facility_id"])) || `local_infra_${i + 1}`;
		const capacity = toNullableNumber(pickField(row, ["capacity", "population", "beds", "students", "served_pop"]));
		const valueUsd = toNullableNumber(pickField(row, ["value_usd", "valueusd", "replacement_value", "value"]));
		const taxonomy = sanitizeCellString(pickField(row, ["taxonomy", "building_type", "structural_type"]));
		const occupancy = sanitizeCellString(pickField(row, ["occupancy", "occupancy_type"]));
		const sensitivity = sanitizeCellString(pickField(row, ["sensitivity", "cip_sensitivity"])) || sectorMeta.defaultSensitivity;
		const pcode = sanitizeCellString(pickField(row, ["pcode", "admin_pcode", "adm2_pcode", "adm1_pcode"]));
		const explicitTargetC = sanitizeCellString(pickField(row, ["sendai_target_c", "sendai_sector", "target_c_sector"]));

		const feature = {
			type: "Feature",
			id: rawId,
			properties: {
				id: rawId,
				name: rawName,
				category: sectorMeta.id,
				sector: sectorMeta.id,
				sendaiPhysicalIndicator: sectorMeta.physicalDamageIndicator,
				sendaiDisruptionIndicator: sectorMeta.serviceDisruptionIndicator,
				isCriticalInfrastructure: true,
				population: capacity,
				capacity,
				valueUsd,
				taxonomy,
				occupancy,
				sensitivity,
				pcode,
				sendaiSector: explicitTargetC || mapAssetToSendaiTargetC({ category: sectorMeta.id, properties: {} }, true),
				sourceTier: "national_local_pack",
			},
			geometry: {
				type: "Point",
				coordinates: [lon, lat],
			},
		};
		features.push(feature);
	}

	return {
		geoJSON: {
			type: "FeatureCollection",
			features,
		},
		rowCount: rows.length,
		importedCount: features.length,
		skippedCount: rows.length - features.length,
		warnings,
	};
}

/**
 * Convert census population CSV rows into normalized P-code records and lookup map.
 */
function convertPopulationCsvToRecords(csvText, defaultReferenceYear = null) {
	const { rows } = parseCsvText(csvText);
	const records = [];
	const populationByPcode = {};
	const warnings = [];

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		const pcode = sanitizeCellString(pickField(row, ["pcode", "location_code", "admin_pcode", "adm2_pcode", "adm1_pcode"]));
		if (!pcode) {
			warnings.push({
				code: "MISSING_PCODE_ROW",
				rowIndex: i + 1,
				message: `Population row ${i + 1} skipped: missing pcode/location_code.`,
			});
			continue;
		}
		const adminName = sanitizeCellString(pickField(row, ["admin_name", "name", "admin2_name", "admin1_name"]));
		const population = toNullableNumber(pickField(row, ["total_pop", "population", "total_population", "pop"]));
		const vulnerablePopulation = toNullableNumber(pickField(row, ["vulnerable_pop", "vulnerable_population", "vulnerable"]));
		const refYear = toNullableNumber(pickField(row, ["reference_year", "year", "census_year"])) ?? defaultReferenceYear;
		const adminLevel = toNullableNumber(pickField(row, ["admin_level", "level"]));

		records.push({
			pcode,
			location_code: pcode,
			admin_name: adminName,
			admin_level: adminLevel,
			population,
			vulnerable_population: vulnerablePopulation,
			reference_year: refYear,
			sourceTier: "national_local_pack",
		});
		populationByPcode[pcode] = population;
	}

	return {
		records,
		populationByPcode,
		rowCount: rows.length,
		importedCount: records.length,
		warnings,
	};
}

function buildPopulationLookup(populationInput) {
	const map = {};
	const records = Array.isArray(populationInput)
		? populationInput
		: Array.isArray(populationInput?.records)
			? populationInput.records
			: null;

	if (records) {
		for (const rec of records) {
			if (!rec) continue;
			const pcode = rec.pcode || rec.location_code || rec.admin2_code || rec.admin1_code;
			if (!pcode) continue;
			const rawVal = rec.population !== undefined ? rec.population : rec.total_pop;
			map[String(pcode).trim()] = rawVal === null || rawVal === undefined ? null : Number(rawVal);
		}
	} else if (populationInput && typeof populationInput === "object") {
		for (const [k, v] of Object.entries(populationInput)) {
			map[String(k).trim()] = v === null || v === undefined ? null : Number(v);
		}
	}
	return map;
}

function evaluateFreshness(referenceYear, updatedAt, maxAgeDays, nowMs = Date.now()) {
	let ageDays = null;
	if (referenceYear && Number.isFinite(Number(referenceYear))) {
		const yearMs = Date.UTC(Number(referenceYear), 6, 1);
		ageDays = Math.max(0, Math.round((nowMs - yearMs) / 86400000));
	} else if (updatedAt) {
		const parsed = Date.parse(updatedAt);
		if (Number.isFinite(parsed)) {
			ageDays = Math.max(0, Math.round((nowMs - parsed) / 86400000));
		}
	}

	if (ageDays === null) {
		return { status: "unknown", ageDays: null, maxAgeDays };
	}
	if (ageDays <= maxAgeDays * 0.75) {
		return { status: "current", ageDays, maxAgeDays };
	}
	if (ageDays <= maxAgeDays) {
		return { status: "aging", ageDays, maxAgeDays };
	}
	return { status: "stale", ageDays, maxAgeDays };
}

/**
 * Import local CSV/GeoJSON/JSON files or strings into a validated Country Baseline Data Pack.
 */
function importCountryDataPack(options = {}) {
	const iso3 = sanitizeCellString(options.iso3, 8)?.toUpperCase() || null;
	const countryName = sanitizeCellString(options.countryName, 120) || null;
	const custodianAgency = sanitizeCellString(options.custodianAgency, 160) || "National/Municipal DRR Custodian (Unverified)";
	const referenceYear = toNullableNumber(options.referenceYear);
	const license = sanitizeCellString(options.license, 80) || "national_government_authorized";
	const sensitivity = sanitizeCellString(options.sensitivity, 40) || "eoc_internal";

	const warnings = [];
	const errors = [];

	// 1. Infrastructure layer
	let infrastructureGeoJSON = options.infrastructureGeoJSON || null;
	const infraCsvText =
		options.infrastructureCsv ||
		(options.infrastructureCsvFile ? fs.readFileSync(options.infrastructureCsvFile, "utf8") : null);
	if (!infrastructureGeoJSON && infraCsvText) {
		const conv = convertInfrastructureCsvToGeoJson(infraCsvText);
		infrastructureGeoJSON = conv.geoJSON;
		warnings.push(...conv.warnings);
	} else if (!infrastructureGeoJSON && options.infrastructureFile) {
		infrastructureGeoJSON = JSON.parse(fs.readFileSync(options.infrastructureFile, "utf8"));
	}

	// 2. Boundaries layer
	let boundariesGeoJSON = options.boundariesGeoJSON || null;
	if (!boundariesGeoJSON && options.boundariesFile) {
		boundariesGeoJSON = JSON.parse(fs.readFileSync(options.boundariesFile, "utf8"));
	}
	let boundaryValidation = null;
	if (boundariesGeoJSON) {
		const geoCheck = validateGeoJson(boundariesGeoJSON);
		if (!geoCheck.valid && options.repairRequested === true) {
			const repaired = repairGeoJsonGeometry(boundariesGeoJSON, { repairRequested: true });
			boundariesGeoJSON = repaired.geojson || boundariesGeoJSON;
			warnings.push({
				code: "BOUNDARY_GEOMETRY_REPAIRED",
				message: "Applied opt-in RFC 7946 boundary geometry repair during import.",
			});
		}
		boundaryValidation = validateCodBoundaries({
			boundaryGeoJSON: boundariesGeoJSON,
			expectedIso3: iso3 || undefined,
			expectedAdminLevel: options.expectedAdminLevel,
		});
		if (!boundaryValidation.valid) {
			warnings.push(...boundaryValidation.errors.map((e) => ({ code: e.code || "COD_BOUNDARY_ERROR", message: e.message })));
		}
	}

	// 3. Population layer
	let populationRecords = Array.isArray(options.populationJson)
		? options.populationJson
		: Array.isArray(options.populationJson?.records)
			? options.populationJson.records
			: null;
	const popCsvText =
		options.populationCsv ||
		(options.populationCsvFile ? fs.readFileSync(options.populationCsvFile, "utf8") : null);
	if (!populationRecords && popCsvText) {
		const conv = convertPopulationCsvToRecords(popCsvText, referenceYear);
		populationRecords = conv.records;
		warnings.push(...conv.warnings);
	} else if (!populationRecords && options.populationFile) {
		const rawPop = fs.readFileSync(options.populationFile, "utf8");
		if (options.populationFile.toLowerCase().endsWith(".csv")) {
			const conv = convertPopulationCsvToRecords(rawPop, referenceYear);
			populationRecords = conv.records;
			warnings.push(...conv.warnings);
		} else {
			const parsedPop = JSON.parse(rawPop);
			populationRecords = Array.isArray(parsedPop) ? parsedPop : parsedPop.records || [];
		}
	}

	// 4. Fragility overrides
	let fragilityOverrides = options.fragilityOverrides || null;
	if (!fragilityOverrides && options.fragilityOverridesFile) {
		fragilityOverrides = JSON.parse(fs.readFileSync(options.fragilityOverridesFile, "utf8"));
	}

	// Check P-code overlap if both boundaries & population exist
	let pcodeJoinSummary = null;
	if (boundariesGeoJSON && populationRecords) {
		const boundaryPcodes = new Set(
			(boundariesGeoJSON.features || [])
				.map((f) => f?.properties?.ADM2_PCODE || f?.properties?.ADM1_PCODE || f?.properties?.pcode || f?.properties?.PCODE)
				.filter(Boolean)
				.map((s) => String(s).trim()),
		);
		const popMap = buildPopulationLookup(populationRecords);
		const popPcodes = Object.keys(popMap);
		const matched = popPcodes.filter((p) => boundaryPcodes.has(p));
		const unmatched = popPcodes.filter((p) => !boundaryPcodes.has(p));
		pcodeJoinSummary = {
			boundaryUnitCount: boundaryPcodes.size,
			populationRecordCount: popPcodes.length,
			matchedPcodes: matched.length,
			unmatchedPopulationPcodes: unmatched,
		};
		if (unmatched.length > 0) {
			warnings.push({
				code: "UNMATCHED_POPULATION_PCODES",
				message: `${unmatched.length} population P-code(s) did not match boundaries.geojson: ${unmatched.slice(0, 5).join(", ")}.`,
			});
		}
	}

	const layersManifest = {};
	if (boundariesGeoJSON) {
		layersManifest.boundaries = {
			file: "boundaries.geojson",
			format: "geojson",
			featureCount: Array.isArray(boundariesGeoJSON.features) ? boundariesGeoJSON.features.length : 0,
			referenceYear,
			maxAgeDays: options.boundariesMaxAgeDays || 1825,
			sha256: computeSnapshotHash(boundariesGeoJSON),
		};
	}
	if (populationRecords) {
		layersManifest.population = {
			file: "population.json",
			format: "json",
			recordCount: populationRecords.length,
			referenceYear,
			maxAgeDays: options.populationMaxAgeDays || 1825,
			sha256: computeSnapshotHash(populationRecords),
		};
	}
	if (infrastructureGeoJSON) {
		layersManifest.infrastructure = {
			file: "infrastructure.geojson",
			format: "geojson",
			featureCount: Array.isArray(infrastructureGeoJSON.features) ? infrastructureGeoJSON.features.length : 0,
			referenceYear,
			maxAgeDays: options.infrastructureMaxAgeDays || 730,
			sha256: computeSnapshotHash(infrastructureGeoJSON),
		};
	}
	if (fragilityOverrides) {
		layersManifest.fragilityOverrides = {
			file: "fragility-overrides.json",
			format: "json",
			methodCount: Array.isArray(fragilityOverrides.methods) ? fragilityOverrides.methods.length : 0,
			referenceYear,
			maxAgeDays: options.fragilityMaxAgeDays || 3650,
			sha256: computeSnapshotHash(fragilityOverrides),
		};
	}

	const manifest = {
		schemaVersion: "1.0.0",
		iso3,
		countryName,
		custodianAgency,
		referenceYear,
		license,
		sensitivity,
		createdAt: new Date().toISOString(),
		layers: layersManifest,
	};

	let filesWritten = [];
	if (options.writeFiles === true && options.outputDir) {
		const outDir = path.resolve(options.outputDir);
		fs.mkdirSync(outDir, { recursive: true });
		const writeLayer = (filename, data) => {
			const dest = resolveInsidePackDir(outDir, filename);
			fs.writeFileSync(dest, JSON.stringify(data, null, 2) + "\n", "utf8");
			filesWritten.push(dest);
		};
		writeLayer("manifest.json", manifest);
		if (boundariesGeoJSON) writeLayer("boundaries.geojson", boundariesGeoJSON);
		if (populationRecords) writeLayer("population.json", populationRecords);
		if (infrastructureGeoJSON) writeLayer("infrastructure.geojson", infrastructureGeoJSON);
		if (fragilityOverrides) writeLayer("fragility-overrides.json", fragilityOverrides);
	}

	return {
		valid: errors.length === 0,
		dataSourceTier: "national_local_pack",
		manifest,
		layers: {
			boundaries: boundariesGeoJSON,
			population: populationRecords,
			infrastructure: infrastructureGeoJSON,
			fragilityOverrides,
		},
		pcodeJoinSummary,
		boundaryValidation: boundaryValidation ? { valid: boundaryValidation.valid, errors: boundaryValidation.errors } : null,
		filesWritten,
		warnings,
		errors,
	};
}

/**
 * Load a Country Baseline Data Pack from disk with SHA-256 and freshness verification.
 */
function loadCountryDataPack(packDir, options = {}) {
	if (!packDir || typeof packDir !== "string") {
		throw new Error("loadCountryDataPack requires a valid 'packDir' directory path.");
	}
	const resolvedDir = path.resolve(packDir);
	const manifestPath = resolveInsidePackDir(resolvedDir, "manifest.json");
	if (!fs.existsSync(manifestPath)) {
		throw new Error(`COUNTRY_PACK_MANIFEST_MISSING: manifest.json not found in '${resolvedDir}'.`);
	}

	const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	const layersCfg = manifest.layers || {};
	const layers = { boundaries: null, population: null, infrastructure: null, fragilityOverrides: null };
	const integrityChecks = {};
	const freshness = {};
	const warnings = [];
	const errors = [];
	const nowMs = options.referenceTime ? Date.parse(options.referenceTime) : Date.now();

	const loadLayerFile = (layerKey, defaultMaxAgeDays) => {
		const cfg = layersCfg[layerKey];
		if (!cfg || !cfg.file) return null;
		const fullPath = resolveInsidePackDir(resolvedDir, cfg.file);
		if (!fs.existsSync(fullPath)) {
			errors.push({ code: "MISSING_PACK_LAYER_FILE", layer: layerKey, message: `Declared layer file '${cfg.file}' not found.` });
			return null;
		}
		const raw = fs.readFileSync(fullPath, "utf8");
		let parsed;
		if (cfg.file.toLowerCase().endsWith(".csv")) {
			if (layerKey === "infrastructure") {
				const conv = convertInfrastructureCsvToGeoJson(raw);
				parsed = conv.geoJSON;
				warnings.push(...conv.warnings);
			} else if (layerKey === "population") {
				const conv = convertPopulationCsvToRecords(raw, cfg.referenceYear ?? manifest.referenceYear ?? null);
				parsed = conv.records;
				warnings.push(...conv.warnings);
			} else {
				parsed = parseCsvText(raw).rows;
			}
		} else {
			parsed = JSON.parse(raw);
		}

		if (cfg.sha256) {
			const actualHash = computeSnapshotHash(parsed);
			const matches = actualHash === cfg.sha256;
			integrityChecks[layerKey] = { expectedSha256: cfg.sha256, actualSha256: actualHash, verified: matches };
			if (!matches) {
				warnings.push({
					code: "LAYER_HASH_MISMATCH",
					layer: layerKey,
					message: `Layer '${layerKey}' (${cfg.file}) SHA-256 differs from manifest.json; re-import to refresh hashes.`,
				});
			}
		} else {
			integrityChecks[layerKey] = { expectedSha256: null, actualSha256: computeSnapshotHash(parsed), verified: null };
		}

		const fresh = evaluateFreshness(
			cfg.referenceYear ?? manifest.referenceYear ?? null,
			cfg.updatedAt ?? manifest.updatedAt ?? manifest.createdAt ?? null,
			cfg.maxAgeDays || defaultMaxAgeDays,
			nowMs,
		);
		freshness[layerKey] = fresh;
		if (fresh.status === "stale") {
			warnings.push({
				code: "STALE_BASELINE_LAYER",
				layer: layerKey,
				message: `Layer '${layerKey}' is stale (${fresh.ageDays} days old > maxAgeDays ${fresh.maxAgeDays}).`,
			});
		}

		return parsed;
	};

	layers.boundaries = loadLayerFile("boundaries", 1825);
	layers.population = loadLayerFile("population", 1825);
	layers.infrastructure = loadLayerFile("infrastructure", 730);
	layers.fragilityOverrides = loadLayerFile("fragilityOverrides", 3650);

	return {
		valid: errors.length === 0,
		packDir: resolvedDir,
		dataSourceTier: "national_local_pack",
		manifest,
		layers,
		populationByPcode: layers.population ? buildPopulationLookup(layers.population) : null,
		integrityChecks,
		freshness,
		warnings,
		errors,
	};
}

/**
 * Authority-first precedence resolver: National Local Pack -> Global Open Fallback.
 */
function resolveBaselineLayer(pack, layerName, fallbackSource = null) {
	const localData = pack?.layers?.[layerName] || null;
	if (localData) {
		const layerMeta = pack.manifest?.layers?.[layerName] || {};
		return {
			dataSourceTier: "national_local_pack",
			layerName,
			layerData: localData,
			custodianAgency: pack.manifest?.custodianAgency || "National/Municipal Custodian",
			referenceYear: layerMeta.referenceYear ?? pack.manifest?.referenceYear ?? null,
			freshnessStatus: pack.freshness?.[layerName]?.status || "unknown",
			sha256: pack.integrityChecks?.[layerName]?.actualSha256 || layerMeta.sha256 || null,
			fallbackReason: null,
		};
	}

	return {
		dataSourceTier: "global_open_fallback",
		layerName,
		layerData: fallbackSource?.data || null,
		custodianAgency: fallbackSource?.custodianAgency || "Global Open Fallback (HDX/OSM/Illustrative)",
		referenceYear: fallbackSource?.referenceYear || null,
		freshnessStatus: fallbackSource?.freshnessStatus || "unknown",
		sha256: fallbackSource?.data ? computeSnapshotHash(fallbackSource.data) : null,
		fallbackReason: fallbackSource?.fallbackReason || `Country pack does not provide '${layerName}' layer.`,
	};
}

/**
 * Register calibrated local fragility methods from a Country Pack's fragility-overrides.json.
 */
function registerCountryPackFragilityOverrides(fragilityOverrides) {
	if (!fragilityOverrides || typeof fragilityOverrides !== "object") {
		return { registeredIds: [], errors: [] };
	}
	const methods = Array.isArray(fragilityOverrides.methods) ? fragilityOverrides.methods : [];
	const registeredIds = [];
	const errors = [];

	for (const m of methods) {
		try {
			const reg = registerLocalMethod(m);
			registeredIds.push(reg.id);
		} catch (err) {
			errors.push({ id: m?.id || "unknown", message: err.message });
		}
	}
	return { registeredIds, errors };
}

/**
 * Audit a Country Baseline Data Pack across boundaries, population, infrastructure, and fragility calibration.
 */
function auditCountryDataPack(packDirOrObj, options = {}) {
	const pack =
		typeof packDirOrObj === "string"
			? loadCountryDataPack(packDirOrObj, options)
			: packDirOrObj;

	if (!pack || !pack.layers) {
		throw new Error("auditCountryDataPack requires a valid packDir path or loaded pack object.");
	}

	const manifest = pack.manifest || {};
	const recommendations = [];

	const nowMs = options.referenceTime ? Date.parse(options.referenceTime) : Date.now();

	// 1. Administrative Boundaries (25 pts)
	const boundaries = pack.layers.boundaries;
	let boundaryScore = 0;
	let boundaryReport = { present: Boolean(boundaries), valid: false, unitCount: 0, matchedPopulationPcodes: 0, unmatchedPopulationPcodes: [] };
	if (boundaries) {
		const codCheck = validateCodBoundaries({
			boundaryGeoJSON: boundaries,
			expectedIso3: manifest.iso3 || undefined,
			expectedAdminLevel: options.expectedAdminLevel,
			referenceTime: options.referenceTime,
		});
		const features = Array.isArray(boundaries.features) ? boundaries.features : [];
		boundaryReport.valid = codCheck.valid;
		boundaryReport.unitCount = features.length;
		boundaryReport.errors = codCheck.errors;
		if (codCheck.valid && features.length > 0) boundaryScore += 20;
		else if (features.length > 0) {
			boundaryScore += 10;
			recommendations.push(`Resolve ${codCheck.errors.length} boundary validation error(s) in boundaries.geojson.`);
		}
	} else {
		recommendations.push("Add authoritative administrative boundaries (boundaries.geojson) with national P-codes.");
	}

	// 2. Population Data (25 pts)
	const popMap = pack.populationByPcode || (pack.layers.population ? buildPopulationLookup(pack.layers.population) : null);
	let populationScore = 0;
	const popRefYear = manifest.layers?.population?.referenceYear ?? manifest.referenceYear ?? null;
	const popFreshness =
		pack.freshness?.population?.status ||
		evaluateFreshness(popRefYear, manifest.updatedAt ?? manifest.createdAt, 1825, nowMs).status;
	let populationReport = {
		present: Boolean(popMap),
		totalRecords: popMap ? Object.keys(popMap).length : 0,
		knownCount: 0,
		unknownNullCount: 0,
		totalPopulation: null,
		freshnessStatus: popFreshness,
		referenceYear: manifest.layers?.population?.referenceYear ?? manifest.referenceYear ?? null,
	};

	if (popMap) {
		const entries = Object.entries(popMap);
		let sum = 0;
		for (const [, val] of entries) {
			if (val !== null && Number.isFinite(val)) {
				populationReport.knownCount++;
				sum += val;
			} else {
				populationReport.unknownNullCount++;
			}
		}
		populationReport.totalPopulation = populationReport.knownCount > 0 ? sum : null;
		const completeness = entries.length > 0 ? populationReport.knownCount / entries.length : 0;
		if (completeness >= 0.9) populationScore += 15;
		else if (completeness > 0) populationScore += 8;

		if (popFreshness === "current" || popFreshness === "aging") populationScore += 10;
		else {
			populationScore += 3;
			recommendations.push(`Refresh census/projected population data (status: ${popFreshness}, referenceYear: ${populationReport.referenceYear || "unspecified"}).`);
		}

		if (boundaries) {
			const boundaryPcodes = new Set(
				(boundaries.features || [])
					.map((f) => f?.properties?.ADM2_PCODE || f?.properties?.ADM1_PCODE || f?.properties?.pcode || f?.properties?.PCODE)
					.filter(Boolean)
					.map((s) => String(s).trim()),
			);
			const matched = entries.filter(([p]) => boundaryPcodes.has(p)).length;
			const unmatched = entries.filter(([p]) => !boundaryPcodes.has(p)).map(([p]) => p);
			boundaryReport.matchedPopulationPcodes = matched;
			boundaryReport.unmatchedPopulationPcodes = unmatched;
			if (unmatched.length === 0 && entries.length > 0) boundaryScore += 5;
			else if (unmatched.length > 0) {
				recommendations.push(`Reconcile ${unmatched.length} unmatched population P-code(s) against boundaries.geojson.`);
			}
		}
	} else {
		recommendations.push("Import local census/population table (population.csv or population.json) joined by P-code.");
	}

	// 3. Infrastructure Inventory (25 pts)
	const infra = pack.layers.infrastructure;
	let infraScore = 0;
	const infraRefYear = manifest.layers?.infrastructure?.referenceYear ?? manifest.referenceYear ?? null;
	const infraFreshness =
		pack.freshness?.infrastructure?.status ||
		evaluateFreshness(infraRefYear, manifest.updatedAt ?? manifest.createdAt, 730, nowMs).status;
	const sectorCounts = Object.fromEntries(ALL_SENDAI_D_SECTORS.map((s) => [s, 0]));
	let knownValueCount = 0;
	let knownTaxonomyCount = 0;
	const infraFeatures = Array.isArray(infra?.features) ? infra.features : [];

	for (const f of infraFeatures) {
		const p = f.properties || {};
		const sec = classifySendaiInfraSector(p).sector || "other_essential";
		sectorCounts[sec] = (sectorCounts[sec] || 0) + 1;
		if (p.valueUsd !== null && p.valueUsd !== undefined && Number.isFinite(Number(p.valueUsd))) {
			knownValueCount++;
		}
		if (p.taxonomy && String(p.taxonomy).trim()) {
			knownTaxonomyCount++;
		}
	}

	const coveredSectors = ALL_SENDAI_D_SECTORS.filter((s) => sectorCounts[s] > 0);
	const blindSpotSectors = ALL_SENDAI_D_SECTORS.filter((s) => sectorCounts[s] === 0);
	const valueCoveragePct = infraFeatures.length > 0 ? Number(((knownValueCount / infraFeatures.length) * 100).toFixed(1)) : 0;
	const taxonomyCoveragePct = infraFeatures.length > 0 ? Number(((knownTaxonomyCount / infraFeatures.length) * 100).toFixed(1)) : 0;

	if (infraFeatures.length > 0) {
		infraScore += Math.round((coveredSectors.length / ALL_SENDAI_D_SECTORS.length) * 12);
		if (valueCoveragePct >= 80) infraScore += 7;
		else if (valueCoveragePct > 0) infraScore += 3;
		if (taxonomyCoveragePct >= 80) infraScore += 6;
		else if (taxonomyCoveragePct > 0) infraScore += 3;
	}
	if (blindSpotSectors.length > 0) {
		recommendations.push(`Populate missing Sendai Target D infrastructure blind-spot sector(s): ${blindSpotSectors.join(", ")}.`);
	}
	if (infraFeatures.length > 0 && valueCoveragePct < 80) {
		recommendations.push(`Only ${valueCoveragePct}% of infrastructure assets have replacement valueUsd; missing values remain null in Target C loss totals.`);
	}
	if (infraFeatures.length > 0 && taxonomyCoveragePct < 80) {
		recommendations.push(`Only ${taxonomyCoveragePct}% of assets specify structural taxonomy (preventing fallback to generic URM assumptions).`);
	}

	const infraReport = {
		present: Boolean(infra),
		totalAssets: infraFeatures.length,
		freshnessStatus: infraFreshness,
		coveredSectorCount: coveredSectors.length,
		totalSendaiSectors: ALL_SENDAI_D_SECTORS.length,
		sectorCounts,
		blindSpotSectors,
		valueCoveragePct,
		taxonomyCoveragePct,
	};

	// 4. Vulnerability Calibration (25 pts)
	const overrides = pack.layers.fragilityOverrides;
	const validLocalMethods = Array.isArray(overrides?.methods)
		? overrides.methods.filter((m) => m && m.id && m.productionStatus === "calibrated_local" && m.calibrationEvidence)
		: [];
	let calibrationScore = 0;
	if (validLocalMethods.length > 0) {
		calibrationScore = 25;
	} else {
		calibrationScore = 5;
		recommendations.push("Provide locally calibrated fragility/depth-damage curves in fragility-overrides.json to unlock mode: 'production' beyond illustrative_baseline curves.");
	}

	const calibrationReport = {
		present: Boolean(overrides),
		calibratedMethodCount: validLocalMethods.length,
		calibratedMethodIds: validLocalMethods.map((m) => m.id),
		productionStatus: validLocalMethods.length > 0 ? "calibrated_local" : "illustrative_baseline_fallback",
	};

	const overallScore = Math.min(100, boundaryScore + populationScore + infraScore + calibrationScore);
	let readinessGrade = "incomplete";
	if (overallScore >= 85 && boundaryReport.valid && validLocalMethods.length > 0 && populationReport.present && infraReport.present) {
		readinessGrade = "production_ready";
	} else if (overallScore >= 60 && boundaryReport.present && populationReport.present && infraReport.present) {
		readinessGrade = "pilot_ready";
	} else if (overallScore >= 30) {
		readinessGrade = "screening_only";
	}

	const provenance = createProvenanceManifest({
		method: {
			id: COUNTRY_PACK_METHOD_ID,
			version: "1.0.0",
			references: ["UNDRR Sendai Framework Monitor", "OCHA COD-AB"],
		},
		inputsSnapshot: {
			iso3: manifest.iso3 || null,
			custodianAgency: manifest.custodianAgency || null,
			layerHashes: Object.fromEntries(
				Object.entries(pack.integrityChecks || {}).map(([k, v]) => [k, v.actualSha256]),
			),
		},
		evidenceBasis: "observed",
		verificationStatus: "unreviewed",
		approvalStatus: "draft",
	});

	return {
		iso3: manifest.iso3 || null,
		countryName: manifest.countryName || null,
		custodianAgency: manifest.custodianAgency || null,
		readinessGrade,
		overallScore,
		dimensions: {
			boundaries: { score: boundaryScore, maxScore: 25, ...boundaryReport },
			population: { score: populationScore, maxScore: 25, ...populationReport },
			infrastructure: { score: infraScore, maxScore: 25, ...infraReport },
			vulnerabilityCalibration: { score: calibrationScore, maxScore: 25, ...calibrationReport },
		},
		recommendations,
		integrityChecks: pack.integrityChecks || {},
		provenance,
	};
}

module.exports = {
	COUNTRY_PACK_METHOD_ID,
	parseCsvText,
	convertInfrastructureCsvToGeoJson,
	convertPopulationCsvToRecords,
	buildPopulationLookup,
	importCountryDataPack,
	loadCountryDataPack,
	resolveBaselineLayer,
	registerCountryPackFragilityOverrides,
	auditCountryDataPack,
};
