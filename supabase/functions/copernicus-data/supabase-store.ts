/**
 * Supabase implementation of the BE-4 persistence store port.
 *
 * This module is the only place that talks to Supabase/PostgREST. It is
 * imported by the Edge Function boundary and must never be imported by browser
 * code: it requires the server-side service-role key.
 *
 * The confirmed BE-2 Migration 1 tables are queried by name because generated
 * database types for them have not been published. Column names come from the
 * authoritative Migration 1 DDL, not from inference.
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  OBSERVATION_CONFLICT_TARGET,
  SCENE_CONFLICT_TARGET,
  type ObservationInsert,
  type PersistenceStore,
  type SceneInsert,
  type StoreError,
} from "./persistence.ts";

interface PostgrestLikeError {
  message?: string;
  code?: string;
  details?: string;
}

function toStoreError(error: PostgrestLikeError | null): StoreError | null {
  if (!error) return null;
  return {
    message: error.message ?? "Supabase request failed",
    code: error.code,
    details: error.details,
  };
}

/**
 * Creates the production persistence store for the confirmed schema.
 *
 * `upsertScene` uses the confirmed scene unique key with the default merge
 * behavior so the existing row is returned on repeat ingestion, which lets the
 * observation write reuse the same `scene_id`.
 *
 * `insertObservationsIgnoringDuplicates` maps to the confirmed observation
 * unique key with duplicate resolution set to ignore, so PostgREST returns
 * only newly inserted rows and the caller can report created/duplicate counts
 * without a second query.
 */
export function createSupabasePersistenceStore(
  url: string,
  serviceRoleKey: string,
): PersistenceStore {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async upsertScene(row: SceneInsert) {
      const { data, error } = await client
        .from("scene")
        .upsert(row, { onConflict: SCENE_CONFLICT_TARGET })
        .select("id")
        .single();

      return {
        data: data?.id ? { id: String(data.id) } : null,
        error: toStoreError(error),
      };
    },

    async findWholeAreaFeatureId(regionId: string) {
      // The whole-area feature is the only spatial target in BE-4 scope.
      // Zone-level observations are a later phase and are not resolved here.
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

    async insertObservationsIgnoringDuplicates(rows: readonly ObservationInsert[]) {
      const { data, error } = await client
        .from("observation")
        .upsert([...rows], {
          onConflict: OBSERVATION_CONFLICT_TARGET,
          ignoreDuplicates: true,
        })
        .select("id");

      return {
        data: Array.isArray(data)
          ? data.map((row) => ({ id: String(row.id) }))
          : null,
        error: toStoreError(error),
      };
    },
  };
}
