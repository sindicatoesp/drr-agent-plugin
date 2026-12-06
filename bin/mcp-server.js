#!/usr/bin/env node
/**
 * Model Context Protocol (MCP) Server for Disaster Risk Reduction (DRR)
 * Standard stdio transport: newline-delimited JSON-RPC 2.0
 */

const readline = require("readline");
const fs = require("fs");
const path = require("path");
const { ingestGdacsAlerts } = require("../lib/gdacs");
const { ingestAdamFeed, fetchAdamCollections, ADAM_COLLECTIONS } = require("../lib/adam");
const { spatialExposureJoin, validateGeoJson, repairGeoJsonGeometry, transformCrs, computeRasterZonalStats } = require("../lib/spatial");
const { evaluateSeismicFragility, evaluateFloodDamage, evaluateWindDamage, crosswalkDamageScale } = require("../lib/fragility");
const { evaluateVulnerabilityMatrix } = require("../lib/vulnerability");
const { generateCapXml, validateCapXml, prepareCapPublication, generateEmergencyBrief } = require("../lib/cap");
const { ingestUsgsEarthquakes } = require("../lib/usgs");
const { fetchWeatherForecast } = require("../lib/openmeteo");
const { aggregateBasinRainfall, screenRiverDischarge } = require("../lib/hydro");
const { pushDraftDisasterRecord, fetchExposureFromDelta, fetchDeltaDocs, validateDeltaSchema } = require("../lib/delta");
const { runOnce, runMonitoringCycle } = require("../lib/monitor");
const { validateInputContract, createProvenanceManifest, MATURITY_BANNER } = require("../lib/contracts");
const { resolveDeploymentProfile } = require("../lib/config");
const { listRegisteredMethods, checkDomainApplicability } = require("../lib/registry");
const { runReplayValidation } = require("../lib/replay");
const { validateSendaiSubmission } = require("../lib/sendai");
const { crosswalkHazard } = require("../lib/hips");
const { matchAndDeduplicateEvents } = require("../lib/events");
const { propagateUncertainty } = require("../lib/uncertainty");
const { calculateExpectedAnnualLoss, evaluateMitigationCostBenefit } = require("../lib/appraisal");
const { sanitizeUntrustedFeedText } = require("../lib/security");
const { ingestSensorThings, toSensorGeoJSON } = require("../lib/sensorthings");
const { ingestStacHazardCatalog, toStacFootprintGeoJSON } = require("../lib/stac");
const { ingestFdsnShakeMap, toShakeMapGeoJSON } = require("../lib/shakemap");
const { ingestCriticalInfraOverlay } = require("../lib/infra-overlay");
const { ingestOsmInterimCriticalInfra } = require("../lib/osm-infra");
const { ingestHdxHapiData, searchHdxCkanCatalog, validateCodBoundaries, estimateHdxPolygonPopulation } = require("../lib/hdx");
const { evaluateHumanitarianSeverity } = require("../lib/severity");
const { runBenchmarkSuite, runDualLayerEvaluation } = require("../lib/benchmarks");
const { reconcileAndDiffSitRep } = require("../lib/reconcile");
const {
	WORKFLOW_CATALOG,
	classifyToolActionTier,
	buildOperationalContext,
	planGoalWorkflow,
} = require("../lib/workflows");
const { analyzeWithGemini } = require("../lib/gemini");
const { importCountryDataPack, auditCountryDataPack } = require("../lib/country-pack");

const pkg = require("../package.json");

const SERVER_NAME = "drr-analytics-mcp";
const SERVER_VERSION = pkg.version;
const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
	{
		name: "drr_gdacs_fetch",
		description:
			"Ingest and filter GDACS (Global Disaster Alert and Coordination System) active alerts by severity, event type (EQ, TC, FL, VO), or country.",
		inputSchema: {
			type: "object",
			properties: {
				minAlertLevel: {
					type: "string",
					enum: ["Green", "Orange", "Red"],
					description: "Minimum alert score threshold (defaults to Green)",
				},
				eventType: {
					type: "string",
					description: "Event type: EQ (Earthquake), TC (Cyclone), FL (Flood), VO (Volcano)",
				},
				country: {
					type: "string",
					description: "Filter by country name or substring",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test GeoJSON payload to parse instead of fetching live network",
				},
				compact: {
					type: "boolean",
					description: "Omit rawProperties and large geometry arrays to conserve agent context",
				},
			},
		},
	},
	{
		name: "drr_adam_fetch",
		description:
			"Ingest pre-processed WFP ADAM (Automated Disaster Analysis and Mapping) OGC API - Features feeds (earthquakes, floods, GloFAS gauge return periods, tropical storm tracks/wind buffers, and population/cropland exposure).",
		inputSchema: {
			type: "object",
			properties: {
				collection: {
					type: "string",
					enum: [...Object.keys(ADAM_COLLECTIONS), ...Object.values(ADAM_COLLECTIONS)],
					description:
						"WFP ADAM collection alias or ID (e.g. 'eq', 'fl', 'fl_alerts', 'glofas', 'ts', 'ts_buffers', 'ts_tracks', or 'adam.adam_eq_events'). Defaults to 'eq'.",
				},
				limit: {
					type: "number",
					description: "Maximum number of features to fetch (default: 20)",
				},
				offset: {
					type: "number",
					description: "Pagination offset for OGC API items",
				},
				bbox: {
					type: "string",
					description: "Optional spatial bounding box 'minLon,minLat,maxLon,maxLat'",
				},
				datetime: {
					type: "string",
					description: "Optional OGC API temporal filter (ISO-8601 instant or interval)",
				},
				country: {
					type: "string",
					description: "Optional country name substring filter",
				},
				iso3: {
					type: "string",
					description: "Optional ISO3/ISO2 country code filter",
				},
				minMagnitude: {
					type: "number",
					description: "Optional minimum magnitude filter (for earthquake collections)",
				},
				minAlertLevel: {
					type: "string",
					enum: ["Green", "Orange", "Red"],
					description: "Optional minimum alert level filter",
				},
				listCollections: {
					type: "boolean",
					description: "If true, list available WFP ADAM OGC API collections instead of fetching items",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test OGC API GeoJSON payload to parse instead of fetching live network",
				},
				compact: {
					type: "boolean",
					description: "Omit rawProperties and large geometry coordinate arrays to conserve agent context",
				},
			},
		},
	},
	{
		name: "drr_usgs_earthquake_fetch",
		description:
			"Query the USGS Earthquake Hazards Program for real-time seismic events and calculate estimated Peak Ground Acceleration (PGA in g) using Wald et al. (1999) GMICE.",
		inputSchema: {
			type: "object",
			properties: {
				minMagnitude: {
					type: "number",
					description: "Minimum earthquake magnitude (e.g. 4.5, 6.0)",
				},
				limit: {
					type: "number",
					description: "Maximum number of events to retrieve (default: 20)",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test GeoJSON payload to parse instead of fetching live network",
				},
				compact: {
					type: "boolean",
					description: "Omit rawProperties to conserve agent context",
				},
			},
		},
	},
	{
		name: "drr_openmeteo_forecast",
		description:
			"Retrieve Open-Meteo multi-day weather forecasts for Anticipatory Action rainfall-threshold screening (never fabricates flood depth).",
		inputSchema: {
			type: "object",
			properties: {
				latitude: {
					type: "number",
					description: "Target location latitude",
				},
				longitude: {
					type: "number",
					description: "Target location longitude",
				},
				days: {
					type: "number",
					description: "Forecast window in days (default: 5)",
				},
				triggerPolicy: {
					type: "object",
					description: "Optional approved local FbF triggerPolicy ({ policyId, approved, requirePersistence, requiredConsecutiveRuns })",
				},
				previousRuns: {
					type: "array",
					items: { type: "object" },
					description: "Optional prior forecast runs for persistence checking",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test forecast payload to parse instead of fetching live network",
				},
			},
		},
	},
	{
		name: "drr_spatial_exposure_join",
		description:
			"Execute deterministic spatial joins between a hazard footprint (Polygon/MultiPolygon GeoJSON) and exposed assets (FeatureCollection).",
		inputSchema: {
			type: "object",
			required: ["hazardGeoJSON", "exposureGeoJSON"],
			properties: {
				hazardGeoJSON: {
					type: "object",
					description: "GeoJSON Feature or FeatureCollection of hazard zone polygon(s)",
				},
				exposureGeoJSON: {
					type: "object",
					description: "GeoJSON FeatureCollection of exposed infrastructure or population points",
				},
				epicenter: {
					type: "array",
					items: { type: "number" },
					description: "Optional [longitude, latitude] of epicenter / center",
				},
				bufferKm: {
					type: "number",
					description: "Optional radius buffer in kilometers around epicenter",
				},
			},
		},
	},
	{
		name: "drr_fragility_eval",
		description:
			"Calculate illustrative GEM/HAZUS structural damage state probabilities and Mean Damage Ratio (MDR) with explicit unit conversions and model registry provenance.",
		inputSchema: {
			type: "object",
			required: ["hazardType", "intensity"],
			properties: {
				hazardType: {
					type: "string",
					enum: ["earthquake", "flood", "wind"],
					description: "Type of peril",
				},
				intensity: {
					type: "number",
					description: "Intensity parameter (PGA in g, inundation depth in m, or wind speed in km/h)",
				},
				unit: {
					type: "string",
					description: "Explicit unit (e.g. g, m/s2, m, ft, km/h, m/s, kt)",
				},
				taxonomy: {
					type: "string",
					description: "Building taxonomy class: URM, C1_PRE_CODE, C1_MODERATE_CODE, C2, S1, W1",
				},
				occupancy: {
					type: "string",
					description: "Occupancy type for flood: residential_1story, residential_2story, commercial",
				},
				mode: {
					type: "string",
					enum: ["exploratory", "production"],
					description: "Execution mode; production blocks uncalibrated illustrative baseline curves",
				},
			},
		},
	},
	{
		name: "drr_damage_scale_crosswalk",
		description:
			"Crosswalk graded disaster damage states across HAZUS, EMS-98 (D0-D5), xBD, Copernicus EMS, and UNOSAT scales with indicative damage ratio ranges and EO caveats.",
		inputSchema: {
			type: "object",
			required: ["grade", "fromScale", "toScale"],
			properties: {
				grade: {
					type: "string",
					description: "Source damage grade (e.g. 'extensive', 'D3', 'major-damage', 'damaged', 'severe_damage')",
				},
				fromScale: {
					type: "string",
					enum: ["hazus", "ems98", "xbd", "copernicus_ems", "unosat"],
					description: "Source damage grading scale",
				},
				toScale: {
					type: "string",
					enum: ["hazus", "ems98", "xbd", "copernicus_ems", "unosat"],
					description: "Target damage grading scale",
				},
			},
		},
	},
	{
		name: "drr_vulnerability_matrix_calc",
		description:
			"Compute vulnerability matrix, estimated direct economic losses (Target C), modelled displacement (distinct from Sendai B-1), and physical infrastructure damage (distinct from service disruption D-6..D-8).",
		inputSchema: {
			type: "object",
			required: ["spatialReport", "hazardType", "intensity"],
			properties: {
				spatialReport: {
					type: "object",
					description: "Report object returned by drr_spatial_exposure_join",
				},
				hazardType: {
					type: "string",
					enum: ["earthquake", "flood", "wind"],
					description: "Peril type (earthquake, flood, wind)",
				},
				intensity: {
					type: "number",
					description: "Hazard intensity metric",
				},
				unit: {
					type: "string",
					description: "Explicit unit of hazard intensity",
				},
				defaultTaxonomy: {
					type: "string",
					description: "Fallback structural taxonomy if not defined in asset properties",
				},
				currency: {
					type: "string",
					description: "ISO-4217 currency code (default: USD)",
				},
				valuationYear: {
					type: "number",
					description: "Valuation reference year for economic assets",
				},
			},
		},
	},
	{
		name: "drr_cap_alert_generate_validate",
		description:
			"Generate and validate an ITU-T X.1303 / OASIS CAP v1.2 XML alert (default Draft, XXE-hardened, separated validity/authenticity/authorization), or synthesize a markdown situation brief.",
		inputSchema: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					enum: ["generate_xml", "validate_xml", "generate_brief"],
					description: "Action mode: generate_xml, validate_xml, or generate_brief",
				},
				alertParams: {
					type: "object",
					description: "Parameters for CAP XML generation",
				},
				xmlString: {
					type: "string",
					description: "Raw XML string to validate (for validate_xml mode)",
				},
				context: {
					type: "object",
					description: "Combined hazard, spatial, and vulnerability context (for generate_brief mode)",
				},
			},
		},
	},
	{
		name: "drr_cap_publish",
		description:
			"Authorized publication adapter for CAP alerts enforcing schema validity, channel-vs-status safety (Draft/Test/Exercise blocked on production), destination allowlists, idempotency, and verified approval binding.",
		inputSchema: {
			type: "object",
			required: ["xmlString"],
			properties: {
				xmlString: { type: "string", description: "CAP XML document string" },
				channelType: { type: "string", enum: ["sandbox", "production"] },
				destination: { type: "string", description: "Target CAP hub/feed endpoint" },
				permissionScope: { type: "string", enum: ["read_only", "draft_write", "publish_cap", "admin"] },
				approvalToken: { type: "object", description: "Cryptographically signed approval token bound to payloadHash & destination" },
				idempotencyKey: { type: "string", description: "Unique key to prevent duplicate CAP dispatches" },
			},
		},
	},
	{
		name: "drr_delta_push_draft_record",
		description:
			"Push a schema-validated post-disaster assessment into DELTA Resilience as a 'Draft' record with status: 'draft', source: 'drr-agent-plugin', and preserved C-03 governance metadata.",
		inputSchema: {
			type: "object",
			required: ["assessment"],
			properties: {
				assessment: {
					type: "object",
					description: "Assessment object from drr_vulnerability_matrix_calc or manual input",
				},
				name: {
					type: "string",
					description: "Optional disaster event name (forwarded cleanly to parentEvent and locationDesc)",
				},
				notes: {
					type: "string",
					description: "Audit trail notes or context (forwarded cleanly to bundle audit notes)",
				},
				mock: {
					type: "boolean",
					description: "Set to true for dry-run/mock validation without making network calls",
				},
				tenantContext: {
					type: "object",
					description: "Optional tenant isolation context ({ actorTenant, targetTenant })",
				},
			},
		},
	},
	{
		name: "drr_delta_fetch_exposure",
		description:
			"Query DELTA Resilience core database via MCP for baseline administrative divisions, sector assets, HIP catalogs, or historical disaster records.",
		inputSchema: {
			type: "object",
			properties: {
				entity: {
					type: "string",
					enum: [
						"division",
						"disaster-record",
						"disaster-event",
						"organization",
						"hip-hazard",
						"hip-cluster",
						"hip-type",
						"sector",
					],
					description: "Entity type to fetch (default: division)",
				},
				filter: {
					type: "object",
					description: "Filter parameters (e.g. page, pageSize)",
				},
				mock: {
					type: "boolean",
					description: "Set to true for mock response without making network calls",
				},
			},
		},
	},
	{
		name: "drr_delta_docs",
		description:
			"Query DELTA Resilience MCP 'docs' tool to retrieve DTS system documentation, entity relationships, workflows, and HIP taxonomy reference.",
		inputSchema: {
			type: "object",
			properties: {
				mock: {
					type: "boolean",
					description: "Set to true for mock response without making network calls",
				},
			},
		},
	},
	{
		name: "drr_delta_schema_validate",
		description:
			"Validate a DELTA relational assessment bundle against DTS fieldsDefApi contracts, HIP triad completeness, wire sanitization, PostGIS SRID 4326 footprint, and Sendai relations.",
		inputSchema: {
			type: "object",
			required: ["payload"],
			properties: {
				payload: { type: "object", description: "Assessment or relational DELTA bundle" },
			},
		},
	},
	{
		name: "drr_monitor_check",
		description:
			"Execute a bounded single-run monitoring cycle against multi-source disaster feeds (USGS, GDACS, Open-Meteo) using alerts-config.json rules, durable CAS state/leases, event deduplication, and read-only shadow mode protection.",
		inputSchema: {
			type: "object",
			properties: {
				configPath: {
					type: "string",
					description: "Optional custom path to alerts-config.json",
				},
				mock: {
					type: "boolean",
					description: "Set to true to run in dry-run mode",
				},
				readOnly: {
					type: "boolean",
					description: "Blocks consequential outbound actions (default true for shadow runs)",
				},
				scopeId: {
					type: "string",
					description: "State/lease namespace identifier (default: global)",
				},
				stateBackend: {
					type: "string",
					enum: ["cas-file-store", "memory-cas-store", "stateless"],
					description: "Authoritative persistence adapter",
				},
				runDeadlineMs: {
					type: "number",
					description: "Overall application budget in milliseconds",
				},
			},
		},
	},
	{
		name: "drr_input_contract_validate",
		description:
			"Validate DRR assessment inputs across hazard intensity/units, coordinate order, temporal intervals, currency/valuationYear, and missing-data semantics (unknown !== zero).",
		inputSchema: {
			type: "object",
			required: ["input"],
			properties: {
				input: { type: "object", description: "Assessment input payload to validate" },
				strictMissingData: { type: "boolean", description: "Reject if all assets lack population/value" },
			},
		},
	},
	{
		name: "drr_source_provenance_manifest",
		description:
			"Generate a secret-sanitized provenance and independent C-03 governance manifest (evidenceBasis, verificationStatus, approvalStatus, reportingEligibility, SHA-256 snapshot hash).",
		inputSchema: {
			type: "object",
			properties: {
				sourceIds: { type: "array", items: { type: "string" } },
				method: { type: "object" },
				inputsSnapshot: { type: "object" },
				evidenceBasis: { type: "string", enum: ["modelled", "observed", "field_reported", "hybrid"] },
				verificationStatus: { type: "string", enum: ["unreviewed", "peer_reviewed", "field_verified"] },
				approvalStatus: { type: "string", enum: ["draft", "pending_review", "approved", "rejected"] },
				seed: { type: "number" },
			},
		},
	},
	{
		name: "drr_model_registry_list",
		description:
			"List all registered scientific models, empirical bounds, units, and illustrative vs. production applicability status (or check applicability of a specific methodId).",
		inputSchema: {
			type: "object",
			properties: {
				methodId: { type: "string", description: "Optional registered method ID to inspect applicability" },
				value: { type: "number", description: "Optional input value for domain check" },
				assetClass: { type: "string", description: "Optional structural/asset class" },
				mode: { type: "string", enum: ["exploratory", "production"] },
			},
		},
	},
	{
		name: "drr_assessment_replay_validate",
		description:
			"Run deterministic frozen-input replay verification suite covering L0/L1 mathematical invariants, L2 reference model verification, and L3 multi-event historical hindcast & FbF trigger skill benchmarks.",
		inputSchema: {
			type: "object",
			properties: {
				suite: {
					type: "string",
					enum: ["all", "synthetic_reference", "reference_model", "hindcast_benchmark"],
					description: "Subset of replay cases to execute (default: all)",
				},
			},
		},
	},
	{
		name: "drr_sendai_validate",
		description:
			"Validate UNDRR Sendai Framework Monitor semantics: separates displacement from B-1 directly affected, physical damage (D-2..D-4) from disruption (D-6..D-8), enforces denominators for per-100k metrics, and separates C-03 states.",
		inputSchema: {
			type: "object",
			required: ["payload"],
			properties: {
				payload: { type: "object", description: "Sendai Framework reporting or assessment payload" },
				requireCalibratedMethodology: { type: "boolean" },
			},
		},
	},
	{
		name: "drr_hazard_crosswalk",
		description:
			"Versioned UNDRR-ISC HIP hazard crosswalk: performs deterministic resolution on exact IDs/codes/aliases while returning human-reviewed candidates for ambiguous free-text queries.",
		inputSchema: {
			type: "object",
			required: ["query"],
			properties: {
				query: { type: ["string", "object"], description: "Hazard code, ID, external code, or free-text query" },
				sourceSystem: { type: "string", description: "Optional source system (e.g. GDACS, USGS)" },
				candidateLimit: { type: "number", description: "Max candidate matches for free text (default: 5)" },
			},
		},
	},
	{
		name: "drr_event_match_deduplicate",
		description:
			"Multi-source event identity & deduplication engine classifying exact ID matches, revision updates, possible cross-source duplicates (held for review), and non-causal cascading candidates.",
		inputSchema: {
			type: "object",
			required: ["incomingEvents"],
			properties: {
				incomingEvents: { type: "array", items: { type: "object" } },
				existingCatalog: { type: "array", items: { type: "object" } },
				spatialRadiusKm: { type: "number" },
				timeWindowHours: { type: "number" },
			},
		},
	},
	{
		name: "drr_geojson_validate",
		description:
			"Validate GeoJSON geometry structure, coordinate order/ranges, ring closure, zero-area degeneracy, winding order, antimeridian crossings, and self-intersections.",
		inputSchema: {
			type: "object",
			required: ["geojson"],
			properties: {
				geojson: { type: "object" },
				crs: { type: "string", description: "Coordinate reference system (default: EPSG:4326)" },
			},
		},
	},
	{
		name: "drr_geometry_repair",
		description:
			"Opt-in auditable GeoJSON ring closure, duplicate vertex removal, and RFC 7946 winding repair preserving originalGeometry and reporting area/topology deltas.",
		inputSchema: {
			type: "object",
			required: ["geojson", "repairRequested"],
			properties: {
				geojson: { type: "object" },
				repairRequested: { type: "boolean", description: "Must be true to opt into geometry repair" },
			},
		},
	},
	{
		name: "drr_crs_transform",
		description:
			"Reproject coordinates or GeoJSON geometries between WGS84 geographic (EPSG:4326), Web Mercator (EPSG:3857), and WGS84 UTM zones (EPSG:326xx/327xx).",
		inputSchema: {
			type: "object",
			required: ["input", "fromCrs", "toCrs"],
			properties: {
				input: { type: ["object", "array"] },
				fromCrs: { type: "string" },
				toCrs: { type: "string" },
			},
		},
	},
	{
		name: "drr_raster_zonal_stats",
		description:
			"Compute zonal statistics of a gridded raster within vector zone boundaries distinguishing count vs. density_per_sqkm vs. continuous semantics with explicit nodata and CRS alignment checks.",
		inputSchema: {
			type: "object",
			required: ["rasterGrid", "zoneGeoJSON"],
			properties: {
				rasterGrid: { type: "object" },
				zoneGeoJSON: { type: "object" },
				zoneCrs: { type: "string" },
				boundaryDataset: { type: "string" },
				boundaryVersion: { type: "string" },
			},
		},
	},
	{
		name: "drr_basin_rainfall_aggregate",
		description:
			"Aggregate point/grid rainfall forecasts (mm) over a catchment polygon with station weights (never produces fabricated flood depth).",
		inputSchema: {
			type: "object",
			required: ["stationsOrGrid"],
			properties: {
				basinId: { type: "string" },
				basinName: { type: "string" },
				basinGeoJSON: { type: "object" },
				stationsOrGrid: { type: "array", items: { type: "object" } },
				dates: { type: "array", items: { type: "string" } },
				method: { type: "string", enum: ["arithmetic_mean", "weighted"] },
			},
		},
	},
	{
		name: "drr_river_discharge_screen",
		description:
			"Screen GloFAS / Open-Meteo river discharge (m^3/s) against local return-period thresholds with river-cell suitability checks (never labelled as inundation depth).",
		inputSchema: {
			type: "object",
			required: ["dailyDischargeM3s"],
			properties: {
				dailyDischargeM3s: { type: "array", items: { type: "number" } },
				dates: { type: "array", items: { type: "string" } },
				returnPeriodThresholds: {
					type: "object",
					description: "Locally calibrated return-period discharge thresholds in m^3/s ({ q2, q5, q10, q20 })",
				},
				gridResolutionKm: { type: "number" },
				upstreamDrainageAreaSqKm: { type: "number" },
				isRiverCell: { type: "boolean" },
			},
		},
	},
	{
		name: "drr_uncertainty_propagate",
		description:
			"Propagate input/parameter uncertainty via deterministic min/central/max bounds, one-at-a-time sensitivity ranking, and reproducible seeded Monte Carlo with convergence checks.",
		inputSchema: {
			type: "object",
			required: ["hazardType", "intensity", "exposedValueUsd"],
			properties: {
				mode: { type: "string", enum: ["deterministic_bounds", "monte_carlo"] },
				hazardType: { type: "string", enum: ["earthquake", "flood", "wind"] },
				intensity: { type: "number" },
				exposedValueUsd: { type: "number" },
				taxonomy: { type: "string" },
				occupancy: { type: "string" },
				seed: { type: "number" },
				iterations: { type: "number" },
				allowIllustrativeDistributions: { type: "boolean" },
				distributions: { type: "object" },
			},
		},
	},
	{
		name: "drr_expected_annual_loss",
		description:
			"Integrate a multi-return-period loss-exceedance curve via trapezoidal AEP integration (rejects single-event scenario losses masquerading as EAL).",
		inputSchema: {
			type: "object",
			required: ["points", "currency", "valuationYear"],
			properties: {
				points: { type: "array", items: { type: "object" } },
				currency: { type: "string" },
				valuationYear: { type: "number" },
				tailHandling: { type: "string", enum: ["truncate", "flat_extrapolation"] },
			},
		},
	},
	{
		name: "drr_mitigation_cost_benefit",
		description:
			"Evaluate DRR mitigation option Cost-Benefit Analysis (NPV, BCR, residual risk EAL, CapEx/OpEx discounting, sensitivity matrix) separating quantitative metrics from policy judgements.",
		inputSchema: {
			type: "object",
			required: ["baselineEal", "mitigatedEal", "capex", "discountRate", "horizonYears", "currency", "valuationYear"],
			properties: {
				optionName: { type: "string" },
				baselineEal: { type: "number" },
				mitigatedEal: { type: "number" },
				capex: { type: "number" },
				annualOpex: { type: "number" },
				annualCoBenefits: { type: "number" },
				discountRate: { type: "number" },
				horizonYears: { type: "number" },
				currency: { type: "string" },
				valuationYear: { type: "number" },
			},
		},
	},
	{
		name: "drr_sensorthings_fetch",
		description:
			"Ingest and normalize custom government or private in-situ sensor observations via OGC SensorThings API v1.1 (OGC 18-088) with unit conversion, WMO/QARTOD QC filtering, staleness checks, licensing/redistribution metadata, and optional threshold screening.",
		inputSchema: {
			type: "object",
			properties: {
				endpointUrl: {
					type: "string",
					description: "OGC SensorThings API v1.1 root or /Datastreams URL (SSRF-guarded; optional if samplePayload or OGC_SENSORTHINGS_URL is set)",
				},
				observedProperty: {
					type: "string",
					description: "Optional ObservedProperty name filter (e.g. 'Water Level', 'Precipitation', 'River Discharge', 'PGA')",
				},
				filter: {
					type: "string",
					description: "Optional OGC SensorThings $filter expression",
				},
				top: {
					type: "number",
					description: "Maximum number of Datastreams to retrieve (default: 50, max: 200)",
				},
				observationsTop: {
					type: "number",
					description: "Maximum observations per Datastream ordered newest-first (default: 5, max: 100)",
				},
				thresholds: {
					type: "object",
					description: "Optional threshold rules: { warning?: number, critical?: number, unit?: string }",
				},
				maxAgeMinutes: {
					type: "number",
					description: "Maximum observation age in minutes before flagging stale (default: 180)",
				},
				excludeSuspect: {
					type: "boolean",
					description: "When true, excludes QARTOD 'suspect' observations from threshold evaluation (default: false)",
				},
				asGeoJSON: {
					type: "boolean",
					description: "When true, includes a GeoJSON FeatureCollection of stations and latest readings",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test OGC SensorThings v1.1 JSON payload to parse instead of fetching live network",
				},
			},
		},
	},
	{
		name: "drr_stac_hazard_fetch",
		description:
			"Ingest STAC v1.0.0 Earth Observation catalogs (Copernicus EMS, Sentinel-1 SAR, ICEYE, Floodbase) and validate flood depth grids via ingestValidatedInundationGrid (C-05/R-12), separating flood extent from depth and enforcing commercial licensing, cloud cover, and SSRF guards.",
		inputSchema: {
			type: "object",
			properties: {
				endpointUrl: {
					type: "string",
					description: "STAC API v1.0.0 root or /search URL (SSRF-guarded; optional if samplePayload or STAC_API_URL is set)",
				},
				bbox: {
					type: "array",
					items: { type: "number" },
					description: "Optional bounding box [minLon, minLat, maxLon, maxLat]",
				},
				datetime: {
					type: "string",
					description: "Optional RFC 3339 datetime or interval (e.g. '2026-11-01T00:00:00Z/2026-11-10T00:00:00Z')",
				},
				collections: {
					type: "array",
					items: { type: "string" },
					description: "Optional STAC collection IDs to query",
				},
				limit: {
					type: "number",
					description: "Maximum number of STAC items to return (default: 20, max: 100)",
				},
				maxCloudCover: {
					type: "number",
					description: "Maximum acceptable eo:cloud_cover percentage before flagging cloudObscured (default: 25)",
				},
				sampleDepthGrid: {
					type: "object",
					description: "Optional pre-extracted depth grid object { itemId?, bbox, crs, unit, width, height, values, nodata } to validate against a STAC Item",
				},
				asGeoJSON: {
					type: "boolean",
					description: "When true, includes a GeoJSON FeatureCollection of STAC footprints ready for drr_spatial_exposure_join",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test STAC v1.0.0 FeatureCollection or Item JSON payload",
				},
			},
		},
	},
	{
		name: "drr_fdsn_shakemap_fetch",
		description:
			"Ingest custom national FDSN-WS seismic events (BMKG, PHIVOLCS, JMA, EMSC, GeoNet, USGS) and ShakeMap v4 PGA/PGV/Vs30 contours, instrumented station lists, and gridded PGA rasters (upgrading C-04 beyond Wald99 GMICE).",
		inputSchema: {
			type: "object",
			properties: {
				endpointUrl: {
					type: "string",
					description: "Custom FDSN-WS event service root or /query URL (SSRF-guarded; optional if samplePayload or FDSN_API_URL is set)",
				},
				agency: {
					type: "string",
					description: "Optional national seismic agency identifier (e.g. 'BMKG', 'PHIVOLCS', 'JMA', 'EMSC', 'GeoNet')",
				},
				minMagnitude: {
					type: "number",
					description: "Optional minimum earthquake magnitude filter",
				},
				startTime: {
					type: "string",
					description: "Optional ISO-8601 start time for FDSN-WS query",
				},
				endTime: {
					type: "string",
					description: "Optional ISO-8601 end time for FDSN-WS query",
				},
				bbox: {
					type: "array",
					items: { type: "number" },
					description: "Optional geographic bounding box [minLon, minLat, maxLon, maxLat]",
				},
				limit: {
					type: "number",
					description: "Maximum number of FDSN events (default: 20, max: 200)",
				},
				minPgaG: {
					type: "number",
					description: "Optional minimum PGA threshold in g for filtering ShakeMap contours",
				},
				shakemapContours: {
					type: "object",
					description: "Optional ShakeMap PGA contours GeoJSON FeatureCollection (cont_pga.json)",
				},
				shakemapStations: {
					type: "object",
					description: "Optional ShakeMap stationlist.json GeoJSON FeatureCollection with PGA, PGV, and Vs30",
				},
				shakemapPgaGrid: {
					type: "object",
					description: "Optional ShakeMap PGA raster grid { bbox, crs, unit, width, height, values, nodata }",
				},
				asGeoJSON: {
					type: "string",
					enum: ["contours", "stations"],
					description: "Optional: include a GeoJSON FeatureCollection of ShakeMap 'contours' or 'stations' for drr_spatial_exposure_join",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test FDSN-WS GeoJSON or combined ShakeMap bundle JSON payload",
				},
			},
		},
	},
	{
		name: "drr_critical_infra_overlay",
		description:
			"Group critical infrastructure assets by the 9 UNDRR Sendai Framework Target D sectors (health, education, water, transportation, telecommunications, energy, waste_management, protective_infrastructure, other_essential), ingest via OGC API - Features or GeoJSON, overlay onto hazard footprints, evaluate lifeline dependency cascades (D-6..D-8 separate from D-2..D-4), and enforce CIP sensitivity redaction.",
		inputSchema: {
			type: "object",
			properties: {
				endpointUrl: {
					type: "string",
					description: "Optional OGC API - Features (OGC 17-069r4) root or /items URL (SSRF-guarded)",
				},
				collection: {
					type: "string",
					description: "Optional OGC API - Features collection ID (e.g. 'critical-infrastructure')",
				},
				bbox: {
					type: "array",
					items: { type: "number" },
					description: "Optional bounding box [minLon, minLat, maxLon, maxLat]",
				},
				limit: {
					type: "number",
					description: "Maximum features to fetch from OGC API - Features (default: 200, max: 1000)",
				},
				infraGeoJSON: {
					type: "object",
					description: "Offline Critical Infrastructure GeoJSON FeatureCollection",
				},
				infraLayers: {
					type: "array",
					items: { type: "object" },
					description: "Optional array of separate per-sector GeoJSON FeatureCollections to merge and group",
				},
				hazardGeoJSON: {
					type: "object",
					description: "Optional hazard footprint GeoJSON (e.g. ShakeMap contour, STAC flood footprint, GDACS polygon) to overlay against",
				},
				epicenter: {
					type: "array",
					items: { type: "number" },
					description: "Optional [lon, lat] epicenter for geodesic buffer overlay when no polygon is supplied",
				},
				bufferKm: {
					type: "number",
					description: "Optional geodesic buffer radius in km paired with epicenter",
				},
				sectors: {
					type: "array",
					items: { type: "string" },
					description: "Optional filter to include only specific Sendai Target D sector keys (e.g. ['health', 'energy', 'water'])",
				},
				audience: {
					type: "string",
					enum: ["eoc_internal", "public"],
					description: "Redaction mode: 'eoc_internal' (default) retains restricted assets; 'public' strips sensitivity='restricted' and redistributionAllowed=false assets",
				},
			},
		},
	},
	{
		name: "drr_osm_critical_infra_fetch",
		description:
			"Interim open-source critical infrastructure fallback via OpenStreetMap (Overpass API) mapped to the 9 UNDRR Sendai Target D sectors (verificationStatus='external_unverified', ODbL-1.0 attribution, SSRF & bbox-span guarded). Produces a GeoJSON FeatureCollection compatible with drr_critical_infra_overlay and can optionally run the hazard overlay directly.",
		inputSchema: {
			type: "object",
			properties: {
				bbox: {
					type: "array",
					items: { type: "number" },
					description: "WGS84 bounding box [minLon, minLat, maxLon, maxLat] (max 5° x 5° span; required when samplePayload is omitted)",
				},
				sectors: {
					type: "array",
					items: { type: "string" },
					description: "Optional filter of Sendai Target D sectors (e.g. ['health', 'energy', 'water', 'protective_infrastructure'])",
				},
				endpointUrl: {
					type: "string",
					description: "Optional custom Overpass API interpreter URL (defaults to https://overpass-api.de/api/interpreter; SSRF-guarded)",
				},
				timeoutSec: {
					type: "number",
					description: "Overpass query timeout in seconds (5..60, default: 25)",
				},
				maxElements: {
					type: "number",
					description: "Maximum OSM elements returned (1..2000, default: 500)",
				},
				hazardGeoJSON: {
					type: "object",
					description: "Optional hazard footprint GeoJSON to immediately run drr_critical_infra_overlay on the retrieved OSM facilities",
				},
				epicenter: {
					type: "array",
					items: { type: "number" },
					description: "Optional [lon, lat] epicenter paired with bufferKm for immediate overlay",
				},
				bufferKm: {
					type: "number",
					description: "Optional geodesic buffer radius in km paired with epicenter",
				},
				audience: {
					type: "string",
					enum: ["eoc_internal", "public"],
					description: "Optional audience passed through when running immediate overlay",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline Overpass API JSON `{ elements: [...] }` payload",
				},
			},
		},
	},
	{
		name: "drr_hdx_hapi_fetch",
		description:
			"Query and normalize OCHA HDX Humanitarian API (HAPI v2) indicators (population, humanitarian needs, IDPs, refugees, operational presence, metadata) with ISO3/P-code validation, freshness screening, license/redistribution checks, SSRF protection, and SHA-256 provenance.",
		inputSchema: {
			type: "object",
			properties: {
				endpointUrl: {
					type: "string",
					description: "Optional custom HAPI v2 base URL (defaults to https://hapi.humdata.org/api/v2; SSRF-guarded)",
				},
				resource: {
					type: "string",
					description: "HAPI resource path (e.g. 'population-social/population', 'affected-people/humanitarian-needs', 'affected-people/idps', 'metadata/admin2')",
				},
				locationCode: {
					type: "string",
					description: "Optional ISO3 country filter (e.g. 'THA', 'PHL', 'BGD')",
				},
				admin1Code: {
					type: "string",
					description: "Optional ADM1 P-code filter",
				},
				admin2Code: {
					type: "string",
					description: "Optional ADM2 P-code filter",
				},
				adminLevel: {
					type: "number",
					description: "Optional administrative level filter (0, 1, 2)",
				},
				appIdentifier: {
					type: "string",
					description: "Optional HAPI registered app_identifier (falls back to HAPI_APP_IDENTIFIER env var)",
				},
				maxAgeDays: {
					type: "number",
					description: "Freshness threshold in days before flagging records as stale (default: 365)",
				},
				limit: {
					type: "number",
					description: "Maximum rows to fetch (default: 100, max: 10000)",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline/test HAPI JSON payload `{ data: [...] }` to parse instead of live network fetch",
				},
			},
		},
	},
	{
		name: "drr_cod_boundary_validate",
		description:
			"Validate OCHA Common Operational Datasets - Administrative Boundaries (COD-AB) GeoJSON or metadata records for ISO3 codes, P-code syntax/uniqueness, parent-child hierarchy, release freshness, RFC 7946 geometry validity, and optional reconciliation against UNDRR DELTA divisions.",
		inputSchema: {
			type: "object",
			properties: {
				boundaryGeoJSON: {
					type: "object",
					description: "COD-AB GeoJSON FeatureCollection or Feature to validate",
				},
				records: {
					type: "array",
					items: { type: "object" },
					description: "Optional non-spatial COD-AB metadata records array (when validating tabular P-codes without geometries)",
				},
				expectedIso3: {
					type: "string",
					description: "Optional expected ISO3 country code (e.g. 'THA')",
				},
				expectedAdminLevel: {
					type: "number",
					description: "Optional expected administrative level (0..4)",
				},
				maxAgeDays: {
					type: "number",
					description: "Maximum acceptable boundary release age in days before warning (default: 1095)",
				},
				boundarySource: {
					type: "string",
					description: "Optional COD-AB source attribution string (e.g. 'OCHA ROAP COD-AB')",
				},
				deltaDivisions: {
					type: "array",
					items: { type: "object" },
					description: "Optional list of UNDRR DELTA division objects or P-code strings to reconcile against COD-AB",
				},
			},
		},
	},
	{
		name: "drr_hdx_catalog_search",
		description:
			"Search the public OCHA HDX CKAN Action API v3 catalog (data.humdata.org/api/3/action/package_search — no API key required) to discover downloadable COD-AB administrative boundaries, COD-PS subnational population CSVs, WorldPop/Kontur population grids, and HOTOSM geodata with license, freshness, and SHA/MD5 resource metadata.",
		inputSchema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Free-text search query (default: 'population', e.g. 'health facilities', 'flood')",
				},
				countryIso3: {
					type: "string",
					description: "Optional 3-letter ISO3 country code filter (e.g. 'THA', 'PHL', 'IDN')",
				},
				codLevel: {
					type: "string",
					description: "Optional OCHA COD level filter (e.g. 'cod-ab' for boundaries, 'cod-ps' for population statistics)",
				},
				format: {
					type: "string",
					description: "Optional resource format filter (e.g. 'GeoJSON', 'CSV', 'GeoTIFF', 'Geopackage')",
				},
				geodataOnly: {
					type: "boolean",
					description: "If true, restrict results to geospatial datasets (has_geodata:true)",
				},
				rows: {
					type: "number",
					description: "Maximum datasets to return (1..50, default: 10)",
				},
				sort: {
					type: "string",
					description: "Optional CKAN sort order (default: 'metadata_modified desc')",
				},
				endpointUrl: {
					type: "string",
					description: "Optional custom HDX CKAN package_search URL (SSRF-guarded)",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline CKAN package_search JSON payload",
				},
			},
		},
	},
	{
		name: "drr_hdx_polygon_population_estimate",
		description:
			"Estimate population exposed inside an arbitrary hazard polygon (or epicenter + bufferKm) by intersecting it with OCHA COD-AB administrative boundaries and joining OCHA HDX HAPI population statistics by P-code via deterministic areal interpolation (reporting both area-weighted and full-unit totals, preserving null !== 0, and flagging uniform-density caveats).",
		inputSchema: {
			type: "object",
			properties: {
				hazardGeoJSON: {
					type: "object",
					description: "Hazard footprint GeoJSON (Polygon, MultiPolygon, Feature, or FeatureCollection)",
				},
				epicenter: {
					type: "array",
					items: { type: "number" },
					description: "Optional [lon, lat] epicenter when using bufferKm instead of hazardGeoJSON",
				},
				bufferKm: {
					type: "number",
					description: "Optional geodesic buffer radius in km paired with epicenter",
				},
				codBoundaryGeoJSON: {
					type: "object",
					description: "OCHA COD-AB administrative boundary GeoJSON FeatureCollection with P-codes",
				},
				hapiSamplePayload: {
					type: "object",
					description: "Optional offline HDX HAPI v2 `{ data: [...] }` population payload",
				},
				populationByPcode: {
					type: "object",
					description: "Optional pre-fetched map of `{ [pcode]: populationNumber }`",
				},
				expectedIso3: {
					type: "string",
					description: "Optional ISO3 country code (e.g. 'THA')",
				},
				expectedAdminLevel: {
					type: "number",
					description: "Optional administrative level (0, 1, 2)",
				},
				gridResolution: {
					type: "number",
					description: "Deterministic grid sample density per axis for areal overlap (10..60, default: 25)",
				},
				endpointUrl: {
					type: "string",
					description: "Optional custom HDX HAPI v2 base URL (SSRF-guarded)",
				},
				appIdentifier: {
					type: "string",
					description: "Optional HAPI app_identifier for live fetches",
				},
				gender: {
					type: "string",
					description: "Optional HAPI gender disaggregation filter (e.g. 'f', 'm', 'all')",
				},
				ageRange: {
					type: "string",
					description: "Optional HAPI age_range filter (e.g. '0-4', '60+', 'all')",
				},
				maxAgeDays: {
					type: "number",
					description: "Freshness threshold in days for HAPI & COD-AB screening",
				},
			},
			required: ["codBoundaryGeoJSON"],
		},
	},
	{
		name: "drr_humanitarian_severity_assess",
		description:
			"Evaluate a JIAF 2.0 / INFORM-aligned multi-factor humanitarian rapid impact and severity assessment (phases 1-5), explicitly separating hazard intensity, exposure, vulnerability, coping capacity deficit, and data confidence without reducing severity to hazard magnitude alone or coercing missing dimensions to 0.",
		inputSchema: {
			type: "object",
			properties: {
				pcode: { type: "string", description: "Optional OCHA P-code of the assessed area" },
				unitName: { type: "string", description: "Optional area or admin unit name" },
				hazardType: { type: "string", description: "Hazard type (e.g. 'flood', 'earthquake', 'cyclone')" },
				hazardIntensity: { type: "number", description: "Normalized hazard intensity score (0-10)" },
				exposure: { type: "number", description: "Explicit normalized exposure score (0-10); optional if derived from population/facilities/spatialReport" },
				vulnerability: { type: "number", description: "Explicit baseline vulnerability score (0-10); optional if derived from vulnerabilityReport" },
				copingCapacityDeficit: { type: "number", description: "Lack of coping capacity score (0-10); optional if derived from copingCapacity or infraOverlay" },
				copingCapacity: { type: "number", description: "Optional coping capacity score (0-10, inverted internally to copingCapacityDeficit)" },
				affectedPopulation: { type: "number", description: "Optional estimated affected/exposed population count" },
				totalPopulation: { type: "number", description: "Optional baseline total population count for share calculation" },
				exposedFacilities: { type: "number", description: "Optional count of exposed facilities" },
				spatialReport: { type: "object", description: "Optional output from drr_spatial_exposure_join" },
				vulnerabilityReport: { type: "object", description: "Optional output from drr_vulnerability_matrix_calc" },
				infraOverlay: { type: "object", description: "Optional output from drr_critical_infra_overlay" },
				weights: { type: "object", description: "Optional custom pillar weights { hazardIntensity, exposure, vulnerability, copingCapacityDeficit }" },
				units: {
					type: "array",
					items: { type: "object" },
					description: "Optional array of admin-unit assessment inputs for multi-unit priority ranking",
				},
			},
		},
	},
	{
		name: "drr_benchmark_run",
		description:
			"Run the curated GeoDisaster-inspired multi-step DRR agent benchmark suite to score tool selection, numerical accuracy, non-goal compliance, provenance coverage, and schema validity across deterministic reference or external agent trajectories.",
		inputSchema: {
			type: "object",
			properties: {
				category: {
					type: "string",
					description: "Optional benchmark category filter (e.g. 'anticipatory_action_hydrology', 'humanitarian_severity_and_cod')",
				},
				scenarioId: {
					type: "string",
					description: "Optional single scenario ID to execute (e.g. 'geo-01-flood-fba-non-fabrication')",
				},
				trajectories: {
					type: "object",
					description:
						"Optional map of { [scenarioId]: { toolsCalled: string[], output: object, agentResponseText?: string, agentClaims?: array } } for evaluating an external LLM agent",
				},
				dualLayer: {
					type: "boolean",
					description:
						"When true, runs runDualLayerEvaluation() separating deterministic analytics from agent orchestration and claim-grounding diagnostics.",
				},
				requireLiveAgent: {
					type: "boolean",
					description:
						"When true with dualLayer, rejects reference-only runs lacking a live agent runner (fail-closed guard).",
				},
			},
		},
	},
	{
		name: "drr_sitrep_reconcile",
		description:
			"Reconcile conflicting multi-source disaster impact claims (national authority, LGU, humanitarian cluster, modelled estimates) without silently collapsing figures, and/or compute a deterministic version-to-version SitRep diff with SHA-256 provenance.",
		inputSchema: {
			type: "object",
			properties: {
				claims: {
					type: "array",
					description:
						"Array of impact claim records ({ source, authorityTier, evidenceBasis, metric, value, unit, reportedAt, pcode, adminArea, geographicScope, notes })",
					items: { type: "object" },
				},
				previousSitRep: {
					type: "object",
					description: "Previous SitRep snapshot ({ version, issuedAt, metrics, affectedAreas }) for version diffing",
				},
				currentSitRep: {
					type: "object",
					description: "Current SitRep snapshot ({ version, issuedAt, metrics, affectedAreas }) for version diffing",
				},
				options: {
					type: "object",
					description: "Optional settings ({ conflictThresholdPct?: number, eventId?: string })",
				},
			},
		},
	},
	{
		name: "drr_workflow_plan",
		description:
			"Plan a goal-oriented DRR workflow (flood infrastructure risk, earthquake rapid impact, cyclone early warning, SitRep reconciliation, or anticipatory action trigger check) with action-tier permissions, missing-input clarification questions, and human-approval gates.",
		inputSchema: {
			type: "object",
			properties: {
				goal: {
					type: "string",
					description: "Natural-language end-user DRR goal (e.g. 'Assess flood risk to critical infrastructure in Hat Yai')",
				},
				workflowId: {
					type: "string",
					enum: [
						"flood_infra_risk_assessment",
						"earthquake_rapid_impact",
						"cyclone_early_warning_brief",
						"multi_source_sitrep_reconcile",
						"anticipatory_action_trigger_check",
					],
					description: "Optional explicit workflow ID",
				},
				context: {
					type: "object",
					description: "Optional operational context overrides ({ role, country, municipality, coordinates, bbox, timeWindow, contextTimestamp })",
				},
				availableInputs: {
					type: "object",
					description: "Inputs already provided by the user/session ({ latitude, longitude, bbox, municipality, country, iso3, triggerPolicy, claims, currentSitRep })",
				},
			},
		},
	},
	{
		name: "drr_gemini_analyze",
		description:
			"Invoke Google Gemini API (pure Node.js REST, zero external deps) for structured DRR field-report impact claim extraction (compatible with drr_sitrep_reconcile), multilingual CAP/SitRep brief translation with deterministic numeric-fidelity checks, or preliminary multimodal visual damage screening mapped to Sendai Target D sectors. Enforces unknown !== 0, C-03 Draft/unreviewed governance, secret redaction, and offline samplePayload support.",
		inputSchema: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					enum: ["extract_claims", "translate_brief", "damage_photo_screen"],
					description: "Analysis mode: 'extract_claims' (default), 'translate_brief', or 'damage_photo_screen'",
				},
				text: {
					type: "string",
					description: "Unstructured field report (extract_claims), deterministic SitRep/CAP brief (translate_brief), or optional photo context (damage_photo_screen)",
				},
				targetLanguage: {
					type: "string",
					description: "Target language code or name for translate_brief mode (e.g., 'es', 'fr', 'ar', 'id', 'tl', 'th')",
				},
				audience: {
					type: "string",
					enum: ["eoc", "public", "humanitarian_cluster"],
					description: "Target audience tone for translate_brief mode (default: 'eoc')",
				},
				imageBase64: {
					type: "string",
					description: "Base64-encoded image (or data URI) for damage_photo_screen mode (max 10 MB decoded)",
				},
				imageMimeType: {
					type: "string",
					enum: ["image/jpeg", "image/png", "image/webp", "image/gif"],
					description: "Image MIME type for damage_photo_screen mode (default: 'image/jpeg')",
				},
				source: {
					type: "string",
					description: "Source attribution label for extracted claims (e.g., 'Local EOC WhatsApp Dispatch')",
				},
				authorityTier: {
					type: "string",
					enum: ["national_official", "subnational_official", "humanitarian_cluster", "modelled_estimate", "media_unverified"],
					description: "Authority tier for extracted claims (default: 'media_unverified')",
				},
				country: {
					type: "string",
					description: "Optional country name or ISO3 code context",
				},
				reportedAt: {
					type: "string",
					description: "Optional ISO-8601 timestamp when the source report was issued",
				},
				model: {
					type: "string",
					description: "Optional Gemini model override (default: GEMINI_MODEL or 'gemini-2.5-flash')",
				},
				samplePayload: {
					type: "object",
					description: "Optional offline Gemini generateContent response or pre-parsed payload for deterministic/air-gapped execution",
				},
			},
		},
	},
	{
		name: "drr_country_data_import",
		description:
			"Import and validate local CSV/GeoJSON country baseline data (administrative boundaries, census population, critical infrastructure, calibrated fragility overrides) into a SHA-256 provenance-tracked Country Baseline Data Pack.",
		inputSchema: {
			type: "object",
			properties: {
				iso3: { type: "string", description: "3-letter ISO country code (e.g. 'PHL', 'IDN', 'THA')" },
				countryName: { type: "string", description: "Country or municipality name" },
				custodianAgency: { type: "string", description: "Authoritative data custodian (e.g. 'PSA / PHIVOLCS / OCD')" },
				referenceYear: { type: "number", description: "Baseline reference/census year (e.g. 2025)" },
				license: { type: "string", description: "Data license or internal government authorization tag" },
				sensitivity: { type: "string", description: "CIP sensitivity level (public, eoc_internal, restricted_cip)" },
				infrastructureCsv: { type: "string", description: "Inline CSV text of local critical infrastructure assets" },
				infrastructureCsvFile: { type: "string", description: "Optional path to local infrastructure CSV file" },
				infrastructureGeoJSON: { type: "object", description: "Inline GeoJSON FeatureCollection of local infrastructure assets" },
				populationCsv: { type: "string", description: "Inline CSV text of P-code population counts" },
				populationCsvFile: { type: "string", description: "Optional path to local population CSV file" },
				populationJson: { type: "array", items: { type: "object" }, description: "Inline P-code population records array" },
				boundariesGeoJSON: { type: "object", description: "Inline GeoJSON FeatureCollection of administrative boundaries" },
				boundariesFile: { type: "string", description: "Optional path to local boundaries GeoJSON file" },
				fragilityOverrides: { type: "object", description: "Optional locally calibrated fragility overrides object" },
				fragilityOverridesFile: { type: "string", description: "Optional path to fragility-overrides.json" },
				repairRequested: { type: "boolean", description: "Opt-in RFC 7946 boundary geometry repair" },
				outputDir: { type: "string", description: "Target directory when writeFiles=true" },
				writeFiles: { type: "boolean", description: "Write manifest.json and normalized layers to outputDir (default: false)" },
			},
		},
	},
	{
		name: "drr_country_data_audit",
		description:
			"Run a Pre-Disaster Data Quality & Readiness Scorecard across a Country Baseline Data Pack (boundaries, population freshness/P-code match, 9-sector Sendai Target D infrastructure blind spots, and fragility calibration status).",
		inputSchema: {
			type: "object",
			properties: {
				packDir: { type: "string", description: "Path to Country Baseline Data Pack directory containing manifest.json" },
				pack: { type: "object", description: "Optional already-imported Country Pack object to audit in memory" },
				expectedAdminLevel: { type: "number", description: "Optional expected administrative level (e.g. 2)" },
				referenceTime: { type: "string", description: "Optional ISO-8601 reference timestamp for deterministic freshness checks" },
			},
		},
	},
];

function getAnnotatedTools() {
	return TOOLS.map((tool) => {
		const actionTier = classifyToolActionTier(tool.name);
		return {
			...tool,
			annotations: {
				actionTier,
				readOnlyHint: actionTier === "read_only",
				destructiveHint: actionTier === "consequential",
			},
		};
	});
}

const MCP_PROMPTS = WORKFLOW_CATALOG.map((wf) => ({
	name: wf.id,
	description: wf.objective,
	arguments: [
		{ name: "location", description: "Target municipality, country, or lat/lon", required: wf.requiredContext.includes("location") },
		{ name: "timeWindow", description: "Optional assessment period or forecast horizon", required: false },
	],
}));

const MCP_RESOURCES = [
	{
		uri: "drr://context/operational",
		name: "Operational Context & Authorization Policy",
		description: "Active target countries, user role, offline/publish gates, and staleness policy.",
		mimeType: "application/json",
	},
	{
		uri: "drr://registry/models",
		name: "Scientific Model & Parameter Registry",
		description: "Registered empirical equations, fragility baselines, units, and applicability bounds.",
		mimeType: "application/json",
	},
	{
		uri: "drr://skills/manifest",
		name: "DRR Domain Skills Manifest",
		description: "Machine-readable index of 19 domain skills, safety tiers, and allowed MCP tools.",
		mimeType: "application/json",
	},
];

function readMcpResource(uri) {
	if (uri === "drr://context/operational") {
		return {
			uri,
			mimeType: "application/json",
			text: JSON.stringify(buildOperationalContext(), null, 2),
		};
	}
	if (uri === "drr://registry/models") {
		return {
			uri,
			mimeType: "application/json",
			text: JSON.stringify(listRegisteredMethods(), null, 2),
		};
	}
	if (uri === "drr://skills/manifest") {
		const manifestPath = path.join(__dirname, "..", "skills-manifest.json");
		const text = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "{}";
		return {
			uri,
			mimeType: "application/json",
			text,
		};
	}
	return null;
}

function compactFeedRecords(records = []) {
	return records.map((rec) => {
		if (!rec || typeof rec !== "object") return rec;
		const copy = { ...rec };
		delete copy.rawProperties;
		if (copy.geometry && copy.geometry.type && copy.geometry.type !== "Point") {
			copy.geometry = { type: copy.geometry.type, summary: "omitted_in_compact_mode" };
		}
		return copy;
	});
}

function validateToolArguments(toolDef, args) {
	if (!toolDef || !toolDef.inputSchema) return;
	const schema = toolDef.inputSchema;
	const provided = args && typeof args === "object" && !Array.isArray(args) ? args : {};
	const required = Array.isArray(schema.required) ? schema.required : [];
	for (const reqKey of required) {
		if (provided[reqKey] === undefined || provided[reqKey] === null) {
			const err = new Error(`Missing required argument "${reqKey}" for tool "${toolDef.name}".`);
			err.errorCode = "MISSING_REQUIRED_ARGUMENT";
			err.remediation = `Provide "${reqKey}" matching schema: ${JSON.stringify(schema.properties?.[reqKey] || {})}`;
			err.retryable = true;
			throw err;
		}
	}
	const props = schema.properties || {};
	for (const [key, val] of Object.entries(provided)) {
		if (val === undefined || val === null) continue;
		const propSchema = props[key];
		if (!propSchema) continue;
		if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) {
			const err = new Error(`Invalid value "${val}" for "${key}" in "${toolDef.name}". Allowed: ${propSchema.enum.join(", ")}.`);
			err.errorCode = "INVALID_ENUM_ARGUMENT";
			err.remediation = `Use one of: ${propSchema.enum.join(", ")}`;
			err.retryable = true;
			throw err;
		}
		if (propSchema.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
			const err = new Error(`Argument "${key}" in "${toolDef.name}" must be a finite number.`);
			err.errorCode = "INVALID_ARGUMENT_TYPE";
			err.remediation = `Pass a numeric value for "${key}".`;
			err.retryable = true;
			throw err;
		}
		if (propSchema.type === "boolean" && typeof val !== "boolean") {
			const err = new Error(`Argument "${key}" in "${toolDef.name}" must be a boolean.`);
			err.errorCode = "INVALID_ARGUMENT_TYPE";
			err.remediation = `Pass true or false for "${key}".`;
			err.retryable = true;
			throw err;
		}
	}
}

function formatToolErrorResponse(toolName, err) {
	const msg = String(err?.message || err || "Tool execution failed");
	let errorCode = err?.errorCode || "TOOL_EXECUTION_ERROR";
	let remediation = err?.remediation || "Inspect tool parameters against tools/list inputSchema and retry.";
	let retryable = err?.retryable !== undefined ? Boolean(err.retryable) : true;

	if (msg.includes("DRR_OFFLINE_MODE")) {
		errorCode = "OFFLINE_MODE_BLOCKED";
		remediation = "Supply an offline samplePayload or disable DRR_OFFLINE_MODE.";
	} else if (msg.includes("SINGLE_EVENT_CANNOT_ESTABLISH_EAL")) {
		errorCode = "SINGLE_EVENT_CANNOT_ESTABLISH_EAL";
		remediation = "Provide at least 2 distinct returnPeriodYears points to integrate Expected Annual Loss.";
	} else if (msg.includes("DRR_ENABLE_PRODUCTION_PUBLISH")) {
		errorCode = "PRODUCTION_PUBLISH_DISABLED";
		remediation = "Keep status as Draft or obtain Duty Officer authorization with DRR_ENABLE_PRODUCTION_PUBLISH=true.";
		retryable = false;
	}

	return {
		isError: true,
		content: [
			{
				type: "text",
				text: JSON.stringify(
					{
						error: true,
						errorCode,
						tool: toolName,
						message: msg,
						remediation,
						retryable,
					},
					null,
					2,
				),
			},
		],
	};
}

async function handleToolCall(name, args) {
	switch (name) {
		case "drr_hdx_hapi_fetch": {
			return ingestHdxHapiData({
				endpointUrl: args.endpointUrl,
				resource: args.resource,
				locationCode: args.locationCode,
				admin1Code: args.admin1Code,
				admin2Code: args.admin2Code,
				adminLevel: args.adminLevel,
				appIdentifier: args.appIdentifier,
				maxAgeDays: args.maxAgeDays,
				limit: args.limit,
				samplePayload: args.samplePayload,
			});
		}

		case "drr_cod_boundary_validate": {
			return validateCodBoundaries({
				boundaryGeoJSON: args.boundaryGeoJSON,
				records: args.records,
				expectedIso3: args.expectedIso3,
				expectedAdminLevel: args.expectedAdminLevel,
				maxAgeDays: args.maxAgeDays,
				boundarySource: args.boundarySource,
				deltaDivisions: args.deltaDivisions,
			});
		}

		case "drr_hdx_catalog_search": {
			return searchHdxCkanCatalog({
				query: args.query,
				countryIso3: args.countryIso3,
				codLevel: args.codLevel,
				format: args.format,
				geodataOnly: args.geodataOnly,
				rows: args.rows,
				sort: args.sort,
				endpointUrl: args.endpointUrl,
				samplePayload: args.samplePayload,
			});
		}

		case "drr_hdx_polygon_population_estimate": {
			return estimateHdxPolygonPopulation({
				hazardGeoJSON: args.hazardGeoJSON,
				epicenter: args.epicenter,
				bufferKm: args.bufferKm,
				codBoundaryGeoJSON: args.codBoundaryGeoJSON,
				hapiSamplePayload: args.hapiSamplePayload,
				populationByPcode: args.populationByPcode,
				expectedIso3: args.expectedIso3,
				expectedAdminLevel: args.expectedAdminLevel,
				gridResolution: args.gridResolution,
				endpointUrl: args.endpointUrl,
				appIdentifier: args.appIdentifier,
				gender: args.gender,
				ageRange: args.ageRange,
				maxAgeDays: args.maxAgeDays,
			});
		}

		case "drr_humanitarian_severity_assess": {
			return evaluateHumanitarianSeverity(args);
		}

		case "drr_benchmark_run": {
			if (args.dualLayer === true) {
				return runDualLayerEvaluation({
					category: args.category,
					scenarioId: args.scenarioId,
					trajectories: args.trajectories,
					requireLiveAgent: Boolean(args.requireLiveAgent),
				});
			}
			return runBenchmarkSuite({
				category: args.category,
				scenarioId: args.scenarioId,
				trajectories: args.trajectories,
			});
		}

		case "drr_sitrep_reconcile": {
			return reconcileAndDiffSitRep({
				claims: args.claims,
				previousSitRep: args.previousSitRep,
				currentSitRep: args.currentSitRep,
				options: args.options,
			});
		}

		case "drr_osm_critical_infra_fetch": {
			return ingestOsmInterimCriticalInfra({
				bbox: args.bbox,
				sectors: args.sectors,
				endpointUrl: args.endpointUrl,
				timeoutSec: args.timeoutSec,
				maxElements: args.maxElements,
				hazardGeoJSON: args.hazardGeoJSON,
				epicenter: args.epicenter,
				bufferKm: args.bufferKm,
				audience: args.audience,
				samplePayload: args.samplePayload,
			});
		}

		case "drr_critical_infra_overlay": {
			return ingestCriticalInfraOverlay({
				endpointUrl: args.endpointUrl,
				collection: args.collection,
				bbox: args.bbox,
				limit: args.limit,
				infraGeoJSON: args.infraGeoJSON,
				infraLayers: args.infraLayers,
				hazardGeoJSON: args.hazardGeoJSON,
				epicenter: args.epicenter,
				bufferKm: args.bufferKm,
				sectors: args.sectors,
				audience: args.audience,
			});
		}

		case "drr_fdsn_shakemap_fetch": {
			const report = await ingestFdsnShakeMap({
				endpointUrl: args.endpointUrl,
				agency: args.agency,
				minMagnitude: args.minMagnitude,
				startTime: args.startTime,
				endTime: args.endTime,
				bbox: args.bbox,
				limit: args.limit,
				minPgaG: args.minPgaG,
				shakemapContours: args.shakemapContours,
				shakemapStations: args.shakemapStations,
				shakemapPgaGrid: args.shakemapPgaGrid,
				samplePayload: args.samplePayload,
			});
			if (args.asGeoJSON) {
				return { ...report, geojson: toShakeMapGeoJSON(report, args.asGeoJSON) };
			}
			return report;
		}

		case "drr_stac_hazard_fetch": {
			const report = await ingestStacHazardCatalog({
				endpointUrl: args.endpointUrl,
				bbox: args.bbox,
				datetime: args.datetime,
				collections: args.collections,
				limit: args.limit,
				maxCloudCover: args.maxCloudCover,
				sampleDepthGrid: args.sampleDepthGrid,
				samplePayload: args.samplePayload,
			});
			if (args.asGeoJSON) {
				return { ...report, geojson: toStacFootprintGeoJSON(report) };
			}
			return report;
		}

		case "drr_sensorthings_fetch": {
			const report = await ingestSensorThings({
				endpointUrl: args.endpointUrl,
				observedProperty: args.observedProperty,
				filter: args.filter,
				top: args.top,
				observationsTop: args.observationsTop,
				thresholds: args.thresholds,
				maxAgeMinutes: args.maxAgeMinutes,
				excludeSuspect: args.excludeSuspect,
				samplePayload: args.samplePayload,
			});
			if (args.asGeoJSON) {
				return { ...report, geojson: toSensorGeoJSON(report) };
			}
			return report;
		}

		case "drr_gdacs_fetch": {
			const events = await ingestGdacsAlerts(args.samplePayload || null, {
				minAlertLevel: args.minAlertLevel,
				eventType: args.eventType,
				country: args.country,
			});
			const sliced = events.slice(0, 20);
			return { totalEvents: events.length, events: args.compact ? compactFeedRecords(sliced) : sliced };
		}

		case "drr_adam_fetch": {
			if (args.listCollections) {
				return fetchAdamCollections({ samplePayload: args.samplePayload });
			}
			const result = await ingestAdamFeed({
				collection: args.collection || "eq",
				limit: args.limit,
				offset: args.offset,
				bbox: args.bbox,
				datetime: args.datetime,
				country: args.country,
				iso3: args.iso3,
				minMagnitude: args.minMagnitude,
				minAlertLevel: args.minAlertLevel,
				samplePayload: args.samplePayload,
			});
			const sliced = result.features.slice(0, 20);
			return {
				...result,
				features: args.compact ? compactFeedRecords(sliced) : sliced,
			};
		}

		case "drr_usgs_earthquake_fetch": {
			const earthquakes = await ingestUsgsEarthquakes({
				minMagnitude: args.minMagnitude,
				limit: args.limit,
				samplePayload: args.samplePayload,
			});
			const sliced = earthquakes.slice(0, 20);
			return { totalEvents: earthquakes.length, earthquakes: args.compact ? compactFeedRecords(sliced) : sliced };
		}

		case "drr_openmeteo_forecast": {
			return fetchWeatherForecast({
				latitude: args.latitude,
				longitude: args.longitude,
				days: args.days,
				triggerPolicy: args.triggerPolicy,
				previousRuns: args.previousRuns,
				samplePayload: args.samplePayload,
			});
		}

		case "drr_spatial_exposure_join": {
			return spatialExposureJoin(
				args.hazardGeoJSON,
				args.exposureGeoJSON,
				{ epicenter: args.epicenter, bufferKm: args.bufferKm },
			);
		}

		case "drr_fragility_eval": {
			const opts = { unit: args.unit, mode: args.mode };
			if (args.hazardType === "earthquake") {
				return evaluateSeismicFragility(args.taxonomy || "URM", args.intensity, opts);
			} else if (args.hazardType === "flood") {
				return evaluateFloodDamage(args.intensity, args.occupancy, opts);
			} else if (args.hazardType === "wind") {
				return evaluateWindDamage(args.intensity, opts);
			}
			throw new Error(`Unsupported hazard type: ${args.hazardType}`);
		}

		case "drr_damage_scale_crosswalk": {
			return crosswalkDamageScale(args.grade, args.fromScale, args.toScale);
		}

		case "drr_vulnerability_matrix_calc": {
			return evaluateVulnerabilityMatrix(args.spatialReport, {
				type: args.hazardType,
				intensity: args.intensity,
				unit: args.unit,
				defaultTaxonomy: args.defaultTaxonomy,
				currency: args.currency,
				valuationYear: args.valuationYear,
			});
		}

		case "drr_cap_alert_generate_validate": {
			const mode = args.mode || "generate_xml";
			if (mode === "generate_xml") {
				const xml = generateCapXml(args.alertParams || {});
				const validation = validateCapXml(xml);
				return { xml, validation };
			} else if (mode === "validate_xml") {
				return validateCapXml(args.xmlString || "");
			} else if (mode === "generate_brief") {
				const brief = generateEmergencyBrief(args.context || {});
				return { markdownBrief: brief };
			}
			throw new Error(`Invalid mode: ${mode}`);
		}

		case "drr_cap_publish": {
			return prepareCapPublication(args.xmlString || "", {
				channelType: args.channelType || "sandbox",
				destination: args.destination,
				permissionScope: args.permissionScope,
				approvalToken: args.approvalToken,
				idempotencyKey: args.idempotencyKey,
			});
		}

		case "drr_delta_push_draft_record": {
			// Fix R-01/defects: forward args.name and args.notes cleanly into record builder!
			const safeNotes = args.notes !== undefined
				? sanitizeUntrustedFeedText(args.notes).text
				: args.assessment?.notes;
			const assessmentPayload = {
				...(args.assessment || {}),
				...(args.name !== undefined ? { name: sanitizeUntrustedFeedText(args.name).text } : {}),
				...(safeNotes !== undefined ? { notes: safeNotes } : {}),
			};
			return pushDraftDisasterRecord(assessmentPayload, {
				mock: args.mock !== undefined ? args.mock : false,
				tenantContext: args.tenantContext,
			});
		}

		case "drr_delta_fetch_exposure": {
			return fetchExposureFromDelta(args.entity || "division", args.filter || {}, {
				mock: args.mock !== undefined ? args.mock : false,
			});
		}

		case "drr_delta_docs": {
			return fetchDeltaDocs({
				mock: args.mock !== undefined ? args.mock : false,
			});
		}

		case "drr_delta_schema_validate": {
			return validateDeltaSchema(args.payload || {});
		}

		case "drr_monitor_check": {
			let safeConfigPath = undefined;
			if (args.configPath) {
				const rootDir = path.resolve(__dirname, "..");
				const cwdDir = path.resolve(process.cwd());
				const resolved = path.resolve(args.configPath);
				const inRoot =
					resolved.startsWith(rootDir + path.sep) || resolved === rootDir;
				const inCwd =
					resolved.startsWith(cwdDir + path.sep) || resolved === cwdDir;
				if ((!inRoot && !inCwd) || !resolved.endsWith(".json")) {
					throw new Error(
						"Security constraint: configPath must be a .json file within the workspace or plugin directory.",
					);
				}
				safeConfigPath = resolved;
			}
			return runMonitoringCycle({
				configPath: safeConfigPath,
				mock: args.mock !== undefined ? args.mock : false,
				readOnly: args.readOnly,
				scopeId: args.scopeId,
				stateBackend: args.stateBackend,
				runDeadlineMs: args.runDeadlineMs,
			});
		}

		case "drr_input_contract_validate": {
			return validateInputContract(args.input || {}, {
				strictMissingData: args.strictMissingData === true,
			});
		}

		case "drr_source_provenance_manifest": {
			return createProvenanceManifest(args || {});
		}

		case "drr_model_registry_list": {
			if (args.methodId) {
				return checkDomainApplicability(
					args.methodId,
					{ value: args.value, assetClass: args.assetClass },
					{ mode: args.mode || "exploratory" },
				);
			}
			return { methods: listRegisteredMethods() };
		}

		case "drr_assessment_replay_validate": {
			return runReplayValidation({ suite: args.suite || "all" });
		}

		case "drr_sendai_validate": {
			return validateSendaiSubmission(args.payload || {}, {
				requireCalibratedMethodology: args.requireCalibratedMethodology === true,
			});
		}

		case "drr_hazard_crosswalk": {
			return crosswalkHazard(args.query, {
				sourceSystem: args.sourceSystem,
				candidateLimit: args.candidateLimit,
			});
		}

		case "drr_event_match_deduplicate": {
			return matchAndDeduplicateEvents(
				args.incomingEvents || [],
				args.existingCatalog || [],
				{
					spatialRadiusKm: args.spatialRadiusKm,
					timeWindowHours: args.timeWindowHours,
				},
			);
		}

		case "drr_geojson_validate": {
			return validateGeoJson(args.geojson, { crs: args.crs });
		}

		case "drr_geometry_repair": {
			return repairGeoJsonGeometry(args.geojson, { repairRequested: args.repairRequested === true });
		}

		case "drr_crs_transform": {
			return transformCrs(args.input, args.fromCrs, args.toCrs);
		}

		case "drr_raster_zonal_stats": {
			return computeRasterZonalStats(args.rasterGrid, args.zoneGeoJSON, {
				zoneCrs: args.zoneCrs,
				boundaryDataset: args.boundaryDataset,
				boundaryVersion: args.boundaryVersion,
			});
		}

		case "drr_basin_rainfall_aggregate": {
			return aggregateBasinRainfall(args || {});
		}

		case "drr_river_discharge_screen": {
			return screenRiverDischarge(args || {});
		}

		case "drr_uncertainty_propagate": {
			return propagateUncertainty(args || {});
		}

		case "drr_expected_annual_loss": {
			return calculateExpectedAnnualLoss(args || {});
		}

		case "drr_mitigation_cost_benefit": {
			return evaluateMitigationCostBenefit(args || {});
		}

		case "drr_workflow_plan": {
			return planGoalWorkflow(args || {});
		}

		case "drr_gemini_analyze": {
			return analyzeWithGemini({
				mode: args.mode || "extract_claims",
				text: args.text,
				targetLanguage: args.targetLanguage,
				audience: args.audience,
				imageBase64: args.imageBase64,
				imageMimeType: args.imageMimeType,
				source: args.source,
				authorityTier: args.authorityTier,
				country: args.country,
				reportedAt: args.reportedAt,
				model: args.model,
				samplePayload: args.samplePayload,
			});
		}

		case "drr_country_data_import": {
			return importCountryDataPack(args || {});
		}

		case "drr_country_data_audit": {
			return auditCountryDataPack(args.packDir || args.pack, {
				expectedAdminLevel: args.expectedAdminLevel,
				referenceTime: args.referenceTime,
			});
		}

		default:
			throw new Error(`Unknown tool: ${name}`);
	}
}

// JSON-RPC 2.0 stdio loop (only run when executed directly)
const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024; // 16 MB max JSON-RPC message size

if (require.main === module) {
	resolveDeploymentProfile();
	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout,
		terminal: false,
	});

	function sendResponse(id, result, error = null) {
		const res = { jsonrpc: "2.0", id };
		if (error) {
			res.error = error;
		} else {
			res.result = result;
		}
		process.stdout.write(JSON.stringify(res) + "\n");
	}

	rl.on("line", async (line) => {
		if (Buffer.byteLength(line, "utf8") > MAX_RPC_LINE_BYTES) {
			sendResponse(null, null, {
				code: -32600,
				message: `Invalid Request: JSON-RPC payload exceeds maximum size limit (${MAX_RPC_LINE_BYTES} bytes)`,
			});
			return;
		}
		const trimmed = line.trim();
		if (!trimmed) return;

		let msg;
		try {
			msg = JSON.parse(trimmed);
		} catch (err) {
			sendResponse(null, null, { code: -32700, message: "Parse error" });
			return;
		}

		const { id, method, params } = msg;

		// Notification (no id)
		if (id === undefined || id === null) {
			return;
		}

		try {
			switch (method) {
				case "initialize":
					sendResponse(id, {
						protocolVersion: PROTOCOL_VERSION,
						capabilities: { tools: {}, prompts: {}, resources: {} },
						serverInfo: {
							name: SERVER_NAME,
							version: SERVER_VERSION,
							maturityNotice: MATURITY_BANNER,
							deploymentProfile: resolveDeploymentProfile().profile,
						},
					});
					break;

				case "tools/list":
					sendResponse(id, { tools: getAnnotatedTools() });
					break;

				case "prompts/list":
					sendResponse(id, { prompts: MCP_PROMPTS });
					break;

				case "prompts/get": {
					const promptName = params?.name;
					const wf = WORKFLOW_CATALOG.find((w) => w.id === promptName);
					if (!wf) {
						sendResponse(id, null, { code: -32602, message: `Unknown prompt: ${promptName}` });
						return;
					}
					const loc = params?.arguments?.location || "<specify municipality/country/coordinates>";
					const tw = params?.arguments?.timeWindow || "latest available";
					sendResponse(id, {
						description: wf.objective,
						messages: [
							{
								role: "user",
								content: {
									type: "text",
									text: `Execute workflow "${wf.id}" (${wf.title}) for ${loc} (${tw}). First call drr_workflow_plan with workflowId="${wf.id}", check missingInputs/clarificationQuestions, run read-only/reversible steps deterministically, and never auto-publish consequential actions without human approval.`,
								},
							},
						],
					});
					break;
				}

				case "resources/list":
					sendResponse(id, { resources: MCP_RESOURCES });
					break;

				case "resources/read": {
					const uri = params?.uri;
					const content = readMcpResource(uri);
					if (!content) {
						sendResponse(id, null, { code: -32602, message: `Unknown resource URI: ${uri}` });
						return;
					}
					sendResponse(id, { contents: [content] });
					break;
				}

				case "tools/call": {
					if (!params || !params.name) {
						sendResponse(id, null, {
							code: -32602,
							message: "Invalid params: name required",
						});
						return;
					}
					const toolDef = TOOLS.find((t) => t.name === params.name);
					if (!toolDef) {
						sendResponse(id, null, {
							code: -32602,
							message: `Unknown tool: ${params.name}`,
						});
						return;
					}
					try {
						const toolArgs = params.arguments || {};
						validateToolArguments(toolDef, toolArgs);
						const toolResult = await handleToolCall(params.name, toolArgs);
						sendResponse(id, {
							content: [
								{
									type: "text",
									text: JSON.stringify(toolResult, null, 2),
								},
							],
						});
					} catch (toolErr) {
						sendResponse(id, formatToolErrorResponse(params.name, toolErr));
					}
					break;
				}

				case "ping":
					sendResponse(id, {});
					break;

				default:
					sendResponse(id, null, {
						code: -32601,
						message: `Method not found: ${method}`,
					});
					break;
			}
		} catch (err) {
			sendResponse(id, null, {
				code: -32000,
				message: err.message || "Internal server error",
			});
		}
	});

	process.on("SIGINT", () => process.exit(0));
	process.on("SIGTERM", () => process.exit(0));
}

module.exports = {
	SERVER_NAME,
	SERVER_VERSION,
	PROTOCOL_VERSION,
	TOOLS,
	handleToolCall,
};
