/**
 * DO-3 dead-man / missed-schedule monitoring tests (audit F-03).
 *
 * The smallest safe design: a pure health classifier plus a documented,
 * read-only query over Supabase Cron's own run history. External delivery stays
 * pending infrastructure approval, so these tests cover the classification and
 * the port, not an external channel.
 */

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  createDeadManMonitor,
  DEAD_MAN_QUERY,
  DEFAULT_MAX_SILENCE_HOURS,
  evaluateCronRunHealth,
  evaluateScheduleHealth,
  SCHEDULED_CRON_SCHEDULE,
} from "../../supabase/functions/scheduled-ingestion/dead-man";

const NOW = new Date("2026-09-29T02:30:00.000Z");

describe("evaluateScheduleHealth", () => {
  it("is healthy when the last run is inside the allowed silence", () => {
    const health = evaluateScheduleHealth("2026-09-28T02:30:00.000Z", NOW);
    expect(health.status).toBe("healthy");
    expect(health.ageHours).toBe(24);
    expect(health.maxSilenceHours).toBe(DEFAULT_MAX_SILENCE_HOURS);
  });

  it("is stale when the last run is older than the allowed silence", () => {
    const health = evaluateScheduleHealth("2026-09-27T00:00:00.000Z", NOW);
    expect(health.status).toBe("stale");
    expect(health.ageHours).toBeGreaterThan(DEFAULT_MAX_SILENCE_HOURS);
  });

  it("treats exactly the allowed silence as healthy", () => {
    const exactly = new Date(NOW.getTime() - DEFAULT_MAX_SILENCE_HOURS * 60 * 60 * 1000);
    expect(evaluateScheduleHealth(exactly.toISOString(), NOW).status).toBe("healthy");
  });

  it("honours a caller-supplied maximum silence", () => {
    const health = evaluateScheduleHealth("2026-09-27T00:00:00.000Z", NOW, 72);
    expect(health.status).toBe("healthy");
    expect(health.maxSilenceHours).toBe(72);
  });

  it("fails closed to never_run for an absent timestamp", () => {
    expect(evaluateScheduleHealth(null, NOW)).toEqual({
      status: "never_run",
      lastRunAt: null,
      ageHours: null,
      maxSilenceHours: DEFAULT_MAX_SILENCE_HOURS,
    });
    expect(evaluateScheduleHealth("   ", NOW).status).toBe("never_run");
  });

  it("fails closed to never_run for an unparseable timestamp", () => {
    const health = evaluateScheduleHealth("not-a-timestamp", NOW);
    expect(health.status).toBe("never_run");
    expect(health.lastRunAt).toBeNull();
  });

  it("normalises the observed last run to an ISO instant", () => {
    expect(evaluateScheduleHealth("2026-09-28T02:30:00.000Z", NOW).lastRunAt).toBe(
      "2026-09-28T02:30:00.000Z",
    );
  });

  it("allows more than a single cron interval before declaring a miss", () => {
    // One missed daily run must still be detectable, so the tolerance is above
    // 24h but small enough that a second missed run is not required.
    expect(DEFAULT_MAX_SILENCE_HOURS).toBeGreaterThan(24);
    expect(DEFAULT_MAX_SILENCE_HOURS).toBeLessThan(48);
  });
});

describe("createDeadManMonitor", () => {
  it("reports the health of the supplied run history", async () => {
    const monitor = createDeadManMonitor({
      history: { lastRunAt: async () => "2026-09-28T02:30:00.000Z" },
    });
    expect((await monitor.check(NOW)).status).toBe("healthy");
  });

  it("reports never_run when there is no recorded run", async () => {
    const monitor = createDeadManMonitor({ history: { lastRunAt: async () => null } });
    expect((await monitor.check(NOW)).status).toBe("never_run");
  });

  it("reports never_run rather than healthy when the history read fails", async () => {
    const monitor = createDeadManMonitor({
      history: {
        lastRunAt: async () => {
          throw new Error("cron history unavailable");
        },
      },
    });
    expect((await monitor.check(NOW)).status).toBe("never_run");
  });

  it("passes the configured maximum silence through", async () => {
    const monitor = createDeadManMonitor({
      history: { lastRunAt: async () => "2026-09-27T00:00:00.000Z" },
      maxSilenceHours: 72,
    });
    expect((await monitor.check(NOW)).maxSilenceHours).toBe(72);
  });
});

describe("dead-man query and cadence", () => {
  it("matches the proposed migration's cron cadence and job name", () => {
    expect(SCHEDULED_CRON_SCHEDULE).toBe("30 2 * * *");

    const migration = readFileSync(
      new URL("../../supabase/migrations/20260929120000_do3_scheduled_ingestion.sql", import.meta.url),
      "utf8",
    );
    expect(migration).toContain(`'${SCHEDULED_CRON_SCHEDULE}'`);
    expect(DEAD_MAN_QUERY).toContain("blue-sentinel-do3-ingestion");
    expect(migration).toContain("blue-sentinel-do3-ingestion");
  });

  it("uses cron execution history only and never casts return_message", () => {
    expect(DEAD_MAN_QUERY).toMatch(/^select\b/i);
    expect(DEAD_MAN_QUERY).toContain("cron.job_run_details");
    expect(DEAD_MAN_QUERY).toContain("detail.start_time");
    expect(DEAD_MAN_QUERY).toContain("detail.status");
    expect(DEAD_MAN_QUERY).not.toContain("return_message");
    expect(DEAD_MAN_QUERY).not.toContain("net._http_response");
    expect(DEAD_MAN_QUERY).not.toMatch(/::\s*bigint/i);
    // No new production table and no write statement.
    expect(DEAD_MAN_QUERY).not.toMatch(/\b(insert|update|delete|create table|drop)\b/i);
  });

  it.each([
    ["numeric return_message", 12345],
    ["hosted pg_cron text", "1 row"],
    ["blank return_message", ""],
    ["null return_message", null],
    ["malformed return_message", "not-a-request-id"],
  ])("does not depend on %s for run detection", (_description, returnMessage) => {
    // These represent pg_cron variants. The query omits this free-form field
    // and the pure classifier treats it as opaque, so it is never parsed.
    expect(DEAD_MAN_QUERY).not.toContain("return_message");
    expect(DEAD_MAN_QUERY).not.toMatch(/::\s*bigint/i);
    const cronRow = {
      startTime: "2026-09-28T02:30:00.000Z",
      status: "succeeded",
      returnMessage,
    };
    expect(evaluateCronRunHealth(cronRow, NOW).status).toBe("healthy");
    expect(() => evaluateCronRunHealth(cronRow, NOW)).not.toThrow();
  });

  it("classifies a recent cron start as healthy, independently of return_message", () => {
    expect(evaluateScheduleHealth("2026-09-28T02:30:00.000Z", NOW).status).toBe("healthy");
  });

  it("classifies a stale cron start as stale", () => {
    expect(evaluateScheduleHealth("2026-09-27T00:00:00.000Z", NOW).status).toBe("stale");
  });

  it("classifies a recent failed cron attempt as stale", () => {
    expect(evaluateCronRunHealth({
      startTime: "2026-09-28T02:30:00.000Z",
      status: "failed",
      returnMessage: "1 row",
    }, NOW).status).toBe("stale");
  });

  it("classifies a job with no run row as never_run", () => {
    expect(evaluateCronRunHealth(null, NOW).status).toBe("never_run");
  });
});
