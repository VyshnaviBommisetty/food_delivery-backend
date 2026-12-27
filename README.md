# Tomato Live — High-Performance Food Delivery Backend

A modular, concurrency-safe backend for **Tomato Live**, engineered to support **~50,000 orders/day** in a single city (~0.6 orders/sec average, 30–50 orders/sec burst, plus continuous 5-second rider GPS pings).

## Tech Stack

- **Runtime**: Node.js 22 (CommonJS)
- **Framework**: Express.js 4
- **Database**: PostgreSQL 16 + Prisma ORM 6
- **Validation**: Zod
- **Authentication**: JWT (`jsonwebtoken`) + `bcryptjs`
- **Real-time Tracking**: Server-Sent Events (SSE) + Socket.IO
- **Async Dispatch Queue**: PostgreSQL-backed durable job queue (`FOR UPDATE SKIP LOCKED`)
- **Documentation**: OpenAPI 3.0.3 + Swagger UI at `/docs`
- **Testing**: Node.js built-in test runner (`node:test`) + Supertest

---

## Architecture Decisions (Walkthrough Notes)

### 1. Why the Login Endpoint Returned `"Invalid input: expected object, received undefined"`
In Express + Zod backends, that exact error occurs when `req.body` is `undefined` when passed into `schema.safeParse(req.body)`. Common root causes:
1. Missing `express.json()` middleware or registering routes *before* `express.json()`.
2. Client omitting `Content-Type: application/json` header.
3. A webhook raw-body middleware mistakenly intercepting `/api/auth/login` globally.

**How this repo prevents it:**
- `express.raw()` is mounted **strictly** on `/api/payments/webhook` **before** `express.json()`.
- `express.json()` runs for every other route.
- `validate.middleware.js` explicitly checks for `req.body === undefined` and returns a diagnostic `MISSING_BODY` message instructing the caller to send valid JSON with `Content-Type: application/json`.

### 2. Race-Condition-Safe Dispatch & Capacity Enforcement
When an order becomes `READY`:
1. Inside the **same PostgreSQL transaction**, the order status updates and a `DISPATCH_ORDER` job is inserted into `dispatch_jobs` (transactional outbox pattern).
2. A background worker polls due jobs using `SELECT ... FOR UPDATE SKIP LOCKED`, allowing safe horizontal scaling across multiple server instances.
3. Eligible online riders (`is_available = true`, `last_location_at >= NOW() - 60s`, `active_deliveries < max_capacity`) are pre-filtered with an indexed bounding box, then sorted by exact **Haversine distance**.
4. A single `DeliveryOffer` is created with a 30-second TTL, plus a delayed `CHECK_OFFER_EXPIRY` job so unanswered offers automatically roll over to the next nearest rider.
5. **Offer acceptance** locks `riders` → `delivery_offers` → `orders` (strict global order to prevent `40P01` deadlocks when cancelling sibling offers), then atomically runs:
   ```sql
   UPDATE riders
   SET active_deliveries = active_deliveries + 1
   WHERE id = $1 AND is_available = true AND active_deliveries < max_capacity
     AND last_location_at >= $cutoff
   ```
   Backed by **PostgreSQL invariants**:
   - Partial unique index `unique_pending_offer_per_order`
   - Partial unique index `unique_accepted_offer_per_order`
   - `CHECK (active_deliveries >= 0 AND active_deliveries <= max_capacity)`

### 3. Why PostgreSQL Queue & Bounding-Box Geo (Instead of Requiring Redis)
At 50,000 orders/day (~35 orders/min average), PostgreSQL with partial indexes, bounding-box pre-filtering, and `FOR UPDATE SKIP LOCKED` handles both the job queue and location lookups with **zero extra infrastructure**, **strong transactional consistency** (no dual-write bugs between Postgres and Redis), and simple one-database deployment. A Redis URL env hook is reserved if multi-region horizontal scale is ever needed.

### 4. Exact Raw-Body Webhook Verification
`POST /api/payments/webhook` receives the unparsed `Buffer` via `express.raw()`. We verify:
- Header format: `X-Signature: t=<unix_seconds>,v1=<hex>`
- Timestamp freshness (default 300s window)
- `HMAC-SHA256(WEBHOOK_SECRET, "<t>.<rawBody>")` compared with `crypto.timingSafeEqual`
- Strict event deduplication via `UNIQUE(event_id)` in `payment_events`
- Exact integer paise match against `orders.amount_paise`

### 5. Grounded AI Support (`POST /api/support/ask`)
Retrieves **real** order, payment, offer, and rider location rows scoped strictly to `req.user.id`, runs a deterministic delay classifier (`AWAITING_PAYMENT`, `RESTAURANT_PREP_DELAY`, `DISPATCH_SEARCHING_RIDER`, `RIDER_GPS_STALE`, etc.), and optionally passes that verified JSON to an OpenAI-compatible model when `AI_API_KEY` is configured — falling back cleanly to the deterministic engine when no key is set.

---

## Project Structure

```text
tomato-live/
├── docs/
│   ├── openapi.yaml
│   └── postman_collection.json
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── scripts/
│   └── simulator.js          # 200 orders + 100 moving riders load simulator
├── src/
│   ├── app.js
│   ├── server.js
│   ├── config/env.js
│   ├── db/prisma.js
│   ├── middleware/
│   │   ├── error.middleware.js
│   │   ├── rateLimit.middleware.js
│   │   └── validate.middleware.js
│   ├── modules/
│   │   ├── auth/
│   │   ├── dispatch/
│   │   ├── evaluation/
│   │   ├── orders/
│   │   ├── payments/
│   │   ├── riders/
│   │   ├── support/
│   │   ├── tracking/
│   │   └── users/
│   └── utils/
│       ├── ApiError.js
│       ├── asyncHandler.js
│       ├── geo.js
│       └── logger.js
├── tests/
│   ├── unit/
│   └── integration/
├── Dockerfile
├── docker-compose.yml
├── .env.example
└── package.json
```

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Copy env example and fill in real secrets
cp .env.example .env

# 3. Apply database migrations & generate Prisma client
npm run db:migrate
npm run db:generate

# 4. Start server
npm start          # Production
npm run dev        # Watch mode
```

Open Swagger UI at: `http://localhost:4000/docs`

---

## Real-Time Tracking Usage

### Option A: JSON Snapshot
```bash
curl -H "Authorization: Bearer <CUSTOMER_JWT>" \
  http://localhost:4000/api/orders/<ORDER_ID>/track
```

### Option B: Server-Sent Events (SSE)
```bash
curl -N -H "Accept: text/event-stream" \
  -H "Authorization: Bearer <CUSTOMER_JWT>" \
  http://localhost:4000/api/orders/<ORDER_ID>/track
```
Browser `EventSource` example:
```js
const es = new EventSource(`/api/orders/${orderId}/track?stream=true&token=${jwt}`);
es.addEventListener('snapshot', (e) => console.log('Initial:', JSON.parse(e.data)));
es.addEventListener('rider.location', (e) => console.log('GPS:', JSON.parse(e.data)));
es.addEventListener('order.status', (e) => console.log('Status:', JSON.parse(e.data)));
```

### Option C: Socket.IO
```js
import { io } from 'socket.io-client';
const socket = io('https://your-host', { auth: { token: customerJwt } });
socket.emit('order:subscribe', { orderId }, (ack) => console.log(ack));
socket.on('order:snapshot', (data) => console.log('Snapshot:', data));
socket.on('order:update', (data) => console.log('Update:', data));
```

---

## Testing & Load Simulation

```bash
# Run all unit + integration + concurrency tests
npm test

# Run 200-order + 100-moving-rider simulation
npm run simulate
```

---

## Deployment

### Docker Compose
```bash
JWT_SECRET=<32+char-secret> \
ADMIN_PROVISION_KEY=<secret> \
WEBHOOK_SECRET=<secret> \
POSTGRES_PASSWORD=<secret> \
docker compose up -d --build
```

### PaaS (Render / Railway / Fly.io / Cloud Run)
1. Provision a PostgreSQL 16 database and copy `DATABASE_URL`.
2. Set environment variables: `PORT`, `DATABASE_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `ADMIN_PROVISION_KEY`, `WEBHOOK_SECRET`, `EVAL_MODE` (`false` in production unless running evaluation), and optional `AI_API_KEY`.
3. Build command: `npm ci && npx prisma generate`
4. Start command: `npx prisma migrate deploy && npm start`
5. Health check path: `/health` (readiness: `/health/db`).


## Live Demo
- API docs: https://tomato-live-api-e0fa.onrender.com/docs
- Health: https://tomato-live-api-e0fa.onrender.com/health
- The free service sleeps when idle, so the first request may take about a minute.

## Test Logins
| Role | Email | Password |
| Customer | customer@test.com | TestPass123! |
| Restaurant | restaurant@test.com | TestPass123! |
| Rider | rider@test.com | TestPass123! |

## Feature Status
| Feature | Status |
| Health check, API docs | Tested on live |
| Register, login, account provisioning | Tested on live |
| Order creation and idempotency | Tested on live |
| Signed payment webhook | Tested on live (successful payment) |
| Order states, rider dispatch, offer acceptance | Tested on live (one full delivery) |
| Live tracking | Status snapshot tested on live; SSE and Socket.IO streams  tested on live |
| Customer support | Tested on live; rule-based, grounded in order data (no AI model enabled) |
Evaluation mode (`EVAL_MODE=true`) is enabled for automated testing.
AI support is rule-based: the code calls `get_customer_order` and `classify_delay_reason`; no AI model selects tools.

## AI Usage Log
| Tool | Used for | What I checked or changed |
| Claude, ChatGPT, Antigravity | Render and Neon deployment, debugging, test scripts, architecture document | Ran the commands and understood them, set environment variables, checked the live results |
