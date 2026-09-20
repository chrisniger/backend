import { isAuthorizedInternalRequest } from "../_shared/security.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-blue-sentinel-internal-job-secret",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

// Vembanad Lake bounding box (SW → NE)
const BBOX = {
  latMin: 9.30,
  lngMin: 76.20,
  latMax: 10.20,
  lngMax: 76.60,
};

const COLLECT_MS = 7000;
const MAX_VESSELS = 100;

interface LiveVessel {
  id: string;
  name: string;
  mmsi: string;
  type: string;
  lat: number;
  lng: number;
  speed: number;
  heading: number;
  behavior: "transit" | "loitering" | "anchored" | "fishing_pattern";
  loiterDuration: number | null;
  lastUpdate: string;
  shipTypeCode?: number;
}

function classifyType(code: number | undefined, name: string): string {
  if (code !== undefined) {
    if (code === 30) return "fishing_trawler";
    if (code >= 31 && code <= 32) return "fishing_longliner";
    if (code >= 60 && code <= 69) return "passenger";
    if (code >= 70 && code <= 79) return "cargo";
    if (code >= 80 && code <= 89) return "tanker";
    if (code === 35 || code === 53) return "research";
  }
  const n = name.toLowerCase();
  if (n.includes("fish") || n.includes("trawl")) return "fishing_trawler";
  if (n.includes("research") || n.includes("rv ")) return "research";
  if (n.includes("tanker")) return "tanker";
  if (n.includes("cargo")) return "cargo";
  return "cargo";
}

function inferBehavior(speed: number, type: string): {
  behavior: LiveVessel["behavior"];
  loiterDuration: number | null;
} {
  if (speed < 0.3) return { behavior: "anchored", loiterDuration: null };
  if (speed < 2) {
    // Pseudo loiter duration estimate (not a true history; UI hint).
    const loiter = type.startsWith("fishing") ? 120 : 30;
    return { behavior: "loitering", loiterDuration: loiter };
  }
  if (type.startsWith("fishing") && speed >= 2 && speed < 4) {
    return { behavior: "fishing_pattern", loiterDuration: 60 };
  }
  return { behavior: "transit", loiterDuration: null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed", state: "unavailable" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  if (!isAuthorizedInternalRequest(req, Deno.env.get("BLUE_SENTINEL_INTERNAL_JOB_SECRET"))) {
    return new Response(JSON.stringify({ error: "Unauthorized", state: "unavailable" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const apiKey = Deno.env.get("AISSTREAM_API_KEY");
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "AIS service is not configured", state: "unavailable" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }

  const vessels = new Map<string, LiveVessel>();
  const names = new Map<string, string>();
  const typeCodes = new Map<string, number>();

  try {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket("wss://stream.aisstream.io/v0/stream");
      const timer = setTimeout(() => {
        try { ws.close(); } catch (_) { /* noop */ }
        resolve();
      }, COLLECT_MS);

      ws.onopen = () => {
        ws.send(JSON.stringify({
          APIKey: apiKey,
          BoundingBoxes: [[[BBOX.latMin, BBOX.lngMin], [BBOX.latMax, BBOX.lngMax]]],
          FilterMessageTypes: ["PositionReport", "ShipStaticData"],
        }));
      };

      ws.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error: ${(e as ErrorEvent).message ?? "unknown"}`));
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string);
          const meta = msg.MetaData ?? {};
          const mmsi = String(meta.MMSI ?? "");
          if (!mmsi) return;
          if (!names.has(mmsi) && names.size >= MAX_VESSELS) return;
          const name = (meta.ShipName ?? "").trim() || `Vessel ${mmsi.slice(-4)}`;
          names.set(mmsi, name);

          if (msg.MessageType === "ShipStaticData") {
            const code = msg.Message?.ShipStaticData?.Type;
            if (typeof code === "number") typeCodes.set(mmsi, code);
            return;
          }
          if (msg.MessageType !== "PositionReport") return;

          const pr = msg.Message?.PositionReport;
          if (!pr) return;
          const lat = pr.Latitude;
          const lng = pr.Longitude;
          if (typeof lat !== "number" || typeof lng !== "number") return;

          const speed = typeof pr.Sog === "number" ? pr.Sog : 0;
          const heading = typeof pr.TrueHeading === "number" && pr.TrueHeading < 360
            ? pr.TrueHeading
            : (typeof pr.Cog === "number" ? pr.Cog : 0);

          const typeCode = typeCodes.get(mmsi);
          const type = classifyType(typeCode, name);
          const beh = inferBehavior(speed, type);

          if (!vessels.has(mmsi) && vessels.size >= MAX_VESSELS) return;
          vessels.set(mmsi, {
            id: `V-${mmsi.slice(-4)}`,
            name,
            mmsi,
            type,
            lat,
            lng,
            speed: Math.round(speed * 10) / 10,
            heading: Math.round(heading),
            behavior: beh.behavior,
            loiterDuration: beh.loiterDuration,
            lastUpdate: meta.time_utc ?? new Date().toISOString(),
            shipTypeCode: typeCode,
          });
        } catch (_err) {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    const list = Array.from(vessels.values());
    return new Response(
      JSON.stringify({
        bbox: BBOX,
        collectedMs: COLLECT_MS,
          count: list.length,
          state: "available",
        vessels: list,
        fetchedAt: new Date().toISOString(),
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch {
    return new Response(
      JSON.stringify({ error: "AIS upstream service is temporarily unavailable", state: "unavailable" }),
      { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
