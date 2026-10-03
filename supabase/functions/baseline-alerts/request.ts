import {
  assertPhase1RegionSource,
  PHASE1_REGION_KEY,
  PHASE1_SOURCE_KEY,
} from "../_shared/phase1-scope.ts";
import { PHASE1_INDICATORS, type Phase1Indicator } from "./domain.ts";
import type { AlertRunRequest } from "./alert-run.ts";

const REGION_KEY = PHASE1_REGION_KEY;
const SOURCE_KEY = PHASE1_SOURCE_KEY;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPhase1Indicator(value: string): value is Phase1Indicator {
  return (PHASE1_INDICATORS as readonly string[]).includes(value);
}

/** Parse and validate an internal BE-5 request against the approved Phase 1 scope. */
export function parseAlertRunRequest(body: unknown, now: Date = new Date()): AlertRunRequest {
  if (isRecord(body)) assertPhase1RegionSource(body.regionKey, body.sourceKey);
  const request: AlertRunRequest = {
    regionKey: REGION_KEY,
    sourceKey: SOURCE_KEY,
    evaluatedAt: now.toISOString(),
  };

  if (!isRecord(body)) return request;

  if (body.evaluatedAt !== undefined) {
    if (typeof body.evaluatedAt !== "string" || Number.isNaN(Date.parse(body.evaluatedAt))) {
      throw new Error("evaluatedAt must be an ISO-8601 instant");
    }
    request.evaluatedAt = new Date(body.evaluatedAt).toISOString();
  }

  if (body.observationIds !== undefined) {
    if (!isRecord(body.observationIds)) {
      throw new Error("observationIds must be an object keyed by indicator");
    }
    const observationIds: Partial<Record<Phase1Indicator, string>> = {};
    for (const [key, value] of Object.entries(body.observationIds)) {
      if (!isPhase1Indicator(key)) {
        throw new Error("observationIds names an unsupported indicator");
      }
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`observationIds.${key} must be a non-empty observation id`);
      }
      observationIds[key] = value;
    }
    request.observationIds = observationIds;
  }

  return request;
}
