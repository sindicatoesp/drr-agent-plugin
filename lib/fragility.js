/**
 * GEM & HAZUS Illustrative Baseline Fragility & Vulnerability Curves
 * Implements lognormal fragility functions for structural damage states
 * and depth-damage functions for flood and cyclone wind screening.
 *
 * Note (C-06 / R-04): These curves use representative illustrative baseline parameters.
 * They are registered in lib/registry.js and must not be claimed as full locally calibrated
 * HAZUS production loss models without regional inventory & calibration verification.
 */

const { lognormalCdf } = require("./utils");
const { getRegisteredMethod, checkDomainApplicability } = require("./registry");
const {
	normalizeHazardIntensity,
	buildScientificMaturityMetadata,
	renderScientificCaveatText,
} = require("./contracts");

function buildFragilityMaturity(reg) {
	const rangeStr = reg.validRange
		? `[${reg.validRange.min ?? `>${reg.validRange.minExclusive}`}, ${reg.validRange.max}] ${reg.inputUnit}`
		: "unspecified range";
	const scientificMaturity = buildScientificMaturityMetadata({
		calibrationStatus: reg.productionStatus,
		validationMaturity: reg.productionStatus === "calibrated_local" ? "L0-L3_local_calibrated" : "L0-L3_screening_only",
		domainOfValidity: `${reg.geography}; valid intensity range ${rangeStr}`,
		humanReviewRequired: true,
	});
	return {
		scientificMaturity,
		caveatSummary: renderScientificCaveatText(scientificMaturity),
	};
}

/**
 * Structural taxonomy parameters for seismic fragility (illustrative GEM/HAZUS baseline)
 * Medians (theta, in g of Peak Ground Acceleration - PGA) and dispersion (beta)
 */
const SEISMIC_FRAGILITY_PARAMS = {
	URM: {
		name: "Unreinforced Masonry Bearing Wall (Low-Rise)",
		slight: { theta: 0.12, beta: 0.65 },
		moderate: { theta: 0.22, beta: 0.65 },
		extensive: { theta: 0.38, beta: 0.68 },
		complete: { theta: 0.65, beta: 0.70 },
	},
	C1_PRE_CODE: {
		name: "Concrete Moment Frame (Non-Ductile Pre-Code)",
		slight: { theta: 0.15, beta: 0.64 },
		moderate: { theta: 0.26, beta: 0.65 },
		extensive: { theta: 0.50, beta: 0.66 },
		complete: { theta: 0.85, beta: 0.68 },
	},
	C1_MODERATE_CODE: {
		name: "Concrete Moment Frame (Moderate-Code Ductile)",
		slight: { theta: 0.25, beta: 0.60 },
		moderate: { theta: 0.45, beta: 0.62 },
		extensive: { theta: 0.80, beta: 0.65 },
		complete: { theta: 1.30, beta: 0.65 },
	},
	C2: {
		name: "Concrete Shear Wall (Low-Rise)",
		slight: { theta: 0.28, beta: 0.60 },
		moderate: { theta: 0.52, beta: 0.62 },
		extensive: { theta: 0.95, beta: 0.64 },
		complete: { theta: 1.50, beta: 0.65 },
	},
	S1: {
		name: "Steel Moment Frame (Low-Rise)",
		slight: { theta: 0.22, beta: 0.60 },
		moderate: { theta: 0.40, beta: 0.62 },
		extensive: { theta: 0.75, beta: 0.64 },
		complete: { theta: 1.25, beta: 0.65 },
	},
	W1: {
		name: "Wood Light Frame (Residential)",
		slight: { theta: 0.18, beta: 0.55 },
		moderate: { theta: 0.35, beta: 0.58 },
		extensive: { theta: 0.70, beta: 0.60 },
		complete: { theta: 1.20, beta: 0.62 },
	},
};

/**
 * HAZUS Standard Damage Ratios (central damage factor / structural loss ratio per state)
 */
const DAMAGE_RATIO_WEIGHTS = {
	none: 0.0,
	slight: 0.05,
	moderate: 0.25,
	extensive: 0.60,
	complete: 1.0,
};

/**
 * Calculate seismic damage state probabilities for a given taxonomy and PGA (g)
 * @param {string} taxonomy - Building class key (e.g. 'URM', 'C1_PRE_CODE')
 * @param {number} pga - Peak Ground Acceleration in g (e.g. 0.35)
 * @param {object} options - { unit: 'g'|'m/s2'|'cm/s2'|'gal'|'%g', strict: boolean, mode: 'exploratory'|'production' }
 * @returns {object} Probabilities for each damage state, Mean Damage Ratio (MDR), and method provenance
 */
function evaluateSeismicFragility(taxonomy, pga, options = {}) {
	if (!taxonomy || typeof taxonomy !== "string") {
		throw new Error("MISSING_REQUIRED_INPUT: structural taxonomy is required (e.g. URM, C1_PRE_CODE, C2, S1, W1).");
	}
	const normInt = normalizeHazardIntensity("earthquake", pga, options.unit || options.intensityUnit || "g");
	if (!normInt.valid) {
		throw new Error(`${normInt.error.code}: ${normInt.error.message}`);
	}
	const pgaG = normInt.intensity;

	const normalizedKey = taxonomy.trim().toUpperCase();
	const methodId = options.methodId || "fragility.seismic.gem_hazus_baseline";
	const reg = getRegisteredMethod(methodId);
	const localCurves = options.localCurves || reg?.curves || null;
	const params =
		localCurves?.[taxonomy] ||
		localCurves?.[normalizedKey] ||
		SEISMIC_FRAGILITY_PARAMS[taxonomy] ||
		SEISMIC_FRAGILITY_PARAMS[normalizedKey];
	if (!params) {
		throw new Error(
			`UNREGISTERED_ASSET_CLASS: Unknown seismic taxonomy '${taxonomy}'. Supported classes: ${Object.keys(SEISMIC_FRAGILITY_PARAMS).join(", ")}.`,
		);
	}

	const appCheck = checkDomainApplicability(
		methodId,
		{ value: pgaG === 0 ? 0.0001 : pgaG, assetClass: normalizedKey },
		{ outOfDomainPolicy: options.strict ? "reject" : "warn", mode: options.mode || "exploratory" },
	);
	if (!appCheck.applicable) {
		throw new Error(appCheck.errors.map((e) => `${e.code}: ${e.message}`).join("; "));
	}

	// Zero-intensity behavior: 0 PGA => P(exceed) = 0, P(none) = 1, MDR = 0
	const pExceedSlight = pgaG === 0 ? 0 : lognormalCdf(pgaG, params.slight.theta, params.slight.beta);
	const pExceedModerate = pgaG === 0 ? 0 : lognormalCdf(pgaG, params.moderate.theta, params.moderate.beta);
	const pExceedExtensive = pgaG === 0 ? 0 : lognormalCdf(pgaG, params.extensive.theta, params.extensive.beta);
	const pExceedComplete = pgaG === 0 ? 0 : lognormalCdf(pgaG, params.complete.theta, params.complete.beta);

	const pNone = Math.max(0, 1.0 - pExceedSlight);
	const pSlight = Math.max(0, pExceedSlight - pExceedModerate);
	const pModerate = Math.max(0, pExceedModerate - pExceedExtensive);
	const pExtensive = Math.max(0, pExceedExtensive - pExceedComplete);
	const pComplete = Math.max(0, pExceedComplete);

	const meanDamageRatio =
		pNone * DAMAGE_RATIO_WEIGHTS.none +
		pSlight * DAMAGE_RATIO_WEIGHTS.slight +
		pModerate * DAMAGE_RATIO_WEIGHTS.moderate +
		pExtensive * DAMAGE_RATIO_WEIGHTS.extensive +
		pComplete * DAMAGE_RATIO_WEIGHTS.complete;

	const discreteProbabilities = {
		none: parseFloat(pNone.toFixed(4)),
		slight: parseFloat(pSlight.toFixed(4)),
		moderate: parseFloat(pModerate.toFixed(4)),
		extensive: parseFloat(pExtensive.toFixed(4)),
		complete: parseFloat(pComplete.toFixed(4)),
	};
	const dominantState = Object.keys(discreteProbabilities).reduce((a, b) =>
		discreteProbabilities[a] > discreteProbabilities[b] ? a : b,
	);
	const ems98Map = crosswalkDamageScale(dominantState, "hazus", "ems98");

	return {
		taxonomy: normalizedKey,
		description: params.name,
		hazardIntensityPGA: pgaG,
		unit: "g",
		unitConversion: normInt.conversion,
		exceedanceProbabilities: {
			slight: parseFloat(pExceedSlight.toFixed(4)),
			moderate: parseFloat(pExceedModerate.toFixed(4)),
			extensive: parseFloat(pExceedExtensive.toFixed(4)),
			complete: parseFloat(pExceedComplete.toFixed(4)),
		},
		discreteProbabilities,
		ems98ApproximateMapping: {
			dominantHazusState: dominantState,
			mappedEms98Grades: ems98Map.mappedGrades,
			primaryEms98Grade: ems98Map.primaryMappedGrade,
			isOneToOne: ems98Map.isOneToOne,
			note: "Approximate crosswalk from HAZUS dominant damage state to EMS-98 (D0-D5); complete maps to D4/D5.",
		},
		meanDamageRatio: parseFloat(meanDamageRatio.toFixed(4)),
		expectedDamagePercentage: parseFloat((meanDamageRatio * 100).toFixed(2)),
		method: {
			id: reg.id,
			version: reg.version,
			productionStatus: reg.productionStatus,
			reference: reg.reference,
			limitations: reg.limitations,
		},
		...buildFragilityMaturity(reg),
		warnings: appCheck.warnings,
	};
}

const VALID_FLOOD_OCCUPANCIES = new Set(["residential_1story", "residential_2story", "commercial"]);

/**
 * Flood Depth-Damage Function (Illustrative FIA / HAZUS Depth-Damage Baseline)
 * @param {number} depthMeters - Inundation depth in meters above ground/first floor
 * @param {string} occupancy - 'residential_1story', 'residential_2story', 'commercial'
 * @param {object} options - { unit: 'm'|'cm'|'ft', strict: boolean, mode: 'exploratory'|'production' }
 * @returns {object} Mean damage ratio and estimated structure/content loss
 */
function evaluateFloodDamage(depthMeters, occupancy = "residential_1story", options = {}) {
	const normInt = normalizeHazardIntensity("flood", depthMeters, options.unit || options.intensityUnit || "m");
	if (!normInt.valid) {
		throw new Error(`${normInt.error.code}: ${normInt.error.message}`);
	}
	const d = normInt.intensity;
	const occ = occupancy || "residential_1story";

	const methodId = options.methodId || "fragility.flood.fia_hazus_baseline";
	const reg = getRegisteredMethod(methodId);
	const localCurvePoints = options.localCurves?.[occ] || reg?.curves?.[occ] || null;
	if (!VALID_FLOOD_OCCUPANCIES.has(occ) && !localCurvePoints) {
		throw new Error(
			`UNREGISTERED_ASSET_CLASS: Unsupported flood occupancy '${occ}'. Supported: ${Array.from(VALID_FLOOD_OCCUPANCIES).join(", ")}.`,
		);
	}

	const appCheck = checkDomainApplicability(
		methodId,
		{ value: d, assetClass: occ },
		{ outOfDomainPolicy: options.strict ? "reject" : "warn", mode: options.mode || "exploratory" },
	);
	if (!appCheck.applicable) {
		throw new Error(appCheck.errors.map((e) => `${e.code}: ${e.message}`).join("; "));
	}

	let structuralDamageRatio = 0.0;
	let contentDamageRatio = 0.0;

	if (d === 0) {
		structuralDamageRatio = 0.0;
		contentDamageRatio = 0.0;
	} else if (Array.isArray(localCurvePoints) && localCurvePoints.length > 0) {
		const sorted = localCurvePoints.slice().sort((a, b) => a.depthMeters - b.depthMeters);
		if (d <= sorted[0].depthMeters) {
			structuralDamageRatio = sorted[0].structuralDamageRatio;
			contentDamageRatio = sorted[0].contentDamageRatio;
		} else if (d >= sorted[sorted.length - 1].depthMeters) {
			structuralDamageRatio = sorted[sorted.length - 1].structuralDamageRatio;
			contentDamageRatio = sorted[sorted.length - 1].contentDamageRatio;
		} else {
			for (let i = 0; i < sorted.length - 1; i++) {
				const p0 = sorted[i];
				const p1 = sorted[i + 1];
				if (d >= p0.depthMeters && d <= p1.depthMeters) {
					const t = (d - p0.depthMeters) / Math.max(1e-9, p1.depthMeters - p0.depthMeters);
					structuralDamageRatio = p0.structuralDamageRatio + t * (p1.structuralDamageRatio - p0.structuralDamageRatio);
					contentDamageRatio = p0.contentDamageRatio + t * (p1.contentDamageRatio - p0.contentDamageRatio);
					break;
				}
			}
		}
	} else if (occ === "residential_1story") {
		if (d <= 0.3) {
			structuralDamageRatio = 0.08 + (d / 0.3) * 0.06; // 8% - 14%
			contentDamageRatio = 0.12 + (d / 0.3) * 0.12;
		} else if (d <= 1.0) {
			structuralDamageRatio = 0.14 + ((d - 0.3) / 0.7) * 0.22; // 14% - 36%
			contentDamageRatio = 0.24 + ((d - 0.3) / 0.7) * 0.30;
		} else if (d <= 2.5) {
			structuralDamageRatio = 0.36 + ((d - 1.0) / 1.5) * 0.24; // 36% - 60%
			contentDamageRatio = 0.54 + ((d - 1.0) / 1.5) * 0.26;
		} else {
			structuralDamageRatio = Math.min(0.85, 0.6 + (d - 2.5) * 0.08);
			contentDamageRatio = Math.min(0.95, 0.8 + (d - 2.5) * 0.05);
		}
	} else if (occ === "residential_2story") {
		// Two-story residential: second story reduces fractional structural & content exposure at low-to-mid depths
		if (d <= 0.3) {
			structuralDamageRatio = 0.05 + (d / 0.3) * 0.05; // 5% - 10%
			contentDamageRatio = 0.08 + (d / 0.3) * 0.08;
		} else if (d <= 1.5) {
			structuralDamageRatio = 0.10 + ((d - 0.3) / 1.2) * 0.18; // 10% - 28%
			contentDamageRatio = 0.16 + ((d - 0.3) / 1.2) * 0.24;
		} else if (d <= 3.0) {
			structuralDamageRatio = 0.28 + ((d - 1.5) / 1.5) * 0.22; // 28% - 50%
			contentDamageRatio = 0.40 + ((d - 1.5) / 1.5) * 0.28;
		} else {
			structuralDamageRatio = Math.min(0.80, 0.50 + (d - 3.0) * 0.07);
			contentDamageRatio = Math.min(0.92, 0.68 + (d - 3.0) * 0.06);
		}
	} else {
		// commercial
		if (d <= 0.5) {
			structuralDamageRatio = (d / 0.5) * 0.18;
			contentDamageRatio = (d / 0.5) * 0.35;
		} else if (d <= 2.0) {
			structuralDamageRatio = 0.18 + ((d - 0.5) / 1.5) * 0.35;
			contentDamageRatio = 0.35 + ((d - 0.5) / 1.5) * 0.45;
		} else {
			structuralDamageRatio = Math.min(0.75, 0.53 + (d - 2.0) * 0.07);
			contentDamageRatio = Math.min(0.95, 0.8 + (d - 2.0) * 0.05);
		}
	}

	return {
		occupancy: occ,
		inundationDepthMeters: d,
		unit: "m",
		unitConversion: normInt.conversion,
		structuralDamageRatio: parseFloat(structuralDamageRatio.toFixed(4)),
		contentDamageRatio: parseFloat(contentDamageRatio.toFixed(4)),
		combinedMeanDamageRatio: parseFloat(
			(structuralDamageRatio * 0.6 + contentDamageRatio * 0.4).toFixed(4),
		),
		method: {
			id: reg.id,
			version: reg.version,
			productionStatus: reg.productionStatus,
			reference: reg.reference,
			limitations: reg.limitations,
		},
		...buildFragilityMaturity(reg),
		warnings: appCheck.warnings,
	};
}

/**
 * Tropical Cyclone / Wind Damage Screening (Saffir-Simpson Screening Table)
 * @param {number} windSpeedKmh - Max sustained wind speed in km/h
 * @param {object} options - { unit: 'km/h'|'m/s'|'kt'|'mph', strict: boolean, mode: 'exploratory'|'production' }
 * @returns {object} Saffir-Simpson category, damage ratios, and method provenance
 */
function evaluateWindDamage(windSpeedKmh, options = {}) {
	const normInt = normalizeHazardIntensity("wind", windSpeedKmh, options.unit || options.intensityUnit || "km/h");
	if (!normInt.valid) {
		throw new Error(`${normInt.error.code}: ${normInt.error.message}`);
	}
	const w = normInt.intensity;

	const methodId = "fragility.wind.saffir_simpson_screening";
	const appCheck = checkDomainApplicability(
		methodId,
		{ value: w },
		{ outOfDomainPolicy: options.strict ? "reject" : "warn", mode: options.mode || "exploratory" },
	);
	if (!appCheck.applicable) {
		throw new Error(appCheck.errors.map((e) => `${e.code}: ${e.message}`).join("; "));
	}

	let category = 0;
	let damageState = "None";
	let meanDamageRatio = 0.0;

	if (w === 0) {
		category = 0;
		damageState = "Calm / No Wind";
		meanDamageRatio = 0.0;
	} else if (w < 63) {
		category = 0;
		damageState = "Below Tropical Storm";
		meanDamageRatio = 0.0;
	} else if (w < 119) {
		category = 0;
		damageState = "Tropical Storm";
		meanDamageRatio = 0.02;
	} else if (w < 154) {
		category = 1;
		damageState = "Category 1 Hurricane";
		meanDamageRatio = 0.08;
	} else if (w < 178) {
		category = 2;
		damageState = "Category 2 Hurricane";
		meanDamageRatio = 0.22;
	} else if (w < 209) {
		category = 3;
		damageState = "Category 3 Major Hurricane";
		meanDamageRatio = 0.45;
	} else if (w < 252) {
		category = 4;
		damageState = "Category 4 Catastrophic Hurricane";
		meanDamageRatio = 0.72;
	} else {
		category = 5;
		damageState = "Category 5 Catastrophic Hurricane";
		meanDamageRatio = 0.92;
	}

	const reg = getRegisteredMethod(methodId);

	return {
		windSpeedKmh: w,
		windSpeedMps: parseFloat((w / 3.6).toFixed(1)),
		unit: "km/h",
		unitConversion: normInt.conversion,
		saffirSimpsonCategory: category,
		intensityLabel: damageState,
		meanDamageRatio: parseFloat(meanDamageRatio.toFixed(4)),
		expectedDamagePercentage: parseFloat((meanDamageRatio * 100).toFixed(1)),
		method: {
			id: reg.id,
			version: reg.version,
			productionStatus: reg.productionStatus,
			reference: reg.reference,
			limitations: reg.limitations,
		},
		...buildFragilityMaturity(reg),
		warnings: appCheck.warnings,
	};
}

/**
 * Standardized Multi-Scale Damage Grading Crosswalk
 * Supports: hazus, ems98, xbd, copernicus_ems, unosat
 */
const DAMAGE_SCALE_CROSSWALK = {
	hazus: {
		none: {
			hazus: ["none"], ems98: ["D0"], xbd: ["no-damage"], copernicus_ems: ["no_visible_damage"], unosat: ["no_visible_damage"],
			drRange: [0.0, 0.0],
		},
		slight: {
			hazus: ["slight"], ems98: ["D1"], xbd: ["minor-damage"], copernicus_ems: ["possibly_damaged"], unosat: ["possible_damage"],
			drRange: [0.01, 0.10],
		},
		moderate: {
			hazus: ["moderate"], ems98: ["D2"], xbd: ["minor-damage", "major-damage"], copernicus_ems: ["damaged"], unosat: ["moderate_damage"],
			primary: { xbd: "major-damage" },
			drRange: [0.10, 0.40],
		},
		extensive: {
			hazus: ["extensive"], ems98: ["D3"], xbd: ["major-damage"], copernicus_ems: ["damaged"], unosat: ["severe_damage"],
			drRange: [0.40, 0.80],
		},
		complete: {
			hazus: ["complete"], ems98: ["D4", "D5"], xbd: ["destroyed"], copernicus_ems: ["destroyed"], unosat: ["destroyed"],
			primary: { ems98: "D5" },
			drRange: [0.80, 1.00],
		},
	},
	ems98: {
		D0: {
			ems98: ["D0"], hazus: ["none"], xbd: ["no-damage"], copernicus_ems: ["no_visible_damage"], unosat: ["no_visible_damage"],
			drRange: [0.0, 0.0],
		},
		D1: {
			ems98: ["D1"], hazus: ["slight"], xbd: ["minor-damage"], copernicus_ems: ["possibly_damaged"], unosat: ["possible_damage"],
			drRange: [0.01, 0.10],
		},
		D2: {
			ems98: ["D2"], hazus: ["moderate"], xbd: ["minor-damage", "major-damage"], copernicus_ems: ["damaged"], unosat: ["moderate_damage"],
			primary: { xbd: "minor-damage" },
			drRange: [0.10, 0.35],
		},
		D3: {
			ems98: ["D3"], hazus: ["extensive"], xbd: ["major-damage"], copernicus_ems: ["damaged"], unosat: ["severe_damage"],
			drRange: [0.35, 0.75],
		},
		D4: {
			ems98: ["D4"], hazus: ["complete"], xbd: ["major-damage", "destroyed"], copernicus_ems: ["damaged", "destroyed"], unosat: ["severe_damage", "destroyed"],
			primary: { xbd: "destroyed", copernicus_ems: "destroyed", unosat: "destroyed" },
			drRange: [0.75, 0.95],
		},
		D5: {
			ems98: ["D5"], hazus: ["complete"], xbd: ["destroyed"], copernicus_ems: ["destroyed"], unosat: ["destroyed"],
			drRange: [0.95, 1.00],
		},
	},
	xbd: {
		"no-damage": {
			xbd: ["no-damage"], hazus: ["none"], ems98: ["D0"], copernicus_ems: ["no_visible_damage"], unosat: ["no_visible_damage"],
			drRange: [0.0, 0.0],
		},
		"minor-damage": {
			xbd: ["minor-damage"], hazus: ["slight", "moderate"], ems98: ["D1", "D2"], copernicus_ems: ["possibly_damaged", "damaged"], unosat: ["possible_damage", "moderate_damage"],
			primary: { hazus: "slight", ems98: "D1", copernicus_ems: "possibly_damaged", unosat: "possible_damage" },
			drRange: [0.01, 0.25],
		},
		"major-damage": {
			xbd: ["major-damage"], hazus: ["moderate", "extensive"], ems98: ["D2", "D3", "D4"], copernicus_ems: ["damaged"], unosat: ["moderate_damage", "severe_damage"],
			primary: { hazus: "extensive", ems98: "D3", unosat: "severe_damage" },
			drRange: [0.25, 0.80],
		},
		destroyed: {
			xbd: ["destroyed"], hazus: ["complete"], ems98: ["D4", "D5"], copernicus_ems: ["destroyed"], unosat: ["destroyed"],
			primary: { ems98: "D5" },
			drRange: [0.80, 1.00],
		},
	},
	copernicus_ems: {
		no_visible_damage: {
			copernicus_ems: ["no_visible_damage"], hazus: ["none"], ems98: ["D0"], xbd: ["no-damage"], unosat: ["no_visible_damage"],
			drRange: [0.0, 0.0],
		},
		possibly_damaged: {
			copernicus_ems: ["possibly_damaged"], hazus: ["slight"], ems98: ["D1"], xbd: ["minor-damage"], unosat: ["possible_damage"],
			drRange: [0.01, 0.15],
		},
		damaged: {
			copernicus_ems: ["damaged"], hazus: ["moderate", "extensive"], ems98: ["D2", "D3"], xbd: ["minor-damage", "major-damage"], unosat: ["moderate_damage", "severe_damage"],
			primary: { hazus: "moderate", ems98: "D2", xbd: "major-damage", unosat: "moderate_damage" },
			drRange: [0.15, 0.75],
		},
		destroyed: {
			copernicus_ems: ["destroyed"], hazus: ["complete"], ems98: ["D4", "D5"], xbd: ["destroyed"], unosat: ["destroyed"],
			primary: { ems98: "D5" },
			drRange: [0.75, 1.00],
		},
	},
	unosat: {
		no_visible_damage: {
			unosat: ["no_visible_damage"], hazus: ["none"], ems98: ["D0"], xbd: ["no-damage"], copernicus_ems: ["no_visible_damage"],
			drRange: [0.0, 0.0],
		},
		possible_damage: {
			unosat: ["possible_damage"], hazus: ["slight"], ems98: ["D1"], xbd: ["minor-damage"], copernicus_ems: ["possibly_damaged"],
			drRange: [0.01, 0.15],
		},
		moderate_damage: {
			unosat: ["moderate_damage"], hazus: ["moderate"], ems98: ["D2"], xbd: ["minor-damage", "major-damage"], copernicus_ems: ["damaged"],
			primary: { xbd: "minor-damage" },
			drRange: [0.15, 0.40],
		},
		severe_damage: {
			unosat: ["severe_damage"], hazus: ["extensive"], ems98: ["D3", "D4"], xbd: ["major-damage"], copernicus_ems: ["damaged"],
			primary: { ems98: "D3" },
			drRange: [0.40, 0.80],
		},
		destroyed: {
			unosat: ["destroyed"], hazus: ["complete"], ems98: ["D4", "D5"], xbd: ["destroyed"], copernicus_ems: ["destroyed"],
			primary: { ems98: "D5" },
			drRange: [0.80, 1.00],
		},
	},
};

const VALID_DAMAGE_SCALES = Object.keys(DAMAGE_SCALE_CROSSWALK);
const EO_OPTICAL_SCALES = new Set(["xbd", "copernicus_ems", "unosat"]);

function normalizeScaleName(rawScale) {
	const key = String(rawScale || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
	if (key === "ems_98" || key === "ems98") return "ems98";
	if (key === "copernicus" || key === "copernicus_ems") return "copernicus_ems";
	return key;
}

function resolveScaleGrade(scaleTable, rawGrade) {
	const raw = String(rawGrade || "").trim();
	if (scaleTable[raw]) return raw;
	const norm = raw.toLowerCase().replace(/[\s_]+/g, "-");
	for (const candidate of Object.keys(scaleTable)) {
		if (candidate.toLowerCase().replace(/[\s_]+/g, "-") === norm) {
			return candidate;
		}
	}
	return null;
}

/**
 * Deterministically crosswalk a damage grade across HAZUS, EMS-98, xBD, Copernicus EMS, and UNOSAT scales.
 * @param {string} grade - Source damage grade
 * @param {string} fromScale - Source scale ('hazus' | 'ems98' | 'xbd' | 'copernicus_ems' | 'unosat')
 * @param {string} toScale - Target scale ('hazus' | 'ems98' | 'xbd' | 'copernicus_ems' | 'unosat')
 * @returns {object} Crosswalk mapping with caveats and indicative HAZUS damage ratio bounds
 */
function crosswalkDamageScale(grade, fromScale, toScale) {
	const src = normalizeScaleName(fromScale);
	const dst = normalizeScaleName(toScale);
	if (!DAMAGE_SCALE_CROSSWALK[src]) {
		throw new Error(`UNSUPPORTED_DAMAGE_SCALE: Unknown fromScale '${fromScale}'. Supported: ${VALID_DAMAGE_SCALES.join(", ")}.`);
	}
	if (!DAMAGE_SCALE_CROSSWALK[dst]) {
		throw new Error(`UNSUPPORTED_DAMAGE_SCALE: Unknown toScale '${toScale}'. Supported: ${VALID_DAMAGE_SCALES.join(", ")}.`);
	}

	const canonicalGrade = resolveScaleGrade(DAMAGE_SCALE_CROSSWALK[src], grade);
	if (!canonicalGrade) {
		throw new Error(
			`UNSUPPORTED_DAMAGE_GRADE: Unknown grade '${grade}' for scale '${src}'. Valid grades: ${Object.keys(DAMAGE_SCALE_CROSSWALK[src]).join(", ")}.`,
		);
	}

	const entry = DAMAGE_SCALE_CROSSWALK[src][canonicalGrade];
	const mappedGrades = entry[dst];
	const primaryMappedGrade = entry.primary?.[dst] || mappedGrades[0];

	// Check reverse cardinality so many-to-one (e.g. EMS-98 D4 -> HAZUS complete) is also flagged non-1:1
	const reverseEntry = DAMAGE_SCALE_CROSSWALK[dst][primaryMappedGrade];
	const reverseCount = reverseEntry && Array.isArray(reverseEntry[src]) ? reverseEntry[src].length : 1;
	const isOneToOne = src === dst || (mappedGrades.length === 1 && reverseCount === 1);

	const caveats = [
		"Damage-scale crosswalks are indicative semantic alignments (calibrationStatus: illustrative_baseline), not exact engineering conversions.",
	];
	if (!isOneToOne) {
		caveats.push(`Mapping between '${src}' (${canonicalGrade}) and '${dst}' (${mappedGrades.join(", ")}) is not 1:1 due to differing grade granularities.`);
	}
	if (EO_OPTICAL_SCALES.has(src) || EO_OPTICAL_SCALES.has(dst)) {
		caveats.push("Earth Observation / 2D optical damage scales capture exterior visible cues only and cannot verify non-visible structural damage, contents, or lifeline disruption.");
	}

	return {
		fromScale: src,
		inputGrade: canonicalGrade,
		toScale: dst,
		mappedGrades,
		primaryMappedGrade,
		isOneToOne,
		indicativeHazusDamageRatioRange: entry.drRange,
		calibrationStatus: "illustrative_baseline",
		caveats,
	};
}

module.exports = {
	SEISMIC_FRAGILITY_PARAMS,
	DAMAGE_RATIO_WEIGHTS,
	VALID_FLOOD_OCCUPANCIES,
	DAMAGE_SCALE_CROSSWALK,
	VALID_DAMAGE_SCALES,
	evaluateSeismicFragility,
	evaluateFloodDamage,
	evaluateWindDamage,
	crosswalkDamageScale,
};
