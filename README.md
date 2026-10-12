# Blue Sentinel Backend

Backend services for the Blue Sentinel / Maritime Intelligence Platform,
Vembanad Lake Phase 1. The repository contains Supabase Edge Functions,
Postgres/PostGIS persistence integration, Copernicus satellite ingestion,
seasonal baseline and alert evaluation, the read-only dashboard API, DO-3
scheduled ingestion, and the BE-10 Copernicus credit budget guard.

This repository does not contain the frontend application. Browser clients must
use backend APIs rather than importing backend modules or accessing protected
database tables directly.

## Documentation

- [Backend Architecture](docs/BACKEND_ARCHITECTURE.md)
- [Backend Validation](docs/BACKEND_VALIDATION.md)
- [DO-3 Scheduled Ingestion](docs/DO-3_SCHEDULED_INGESTION.md)
- [BE-10 Credit Budget Management](docs/BE-10_CREDIT_BUDGET_MANAGEMENT.md)

## Getting started

### 1. Requirements

- Node.js 20 or later and npm.
- Deno or the Supabase CLI when running Edge Functions locally.
- A Supabase development/test project and Copernicus credentials for any live
  integration work. Live suites are opt-in and refuse any target other than the
  approved dev/test project.

### 2. Clone and install dependencies

```bash
git clone https://github.com/VexnovateVentures/backend_remix-2-of-blue-sentinel-intelligence.git
cd backend_remix-2-of-blue-sentinel-intelligence
npm install
```

### 3. Create your local environment file

```bash
cp .env.example .env
```

`.env.example` is a tracked template containing placeholders only. `.env` and
other secret-bearing environment files are gitignored; never commit real values.

### 4. Configure secrets securely

- **Local commands and live tests:** put values in `.env`. This file is
  gitignored and is read only by local tooling.
- **Deployed Edge Functions:** do not ship a `.env` file. Configure the same
  variable names as Supabase Edge Function secrets for the deployed project
  (for example with the Supabase CLI `supabase secrets set`, against an
  explicitly named dev/test project).
- **DO-3 scheduler:** the cron job reads three Supabase Vault entries
  (`blue_sentinel_functions_base_url`, `blue_sentinel_gateway_key`,
  `blue_sentinel_internal_job_secret`) rather than environment variables.
- **BE-10 budget:** the ceiling is an active row in the `public.budget_policy`
  table, not an environment variable or secret.

`.env.example` documents every variable the code reads, grouped by concern, with
placeholders and a section explaining where each group must be configured. Never
place secrets in code, documentation, logs, or browser code.

### 5. Run local validation

```bash
npm run check
```

`npm run check` runs ESLint, both TypeScript projects, and the Vitest suite. The
individual checks are also available:

```bash
npm run lint
npm run typecheck
npm run typecheck:edge
npm test
```

The normal test suite is self-contained. Credentialed live tests are opt-in
(see `.env.example` §7) and restricted to an approved development/test Supabase
project.

### 6. Official documentation

The documents listed under [Documentation](#documentation) are the authoritative
backend references: architecture, combined validation evidence (BE-4, BE-5,
BE-6, FS-5, DO-3, BE-10), the DO-3 scheduled-ingestion guide, and the BE-10
credit budget implementation and operations guide.

## Deployment boundary

Production is never the default target. The repository does not pin a production
project reference in `supabase/config.toml`. Remote Supabase commands must name an
approved development/test project explicitly. Production deployment remains
gated by the prerequisites documented in
[Backend Validation](docs/BACKEND_VALIDATION.md) and
[DO-3 Scheduled Ingestion](docs/DO-3_SCHEDULED_INGESTION.md), and production is
**NOT READY**.
