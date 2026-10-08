/** BE-6 read-only dashboard endpoint. */

import { DashboardDataError, DashboardNotFoundError, DashboardRequestError, loadDashboard, parseDashboardRequest } from "./dashboard-service.ts";
import { createSupabaseDashboardStore } from "./supabase-dashboard-store.ts";
import { createSupabaseCreditStatusReader } from "./supabase-credit-status.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (request.method !== "GET") return json({ error: "Method not allowed", errorCode: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceRoleKey) return json({ error: "Supabase server configuration is not set", errorCode: "configuration" }, 500);
    const result = await loadDashboard(
      createSupabaseDashboardStore(url, serviceRoleKey),
      parseDashboardRequest(new URL(request.url)),
      createSupabaseCreditStatusReader(url, serviceRoleKey),
    );
    return json(result);
  } catch (error) {
    if (error instanceof DashboardRequestError) return json({ error: error.message, errorCode: "validation" }, 400);
    if (error instanceof DashboardNotFoundError) return json({ error: error.message, errorCode: "not_found" }, 404);
    if (error instanceof DashboardDataError) {
      console.error("[BE-6] dashboard read failed", { message: error.message });
      return json({ error: "Dashboard data is temporarily unavailable", errorCode: "persistence" }, 503);
    }
    console.error("[BE-6] unexpected dashboard boundary error");
    return json({ error: "Dashboard request failed", errorCode: "unknown" }, 500);
  }
});
