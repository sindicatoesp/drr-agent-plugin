#!/usr/bin/env node
/**
 * GitHub Pages Static Site Assembler (Option A — Zero Automated Commits)
 *
 * Stages ONLY allowlisted public site assets and the generated shadow-monitor JSON/GeoJSON
 * files into `_site/` for `actions/upload-pages-artifact`. Strictly excludes repository
 * internals (.git, .github, lib, bin, scripts, tests, .drr-state, alerts-config.json, dotfiles).
 *
 * Pure Node.js standard library only.
 */

const fs = require("fs");
const path = require("path");
const { GOVERNANCE_METADATA, DEFAULT_WINDOW_DAYS, DEFAULT_ACTIVE_HOURS } = require("./build-shadow-feed");

const PUBLIC_FILES = [
	"index.html",
	"shadow-monitor.html",
	"plugin.json",
	"mcp.json",
	"skills-manifest.json",
	"CREDITS.md",
	"LICENSE",
];

const PUBLIC_DIRS = ["docs", "examples"];
const SHADOW_FEED_FILES = ["latest.geojson", "latest-summary.json"];

function createBootstrapFeed(nowIso = new Date().toISOString()) {
	const geojson = {
		type: "FeatureCollection",
		schemaVersion: "1.0",
		generatedAt: nowIso,
		runId: null,
		commitSha: null,
		scopeId: "global",
		windowDays: DEFAULT_WINDOW_DAYS,
		activeWindowHours: DEFAULT_ACTIVE_HOURS,
		snapshotHash: null,
		governance: { ...GOVERNANCE_METADATA },
		features: [],
	};
	const summary = {
		schemaVersion: "1.0",
		generatedAt: nowIso,
		runId: null,
		commitSha: null,
		scopeId: "global",
		status: "bootstrap",
		exitCode: null,
		mode: "single-run",
		readOnly: true,
		startedAt: null,
		completedAt: null,
		staleAfterHours: 6,
		windowDays: DEFAULT_WINDOW_DAYS,
		activeWindowHours: DEFAULT_ACTIVE_HOURS,
		coverageStatus: "awaiting_first_run",
		coverageNote:
			"Awaiting the first scheduled shadow monitor cycle on main. This placeholder indicates no published snapshot yet, not an absence of physical hazard risk.",
		actionsRunUrl: null,
		feedHealth: {},
		counts: {
			eventsFetched: null,
			qualifyingEvents: null,
			assessed: null,
			skippedDuplicates: null,
			ambiguousDuplicatesHeld: null,
		},
		windowStats: {
			totalEvents: 0,
			active72hCount: 0,
			recent7dCount: 0,
			escalatedCount: 0,
			byAlertLevel: { red: 0, orange: 0, yellow: 0, green: 0 },
			byHazard: { earthquake: 0, cyclone: 0, flood: 0, volcano: 0, other: 0 },
		},
		warnings: [],
		snapshotHash: null,
		governance: { ...GOVERNANCE_METADATA },
	};
	return { geojson, summary };
}

function copyDirFiltered(srcDir, destDir) {
	if (!fs.existsSync(srcDir)) return;
	fs.mkdirSync(destDir, { recursive: true });
	const entries = fs.readdirSync(srcDir);
	for (const entry of entries) {
		if (entry.startsWith(".")) continue;
		const srcPath = path.join(srcDir, entry);
		const destPath = path.join(destDir, entry);
		let stat;
		try {
			stat = fs.lstatSync(srcPath);
		} catch (_) {
			continue;
		}
		if (stat.isSymbolicLink()) continue;
		if (stat.isDirectory()) {
			copyDirFiltered(srcPath, destPath);
		} else if (stat.isFile()) {
			fs.copyFileSync(srcPath, destPath);
		}
	}
}

function isValidJsonFile(filePath) {
	if (!fs.existsSync(filePath)) return false;
	try {
		const stat = fs.lstatSync(filePath);
		if (!stat.isFile() || stat.isSymbolicLink()) return false;
		const raw = fs.readFileSync(filePath, "utf8").trim();
		if (!raw.startsWith("{")) return false;
		JSON.parse(raw);
		return true;
	} catch (_) {
		return false;
	}
}

function assemblePagesSite(options = {}) {
	const rootDir = path.resolve(options.rootDir || path.join(__dirname, ".."));
	const outDir = path.resolve(options.outDir || path.join(rootDir, "_site"));
	const shadowFeedDir = path.resolve(
		options.shadowFeedDir || path.join(rootDir, "data", "shadow-monitor"),
	);

	// Safety guard: never wipe root or parent directories
	if (outDir === rootDir || outDir === path.dirname(rootDir) || outDir === "/") {
		throw new Error(`Refusing to overwrite unsafe output directory: ${outDir}`);
	}

	if (fs.existsSync(outDir)) {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
	fs.mkdirSync(outDir, { recursive: true });

	const copiedFiles = [];
	for (const rel of PUBLIC_FILES) {
		const src = path.join(rootDir, rel);
		if (!fs.existsSync(src)) continue;
		const stat = fs.lstatSync(src);
		if (!stat.isFile() || stat.isSymbolicLink()) continue;
		fs.copyFileSync(src, path.join(outDir, rel));
		copiedFiles.push(rel);
	}

	for (const relDir of PUBLIC_DIRS) {
		const srcDir = path.join(rootDir, relDir);
		if (fs.existsSync(srcDir)) {
			copyDirFiltered(srcDir, path.join(outDir, relDir));
			copiedFiles.push(`${relDir}/`);
		}
	}

	// Stage shadow-monitor JSON/GeoJSON feed (or valid bootstrap placeholder)
	const destFeedDir = path.join(outDir, "data", "shadow-monitor");
	fs.mkdirSync(destFeedDir, { recursive: true });

	const srcGeo = path.join(shadowFeedDir, "latest.geojson");
	const srcSum = path.join(shadowFeedDir, "latest-summary.json");
	const hasValidFeed = isValidJsonFile(srcGeo) && isValidJsonFile(srcSum);

	if (hasValidFeed) {
		for (const fname of SHADOW_FEED_FILES) {
			fs.copyFileSync(path.join(shadowFeedDir, fname), path.join(destFeedDir, fname));
		}
	} else {
		const bootstrap = createBootstrapFeed();
		fs.writeFileSync(path.join(destFeedDir, "latest.geojson"), JSON.stringify(bootstrap.geojson, null, 2) + "\n", "utf8");
		fs.writeFileSync(path.join(destFeedDir, "latest-summary.json"), JSON.stringify(bootstrap.summary, null, 2) + "\n", "utf8");
	}

	return {
		outDir,
		copiedFiles,
		usedBootstrapFeed: !hasValidFeed,
	};
}

function parseCliArgs(argv) {
	const args = {
		outDir: "_site",
		shadowFeedDir: "data/shadow-monitor",
		rootDir: path.join(__dirname, ".."),
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const next = argv[i + 1];
		if (a === "--out-dir" && next) { args.outDir = next; i++; }
		else if (a === "--shadow-feed-dir" && next) { args.shadowFeedDir = next; i++; }
		else if (a === "--root-dir" && next) { args.rootDir = next; i++; }
	}
	return args;
}

if (require.main === module) {
	const args = parseCliArgs(process.argv.slice(2));
	const res = assemblePagesSite(args);
	console.log(
		`Assembled Pages site at ${res.outDir} (${res.copiedFiles.length} entries, shadowFeed=${res.usedBootstrapFeed ? "bootstrap" : "live"})`,
	);
}

module.exports = {
	PUBLIC_FILES,
	PUBLIC_DIRS,
	SHADOW_FEED_FILES,
	createBootstrapFeed,
	assemblePagesSite,
};
