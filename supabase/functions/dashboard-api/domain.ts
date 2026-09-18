/**
 * BE-6 Dashboard API transport contract.
 *
 * This is a browser-safe DTO, not a database schema export. It deliberately
 * preserves missing source values as null and has no dependency on the legacy
 * `baseline_cache` table.
 */

export const PHASE1_PROPERTIES = ["ndti", "ndci", "ndwi"] as const;
export type Phase1PropertyKey = (typeof PHASE1_PROPERTIES)[number];

export type AvailabilityStatus = "available" | "partial" | "unavailable";
export type IndicatorAvailabilityStatus = "available" | "unavailable";

export interface DashboardRequest {
  regionId: string;
  sourceId?: string;
  historyDays: number;
  alertLimit: number;
  now: string;
}

export interface ObservationDto {
  value: number;
  observedAt: string;
  sceneDate: string | null;
  sourceId: string;
  sampleCount: number | null;
  validFraction: number | null;
  stdDev: number | null;
}

export interface IndicatorDto {
  key: Phase1PropertyKey;
  label: string;
  formulaRef: string;
  unit: "index";
  direction: 1;
  availability: { status: IndicatorAvailabilityStatus; unavailableReason: null };
  latest: ObservationDto | null;
  history: readonly ObservationDto[];
}

export interface FeatureDto {
  id: string;
  kind: string;
  availability: AvailabilityStatus;
  indicators: readonly IndicatorDto[];
}

/** Fields map one-for-one to the current BE-5 `alert` migration. */
export interface AlertDto {
  id: string;
  ruleId: string;
  featureId: string;
  indicator: "turbidity" | "chlorophyll" | "water_extent";
  severity: "low" | "moderate" | "high";
  observationId: string;
  observedAt: string;
  createdAt: string;
  currentValue: number;
  baselineValue: number;
  deviationScore: number;
  message: string;
  sourceId: string | null;
}

export interface DashboardResponse {
  version: "v1";
  generatedAt: string;
  region: { id: string };
  source: { id: string } | null;
  availability: AvailabilityStatus;
  pipeline: {
    status: "unknown";
    latestObservationAt: string | null;
    unavailableReason: null;
    reasonSource: "not_persisted";
  };
  features: readonly FeatureDto[];
  alerts: readonly AlertDto[];
}

const PROPERTY_DETAILS: Record<Phase1PropertyKey, Omit<IndicatorDto, "availability" | "latest" | "history">> = {
  ndti: { key: "ndti", label: "Turbidity", formulaRef: "NDTI", unit: "index", direction: 1 },
  ndci: { key: "ndci", label: "Chlorophyll", formulaRef: "NDCI", unit: "index", direction: 1 },
  ndwi: { key: "ndwi", label: "Water Extent", formulaRef: "NDWI", unit: "index", direction: 1 },
};

export function propertyDetails(key: Phase1PropertyKey) {
  return PROPERTY_DETAILS[key];
}

export function isPhase1PropertyKey(value: string): value is Phase1PropertyKey {
  return (PHASE1_PROPERTIES as readonly string[]).includes(value);
}

export function aggregateAvailability(values: readonly IndicatorAvailabilityStatus[]): AvailabilityStatus {
  const available = values.filter((value) => value === "available").length;
  if (available === 0) return "unavailable";
  return available === values.length ? "available" : "partial";
}
