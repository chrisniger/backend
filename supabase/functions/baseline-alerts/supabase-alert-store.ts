/**
 * Supabase implementation of the BE-5 alert store port.
 *
 * This module is the only place the BE-5 path talks to Supabase/PostgREST. It
 * is imported by the Edge Function boundary and must never be imported by
 * browser code: it requires the server-side service-role key.
 *
 * Read queries target the confirmed BE-2 Migration 1 tables (`observation`,
 * `feature_of_interest`). Writes target the proposed BE-5 V1 tables
 * (`alert_rule`, `alert`); generated database types for neither have been
 * published, so columns are named from the authoritative DDL and the proposed
 * migration rather than inferred.
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  ALERT_CONFLICT_TARGET,
  ALERT_RULE_CONFLICT_TARGET,
  type AlertInsert,
  type AlertRuleInsert,
  type AlertStore,
  type AlertStoreError,
  type ObservationRow,
} from "./alert-persistence.ts";

/** Confirmed Migration 1 columns read back for baseline calculation. */
const OBSERVATION_COLUMNS = "id,property_key,feature_id,source_id,phenomenon_time,value";

interface PostgrestLikeError {
  message?: string;
  code?: string;
  details?: string;
}

function toStoreError(error: PostgrestLikeError | null): AlertStoreError | null {
  if (!error) return null;
  return {
    message: error.message ?? "Supabase request failed",
    code: error.code,
    details: error.details,
  };
}

function toObservationRow(row: Record<string, unknown>): ObservationRow {
  return {
    id: String(row.id),
    property_key: String(row.property_key),
    feature_id: String(row.feature_id),
    source_id: String(row.source_id),
    phenomenon_time: String(row.phenomenon_time),
    // `value` is NUMERIC, which PostgREST may return as a numeric string.
    value: row.value as number | string,
  };
}

/**
 * Creates the production alert store.
 *
 * Alert writes use the proposed `alert_observation_rule_key` uniqueness with
 * duplicate resolution set to ignore, so PostgREST returns only newly inserted
 * rows and the caller can distinguish a first alert from a repeat evaluation
 * without a second query. Rule sync upserts on the configured rule id.
 */
export function createSupabaseAlertStore(url: string, serviceRoleKey: string): AlertStore {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async findWholeAreaFeatureId(regionId: string) {
      const { data, error } = await client
        .from("feature_of_interest")
        .select("id")
        .eq("region_id", regionId)
        .eq("kind", "whole_area")
        .maybeSingle();

      return {
        data: data?.id ? { id: String(data.id) } : null,
        error: toStoreError(error),
      };
    },

    async findObservationById(observationId: string) {
      const { data, error } = await client
        .from("observation")
        .select(OBSERVATION_COLUMNS)
        .eq("id", observationId)
        .maybeSingle();

      return {
        data: data ? toObservationRow(data) : null,
        error: toStoreError(error),
      };
    },

    async findLatestObservation(query) {
      const { data, error } = await client
        .from("observation")
        .select(OBSERVATION_COLUMNS)
        .eq("property_key", query.propertyKey)
        .eq("feature_id", query.featureId)
        .eq("source_id", query.sourceKey)
        .lte("phenomenon_time", query.atOrBefore)
        .order("phenomenon_time", { ascending: false })
        .limit(1)
        .maybeSingle();

      return {
        data: data ? toObservationRow(data) : null,
        error: toStoreError(error),
      };
    },

    async findObservationHistory(query) {
      let request = client
        .from("observation")
        .select(OBSERVATION_COLUMNS)
        .eq("property_key", query.propertyKey)
        .eq("feature_id", query.featureId)
        .gte("phenomenon_time", query.from)
        .lte("phenomenon_time", query.to);
      if (query.sourceKey !== undefined) request = request.eq("source_id", query.sourceKey);
      const { data, error } = await request.order("phenomenon_time", { ascending: true });

      return {
        data: Array.isArray(data)
          ? data.map((row) => toObservationRow(row))
          : null,
        error: toStoreError(error),
      };
    },

    async upsertAlertRules(rows: readonly AlertRuleInsert[]) {
      const { error } = await client
        .from("alert_rule")
        .upsert([...rows], { onConflict: ALERT_RULE_CONFLICT_TARGET })
        .select("id");

      return { data: null, error: toStoreError(error) };
    },

    async insertAlertsIgnoringDuplicates(rows: readonly AlertInsert[]) {
      const { data, error } = await client
        .from("alert")
        .upsert([...rows], {
          onConflict: ALERT_CONFLICT_TARGET,
          ignoreDuplicates: true,
        })
        .select("id");

      return {
        data: Array.isArray(data) ? data.map((row) => ({ id: String(row.id) })) : null,
        error: toStoreError(error),
      };
    },
  };
}
