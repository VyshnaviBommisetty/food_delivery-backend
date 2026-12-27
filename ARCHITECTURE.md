# Tomato Live: Architecture

Tomato Live is a food delivery backend built with Node.js, Express, Prisma and PostgreSQL, deployed on Render. It runs as one web service that also hosts the dispatch worker.

## System diagram

```mermaid
flowchart TD
  C[Customer, restaurant, rider] -->|REST, SSE, Socket.IO| E[Express: auth, validation, rate limits]
  E --> M[Modules: orders, payments, riders, tracking, support]
  M --> D[(PostgreSQL via Prisma)]
  W[Dispatch worker in same process] <-->|jobs, SKIP LOCKED| D
  P[Payment provider] -->|signed webhook| E
```

## Data model

| Table | Holds | Key rules |
|---|---|---|
| users | Accounts and roles | Unique email |
| restaurants | Location, open state, prep time | One per owner |
| riders | Location, availability, capacity | Deliveries within capacity (CHECK) |
| orders | Status, payment, amount, rider | Unique (customer, idempotency key) |
| order_status_history | Who changed what and when | Belongs to an order |
| delivery_offers | Offers to riders, expiry | One pending and one accepted per order |
| dispatch_jobs | Queued work, attempts, locks | Retries with backoff |
| payment_events | Webhook events | Unique event ID |

A user may own one restaurant or one rider profile. A customer has many orders. Each order belongs to one restaurant, may have one rider, and has many history rows, offers, jobs and payment events.

## Order flow

1. The customer places an order (PLACED, payment PENDING).
2. A signed payment webhook marks it PAID.
3. The restaurant moves it to ACCEPTED, then READY. READY and the dispatch job are saved in one transaction.
4. The worker offers the order to the nearest eligible rider (within 15 km, located in the last 60 s, below capacity). The offer lasts 30 s.
5. Accepting locks the rider, offer and order rows, in that order.
6. The rider marks PICKED_UP and DELIVERED. Capacity is then released.
7. Cancellation is allowed from PLACED, ACCEPTED or READY, subject to role.

## Trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| Queue in PostgreSQL, no Redis | One system; no dual writes | Polling adds database load |
| Worker inside web process | Free and simple to deploy | Pauses when the free service sleeps |
| Bounding box plus Haversine | No geo extension needed | Straight-line, not road distance |
| In-memory tracking events | Simple and fast | Does not work across several servers |
| Rules first, optional OpenAI model | Works without an API key | Fixed answers without a key |
| Each rider offered an order once | No repeat offers | Order can wait for a new rider |

## Known limitations

- The order amount and item prices come from the client; the server has no menu price table.
- A reused idempotency key returns the first order even if the request body differs.
- Refunds are not handled.
- The design target is about 50,000 orders a day. This document does not claim that load has been verified.

## Next steps

Calculate prices on the server, allow a new offer round, hash idempotent requests, move the worker to its own process, share tracking events through Redis, and load-test.
