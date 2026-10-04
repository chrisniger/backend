# Blue Sentinel Backend

Backend services for the Blue Sentinel / Maritime Intelligence Platform,
Vembanad Lake Phase 1. The repository contains Supabase Edge Functions,
Postgres/PostGIS persistence integration, Copernicus satellite ingestion,
seasonal baseline and alert evaluation, and the read-only dashboard API.

This repository does not contain the frontend application. Browser clients must
use backend APIs rather than importing backend modules or accessing protected
database tables directly.

## Documentation

- [Backend Architecture](docs/BACKEND_ARCHITECTURE.md)
- [Backend Validation](docs/BACKEND_VALIDATION.md)
- [DO-3 Scheduled Ingestion](docs/DO-3_SCHEDULED_INGESTION.md)

## Requirements

- Node.js 20 or later and npm
- Deno or the Supabase CLI when running Edge Functions locally
- Copernicus and Supabase credentials supplied through server-side secrets

## Validation commands

```bash
npm install
npm run check
```

Individual checks are also available:

```bash
npm run lint
npm run typecheck
npm run typecheck:edge
npm test
```

The normal test suite is self-contained. Credentialed live tests are opt-in and
restricted to an approved development/test Supabase project.

## Deployment boundary

Production is never the default target. The repository does not pin a production
project reference in `supabase/config.toml`. Remote Supabase commands must name an
approved development/test project explicitly. Production deployment remains
gated by the prerequisites documented in
[Backend Validation](docs/BACKEND_VALIDATION.md) and
[DO-3 Scheduled Ingestion](docs/DO-3_SCHEDULED_INGESTION.md).
