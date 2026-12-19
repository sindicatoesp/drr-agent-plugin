#!/usr/bin/env node
/**
 * Deterministic Shadow Monitor Feed Post-Processor
 *
 * Transforms `run-summary.json` (and optional `alerts/*.assessment.json` fallbacks)
 * plus an optional previous `latest.geojson` into a sanitized, schema-versioned
 * rolling 7-day RFC 7946 GeoJSON feed and run-health envelope suitable for public
 * static hosting on GitHub Pages.
 *
 * Pure Node.js standard library + existing `lib/` modules only (0 external npm deps).
 */

const fs = require("fs");
const path = require("path");
const { sanitizeUntrustedFeedText, redactSensitiveObject } = require("../lib/security");
const { crosswalkHazard } = require("../lib/hips");
const { evaluateHumanitarianSeverity } = require("../lib/severity");
const { createGeodesicBuffer } = require("../lib/spatial");
const { computeSnapshotHash } = require("../lib/contracts");
const { redactUrlSecrets } = require("../lib/config");

const SHADOW_FEED_SCHEMA_VERSION = "1.0";
const DEFAULT_WINDOW_DAYS = 7;
const DEFAULT_ACTIVE_HOURS = 72;
const DEFAULT_STALE_AFTER_HOURS = 6;

const ALERT_LEVEL_RANK = {
	green: 1,
	yellow: 2,
	orange: 3,
	red: 4,
};

const SAFE_PREFIX_RE = /^[A-Za-z0-9_-]+$/;

const GOVERNANCE_METADATA = {
	readOnly: true,
	approvalStatus: "draft",
	reportingEligibility: "screening_only",
	verificationStatus: "unverified",
	disclaimer:
		"Automated read-only shadow monitor output for screening and demonstration only. Not an official public warning or certified loss estimate.",
};

function sanitizeText(val, maxLen = 400) {
	if (val === null || val === undefined) return null;
	const raw = String(val)
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.trim();
	if (!raw) return null;
	const cleaned = sanitizeUntrustedFeedText(raw, maxLen);
	let out = typeof cleaned === "string" ? cleaned : cleaned?.text || "";
	if (cleaned && cleaned.injectionDetected) {
		out = out.replace(/\[?\s*ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions?\s*\]?/gi, "[FILTERED]");
	}
	const trimmed = String(out).replace(/\s+/g, " ").trim();
	return trimmed || null;
}

function sanitizeHttpUrl(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return null;
	const trimmed = rawUrl.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
			return null;
		}
		return redactUrlSecrets(parsed.toString());
	} catch (_) {
		return null;
	}
}

function normalizeAlertLevel(level) {
	const raw = String(level || "green").trim().toLowerCase();
	if (raw === "red" || raw === "orange" || raw === "yellow" || raw === "green") {
		return raw;
	}
	return "green";
}

function normalizeHazardType(rawType) {
	const t = String(rawType || "other").trim().toLowerCase();
	if (t === "eq" || t === "earthquake" || t === "seismic") return "earthquake";
	if (t === "tc" || t === "cyclone" || t === "tropical_cyclone" || t === "wind" || t === "storm" || t === "hurricane" || t === "typhoon") return "cyclone";
	if (t === "fl" || t === "flood" || t === "flash_flood") return "flood";
	if (t === "vo" || t === "volcano" || t === "volcanic") return "volcano";
	return "other";
}

function toFiniteNumber(val) {
	if (val === null || val === undefined || val === "") return null;
	const n = Number(val);
	return Number.isFinite(n) ? n : null;
}

function toValidIso(input) {
	if (!input) return null;
	const d = input instanceof Date ? input : new Date(input);
	if (Number.isNaN(d.getTime())) return null;
	return d.toISOString();
}

function computeWindowBucket(eventTimeIso, referenceNowMs, activeHours = DEFAULT_ACTIVE_HOURS) {
	const ms = Date.parse(eventTimeIso || "");
	if (!Number.isFinite(ms)) return "recent_7d";
	const ageMs = referenceNowMs - ms;
	return ageMs <= activeHours * 3600000 ? "active_72h" : "recent_7d";
}

function isValidLonLat(coords) {
	if (!Array.isArray(coords) || coords.length < 2) return false;
	const lon = Number(coords[0]);
	const lat = Number(coords[1]);
	return Number.isFinite(lon) && Number.isFinite(lat) && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;
}

function derivePointCoordinates(meta, spatialReport) {
	if (meta && isValidLonLat(meta.coordinates)) {
		return [Number(meta.coordinates[0]), Number(meta.coordinates[1])];
	}
	const bbox = spatialReport?.summary?.hazardBoundingBox;
	if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => Number.isFinite(Number(n)))) {
		const [minLon, minLat, maxLon, maxLat] = bbox.map(Number);
		const lon = Number(((minLon + maxLon) / 2).toFixed(5));
		const lat = Number(((minLat + maxLat) / 2).toFixed(5));
		if (isValidLonLat([lon, lat])) {
			return [lon, lat];
		}
	}
	return null;
}

function extractPolygonGeometry(rawGeoJSON) {
	if (!rawGeoJSON || typeof rawGeoJSON !== "object") return null;
	const geom = rawGeoJSON.type === "Feature" ? rawGeoJSON.geometry : rawGeoJSON;
	if (!geom || typeof geom !== "object") return null;
	if (
		(geom.type === "Polygon" || geom.type === "MultiPolygon") &&
		Array.isArray(geom.coordinates) &&
		geom.coordinates.length > 0
	) {
		return geom;
	}
	return null;
}

function estimateBufferRadiusKm(hazardType, magnitude) {
	if (hazardType === "earthquake" && Number.isFinite(magnitude)) {
		return Math.min(250, Math.max(25, Math.round(Math.pow(10, 0.43 * magnitude - 1.2))));
	}
	if (hazardType === "cyclone") return 150;
	if (hazardType === "volcano") return 40;
	return 50;
}

function resolveHipTaxonomy(hazardType, eventTypeCode) {
	const codeMap = {
		earthquake: "EQ",
		cyclone: "TC",
		flood: "FL",
		volcano: "VO",
	};
	const gdacsCode = eventTypeCode && /^[A-Z]{2}$/i.test(String(eventTypeCode))
		? String(eventTypeCode).toUpperCase()
		: codeMap[hazardType] || null;

	try {
		const res = gdacsCode
			? crosswalkHazard(gdacsCode, { sourceSystem: "GDACS" })
			: crosswalkHazard(hazardType);
		const mapped = res?.mapping || null;
		const suggested = res?.suggestedDefault || null;
		// Never promote candidates_require_review to an exact auto-matched code.
		return {
			status: res?.status || "unresolved",
			code: mapped ? mapped.code : suggested ? suggested.code : null,
			exactMatch: Boolean(mapped && res?.autoMatched),
			name: sanitizeText(mapped?.name || suggested?.name || null, 120),
			clusterName: sanitizeText(mapped?.clusterName || suggested?.clusterName || null, 120),
			requiresHumanConfirmation: res?.requiresHumanConfirmation !== false,
		};
	} catch (_) {
		return {
			status: "unresolved",
			code: null,
			exactMatch: false,
			name: null,
			clusterName: null,
			requiresHumanConfirmation: true,
		};
	}
}

function loadFallbackAssessment(alertsDir, eventId) {
	if (!alertsDir || !eventId) return null;
	const rawPrefix = String(eventId)
		.replace(/[^a-zA-Z0-9_-]/g, "_")
		.replace(/^[_-]+/, "")
		.slice(0, 120);
	if (!rawPrefix || !SAFE_PREFIX_RE.test(rawPrefix)) return null;
	const resolvedDir = path.resolve(alertsDir);
	const candidate = path.resolve(resolvedDir, `${rawPrefix}.assessment.json`);
	if (!candidate.startsWith(resolvedDir + path.sep)) return null;
	try {
		const stat = fs.lstatSync(candidate);
		if (!stat.isFile() || stat.isSymbolicLink()) return null;
		return JSON.parse(fs.readFileSync(candidate, "utf8"));
	} catch (_) {
		return null;
	}
}

function safeDerivedEventKey(eventId, meta) {
	const raw = eventId || meta?.id || "unknown_event";
	return String(raw)
		.trim()
		.replace(/[^A-Za-z0-9._:-]/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/^[._-]+/, "")
		.slice(0, 160) || "unknown_event";
}

/**
 * Enrich a single monitor alert record into a sanitized RFC 7946 Feature (Point geometry
 * with polygon footprint nested in properties.footprintGeometry).
 */
function enrichAlertFeature(alert, options = {}) {
	if (!alert || typeof alert !== "object") return { feature: null, warning: "Skipped malformed alert entry." };
	const referenceNowIso = toValidIso(options.referenceNowIso) || new Date().toISOString();
	const referenceNowMs = Date.parse(referenceNowIso);
	const activeHours = Number.isFinite(options.activeHours) ? options.activeHours : DEFAULT_ACTIVE_HOURS;

	const fallback = loadFallbackAssessment(options.alertsDir, alert.eventId || alert.eventMeta?.id);
	const evFallback = fallback?.event || {};
	const meta = {
		id: alert.eventMeta?.id ?? evFallback.id ?? alert.eventId ?? null,
		title: alert.eventMeta?.title ?? evFallback.title ?? evFallback.eventName ?? null,
		place: alert.eventMeta?.place ?? evFallback.place ?? null,
		country: alert.eventMeta?.country ?? evFallback.country ?? null,
		hazardType:
			alert.eventMeta?.hazardType ??
			evFallback.hazardType ??
			fallback?.vulnerabilityReport?.hazardAssessment?.hazardType ??
			alert.vulnerabilityReport?.hazardAssessment?.hazardType ??
			"other",
		eventTypeCode: alert.eventMeta?.eventTypeCode ?? evFallback.eventType ?? evFallback.eventtype ?? null,
		source: alert.eventMeta?.source ?? evFallback.source ?? null,
		coordinates:
			alert.eventMeta?.coordinates ??
			(Array.isArray(evFallback.coordinates)
				? evFallback.coordinates
				: evFallback.geometry?.type === "Point"
					? evFallback.geometry.coordinates
					: null),
		magnitude: toFiniteNumber(alert.eventMeta?.magnitude ?? evFallback.magnitude),
		magType: alert.eventMeta?.magType ?? evFallback.magType ?? null,
		depthKm: toFiniteNumber(alert.eventMeta?.depthKm ?? evFallback.depthKm),
		mmi: toFiniteNumber(alert.eventMeta?.mmi ?? evFallback.mmi),
		tsunamiAlert: alert.eventMeta?.tsunamiAlert ?? evFallback.tsunamiAlert ?? null,
		intensity: toFiniteNumber(
			alert.eventMeta?.intensity ??
				alert.vulnerabilityReport?.hazardAssessment?.hazardIntensity ??
				fallback?.vulnerabilityReport?.hazardAssessment?.hazardIntensity,
		),
		intensityUnit:
			alert.eventMeta?.intensityUnit ??
			alert.vulnerabilityReport?.hazardAssessment?.intensityUnit ??
			fallback?.vulnerabilityReport?.hazardAssessment?.intensityUnit ??
			null,
		eventTime: toValidIso(
			alert.eventMeta?.eventTime ?? evFallback.time ?? evFallback.sourceIssuedAt ?? alert.eventMeta?.sourceIssuedAt,
		),
		sourceIssuedAt: toValidIso(alert.eventMeta?.sourceIssuedAt ?? evFallback.sourceIssuedAt),
		url: alert.eventMeta?.url ?? evFallback.url ?? null,
		hazardGeoJSON: alert.eventMeta?.hazardGeoJSON ?? evFallback.hazardGeoJSON ?? null,
	};

	const spatialReport = alert.spatialReport || fallback?.spatialReport || null;
	const vulnerabilityReport = alert.vulnerabilityReport || fallback?.vulnerabilityReport || null;
	const exposureCoverage = alert.exposureCoverage || fallback?.exposureCoverage || spatialReport?.exposureCoverage || null;
	const hdxPopReport = alert.hdxPopulationReport || fallback?.hdxPopulationReport || null;
	const osmInterimReport = alert.osmInterimReport || fallback?.osmInterimReport || null;
	const baselineDataProvenance = alert.baselineDataProvenance || fallback?.baselineDataProvenance || null;

	const pointCoords = derivePointCoordinates(meta, spatialReport);
	if (!pointCoords) {
		return {
			feature: null,
			warning: `Skipped event '${sanitizeText(meta.id, 80) || "unknown"}': missing valid coordinates.`,
		};
	}

	const hazardType = normalizeHazardType(meta.hazardType);
	const alertLevel = normalizeAlertLevel(alert.alertLevel);
	const eventKey = safeDerivedEventKey(meta.id, meta);
	const eventTime = meta.eventTime || meta.sourceIssuedAt || referenceNowIso;

	// Build footprint geometry (prefer upstream polygon, else geodesic buffer around epicenter)
	let footprintGeometry = extractPolygonGeometry(meta.hazardGeoJSON);
	if (!footprintGeometry) {
		try {
			const radiusKm = estimateBufferRadiusKm(hazardType, meta.magnitude);
			footprintGeometry = createGeodesicBuffer(pointCoords, radiusKm, 32);
		} catch (_) {
			footprintGeometry = null;
		}
	}

	// Strict unknown != 0 (R-02) exposure coverage integrity
	const covStatus = exposureCoverage?.status || "unknown";
	const outsideCoverage = covStatus === "outside_exposure_coverage" || covStatus === "no_exposure_layer";
	const hdxExposedPopulation = toFiniteNumber(hdxPopReport?.summary?.totalAreaWeightedExposedPopulation);
	const osmInterimFacilities = toFiniteNumber(osmInterimReport?.summary?.totalFacilities);

	let exposedPopulation = null;
	let exposedAssets = null;
	let estimatedDisplaced = null;
	let estimatedDirectLossUsd = null;

	if (outsideCoverage) {
		exposedPopulation = hdxExposedPopulation !== null ? hdxExposedPopulation : null;
		exposedAssets = osmInterimFacilities !== null ? osmInterimFacilities : null;
		estimatedDisplaced = null;
		estimatedDirectLossUsd = null;
	} else {
		exposedPopulation = toFiniteNumber(
			alert.summary?.totalExposedPopulation ?? spatialReport?.summary?.totalExposedPopulation,
		);
		exposedAssets = toFiniteNumber(spatialReport?.summary?.totalExposedAssets);
		estimatedDisplaced = toFiniteNumber(
			alert.summary?.estimatedDisplaced ??
				vulnerabilityReport?.sendaiFrameworkMetrics?.targetB_AffectedPeople?.estimatedDisplacedPopulation,
		);
		estimatedDirectLossUsd = toFiniteNumber(
			alert.summary?.estimatedDirectLossUsd ??
				vulnerabilityReport?.sendaiFrameworkMetrics?.targetC_DirectEconomicLoss?.estimatedDirectEconomicLossUsd,
		);
	}

	// Rapid humanitarian severity assessment (never reduce to hazard magnitude alone)
	let severity = {
		phase: null,
		label: "Indeterminate",
		score: null,
		dataConfidence: null,
		hazardOnlyBlocked: false,
	};
	try {
		const sevInput = { hazardType };
		if (exposedPopulation !== null) sevInput.affectedPopulation = exposedPopulation;
		if (exposedAssets !== null) sevInput.exposedFacilities = exposedAssets;
		if (!outsideCoverage && spatialReport) sevInput.spatialReport = spatialReport;
		if (!outsideCoverage && vulnerabilityReport) sevInput.vulnerabilityReport = vulnerabilityReport;
		const sev = evaluateHumanitarianSeverity(sevInput);
		severity = {
			phase: sev.severityPhase ?? null,
			label: sanitizeText(sev.severityLabel, 40) || "Indeterminate",
			score: toFiniteNumber(sev.compositeScore),
			dataConfidence: sev.dataConfidence ?? null,
			hazardOnlyBlocked: Boolean(sev.hazardOnlyBlocked),
		};
	} catch (_) {
		// Retain Indeterminate fallback
	}

	const hip = resolveHipTaxonomy(hazardType, meta.eventTypeCode);
	const rawTitle = meta.title || `${hazardType.toUpperCase()} Event (${meta.id || "unnamed"})`;
	const limitations = [];
	if (Array.isArray(vulnerabilityReport?.provenance?.limitations)) {
		for (const item of vulnerabilityReport.provenance.limitations.slice(0, 4)) {
			const clean = sanitizeText(item, 240);
			if (clean) limitations.push(clean);
		}
	}
	if (outsideCoverage) {
		const covNote = sanitizeText(exposureCoverage?.note, 260);
		if (covNote && !limitations.includes(covNote)) limitations.unshift(covNote);
	}

	const feature = {
		type: "Feature",
		id: eventKey,
		geometry: {
			type: "Point",
			coordinates: pointCoords,
		},
		properties: {
			id: sanitizeText(meta.id, 120) || eventKey,
			eventKey,
			title: sanitizeText(rawTitle, 220) || eventKey,
			region: sanitizeText(meta.place || meta.country || "Region unspecified", 180),
			country: sanitizeText(meta.country, 120),
			hazardType,
			alertLevel,
			reportMode: sanitizeText(alert.reportMode, 40) || "ledger_only",
			reportSuppressed: Boolean(alert.reportSuppressed),
			source: sanitizeText(meta.source, 60) || "unknown",
			magnitude: meta.magnitude,
			magType: sanitizeText(meta.magType, 24),
			depthKm: meta.depthKm,
			mmi: meta.mmi,
			tsunamiAlert: meta.tsunamiAlert ?? null,
			intensity: meta.intensity,
			intensityUnit: sanitizeText(meta.intensityUnit, 32),
			eventTime,
			sourceIssuedAt: meta.sourceIssuedAt,
			firstSeenAt: referenceNowIso,
			lastSeenAt: referenceNowIso,
			windowBucket: computeWindowBucket(eventTime, referenceNowMs, activeHours),
			previousAlertLevel: null,
			escalated: false,
			hip,
			severity,
			exposureCoverage: {
				status: sanitizeText(covStatus, 60) || "unknown",
				evaluatedAssets: toFiniteNumber(exposureCoverage?.evaluatedAssets),
				note: sanitizeText(exposureCoverage?.note, 280),
			},
			metrics: {
				exposedPopulation,
				hdxExposedPopulation,
				exposedAssets,
				osmInterimFacilities,
				estimatedDisplaced,
				estimatedDirectLossUsd,
			},
			baselineDataProvenance: baselineDataProvenance
				? {
						infrastructureTier: sanitizeText(baselineDataProvenance.infrastructure?.dataSourceTier, 40),
						boundariesTier: sanitizeText(baselineDataProvenance.boundaries?.dataSourceTier, 40),
						populationTier: sanitizeText(baselineDataProvenance.population?.dataSourceTier, 40),
					}
				: null,
			footprintGeometry,
			upstreamUrl: sanitizeHttpUrl(meta.url),
			caveatSummary:
				sanitizeText(vulnerabilityReport?.caveatSummary, 320) ||
				"Automated screening only; unverified and non-authoritative.",
			limitations,
			governance: { ...GOVERNANCE_METADATA },
		},
	};

	return { feature, warning: null };
}

/**
 * Merge previous rolling-window GeoJSON features with newly processed current-run features.
 * Deduplicates by eventKey, tracks alert escalations, updates windowBucket, and expires old events.
 */
function mergeRollingWindow(prevFeatures = [], currentFeatures = [], options = {}) {
	const windowDays = Number.isFinite(options.windowDays) && options.windowDays > 0 ? options.windowDays : DEFAULT_WINDOW_DAYS;
	const activeHours = Number.isFinite(options.activeHours) && options.activeHours > 0 ? options.activeHours : DEFAULT_ACTIVE_HOURS;
	const referenceNowIso = toValidIso(options.referenceNowIso) || new Date().toISOString();
	const referenceNowMs = Date.parse(referenceNowIso);
	const cutoffMs = referenceNowMs - windowDays * 86400000;

	const merged = new Map();

	for (const pf of Array.isArray(prevFeatures) ? prevFeatures : []) {
		if (!pf || pf.type !== "Feature" || !pf.geometry || !isValidLonLat(pf.geometry.coordinates)) continue;
		const key = pf.properties?.eventKey || pf.properties?.id || pf.id;
		if (!key) continue;
		merged.set(String(key), pf);
	}

	for (const cf of Array.isArray(currentFeatures) ? currentFeatures : []) {
		if (!cf || cf.type !== "Feature" || !cf.geometry || !isValidLonLat(cf.geometry.coordinates)) continue;
		const key = String(cf.properties?.eventKey || cf.properties?.id || cf.id);
		const existing = merged.get(key);
		if (!existing) {
			merged.set(key, cf);
			continue;
		}
		const prevProps = existing.properties || {};
		const curProps = cf.properties || {};
		const prevLevel = normalizeAlertLevel(prevProps.alertLevel);
		const curLevel = normalizeAlertLevel(curProps.alertLevel);
		const prevRank = ALERT_LEVEL_RANK[prevLevel] || 1;
		const curRank = ALERT_LEVEL_RANK[curLevel] || 1;
		const upgradedNow = curRank > prevRank;

		const prevFirstMs = Date.parse(prevProps.firstSeenAt || "");
		const curFirstMs = Date.parse(curProps.firstSeenAt || "");
		const firstSeenAt =
			Number.isFinite(prevFirstMs) && (!Number.isFinite(curFirstMs) || prevFirstMs <= curFirstMs)
				? prevProps.firstSeenAt
				: curProps.firstSeenAt || referenceNowIso;

		const prevLastMs = Date.parse(prevProps.lastSeenAt || "");
		const curLastMs = Date.parse(curProps.lastSeenAt || "");
		const lastSeenAt =
			Number.isFinite(curLastMs) && (!Number.isFinite(prevLastMs) || curLastMs >= prevLastMs)
				? curProps.lastSeenAt
				: prevProps.lastSeenAt || referenceNowIso;

		merged.set(key, {
			...cf,
			properties: {
				...curProps,
				firstSeenAt,
				lastSeenAt,
				previousAlertLevel: upgradedNow
					? prevLevel
					: prevProps.previousAlertLevel || null,
				escalated: Boolean(upgradedNow || prevProps.escalated),
			},
		});
	}

	const kept = [];
	for (const feat of merged.values()) {
		const props = feat.properties || {};
		const tsIso = props.eventTime || props.lastSeenAt || props.firstSeenAt;
		const tsMs = Date.parse(tsIso || "");
		if (Number.isFinite(tsMs) && tsMs < cutoffMs) {
			continue;
		}
		kept.push({
			...feat,
			properties: {
				...props,
				alertLevel: normalizeAlertLevel(props.alertLevel),
				hazardType: normalizeHazardType(props.hazardType),
				windowBucket: computeWindowBucket(tsIso, referenceNowMs, activeHours),
			},
		});
	}

	kept.sort((a, b) => {
		const ta = Date.parse(a.properties?.eventTime || a.properties?.lastSeenAt || "") || 0;
		const tb = Date.parse(b.properties?.eventTime || b.properties?.lastSeenAt || "") || 0;
		if (tb !== ta) return tb - ta;
		const ra = ALERT_LEVEL_RANK[a.properties?.alertLevel] || 1;
		const rb = ALERT_LEVEL_RANK[b.properties?.alertLevel] || 1;
		if (rb !== ra) return rb - ra;
		return String(a.properties?.id || "").localeCompare(String(b.properties?.id || ""));
	});

	return kept;
}

function computeWindowStats(features = []) {
	const stats = {
		totalEvents: features.length,
		active72hCount: 0,
		recent7dCount: 0,
		escalatedCount: 0,
		byAlertLevel: { red: 0, orange: 0, yellow: 0, green: 0 },
		byHazard: { earthquake: 0, cyclone: 0, flood: 0, volcano: 0, other: 0 },
	};
	for (const f of features) {
		const p = f.properties || {};
		if (p.windowBucket === "active_72h") stats.active72hCount++;
		else stats.recent7dCount++;
		if (p.escalated) stats.escalatedCount++;
		const lvl = normalizeAlertLevel(p.alertLevel);
		stats.byAlertLevel[lvl] = (stats.byAlertLevel[lvl] || 0) + 1;
		const hz = normalizeHazardType(p.hazardType);
		stats.byHazard[hz] = (stats.byHazard[hz] || 0) + 1;
	}
	return stats;
}

function sanitizeFeedHealth(rawFeedHealth) {
	if (!rawFeedHealth || typeof rawFeedHealth !== "object") return {};
	const out = {};
	for (const [source, fh] of Object.entries(rawFeedHealth)) {
		const key = sanitizeText(source, 40);
		if (!key || !fh || typeof fh !== "object") continue;
		out[key] = {
			status: sanitizeText(fh.status, 40) || "unknown",
			eventsReturned: toFiniteNumber(fh.eventsReturned),
			eventsFetched: toFiniteNumber(fh.eventsFetched ?? fh.rawEventsFetched),
			freshnessStatus: sanitizeText(fh.freshness?.status, 40) || "unknown",
			fresh: typeof fh.freshness?.fresh === "boolean" ? fh.freshness.fresh : null,
			lastSourceIssuedAt: toValidIso(fh.lastSourceIssuedAt ?? fh.freshness?.sourceIssuedAt),
			checkpointAdvanced: typeof fh.checkpointAdvanced === "boolean" ? fh.checkpointAdvanced : null,
			errorMessage: sanitizeText(fh.error?.message || fh.errorMessage, 240),
		};
	}
	return out;
}

function resolveActionsRunUrl(explicitUrl) {
	const cleanExplicit = sanitizeHttpUrl(explicitUrl);
	if (cleanExplicit) return cleanExplicit;
	if (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID) {
		return sanitizeHttpUrl(
			`${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
		);
	}
	return null;
}

/**
 * Build both `latest.geojson` and `latest-summary.json` objects deterministically.
 */
function buildShadowFeed(input = {}) {
	const runSummary = input.runSummary || {};
	const prevFeed = input.prevFeed || null;
	const windowDays = Number.isFinite(input.windowDays) && input.windowDays > 0 ? input.windowDays : DEFAULT_WINDOW_DAYS;
	const activeHours = Number.isFinite(input.activeHours) && input.activeHours > 0 ? input.activeHours : DEFAULT_ACTIVE_HOURS;
	const referenceNowIso =
		toValidIso(input.nowIso || runSummary.completedAt || runSummary.timestamp || runSummary.startedAt) ||
		new Date().toISOString();

	const warnings = [];
	const currentFeatures = [];
	for (const alert of Array.isArray(runSummary.alerts) ? runSummary.alerts : []) {
		const { feature, warning } = enrichAlertFeature(alert, {
			alertsDir: input.alertsDir,
			referenceNowIso,
			activeHours,
		});
		if (feature) currentFeatures.push(feature);
		if (warning) warnings.push(sanitizeText(warning, 240));
	}

	const prevFeatures = Array.isArray(prevFeed?.features) ? prevFeed.features : [];
	const features = mergeRollingWindow(prevFeatures, currentFeatures, {
		windowDays,
		activeHours,
		referenceNowIso,
	});
	const windowStats = computeWindowStats(features);

	const snapshotHash = computeSnapshotHash({
		schemaVersion: SHADOW_FEED_SCHEMA_VERSION,
		runId: runSummary.runId || null,
		completedAt: referenceNowIso,
		featureIds: features.map((f) => `${f.id}:${f.properties.alertLevel}:${f.properties.lastSeenAt}`),
	});

	const actionsRunUrl = resolveActionsRunUrl(input.actionsRunUrl);
	const coverageStatus = sanitizeText(runSummary.coverageStatus, 80) || "unknown";
	const rawCoverageNote =
		runSummary.coverageNote ||
		(windowStats.totalEvents === 0 && runSummary.status === "success"
			? "No events met configured screening thresholds in the monitored window and sources; this indicates no matching feed events, not an absence of physical hazard risk."
			: null);

	const geojson = redactSensitiveObject({
		type: "FeatureCollection",
		schemaVersion: SHADOW_FEED_SCHEMA_VERSION,
		generatedAt: referenceNowIso,
		runId: sanitizeText(runSummary.runId, 120),
		commitSha: sanitizeText(runSummary.commitSha, 64),
		scopeId: sanitizeText(runSummary.scopeId, 64) || "global",
		windowDays,
		activeWindowHours: activeHours,
		snapshotHash,
		governance: { ...GOVERNANCE_METADATA },
		features,
	});

	const summary = redactSensitiveObject({
		schemaVersion: SHADOW_FEED_SCHEMA_VERSION,
		generatedAt: referenceNowIso,
		runId: sanitizeText(runSummary.runId, 120),
		commitSha: sanitizeText(runSummary.commitSha, 64),
		scopeId: sanitizeText(runSummary.scopeId, 64) || "global",
		status: sanitizeText(runSummary.status, 40) || "unknown",
		exitCode: toFiniteNumber(runSummary.exitCode),
		mode: sanitizeText(runSummary.mode, 32) || "single-run",
		readOnly: runSummary.readOnly !== false,
		startedAt: toValidIso(runSummary.startedAt),
		completedAt: toValidIso(runSummary.completedAt || runSummary.timestamp) || referenceNowIso,
		staleAfterHours: DEFAULT_STALE_AFTER_HOURS,
		windowDays,
		activeWindowHours: activeHours,
		coverageStatus,
		coverageNote: sanitizeText(rawCoverageNote, 400),
		actionsRunUrl,
		feedHealth: sanitizeFeedHealth(runSummary.feedHealth),
		counts: {
			eventsFetched: toFiniteNumber(runSummary.counts?.eventsFetched ?? runSummary.eventsChecked),
			qualifyingEvents: toFiniteNumber(runSummary.counts?.qualifyingEvents ?? runSummary.qualifyingEventsTriggered),
			assessed: toFiniteNumber(runSummary.counts?.assessed),
			skippedDuplicates: toFiniteNumber(runSummary.counts?.skippedDuplicates),
			ambiguousDuplicatesHeld: toFiniteNumber(runSummary.counts?.ambiguousDuplicatesHeld),
		},
		windowStats,
		warnings: warnings.filter(Boolean).slice(0, 20),
		snapshotHash,
		governance: { ...GOVERNANCE_METADATA },
	});

	return { geojson, summary };
}

function parseCliArgs(argv) {
	const args = {
		summary: null,
		alertsDir: "./alerts",
		prevFeed: null,
		outDir: "./data/shadow-monitor",
		windowDays: DEFAULT_WINDOW_DAYS,
		activeHours: DEFAULT_ACTIVE_HOURS,
		actionsRunUrl: null,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const next = argv[i + 1];
		if (a === "--summary" && next) { args.summary = next; i++; }
		else if (a === "--alerts-dir" && next) { args.alertsDir = next; i++; }
		else if (a === "--prev-feed" && next) { args.prevFeed = next; i++; }
		else if (a === "--out-dir" && next) { args.outDir = next; i++; }
		else if (a === "--window-days" && next) { args.windowDays = Number(next); i++; }
		else if (a === "--active-hours" && next) { args.activeHours = Number(next); i++; }
		else if (a === "--actions-run-url" && next) { args.actionsRunUrl = next; i++; }
	}
	return args;
}

function readJsonIfExists(filePath) {
	if (!filePath) return null;
	const resolved = path.resolve(filePath);
	if (!fs.existsSync(resolved)) return null;
	try {
		const raw = fs.readFileSync(resolved, "utf8").trim();
		if (!raw || !raw.startsWith("{")) return null;
		return JSON.parse(raw);
	} catch (_) {
		return null;
	}
}

function runCli(argv = process.argv.slice(2)) {
	const args = parseCliArgs(argv);
	if (!args.summary) {
		console.error("Usage: node scripts/build-shadow-feed.js --summary <run-summary.json> [--alerts-dir ./alerts] [--prev-feed latest.geojson] [--out-dir ./data/shadow-monitor] [--window-days 7]");
		process.exit(1);
	}
	const summaryPath = path.resolve(args.summary);
	if (!fs.existsSync(summaryPath)) {
		console.error(`Run summary not found: ${summaryPath}`);
		process.exit(1);
	}
	const runSummary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
	const prevFeed = readJsonIfExists(args.prevFeed);

	const { geojson, summary } = buildShadowFeed({
		runSummary,
		prevFeed,
		alertsDir: args.alertsDir,
		windowDays: args.windowDays,
		activeHours: args.activeHours,
		actionsRunUrl: args.actionsRunUrl,
	});

	const outDir = path.resolve(args.outDir);
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(path.join(outDir, "latest.geojson"), JSON.stringify(geojson, null, 2) + "\n", "utf8");
	fs.writeFileSync(path.join(outDir, "latest-summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");

	console.log(
		`Built shadow feed: ${summary.windowStats.totalEvents} event(s) (${summary.windowStats.active72hCount} active <=${summary.activeWindowHours}h, ${summary.windowStats.recent7dCount} recent 3-${summary.windowDays}d) -> ${outDir}`,
	);
}

if (require.main === module) {
	runCli();
}

module.exports = {
	SHADOW_FEED_SCHEMA_VERSION,
	DEFAULT_WINDOW_DAYS,
	DEFAULT_ACTIVE_HOURS,
	GOVERNANCE_METADATA,
	normalizeAlertLevel,
	normalizeHazardType,
	computeWindowBucket,
	enrichAlertFeature,
	mergeRollingWindow,
	buildShadowFeed,
	runCli,
};
