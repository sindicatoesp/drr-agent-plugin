const utils = require("./utils");
const config = require("./config");
const contracts = require("./contracts");
const registry = require("./registry");
const security = require("./security");
const sendai = require("./sendai");
const replay = require("./replay");
const fragility = require("./fragility");
const spatial = require("./spatial");
const vulnerability = require("./vulnerability");
const gdacs = require("./gdacs");
const cap = require("./cap");
const usgs = require("./usgs");
const openmeteo = require("./openmeteo");
const hydro = require("./hydro");
const delta = require("./delta");
const hips = require("./hips");
const events = require("./events");
const uncertainty = require("./uncertainty");
const appraisal = require("./appraisal");
const retry = require("./retry");
const stateStore = require("./state-store");
const monitor = require("./monitor");
const sensorthings = require("./sensorthings");
const stac = require("./stac");
const shakemap = require("./shakemap");
const infraOverlay = require("./infra-overlay");
const osmInfra = require("./osm-infra");
const hdx = require("./hdx");
const severity = require("./severity");
const benchmarks = require("./benchmarks");
const reconcile = require("./reconcile");
const adam = require("./adam");
const workflows = require("./workflows");
const gemini = require("./gemini");
const countryPack = require("./country-pack");

module.exports = {
	...utils,
	...config,
	...contracts,
	...registry,
	...security,
	...sendai,
	...replay,
	...fragility,
	...spatial,
	...vulnerability,
	...gdacs,
	...cap,
	...usgs,
	...openmeteo,
	...hydro,
	...delta,
	...hips,
	...events,
	...uncertainty,
	...appraisal,
	...retry,
	...stateStore,
	...monitor,
	...sensorthings,
	...stac,
	...shakemap,
	...infraOverlay,
	...osmInfra,
	...hdx,
	...severity,
	...benchmarks,
	...reconcile,
	...adam,
	...workflows,
	...gemini,
	...countryPack,
	namespaces: {
		telemetry: {
			...gdacs,
			...adam,
			...usgs,
			...openmeteo,
			...hydro,
			...sensorthings,
			...stac,
			...shakemap,
			...hdx,
			...monitor,
		},
		spatial: {
			...spatial,
			...infraOverlay,
			...osmInfra,
			...countryPack,
		},
		fragility: {
			...fragility,
			...vulnerability,
			...severity,
		},
		sendai: {
			...sendai,
			...delta,
			...hips,
			...events,
			...reconcile,
		},
		governance: {
			...contracts,
			...registry,
			...security,
			...cap,
			...workflows,
			...config,
			...utils,
		},
		appraisal: {
			...uncertainty,
			...appraisal,
		},
		evaluation: {
			...replay,
			...benchmarks,
			...gemini,
		},
		state: {
			...stateStore,
			...retry,
		},
	},
};

