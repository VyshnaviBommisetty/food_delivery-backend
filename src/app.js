const express = require('express'), jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs'), crypto = require('crypto');
const { q, tx, init } = require('./db');
const { start, LOAD } = require('./dispatch');
const { facts, answer } = require('./ai');
const SECRET = process.env.JWT_SECRET, HOOK = process.env.PAYMENT_WEBHOOK_SECRET;
if (!SECRET || !HOOK) throw new Error('Set JWT_SECRET and PAYMENT_WEBHOOK_SECRET');
const app = express();
const fail = (status, code, message = code) => { throw Object.assign(new Error(message), { status, code }); };
const id = p => p + '_' + crypto.randomUUID();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sign = u => jwt.sign({ sub: u.id, role: u.role }, SECRET, { expiresIn: '1d' });
const view = o => ({ id: o.id, status: o.status, total: o.total });
const coords = b => { if (typeof b?.lat !== 'number' || typeof b?.lng !== 'number' || Math.abs(b.lat) > 90 || Math.abs(b.lng) > 180) fail(400, 'INVALID_COORDINATES'); return [b.lat, b.lng]; };
const auth = (...roles) => (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET, { algorithms: ['HS256'] }); }
  catch { fail(401, 'UNAUTHORIZED'); }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN');
  next();
};
const self = req => { if (req.params.id !== req.user.sub) fail(403, 'FORBIDDEN'); };
async function getOrder(orderId, user, c, lock = '') {
  const [o] = await q('SELECT * FROM orders WHERE id=$1 ' + lock, [orderId], c);
  if (!o) fail(404, 'NOT_FOUND');
  if (user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(user.sub)) fail(403, 'FORBIDDEN');
  return o;
}

// Webhook comes before express.json: the HMAC needs the raw bytes
app.post('/api/payments/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.get('x-signature') || '');
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!m || Math.abs(Date.now() / 1000 - m[1]) > 300) fail(401, 'BAD_SIGNATURE');
  const good = crypto.createHmac('sha256', HOOK).update(m[1] + '.').update(raw).digest();
  if (!crypto.timingSafeEqual(good, Buffer.from(m[2], 'hex'))) fail(401, 'BAD_SIGNATURE');
  let e; try { e = JSON.parse(raw); } catch { fail(400, 'BAD_JSON'); }
  if (!e?.id || e.type !== 'payment.succeeded' || !e.data?.order_id) fail(400, 'BAD_EVENT');
  await tx(async c => {
    if (!(await q('INSERT INTO events VALUES($1) ON CONFLICT DO NOTHING RETURNING id', [e.id], c)).length) return;
    const [o] = await q('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [e.data.order_id], c);
    if (!o) fail(404, 'NOT_FOUND');
    if (e.data.amount !== o.total) fail(422, 'AMOUNT_MISMATCH');
    if (o.status === 'CANCELLED') fail(409, 'ORDER_CANCELLED');
    await q('UPDATE orders SET paid=true WHERE id=$1', [o.id], c);
  });
  res.json({ received: true });
});
app.use(express.json({ limit: '20kb' }));
app.get('/health', async (req, res) => { await q('SELECT 1'); res.json({ ok: true }); });

app.post('/api/auth/register', async (req, res) => {
  const { email, password, role, lat, lng } = req.body || {};
  if (!email || typeof password !== 'string' || password.length < 8 || !['customer', 'restaurant', 'rider'].includes(role)) fail(400, 'INVALID_INPUT');
  const p = coords({ lat, lng }), u = { id: id(role.slice(0, 4)), role };
  await q('INSERT INTO users(id,role,email,password,lat,lng) VALUES($1,$2,$3,$4,$5,$6)', [u.id, role, email, await bcrypt.hash(password, 10), ...p]);
  res.status(201).json({ id: u.id, token: sign(u) });
});
app.post('/api/auth/login', async (req, res) => {
  const [u] = await q('SELECT * FROM users WHERE email=$1', [req.body?.email]);
  if (!u || !await bcrypt.compare(String(req.body.password), u.password)) fail(401, 'UNAUTHORIZED');
  res.json({ id: u.id, token: sign(u) });
});
app.post('/api/eval/actors', async (req, res) => {
  if (process.env.ENABLE_EVAL_ACTORS !== 'true') fail(404, 'NOT_FOUND');
  const b = req.body || {}, [lat, lng] = coords(b.near), out = {};
  for (const role of ['rider', 'restaurant', 'customer']) {
    const n = b[role + 's'], cap = role === 'rider' ? b.rider_capacity ?? 1 : 1;
    if (!Number.isInteger(n) || n < 0 || n > 500 || !Number.isInteger(cap) || cap < 1) fail(400, 'INVALID_INPUT');
    out[role + 's'] = [];
    for (let i = 0; i < n; i++) {
      const u = { id: id(role.slice(0, 4)), role }, jitter = () => (Math.random() - 0.5) / 100;
      await q('INSERT INTO users(id,role,lat,lng,capacity,seen) VALUES($1,$2,$3,$4,$5,now())', [u.id, role, lat + jitter(), lng + jitter(), cap]);
      out[role + 's'].push({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: cap }) });
    }
  }
  res.status(201).json(out);
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const key = req.get('idempotency-key'), { restaurant_id, items } = req.body || {};
  if (!key || !Array.isArray(items) || !items.length || items.some(i => !Number.isInteger(i?.quantity) || i.quantity < 1 || i.quantity > 100)) fail(400, 'INVALID_INPUT');
  if (!(await q(`SELECT 1 FROM users WHERE id=$1 AND role='restaurant'`, [restaurant_id])).length) fail(422, 'UNKNOWN_RESTAURANT');
  const prices = await q('SELECT * FROM menu');
  const total = items.reduce((s, i) => s + (prices.find(p => p.id === i.menu_item_id)?.price ?? fail(422, 'UNKNOWN_ITEM')) * i.quantity, 0);
  const hash = sha(JSON.stringify([restaurant_id, items.map(i => [i.menu_item_id, i.quantity])]));
  const [made] = await q(`INSERT INTO orders(id,customer_id,restaurant_id,total,items,key,hash) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(customer_id,key) DO NOTHING RETURNING *`, [id('ord'), req.user.sub, restaurant_id, total, JSON.stringify(items), key, hash]);
  if (made) return res.status(201).json(view(made));
  const [old] = await q('SELECT * FROM orders WHERE customer_id=$1 AND key=$2', [req.user.sub, key]);
  if (old.hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT');
  res.json(view(old));
});
app.get('/api/orders/:id', auth(), async (req, res) => res.json(view(await getOrder(req.params.id, req.user))));

const RULES = { // next status: [allowed current statuses, allowed roles]
  ACCEPTED: [['PLACED'], ['restaurant']], READY: [['ACCEPTED'], ['restaurant']],
  PICKED_UP: [['READY'], ['rider']], DELIVERED: [['PICKED_UP'], ['rider']],
  CANCELLED: [['PLACED', 'ACCEPTED'], ['customer', 'restaurant']] };
app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const next = req.body?.status, rule = Object.hasOwn(RULES, next) && RULES[next];
  if (!rule) fail(400, 'INVALID_STATUS');
  const out = await tx(async c => {
    const o = await getOrder(req.params.id, req.user, c, 'FOR UPDATE');
    if (!rule[1].includes(req.user.role)) fail(403, 'FORBIDDEN');
    if (!rule[0].includes(o.status) || (next === 'CANCELLED' && req.user.role === 'customer' && o.status !== 'PLACED')) fail(409, 'INVALID_TRANSITION');
    if (next === 'ACCEPTED' && !o.paid) fail(409, 'PAYMENT_REQUIRED');
    const [u] = await q('UPDATE orders SET status=$2, updated=now() WHERE id=$1 RETURNING *', [o.id, next], c);
    await q('INSERT INTO history(order_id,status,actor) VALUES($1,$2,$3)', [o.id, next, req.user.sub], c);
    if (next === 'READY') await q('INSERT INTO jobs(order_id) VALUES($1)', [o.id], c); // same transaction, so never lost
    return u;
  });
  res.json(view(out));
});

app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  self(req);
  await q('UPDATE users SET lat=$2,lng=$3,seen=now() WHERE id=$1', [req.user.sub, ...coords(req.body)]);
  res.json({ ok: true });
});
app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  self(req);
  res.json({ offers: await q(`SELECT id offer_id, order_id FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires>now()`, [req.user.sub]) });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  self(req);
  const out = await tx(async c => {
    // the rider lock serialises accepts by one rider; the order lock serialises competing riders
    const [rider] = await q(`SELECT u.*, ${LOAD} AS load FROM users u WHERE id=$1 FOR UPDATE`, [req.user.sub], c);
    const [f] = await q('SELECT * FROM offers WHERE id=$1 AND rider_id=$2', [req.params.offerId, req.user.sub], c);
    if (!f) fail(404, 'NOT_FOUND');
    const [o] = await q('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [f.order_id], c);
    if (o.rider_id === rider.id) return o; // repeated accept
    const [{ load }] = await q(`SELECT ${LOAD} AS load FROM users u WHERE id=$1`, [rider.id], c);
    const [ok] = await q(`UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND status='PENDING' AND expires>clock_timestamp() RETURNING id`, [f.id], c);
    if (!ok || o.status !== 'READY' || o.rider_id) fail(409, 'OFFER_UNAVAILABLE');
    if (Number(load) >= rider.capacity) fail(409, 'CAPACITY_FULL');
    if (!rider.seen || Date.now() - rider.seen > 60000) fail(409, 'RIDER_OFFLINE');
    await q('DELETE FROM jobs WHERE order_id=$1', [o.id], c);
    return (await q('UPDATE orders SET rider_id=$2 WHERE id=$1 RETURNING *', [o.id, rider.id], c))[0];
  });
  res.json(view(out));
});

app.get('/api/orders/:id/track', auth('customer'), async (req, res) => {
  let o = await getOrder(req.params.id, req.user), last = {}, n = 0, closed = false, timer;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event, data) => res.write(`id: ${++n}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  req.on('close', () => { closed = true; clearTimeout(timer); });
  const poll = async () => {
    try {
      o = await getOrder(o.id, req.user);
      const f = await facts(o);
      if (closed) return;
      if (!n) send('tracking.snapshot', f);
      else {
        if (f.status !== last.status) send('order.status_changed', { order_id: o.id, previous_status: last.status, status: f.status });
        if (JSON.stringify(f.location) !== JSON.stringify(last.location)) {
          send('location.updated', { order_id: o.id, ...f.location, stale: !f.location });
          send('eta.updated', { order_id: o.id, eta_seconds: f.eta_seconds });
        }
        res.write(': heartbeat\n\n');
      }
      last = f;
    } catch (e) { console.error(e.message); }
    if (!closed) timer = setTimeout(poll, 2000);
  };
  poll();
});
app.post('/api/support/ask', auth('customer'), async (req, res) => {
  const { order_id, question } = req.body || {};
  if (!order_id || typeof question !== 'string' || question.length > 500) fail(400, 'INVALID_INPUT');
  res.json(await answer(question, await getOrder(order_id, req.user)));
});

const paths = {};
const doc = (method, path, body) => (paths[path] ??= {})[method] = {
  parameters: [...path.matchAll(/{(\w+)}/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } })),
  ...(body && { requestBody: { content: { 'application/json': { example: body } } } }),
  responses: { 200: { description: 'OK' } } };
doc('post', '/api/auth/register', { email: 'a@b.com', password: 'password123', role: 'customer', lat: 16.5, lng: 80.6 });
doc('post', '/api/auth/login', { email: 'a@b.com', password: 'password123' });
doc('post', '/api/eval/actors', { riders: 2, restaurants: 1, customers: 1, near: { lat: 16.5, lng: 80.6 }, rider_capacity: 2 });
doc('post', '/api/orders', { restaurant_id: 'rest_x', items: [{ menu_item_id: 'item_1', quantity: 2 }] });
paths['/api/orders'].post.parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } });
doc('get', '/api/orders/{id}'); doc('get', '/api/orders/{id}/track');
doc('post', '/api/orders/{id}/status', { status: 'READY' });
doc('post', '/api/riders/{id}/location', { lat: 16.5, lng: 80.6 });
doc('get', '/api/riders/{id}/offers'); doc('post', '/api/riders/{id}/offers/{offerId}/accept');
doc('post', '/api/payments/webhook', { id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'ord_x', amount: 400 } });
paths['/api/payments/webhook'].post.parameters.push({ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } });
doc('post', '/api/support/ask', { order_id: 'ord_x', question: 'Where is my order?' });
const ui = require('swagger-ui-express');
app.use('/docs', ui.serve, ui.setup({ openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0' }, paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }] }));

app.use(() => fail(404, 'NOT_FOUND'));
app.use((e, req, res, next) => {
  const status = e.code === '23505' ? 409 : e.status || 500;
  if (status === 500) console.error(e);
  res.status(status).json({ error: { code: status === 500 ? 'INTERNAL' : e.code === '23505' ? 'CONFLICT' : e.code || 'BAD_REQUEST', message: status === 500 ? 'Server error' : e.message, details: null } });
});
init().then(() => { start(); app.listen(process.env.PORT || 3000, () => console.log('Tomato Live up')); });
