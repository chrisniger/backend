-- ===========================================================================
-- DO-3 scheduled ingestion — PROPOSED MIGRATION, NOT DEPLOYED
-- ===========================================================================
--
-- Workstream : DO-3 — Scheduled Data Job
-- Status     : PROPOSED for review. This file has NOT been applied to any
--              Supabase project (production or development).
-- Authority  : docs/docs/DO-3_SCHEDULED_INGESTION.md §3.1, §3.2, §3.10
-- Contract   : docs/BE-5_ALERT_PERSISTENCE_V1.md (alert side, unchanged)
--
-- Schedules the authenticated `scheduled-ingestion` Edge Function, which runs
-- BE-4 and — only after usable persistence — BE-5. The scheduler never calls
-- BE-4/BE-5 directly, because conditional chaining and failure notification are
-- orchestration the scheduler cannot express; see the function's orchestrator.
--
-- Deliberately NOT part of this migration:
--
--   * durable ingestion-run history   — remains BE-2 Migration 2; no schema is
--                                       invented here. BE-6 pipeline status
--                                       therefore stays `unknown`.
--   * BE-4/BE-5 scientific logic      — unchanged; this only triggers them.
--   * notification channel            — DO-3 ships a log-only notifier today.
--
-- Prerequisites (review before applying):
--
--   1. `scheduled-ingestion` is deployed to the target project, together with
--      `copernicus-data` and `baseline-alerts`.
--   2. The `pg_cron` and `pg_net` extensions are enabled.
--   3. The following Supabase Vault secrets exist (never hard-code them here):
--        blue_sentinel_functions_base_url   e.g. https://<ref>.supabase.co/functions/v1
--        blue_sentinel_internal_job_secret  the BLUE_SENTINEL_INTERNAL_JOB_SECRET value
--        blue_sentinel_gateway_key          the project's publishable/anon key
--
-- Apply only against a development/test project, after review. Never against
-- production from this branch.
-- ===========================================================================

begin;

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ---------------------------------------------------------------------------
-- Scheduled trigger — daily at 02:30 UTC
-- ---------------------------------------------------------------------------
--
-- `cron.schedule(<name>, ...)` replaces the job of the same name, so re-running
-- this migration is idempotent.
--
-- Concurrency (DO-3 §3.10): `net.http_post` is asynchronous, so this cron job
-- returns immediately while the run continues. Overlapping runs are allowed and
-- are safe because BE-4 and BE-5 idempotency is database-enforced
-- (`scene`/`observation`/`alert` unique constraints), so a duplicate pass
-- creates no duplicate business data. The cadence must still exceed the normal
-- run duration; a run longer than 24h would be an operational incident, not a
-- data-integrity problem.

select cron.schedule(
    'blue-sentinel-do3-ingestion',
    '30 2 * * *',
    $job$
    select net.http_post(
        url := (
            select decrypted_secret
            from vault.decrypted_secrets
            where name = 'blue_sentinel_functions_base_url'
        ) || '/scheduled-ingestion',
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'apikey', (
                select decrypted_secret
                from vault.decrypted_secrets
                where name = 'blue_sentinel_gateway_key'
            ),
            'Authorization', 'Bearer ' || (
                select decrypted_secret
                from vault.decrypted_secrets
                where name = 'blue_sentinel_gateway_key'
            ),
            'x-blue-sentinel-job-secret', (
                select decrypted_secret
                from vault.decrypted_secrets
                where name = 'blue_sentinel_internal_job_secret'
            )
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 150000
    );
    $job$
);

commit;

-- ===========================================================================
-- Verification queries for the review / development environment
-- ===========================================================================
--
-- 1. The job exists on the expected cadence (02:30 UTC daily):
--
--    select jobname, schedule, active
--    from cron.job
--    where jobname = 'blue-sentinel-do3-ingestion';
--
-- 2. Recent scheduled invocations and their HTTP outcomes:
--
--    select id, status_code, content, created
--    from net._http_response
--    order by created desc
--    limit 10;
--    -- 200 = run completed (success / partial / no_usable_data)
--    -- 502 = run failed (see the function log for the redacted notification)
--
-- 3. Cron run history (pg_cron records each execution):
--
--    select status, return_message, start_time, end_time
--    from cron.job_run_details
--    where jobid = (select jobid from cron.job where jobname = 'blue-sentinel-do3-ingestion')
--    order by start_time desc
--    limit 10;
--
-- 4. To remove the schedule:
--
--    select cron.unschedule('blue-sentinel-do3-ingestion');
-- ===========================================================================
