# Country Baseline Data Pack Onboarding Guide

This guide explains how national, provincial, and municipal DRR agencies can plug their own authoritative **administrative boundaries, census population, critical infrastructure inventories, and locally calibrated fragility curves** into `drr-agent-plugin`—without writing code or installing external GIS software.

---

## 1. Why Use a Country Baseline Data Pack?

Global open datasets (OpenStreetMap, HDX, illustrative fragility curves) are useful for rapid fallback, but local emergency operations require accurate national baselines. A **Country Baseline Data Pack** solves four common data-quality risks:

1. **Authority-First Precedence (`national_local_pack` > `global_open_fallback`)**: Whenever a Country Pack is active, the monitor and analytical tools prioritize your official layers ahead of `defaultExposureFile`, OSM Overpass, or HDX HAPI—and tag every output with `dataSourceTier`, `custodianAgency`, `freshnessStatus`, and layer SHA-256 hashes.
2. **CSV-First Onboarding**: Municipal offices can maintain hospitals, schools, water plants, and census tables in standard Excel/CSV spreadsheets and convert them into validated GeoJSON/JSON with `drr_country_data_import`.
3. **Zero Silent Zeroes (`unknown !== 0`)**: Blank, `N/A`, `null`, or `-` spreadsheet cells stay `null` rather than being silently turned into `0` replacement value or `0` population.
4. **Local Fragility Calibration (`calibrated_local`)**: Countries can supply locally calibrated seismic or flood depth-damage curves (`fragility-overrides.json`) to unlock `mode: "production"` while keeping uncalibrated `illustrative_baseline` curves blocked.

---

## 2. Directory Structure

Create one directory per country or municipality (see the bundled example at [examples/country-data-pack/PHL/](../examples/country-data-pack/PHL/manifest.json)):

```text
country-data/PHL/
├── manifest.json             # Metadata, custodianAgency, referenceYear, maxAgeDays, SHA-256 hashes
├── boundaries.geojson        # Official ADM1/ADM2/ADM3 polygons with P-codes (RFC 7946 EPSG:4326)
├── population.csv            # Official census/projected population joined by P-code (or population.json)
├── infrastructure.csv        # Official critical facilities across 9 Sendai Target D sectors (or .geojson)
└── fragility-overrides.json  # Optional locally calibrated curves (productionStatus: "calibrated_local")
```

---

## 3. Preparing Your Input Files

### A. `infrastructure.csv` (Critical Infrastructure Inventory)
Export your hospital, school, water, power, transport, telecom, waste, levee/drainage, and shelter spreadsheet as UTF-8 CSV:

| Column | Required | Notes & Accepted Aliases |
| :--- | :--- | :--- |
| `name` | Yes | Facility name (`facility_name`, `asset_name`). |
| `sector` | Yes | Any of the 9 Sendai Target D sectors (`health`, `education`, `water`, `transportation`, `telecommunications`, `energy`, `waste_management`, `protective_infrastructure`, `other_essential`) or common aliases (`hospital`, `school`, `bridge`, `substation`, etc.). |
| `lat`, `lon` | Yes | WGS84 decimal degrees (`latitude`/`longitude`). Invalid rows are skipped with a warning. |
| `id` | Optional | Unique facility ID (`asset_id`, `facility_id`). Auto-generated if omitted. |
| `capacity` | Optional | Beds, students, or served population (`population`, `served_pop`). Leave blank if unknown (`null`). |
| `value_usd` | Optional | Replacement value (`replacement_value`). Leave blank if unknown (`null` — never put `0` for unknown). |
| `taxonomy` | Optional | Structural typology (e.g., `URM`, `C1_PRE_CODE`, `C1_MODERATE_CODE`, `C2`, `S1`, `W1`). |
| `occupancy` | Optional | Flood occupancy (`residential_1story`, `residential_2story`, `commercial`). |
| `sensitivity` | Optional | `public`, `eoc_internal`, or `restricted_cip` (defaults by sector). |
| `sendai_target_c` | Optional | Explicit Sendai Target C sector (`C-2`..`C-6`), auto-mapped if omitted. |

### B. `population.csv` (Census / Projected Population by P-Code)
| Column | Required | Notes & Accepted Aliases |
| :--- | :--- | :--- |
| `pcode` | Yes | Official administrative P-code matching `ADM2_PCODE` / `ADM1_PCODE` / `pcode` in `boundaries.geojson`. |
| `admin_name` | Optional | Administrative unit name (`name`, `adm2_name`). |
| `total_pop` | Yes | Total resident population (`population`, `total_population`). Leave blank if unknown (`null`). |
| `vulnerable_pop` | Optional | Vulnerable sub-population (`vulnerable_population`). |
| `reference_year` | Recommended | Census or projection year (used for freshness checks against `maxAgeDays`). |

### C. `boundaries.geojson` (Administrative Boundaries)
* Valid RFC 7946 `FeatureCollection` (`Polygon` / `MultiPolygon`) in `EPSG:4326`.
* Each feature should carry `ADM0_PCODE` (3-letter ISO3, e.g., `PHL`), `ADM1_PCODE`, `ADM2_PCODE` (matching `population.csv`), `date`, and `source`.
* If your GIS export has unclosed rings or invalid winding order, pass `--repair` during import to run opt-in `repairGeoJsonGeometry`.

### D. `fragility-overrides.json` *(Optional — Unlocks `mode: "production"`)*
To register locally calibrated seismic or flood depth-damage curves into `MODEL_REGISTRY`, include a `methods` array with `productionStatus: "calibrated_local"` and empirical `calibrationEvidence` (see [examples/country-data-pack/PHL/fragility-overrides.json](../examples/country-data-pack/PHL/fragility-overrides.json)):
* Use a **country-scoped `id`** (e.g. `"fragility.seismic.phl_cebu_calibrated_v1"`). Built-in illustrative IDs cannot be overwritten.
* Include `version`, `reference`, `geography`, `inputUnit`, `validRange`, `calibrationEvidence`, and `curves`.

---

## 4. Step-by-Step CLI & AI Agent Workflow

### Step 1: Import & Normalize Your Spreadsheets into a Pack
```bash
node bin/cli.js country-data-import \
  --iso3 PHL \
  --country "Philippines" \
  --custodian "OCD / PHIVOLCS / PSA" \
  --year 2025 \
  --infra-csv examples/country-data-pack/PHL/infrastructure.csv \
  --pop-csv examples/country-data-pack/PHL/population.csv \
  --boundaries examples/country-data-pack/PHL/boundaries.geojson \
  --fragility-overrides examples/country-data-pack/PHL/fragility-overrides.json \
  --out-dir ./country-data/PHL \
  --write
```
This validates coordinates, maps sectors, checks P-code join coverage, computes SHA-256 hashes, and writes normalized files + `manifest.json` to `./country-data/PHL`.

### Step 2: Run the Pre-Disaster Data Readiness Scorecard
```bash
node bin/cli.js country-data-audit --pack ./country-data/PHL
```
Review the 4-dimension scorecard (`boundaries`, `population`, `infrastructure`, `vulnerabilityCalibration`):
* **`readinessGrade`**: `production_ready` | `pilot_ready` | `screening_only` | `incomplete`
* **`blindSpotSectors`**: Any of the 9 Sendai Target D sectors with `0` assets.
* **`valueCoveragePct` / `taxonomyCoveragePct`**: Percentage of facilities with known replacement value and structural taxonomy.
* **`recommendations`**: Concrete actions to fix stale census data, unmatched P-codes, or missing curves before an emergency.

### Step 3: Activate the Pack Globally or in the Monitor
* **Via `.env`**:
  ```bash
  DRR_COUNTRY_PACK="./country-data/PHL"
  ```
* **Via `alerts-config.json`**:
  ```json
  {
    "countryPackDir": "./country-data/PHL"
  }
  ```

### Step 4: Prompt Your AI Assistant
```text
Using the country-baseline-data-pack skill, run drr_country_data_audit on ./country-data/PHL
and report our readinessGrade, any Sendai Target D sector blind spots, P-code join gaps,
and whether calibrated_local fragility curves are active.
```
