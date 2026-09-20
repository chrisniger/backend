import { PHASE1_INDICATORS, type Phase1Indicator } from "./domain.ts";
import type { AlertRunRequest } from "./alert-run.ts";

const REGION_KEY = "vembanad";
const SOURCE_KEY = "sentinel-2-l2a";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPhase1Indicator(value: string): value is Phase1Indicator {
  return (PHASE1_INDICATORS as readonly string[]).includes(value);
}

/** Validates the bounded Phase 1 evaluation scope and explicit replay ids. */
export function parseAlertRunRequest(body: unknown): AlertRunRequest {
  const request: AlertRunRequest = { regionKey: REGION_KEY, sourceKey: SOURCE_KEY, evaluatedAt: new Date().toISOString() };
  if (!isRecord(body)) throw new Error("request body must be a JSON object");
  if (typeof body.regionKey === "string" && body.regionKey.length > 0) request.regionKey = body.regionKey;
  if (typeof body.sourceKey === "string" && body.sourceKey.length > 0) request.sourceKey = body.sourceKey;
  if (request.regionKey !== REGION_KEY || request.sourceKey !== SOURCE_KEY) throw new Error("regionKey and sourceKey must match the configured Phase 1 scope");
  if (body.evaluatedAt !== undefined) {
    if (typeof body.evaluatedAt !== "string" || Number.isNaN(Date.parse(body.evaluatedAt))) throw new Error("evaluatedAt must be an ISO-8601 instant");
    request.evaluatedAt = new Date(body.evaluatedAt).toISOString();
  }
  if (body.observationIds !== undefined) {
    if (!isRecord(body.observationIds)) throw new Error("observationIds must be an object keyed by indicator");
    const observationIds: Partial<Record<Phase1Indicator, string>> = {};
    for (const [key, value] of Object.entries(body.observationIds)) {
      if (!isPhase1Indicator(key)) throw new Error(`observationIds names an unsupported indicator '${key}'`);
      if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new Error(`observationIds.${key} must be a UUID`);
      observationIds[key] = value;
    }
    request.observationIds = observationIds;
  }
  return request;
}
