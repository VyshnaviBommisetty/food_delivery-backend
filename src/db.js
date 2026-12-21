const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = async (sql, args = [], c = pool) => (await c.query(sql, args)).rows;
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
const init = () => pool.query(`
CREATE TABLE IF NOT EXISTS users(id text PRIMARY KEY, role text NOT NULL, email text UNIQUE, password text,
 lat float8, lng float8, capacity int DEFAULT 1, seen timestamptz);
CREATE TABLE IF NOT EXISTS menu(id text PRIMARY KEY, price int NOT NULL);
INSERT INTO menu VALUES ('item_1',200),('item_2',150),('item_3',100) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS orders(id text PRIMARY KEY, customer_id text, restaurant_id text, rider_id text,
 status text DEFAULT 'PLACED', total int, paid boolean DEFAULT false, items jsonb, key text, hash text,
 created timestamptz DEFAULT now(), updated timestamptz DEFAULT now(), UNIQUE(customer_id,key));
CREATE TABLE IF NOT EXISTS offers(id text PRIMARY KEY, order_id text, rider_id text, status text DEFAULT 'PENDING', expires timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON offers(order_id) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS jobs(order_id text PRIMARY KEY, run_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS events(id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS history(order_id text, status text, actor text, at timestamptz DEFAULT now());`);
module.exports = { q, tx, init };
