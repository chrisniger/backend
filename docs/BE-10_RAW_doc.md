BE-10 Implementation Roadmap
8 phases

1. Phase 1 — Repository Audit and Implementation Design
   Read the PRD, inspect the existing BE-4 Copernicus call path, DO-3 scheduler, Supabase schema and notification interfaces. Establish extension points, unresolved decisions and regression risks.
   Deliverable: Approved implementation plan
2. Phase 2 — Usage Tracking and Database Foundation
   Design and implement persistent Statistical API usage records, budget configuration, daily accounting and atomic request reservations for concurrent jobs.
   Deliverable: Migrations, repositories and tests
3. Phase 3 — Configurable Credit Budget Guard
   Check remaining budget before each API call, reserve usage safely, account for actual attempts and enforce a configurable daily ceiling without hardcoding the eventual pilot allowance.
   Deliverable: Guard integrated into BE-4
4. Phase 4 — Credit Exhaustion and Data Freshness
   Return credit_exhausted for affected indicators, preserve existing observations, record last successful update and expose honest stale-data information.
   Deliverable: Explicit gap/status contract
5. Phase 5 — 70% Admin Alerts and User Notification
   Detect consumption crossing 70%, notify administrators through the approved channel, prevent duplicate notifications and notify users when data becomes stale from exhausted credits.
   Deliverable: Notification integration
6. Phase 6 — BE-4, BE-5, BE-6 and DO-3 Integration
   Preserve scheduled ingestion, baseline generation, alert uniqueness and dashboard contracts. Ensure budget exhaustion is not incorrectly treated as a provider failure.
   Deliverable: Full backward-compatible workflow
7. Phase 7 — Automated and Live Dev/Test Validation
   Test usage counting, concurrency, threshold crossings, exhaustion, failed requests, recovery, scheduled runs, dashboard freshness and end-to-end regression.
   Deliverable: Verified acceptance evidence
8. Phase 8 — Documentation, Final Audit and Git Preparation
   Update architecture/validation documentation, verify migration readiness, identify deployment dependencies and prepare a clean BE-10 commit for team review.
   Deliverable: Review-ready branch

Detailed requirements for each phase
Phase	Required work	Completion condition
1	Trace every BE-4 Statistical API invocation; inventory existing schemas and notifications; confirm assumptions	No unidentified call paths or unapproved architectural changes
2	Store call time, polygon identity/geometry reference, request outcome, payload size and reported cost where available	Daily usage can be reconstructed from database records
3	Add database-managed budget policy and atomic pre-call reservations	Concurrent requests cannot bypass the limit
4	Add affected-indicator gap reporting, preserve last valid values and timestamps	Exhaustion never creates zero/fake observations
5	Add 70% admin threshold, exhaustion notices and notification deduplication	Correct recipients notified without repeated alert storms
6	Update the BE-4 result contract and dependent BE-5/BE-6/DO-3 handling	Existing workflows continue to pass
7	Run unit, integration, concurrency and guarded live tests	All mandatory acceptance scenarios pass
8	Review documentation, migrations, security and deployment dependencies	Team review and merge readiness explicitly assessed
Important architectural decisions
Before implementation, the AI must resolve or explicitly flag the following:
- Budget measurement: The PRD does not confirm whether billing is by request count, data volume or monetary credits. Until confirmed, request counting can be used as a provisional protection mechanism, but must not be represented as actual credit cost.
- Concurrency: BE-4 and DO-3 may invoke overlapping requests. The allowance check must be atomic across instances, not implemented with a simple in-memory counter.
- Notifications: Platform administrator alerts at 70% and user-facing stale-data notices are separate requirements. The delivery mechanisms need to be confirmed.
- Deployment: All live testing must remain within the approved non-production environment. Production migrations and budget configuration require authorization.