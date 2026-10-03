/**
 * DO-3 scheduled ingestion tests.
 *
 * The orchestrator is exercised against fakes at the stage-invoker and notifier
 * ports, which is what lets the chaining rules be verified without a scheduler,
 * a live database or the Copernicus provider. The scope and notification
 * modules are pure and tested directly.
 */

import { describe, expect, it, vi } from "vitest";

import {
  reportUnexpectedBoundaryFailure,
  runScheduledIngestion,
  safeScheduledLog,
  type ScheduledStageInvoker,
} from "../../supabase/functions/scheduled-ingestion/orchestrator";
import {
  buildScheduledScope,
  SCHEDULED_AGGREGATION_INTERVAL,
  SCHEDULED_MAX_CLOUD_COVERAGE,
  SCHEDULED_REGION_KEY,
  SCHEDULED_SOURCE_KEY,
  ScheduledScopeError,
} from "../../supabase/functions/scheduled-ingestion/schedule";
import {
  LoggingNotifier,
  redactSecrets,
  safeNotification,
  type RunNotification,
  type ScheduledNotifier,
} from "../../supabase/functions/scheduled-ingestion/notifier";
import type { StageResponse } from "../../supabase/functions/scheduled-ingestion/domain";

const NOW = new Date("2026-09-29T02:30:00.000Z");

function response(overrides: Partial<StageResponse> = {}): StageResponse {
  return {
    httpStatus: 200,
    status: "success",
    errorCode: null,
    alertsCreated: null,
    ...overrides,
  };
}

class FakeInvoker implements ScheduledStageInvoker {
  be4Calls = 0;
  be5Calls = 0;

  constructor(
    private readonly be4: StageResponse | Error,
    private readonly be5: StageResponse | Error = response(),
  ) {}

  async invokeBe4(): Promise<StageResponse> {
    this.be4Calls += 1;
    if (this.be4 instanceof Error) throw this.be4;
    return this.be4;
  }

  async invokeBe5(): Promise<StageResponse> {
    this.be5Calls += 1;
    if (this.be5 instanceof Error) throw this.be5;
    return this.be5;
  }
}

class RecordingNotifier implements ScheduledNotifier {
  readonly events: RunNotification[] = [];
  async notify(event: RunNotification): Promise<void> {
    this.events.push(event);
  }
}

function deps(invoker: ScheduledStageInvoker, notifier: ScheduledNotifier = new RecordingNotifier()) {
  return { invoker, notifier, environment: "test", now: () => NOW };
}

// ---------------------------------------------------------------------------
// Approved, bounded scope
// ---------------------------------------------------------------------------

describe("buildScheduledScope", () => {
  it("locks the approved Phase 1 region, source, aggregation and cloud ceiling", () => {
    const scope = buildScheduledScope(NOW);
    expect(scope.regionKey).toBe(SCHEDULED_REGION_KEY);
    expect(scope.sourceKey).toBe(SCHEDULED_SOURCE_KEY);
    expect(scope.aggregationInterval).toBe(SCHEDULED_AGGREGATION_INTERVAL);
    expect(scope.maxCloudCoverage).toBe(SCHEDULED_MAX_CLOUD_COVERAGE);
  });

  it("builds an inclusive 30-day window ending on the run's UTC date", () => {
    const scope = buildScheduledScope(NOW);
    expect(scope.toDate).toBe("2026-09-29");
    expect(scope.fromDate).toBe("2026-08-31");
  });

  it("honours an explicit in-bounds lookback", () => {
    expect(buildScheduledScope(NOW, 1)).toMatchObject({
      fromDate: "2026-09-29",
      toDate: "2026-09-29",
    });
    expect(buildScheduledScope(NOW, 31).fromDate).toBe("2026-08-30");
  });

  it("rejects a window outside the approved bounds rather than clamping it", () => {
    expect(() => buildScheduledScope(NOW, 0)).toThrow(ScheduledScopeError);
    expect(() => buildScheduledScope(NOW, 32)).toThrow(ScheduledScopeError);
    expect(() => buildScheduledScope(NOW, 2.5)).toThrow(ScheduledScopeError);
  });

  it("rejects an invalid run instant", () => {
    expect(() => buildScheduledScope(new Date("not-a-date"))).toThrow(ScheduledScopeError);
  });
});

// ---------------------------------------------------------------------------
// Chaining and terminal classification
// ---------------------------------------------------------------------------

describe("runScheduledIngestion", () => {
  it("runs BE-5 after a successful BE-4 run and reports success", async () => {
    const invoker = new FakeInvoker(response(), response({ status: "success", alertsCreated: 2 }));
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("success");
    expect(run.alertsCreated).toBe(2);
    expect(invoker.be4Calls).toBe(1);
    expect(invoker.be5Calls).toBe(1);
    expect(run.stages.map((stage) => stage.stage)).toEqual(["be4", "be5"]);
    expect(notifier.events).toHaveLength(0);
  });

  it("propagates a partial BE-4 result to a partial run while still evaluating BE-5", async () => {
    const invoker = new FakeInvoker(response({ status: "partial" }));
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("partial");
    expect(invoker.be5Calls).toBe(1);
    expect(notifier.events).toHaveLength(0);
  });

  it("does not evaluate BE-5 when BE-4 reports no usable data", async () => {
    const invoker = new FakeInvoker(response({ status: "no_data" }));
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("no_usable_data");
    expect(invoker.be5Calls).toBe(0);
    expect(run.alertsCreated).toBeNull();
    // No-data is an operational outcome, not a failure, so nothing is notified.
    expect(notifier.events).toHaveLength(0);
  });

  it("does not evaluate BE-5 after a failed BE-4 run and notifies", async () => {
    const invoker = new FakeInvoker(
      response({ httpStatus: 502, status: "failed", errorCode: "provider" }),
    );
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("failed");
    expect(run.failure?.stage).toBe("be4");
    expect(run.failure?.category).toBe("provider");
    expect(invoker.be5Calls).toBe(0);
    expect(notifier.events).toHaveLength(1);
    expect(notifier.events[0].stage).toBe("be4");
  });

  it("classifies a thrown BE-4 invoker error as a transport failure", async () => {
    const invoker = new FakeInvoker(new Error("connection refused"));
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("failed");
    expect(run.failure?.category).toBe("transport");
    expect(invoker.be5Calls).toBe(0);
    expect(notifier.events).toHaveLength(1);
  });

  it("treats an unrecognised 2xx BE-4 body as a failure rather than a success", async () => {
    const invoker = new FakeInvoker(response({ status: null }));
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("failed");
    expect(invoker.be5Calls).toBe(0);
  });

  it("preserves the BE-4 outcome when the chained BE-5 stage fails", async () => {
    const invoker = new FakeInvoker(
      response({ status: "success" }),
      response({ httpStatus: 503, status: "failed", errorCode: "persistence" }),
    );
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("partial");
    expect(run.failure?.stage).toBe("be5");
    expect(run.failure?.category).toBe("persistence");
    expect(run.stages).toHaveLength(2);
    expect(run.stages[0]).toMatchObject({ stage: "be4", status: "success" });
    expect(notifier.events).toHaveLength(1);
    expect(notifier.events[0].stage).toBe("be5");
  });

  it("treats a thrown BE-5 invoker error as a transport failure", async () => {
    const invoker = new FakeInvoker(response(), new Error("timeout"));

    const run = await runScheduledIngestion(deps(invoker));

    expect(run.status).toBe("partial");
    expect(run.failure?.stage).toBe("be5");
    expect(run.failure?.category).toBe("transport");
  });

  it("does not report success when BE-5 returns an unexpected domain status", async () => {
    const invoker = new FakeInvoker(response(), response({ status: "no_data" }));

    const run = await runScheduledIngestion(deps(invoker));

    expect(run.status).toBe("partial");
    expect(run.failure?.stage).toBe("be5");
  });

  it("rejects a scheduled run whose window is outside the approved bounds", async () => {
    const invoker = new FakeInvoker(response());
    await expect(
      runScheduledIngestion({ ...deps(invoker), lookbackDays: 99 }),
    ).rejects.toBeInstanceOf(ScheduledScopeError);
    expect(invoker.be4Calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Safe logging and notifications
// ---------------------------------------------------------------------------

describe("safeScheduledLog", () => {
  it("reports the terminal status, scope and stage outcomes without secrets", async () => {
    const invoker = new FakeInvoker(response({ httpStatus: 502, status: "failed", errorCode: "provider" }));
    const run = await runScheduledIngestion(deps(invoker));

    const log = safeScheduledLog(run);

    expect(log.status).toBe("failed");
    expect(log.failedStage).toBe("be4");
    expect(log.errorCategory).toBe("provider");
    expect(JSON.stringify(log)).not.toContain("Bearer");
  });
});

describe("redactSecrets", () => {
  it("redacts bearer tokens", () => {
    const redacted = redactSecrets("request failed with Bearer abc123");
    expect(redacted).not.toContain("abc123");
    expect(redacted).toContain("Bearer [redacted]");
  });

  it("redacts secret-shaped key/value pairs", () => {
    const redacted = redactSecrets("client_secret=super-secret-value");
    expect(redacted).not.toContain("super-secret-value");
    expect(redacted).toContain("client_secret=[redacted]");
  });

  it("redacts quoted credentials and empty secret assignments safely", () => {
    for (const input of [
      'SUPABASE_SERVICE_ROLE_KEY="quoted service token"',
      "COPERNICUS_CLIENT_SECRET='quoted copernicus token'",
      "BLUE_SENTINEL_INTERNAL_JOB_SECRET=",
    ]) {
      const redacted = redactSecrets(input);
      expect(redacted).not.toContain("quoted service token");
      expect(redacted).not.toContain("quoted copernicus token");
      if (input.endsWith("=")) expect(redacted).toContain("[redacted]");
    }
  });

  it("redacts all privileged boundary credential shapes", () => {
    const values = [
      "SUPABASE_SERVICE_ROLE_KEY=service-role-value",
      "COPERNICUS_CLIENT_SECRET=copernicus-secret-value",
      "BLUE_SENTINEL_INTERNAL_JOB_SECRET=internal-job-value",
      "Authorization: Bearer authorization-token-value",
      "apikey=api-key-value",
    ];
    const redacted = redactSecrets(values.join("\n"));
    for (const value of [
      "service-role-value",
      "copernicus-secret-value",
      "internal-job-value",
      "authorization-token-value",
      "api-key-value",
    ]) expect(redacted).not.toContain(value);
    expect(redacted).toContain("SUPABASE_SERVICE_ROLE_KEY=[redacted]");
    expect(redacted).toContain("COPERNICUS_CLIENT_SECRET=[redacted]");
    expect(redacted).toContain("BLUE_SENTINEL_INTERNAL_JOB_SECRET=[redacted]");
    expect(redacted).toContain("apikey=[redacted]");
  });

  it("bounds the message length", () => {
    expect(redactSecrets("x".repeat(2000)).length).toBe(500);
  });
});

describe("safeNotification", () => {
  const event: RunNotification = {
    environment: "test",
    regionKey: SCHEDULED_REGION_KEY,
    sourceKey: SCHEDULED_SOURCE_KEY,
    scope: buildScheduledScope(NOW),
    status: "failed",
    stage: "be4",
    category: "provider",
    message: "Bearer leaked-token rejected",
    startedAt: NOW.toISOString(),
    completedAt: NOW.toISOString(),
    stages: [{ stage: "be4", httpStatus: 502, status: "failed", errorCode: "provider" }],
  };

  it("emits only the allowlisted fields and redacts the summary", () => {
    const payload = safeNotification(event);
    expect(Object.keys(payload).sort()).toEqual(
      [
        "category",
        "completedAt",
        "environment",
        "fromDate",
        "message",
        "regionKey",
        "sourceKey",
        "stage",
        "stages",
        "startedAt",
        "status",
        "toDate",
      ].sort(),
    );
    expect(String(payload.message)).not.toContain("leaked-token");
    expect(JSON.stringify(payload)).not.toContain("leaked-token");
  });

  it("is what the log-only notifier writes, redacted", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await new LoggingNotifier().notify(event);
      expect(spy).toHaveBeenCalledTimes(1);
      const payload = JSON.stringify(spy.mock.calls[0]);
      expect(payload).toContain("scheduled ingestion failure");
      expect(payload).not.toContain("leaked-token");
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// BE-4 write accounting propagation (audit F-01)
// ---------------------------------------------------------------------------

describe("BE-4 write accounting for the scheduled caller", () => {
  it("reports success and keeps BE-5 chained for an all-duplicates BE-4 run", async () => {
    const invoker = new FakeInvoker(
      response({
        status: "success",
        persistence: { attempted: 3, created: 0, duplicatesSkipped: 3, unresolved: 0 },
      }),
      response({ status: "success", alertsCreated: 1 }),
    );
    const notifier = new RecordingNotifier();

    const run = await runScheduledIngestion(deps(invoker, notifier));

    expect(run.status).toBe("success");
    expect(run.alertsCreated).toBe(1);
    expect(invoker.be5Calls).toBe(1);
    expect(notifier.events).toHaveLength(0);

    const stages = safeScheduledLog(run).stages as Array<Record<string, unknown>>;
    expect(stages[0].persistence).toEqual({
      attempted: 3,
      created: 0,
      duplicatesSkipped: 3,
      unresolved: 0,
    });
  });

  it("stays partial when BE-4 reports genuine unresolved writes", async () => {
    const invoker = new FakeInvoker(
      response({
        status: "partial",
        persistence: { attempted: 3, created: 2, duplicatesSkipped: 0, unresolved: 1 },
      }),
    );

    const run = await runScheduledIngestion(deps(invoker));

    expect(run.status).toBe("partial");
    expect(invoker.be5Calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Unexpected boundary exceptions (audit F-02)
// ---------------------------------------------------------------------------

describe("reportUnexpectedBoundaryFailure", () => {
  it("emits exactly one sanitized notification and a failed boundary run", async () => {
    const notifier = new RecordingNotifier();
    const secret = "super-secret-job-value";

    const run = await reportUnexpectedBoundaryFailure({
      notifier,
      environment: "test",
      now: () => NOW,
      message: `invoker could not be created: Bearer ${secret} internal_job_secret=${secret}`,
    });

    expect(run.status).toBe("failed");
    expect(run.failure?.stage).toBe("boundary");
    expect(run.failure?.category).toBe("boundary");
    expect(notifier.events).toHaveLength(1);

    // The event handed to the notifier is already redacted...
    expect(notifier.events[0].message).not.toContain(secret);
    expect(notifier.events[0].message).toContain("Bearer [redacted]");

    // ...and the allowlisted payload a real channel would send is too.
    const payload = safeNotification(notifier.events[0]);
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(payload.stage).toBe("boundary");
    expect(payload.status).toBe("failed");
  });

  it("still notifies when the run scope cannot be built", async () => {
    const notifier = new RecordingNotifier();

    const run = await reportUnexpectedBoundaryFailure({
      notifier,
      environment: "test",
      now: () => NOW,
      startedAt: "not-a-date",
      message: "boom",
    });

    expect(run.status).toBe("failed");
    expect(notifier.events).toHaveLength(1);
    expect(run.scope.fromDate).toBe("");
  });

  it("bounds an oversized exception message", async () => {
    const notifier = new RecordingNotifier();
    await reportUnexpectedBoundaryFailure({
      notifier,
      environment: "test",
      now: () => NOW,
      message: "x".repeat(2000),
    });
    expect(notifier.events[0].message.length).toBe(500);
  });
});
