# Tomato Live backend
Node.js, Express 5, PostgreSQL. API docs at `/docs`.

## Run locally
    npm install
    DATABASE_URL=postgres://... JWT_SECRET=dev PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test ENABLE_EVAL_ACTORS=true npm start
Optional: AI_API_KEY and AI_MODEL (Gemini; without them support answers come from rules), DISPATCH_RADIUS_KM (5).

## Deploy (Render)
1. Push this folder to a GitHub repo (render.yaml at the root).
2. In Render: New > Blueprint > pick the repo, fill AI_API_KEY and AI_MODEL, apply.
3. Check `<your-url>/health` and `<your-url>/docs`.

## Design
- Roles: customer, restaurant, rider (JWT). Errors: `{error:{code,message,details}}`.
- States: PLACED > ACCEPTED (paid only) > READY > PICKED_UP > DELIVERED. Cancel: customer while PLACED; restaurant while PLACED or ACCEPTED. Refunds are not handled.
- Dispatch: READY writes a job row in the same transaction. A worker (in the web process) claims jobs with SKIP LOCKED and offers for 30 s, nearest least-tried rider first.
- Safety: row locks on rider and order during accept; load is counted from orders, so it cannot drift.
- Offline: no ping for 60 s. Riders are stored in PostgreSQL; distance is Haversine (a scan, fine at this scale).
- Webhook: HMAC-SHA256 of `t.rawBody`, 300 s tolerance, unique event IDs.
- Tracking: SSE at `/api/orders/:id/track` (Bearer header), polled every 2 s. ETA is approximate.
- Menu: item_1=200, item_2=150, item_3=100.

## Not included
Tests, load simulator, rate limiting, admin routes, batching, surge pricing.
