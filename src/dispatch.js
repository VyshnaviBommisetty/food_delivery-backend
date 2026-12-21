const { randomUUID } = require('crypto');
const { q, tx } = require('./db');
// Haversine distance in km between a rider row (u) and point ($1,$2)
const KM = `12742*asin(sqrt(power(sin(radians(u.lat-$1)/2),2)+cos(radians($1))*cos(radians(u.lat))*power(sin(radians(u.lng-$2)/2),2)))`;
const LOAD = `(SELECT count(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP'))`;

const step = () => tx(async c => {
  const [job] = await q('SELECT * FROM jobs WHERE run_at<=now() ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED', [], c);
  if (!job) return false;
  const id = job.order_id;
  const [o] = await q('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id], c);
  if (!o || o.status !== 'READY' || o.rider_id) { await q('DELETE FROM jobs WHERE order_id=$1', [id], c); return true; }
  await q(`UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING' AND expires<=clock_timestamp()`, [id], c);
  let next = new Date(Date.now() + 2000);
  const [live] = await q(`SELECT expires FROM offers WHERE order_id=$1 AND status='PENDING'`, [id], c);
  if (live) next = live.expires;
  else {
    const [r] = await q('SELECT lat,lng FROM users WHERE id=$1', [o.restaurant_id], c);
    // least-tried riders first (so everyone gets a turn before repeats), then nearest
    const [rider] = await q(`SELECT u.id FROM users u WHERE u.role='rider' AND u.seen>now()-interval '60 seconds'
      AND ${LOAD}<u.capacity AND ${KM}<=$3
      AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.rider_id=u.id AND f.status='PENDING' AND f.expires>now())
      ORDER BY (SELECT count(*) FROM offers f WHERE f.rider_id=u.id AND f.order_id=$4), ${KM} LIMIT 1`,
      [r.lat, r.lng, Number(process.env.DISPATCH_RADIUS_KM || 5), id], c);
    if (rider) {
      next = new Date(Date.now() + 30000);
      await q('INSERT INTO offers(id,order_id,rider_id,expires) VALUES($1,$2,$3,$4)', ['off_' + randomUUID(), id, rider.id, next], c);
    }
  }
  await q('UPDATE jobs SET run_at=$2 WHERE order_id=$1', [id, next], c);
  return true;
});
let busy = false;
const start = () => setInterval(async () => {
  if (busy) return;
  busy = true;
  try { for (let i = 0; i < 100 && await step(); i++); } catch (e) { console.error('dispatch', e.message); }
  busy = false;
}, 500);
module.exports = { start, LOAD };
