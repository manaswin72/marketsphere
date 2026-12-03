# MarketSphere

MarketSphere is a local multi-vendor marketplace MVP. It includes a Next.js role-based portal, a PostgreSQL-backed Express API, a FastAPI recommendation/pricing service, and a background worker.

## Run the application

Requirements: Docker Desktop with Compose. Host ports are mapped to avoid the common WorkSphere conflicts: web `3001`, API `4000`, recommendation `8001`, and PostgreSQL `5433`.

```bash
docker compose up --build
```

Open the marketplace at [http://localhost:3001](http://localhost:3001), interactive API docs at [http://localhost:4000/docs](http://localhost:4000/docs), and readiness at [http://localhost:4000/api/v1/ready](http://localhost:4000/api/v1/ready). OpenAPI JSON is at [http://localhost:4000/openapi.json](http://localhost:4000/openapi.json). Import `apps/api/marketsphere.postman_collection.json` into Postman for a sample customer flow.

Stop the stack with `docker compose down`. Persistent local PostgreSQL/Redis volumes are retained; add `-v` only when intentionally clearing local data.

### Demo accounts

All demo accounts use `MarketSphere-demo!`:

| Role | Email |
| --- | --- |
| Customer | `demo.customer@marketsphere.test` |
| Seller | `demo.seller@marketsphere.test` |
| Warehouse | `demo.warehouse@marketsphere.test` |
| Support | `demo.support@marketsphere.test` |
| Admin | `demo.admin@marketsphere.test` |

These are local-development fixtures only. Demo seeding is disabled when `NODE_ENV=production`.

## Implemented workflows

- Customer registration/login and refresh-token rotation; searchable catalog, cart, promotions, idempotent checkout, orders/tracking, returns/refunds, reviews, and support tickets.
- Seller application/approval, product/SKU management, inventory adjustments and ledger, sales/orders, and settlement calculations.
- Warehouse fulfillment transitions, support queue, administrative seller/promotion management, reporting and operational metrics.
- PostgreSQL migrations, role-based authorization, request validation, signed/deduplicated payment and shipping sandbox webhooks, image upload validation, rate limiting, and an outbox/reservation-expiry worker.
- FastAPI recommendation, catalog-feed normalization, benchmark, and pricing/commission calculation endpoints.

Payment, shipping, email delivery, and media storage are local sandbox implementations. Production use requires real provider adapters, managed secrets, HTTPS, durable object storage, and operational configuration.

## Development and tests

For the complete local stack, use Compose as above. With PostgreSQL available separately, set `DATABASE_URL`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, and `SHIPPING_WEBHOOK_SECRET`, then:

```bash
npm ci
npm run test:api
npm run build
python3 -m pip install -r apps/recommendation/requirements.txt
python3 -m pytest apps/recommendation
```

Run the web-only dev server with `npm run dev`. Run API tests against Compose PostgreSQL with `docker compose run --rm api npm test` (after starting the database and API so schema and fixtures are ready).

## Configuration and operations

Copy `.env.example` to `.env` for local overrides. Compose supplies development-only defaults for its sandbox; replace every secret, set `NODE_ENV=production`, and configure an explicit `WEB_ORIGIN` before any deployment. Do not expose the development database port, demo accounts, or sandbox webhook secrets to the public internet.

PostgreSQL is the source of truth. Redis is included for local platform parity but is not currently required by the marketplace request paths. The API applies SQL migrations on startup; the worker starts after API readiness. The CI workflow runs PostgreSQL-backed API tests, frontend build, recommendation tests, dependency audit, and Compose configuration/build checks.

## Assessment mapping

The implementation provides working local evidence for the marketplace, catalog, pricing, inventory, fulfillment, support, analytics, authentication, payment/shipping event, and deployment foundations described in the assessment brief. External cloud deployment, real provider credentials, production compliance review, CDN/HTTPS, and branch-protection settings are deployment/operator responsibilities rather than simulated live integrations.
# marketsphere
# marketsphere
