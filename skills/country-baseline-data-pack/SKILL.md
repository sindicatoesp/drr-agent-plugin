---
name: country-baseline-data-pack
description: Imports, validates, audits, and prioritizes locally provided national or municipal baseline datasets (boundaries, census population, critical infrastructure CSV/GeoJSON, and locally calibrated fragility curves) over global open fallbacks.
---

# Country Baseline Data Pack & Local Data Governance

## Triggers
* National or municipal DRR staff want to plug in local spreadsheets (CSV) or GIS layers (GeoJSON) for population, critical infrastructure, administrative boundaries, or locally calibrated fragility curves.
* User asks to audit baseline data quality, identify Sendai Target D sector blind spots, or check census/inventory freshness before a disaster.

## Non-Goals
* **MUST NOT** silently mix or mislabel global open fallback layers (OSM Overpass, HDX HAPI, illustrative fragility) as authoritative national data (`dataSourceTier: "national_local_pack"` vs `"global_open_fallback"`).
* **MUST NOT** coerce blank or missing CSV cells (`N/A`, `null`, empty) in `valueUsd`, `capacity`, or `population` to `0` (`unknown !== 0`, R-02).
* **MUST NOT** allow local fragility overrides to overwrite built-in baseline registry IDs or enter `mode: "production"` without `productionStatus: "calibrated_local"` and empirical `calibrationEvidence`.
* **MUST NOT** expose `restricted_cip` infrastructure layers in public alerts.

## Authoritative References & Versions
* **Country Baseline Data Pack Engine** (`lib/country-pack.js`, `baseline.country_data_pack_v1`)
* **OCHA COD-AB & UNDRR Sendai Framework Target D** (`lib/hdx.js`, `lib/infra-overlay.js`, `lib/registry.js`)

## Required Inputs
* For `drr_country_data_import`: `iso3`, `custodianAgency`, `referenceYear`, and one or more local CSV/GeoJSON inputs (`infrastructureCsv`, `populationCsv`, `boundariesGeoJSON`, `fragilityOverrides`).
* For `drr_country_data_audit`: `packDir` (path to directory containing `manifest.json`) or an imported `pack` object.

## Allowed Executable Tools
* `drr_country_data_import`
* `drr_country_data_audit`
* `drr_cod_boundary_validate`
* `drr_geojson_validate`
* `drr_geometry_repair`
* `drr_model_registry_list`

## Escalation Conditions
* Escalate to the National/Municipal DRR Data Custodian if `drr_country_data_audit` reports `readinessGrade: "incomplete"` or `"screening_only"`, `stale` census/infrastructure layers, unmatched P-codes, or `0`-asset blind spots in critical Sendai Target D sectors (e.g. `water`, `energy`, `telecommunications`).
* Escalate to structural/hydrological engineers if `vulnerabilityCalibration.productionStatus === "illustrative_baseline_fallback"` and `mode: "production"` is desired.

## Example Output & Failure Cases
* **Readiness Scorecard**: Returns `readinessGrade` (`production_ready` | `pilot_ready` | `screening_only` | `incomplete`), `overallScore` (0–100), `blindSpotSectors`, `valueCoveragePct`, `taxonomyCoveragePct`, and SHA-256 layer provenance.
* **Path Traversal Guard**: Attempting to reference files outside `packDir` via `..` throws `PATH_TRAVERSAL_BLOCKED`.

## Example End-User Prompts
* **Use Case — Municipal CSV/GeoJSON Import & Readiness Audit**:
  ```text
  Using the country-baseline-data-pack skill, run drr_country_data_audit on examples/country-data-pack/PHL
  to check boundary P-code matching, census freshness, Sendai Target D sector blind spots, and whether
  locally calibrated fragility overrides are active.
  ```
* **Use Case — Importing Provincial Hospital & School Spreadsheets**:
  ```text
  Import our provincial infrastructure CSV and census population CSV using drr_country_data_import
  (preserving missing replacement values as null) and report any invalid coordinates or unmatched P-codes.
  ```
