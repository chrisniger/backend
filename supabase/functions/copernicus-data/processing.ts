/**
 * Schema-independent Sentinel-2 processing for BE-4.
 *
 * This module validates Copernicus Statistics responses and exposes the
 * Phase 1 spectral calculations without importing Supabase or database types.
 */

export const VEMBANAD_BBOX = [76.3, 9.48, 76.45, 9.65] as const;
export const EPSILON = 1e-10;

/**
 * Sentinel Hub evalscript used by the existing Copernicus integration.
 *
 * The evalscript returns the three Phase 1 indices plus the prototype bands
 * required by the existing dashboard response. Only NDTI, NDCI, and NDWI are
 * in the confirmed BE-4 scope; the other values remain compatibility output.
 */
export const EVALSCRIPT = `
//VERSION=3
function setup() {
  return {
    input: [{
      bands: ["B02","B03","B04","B05","B06","B08","B11","B12","SCL","dataMask"],
      units: "DN"
    }],
    output: [{
      id: "default",
      bands: 7,
      sampleType: "FLOAT32"
    },
    {
      id: "dataMask",
      bands: 1
    }]
  };
}

function evaluatePixel(sample) {
  let isWater = (sample.SCL === 6) ? 1.0 : 0.0;
  let ndti = (sample.B04 - sample.B03) / (sample.B04 + sample.B03 + 1e-10);
  let ndci = (sample.B05 - sample.B04) / (sample.B05 + sample.B04 + 1e-10);
  let ndwi = (sample.B03 - sample.B08) / (sample.B03 + sample.B08 + 1e-10);
  let swirIndex = (sample.B11 + sample.B12) / 2.0;
  let salinityProxy = isWater * sample.B11 / (sample.B12 + 0.001);

  return {
    default: [ndti, ndci, ndwi, swirIndex, salinityProxy, isWater, sample.SCL],
    dataMask: [sample.dataMask]
  };
}
`;

export interface BandStats {
  mean: number;
  stDev?: number;
  min?: number;
  max?: number;
  sampleCount: number;
  noDataCount?: number;
}

export interface ProcessBand {
  stats: BandStats;
}

export interface ProcessEntry {
  outputs: {
    default: {
      bands: Record<string, ProcessBand>;
    };
  };
  interval: {
    from: string;
    to: string;
  };
}

export interface ProcessApiResponse {
  data: ProcessEntry[];
}

export type Phase1Indicator = "ndti" | "ndci" | "ndwi";

export interface Phase1Indicators {
  ndti: number;
  ndci: number;
  ndwi: number;
  waterFraction: number;
}

export type UnusableDataReason =
  | "no_observations"
  | "no_usable_pixels"
  | "invalid_statistics";

export interface DataAvailability {
  usable: boolean;
  reason?: UnusableDataReason;
  entries: ProcessEntry[];
}

export class InvalidProviderResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidProviderResponseError";
  }
}

export class InvalidSatelliteValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSatelliteValueError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateBandStats(value: unknown, path: string): asserts value is BandStats {
  if (!isRecord(value)) {
    throw new InvalidProviderResponseError(`${path} must be an object`);
  }

  if (!isFiniteNumber(value.sampleCount) || value.sampleCount < 0) {
    throw new InvalidProviderResponseError(`${path}.sampleCount must be a non-negative number`);
  }

  if ("mean" in value && value.mean !== undefined && !isFiniteNumber(value.mean)) {
    throw new InvalidProviderResponseError(`${path}.mean must be finite when present`);
  }

  if (value.sampleCount > 0 && !isFiniteNumber(value.mean)) {
    throw new InvalidProviderResponseError(`${path}.mean must be finite when sampleCount is greater than zero`);
  }

  for (const key of ["stDev", "min", "max", "noDataCount"]) {
    if (key in value && !isFiniteNumber(value[key])) {
      throw new InvalidProviderResponseError(`${path}.${key} must be finite when present`);
    }
  }
}

/**
 * Validates the provider response shape before any indicator or persistence
 * code can consume it. An empty data array is valid and is handled as a
 * no-observation condition rather than being converted into a measurement.
 */
export function validateStatsResponse(value: unknown): ProcessApiResponse {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new InvalidProviderResponseError("Copernicus response must contain a data array");
  }

  value.data.forEach((entry, entryIndex) => {
    if (!isRecord(entry) || !isRecord(entry.interval)) {
      throw new InvalidProviderResponseError(`data[${entryIndex}] must contain an interval`);
    }

    if (typeof entry.interval.from !== "string" || typeof entry.interval.to !== "string") {
      throw new InvalidProviderResponseError(`data[${entryIndex}].interval must contain string from/to values`);
    }

    const outputs = entry.outputs;
    if (!isRecord(outputs) || !isRecord(outputs.default) || !isRecord(outputs.default.bands)) {
      throw new InvalidProviderResponseError(`data[${entryIndex}] must contain default bands`);
    }

    for (const band of ["B0", "B1", "B2", "B5"]) {
      const bandValue = outputs.default.bands[band];
      if (!isRecord(bandValue)) {
        throw new InvalidProviderResponseError(`data[${entryIndex}].outputs.default.bands.${band} is missing`);
      }
      validateBandStats(bandValue.stats, `data[${entryIndex}].outputs.default.bands.${band}.stats`);
    }

    for (const [band, bandValue] of Object.entries(outputs.default.bands)) {
      if (!isRecord(bandValue) || !("stats" in bandValue)) {
        throw new InvalidProviderResponseError(`data[${entryIndex}].outputs.default.bands.${band} is invalid`);
      }
      validateBandStats(bandValue.stats, `data[${entryIndex}].outputs.default.bands.${band}.stats`);
    }
  });

  return value as unknown as ProcessApiResponse;
}

export function isUsableEntry(entry: ProcessEntry): boolean {
  const bands = entry.outputs.default.bands;
  return ["B0", "B1", "B2", "B5"].every((band) => {
    const stats = bands[band]?.stats;
    return Boolean(stats && stats.sampleCount > 0 && isFiniteNumber(stats.mean));
  });
}

/**
 * Classifies a valid provider response without assigning a database status.
 * The caller can map this result to the confirmed schema once it is available.
 */
export function evaluateDataAvailability(response: ProcessApiResponse): DataAvailability {
  if (response.data.length === 0) {
    return { usable: false, reason: "no_observations", entries: [] };
  }

  const usableEntries = response.data.filter(isUsableEntry);
  if (usableEntries.length > 0) {
    return { usable: true, entries: usableEntries };
  }

  const hasInvalidStatistics = response.data.some((entry) => {
    const bands = entry.outputs.default.bands;
    return ["B0", "B1", "B2", "B5"].some((band) => {
      const stats = bands[band]?.stats;
      return stats.sampleCount > 0 && !isFiniteNumber(stats.mean);
    });
  });

  return {
    usable: false,
    reason: hasInvalidStatistics ? "invalid_statistics" : "no_usable_pixels",
    entries: [],
  };
}

function validateCalculationInput(value: number, label: string): number {
  if (!isFiniteNumber(value)) {
    throw new InvalidSatelliteValueError(`${label} input must be finite`);
  }
  return value;
}

function validateCalculationResult(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new InvalidSatelliteValueError(`${label} result is not finite`);
  }
  return value;
}

/** Calculate NDTI from Sentinel-2 red and green bands. */
export function calculateNDTI(red: number, green: number): number {
  const safeRed = validateCalculationInput(red, "NDTI red band");
  const safeGreen = validateCalculationInput(green, "NDTI green band");
  return validateCalculationResult((safeRed - safeGreen) / (safeRed + safeGreen + EPSILON), "NDTI");
}

/** Calculate NDCI from Sentinel-2 red-edge and red bands. */
export function calculateNDCI(redEdge: number, red: number): number {
  const safeRedEdge = validateCalculationInput(redEdge, "NDCI red-edge band");
  const safeRed = validateCalculationInput(red, "NDCI red band");
  return validateCalculationResult((safeRedEdge - safeRed) / (safeRedEdge + safeRed + EPSILON), "NDCI");
}

/** Calculate NDWI from Sentinel-2 green and near-infrared bands. */
export function calculateNDWI(green: number, nir: number): number {
  const safeGreen = validateCalculationInput(green, "NDWI green band");
  const safeNir = validateCalculationInput(nir, "NDWI near-infrared band");
  return validateCalculationResult((safeGreen - safeNir) / (safeGreen + safeNir + EPSILON), "NDWI");
}

/**
 * Reads the Phase 1 values from a validated Statistics entry. The values are
 * already calculated by the evalscript; this function only validates and
 * names them for downstream processing.
 */
export function extractPhase1Indicators(entry: ProcessEntry): Phase1Indicators {
  if (!isUsableEntry(entry)) {
    throw new InvalidSatelliteValueError("Cannot extract indicators from an unusable entry");
  }

  const bands = entry.outputs.default.bands;
  return {
    ndti: validateCalculationResult(bands.B0.stats.mean, "NDTI"),
    ndci: validateCalculationResult(bands.B1.stats.mean, "NDCI"),
    ndwi: validateCalculationResult(bands.B2.stats.mean, "NDWI"),
    waterFraction: validateCalculationResult(bands.B5.stats.mean, "water fraction"),
  };
}

/** Existing prototype conversion retained for compatibility until calibration is approved. */
export function ndtiToNTU(ndti: number): number {
  validateCalculationInput(ndti, "NDTI");
  return validateCalculationResult(Math.max(0, 25 * (1 + ndti * 3)), "turbidity conversion");
}

/** Existing prototype conversion retained for compatibility until calibration is approved. */
export function ndciToChlorophyll(ndci: number): number {
  validateCalculationInput(ndci, "NDCI");
  return validateCalculationResult(Math.max(0, 14 * (1 + ndci * 4)), "chlorophyll conversion");
}

/** Existing prototype calculation retained only for dashboard compatibility. */
export function swirToTemp(swirIndex: number): number {
  validateCalculationInput(swirIndex, "SWIR index");
  return validateCalculationResult(26 + (swirIndex / 10000) * 30, "temperature proxy");
}

/** Existing prototype calculation retained only for dashboard compatibility. */
export function salinityProxyToPPT(ratio: number): number {
  validateCalculationInput(ratio, "salinity proxy ratio");
  return validateCalculationResult(Math.max(0, Math.min(40, (ratio - 0.8) * 15)), "salinity proxy");
}

export function round(value: number, decimals: number): number {
  validateCalculationInput(value, "rounded value");
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
