const { q } = require('./db');
function eta(o, rider, rest, cust) {
  if (!rider?.seen || Date.now() - rider.seen > 60000 || ['DELIVERED', 'CANCELLED'].includes(o.status)) return null;
  const km = (a, b) => { const r = x => x * Math.PI / 180;
    return 12742 * Math.asin(Math.sqrt(Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2)); };
  const d = o.status === 'PICKED_UP' ? km(rider, cust) : km(rider, rest) + km(rest, cust);
  return Math.round(d / 20 * 3600); // approximate: 20 km/h
}
async function facts(o) {
  const user = async id => (await q('SELECT lat,lng,seen FROM users WHERE id=$1', [id]))[0];
  const [rider, rest, cust] = await Promise.all([user(o.rider_id), user(o.restaurant_id), user(o.customer_id)]);
  const fresh = rider?.seen && Date.now() - rider.seen <= 60000;
  const [{ n }] = await q('SELECT count(*)::int n FROM offers WHERE order_id=$1', [o.id]);
  const age = (Date.now() - o.updated) / 60000;
  let delay = 'UNKNOWN';
  if (o.status === 'ACCEPTED' && age > 20) delay = 'RESTAURANT_PREPARATION';
  else if (o.status === 'READY' && !o.rider_id && age > 1) delay = n ? 'DISPATCH_RETRY' : 'RIDER_UNAVAILABLE';
  else if (o.rider_id && !fresh && o.status !== 'DELIVERED') delay = 'LOCATION_STALE';
  return { order_id: o.id, status: o.status, total: o.total, rider_id: o.rider_id,
    location: fresh ? { lat: rider.lat, lng: rider.lng, updated_at: rider.seen } : null,
    eta_seconds: eta(o, rider, rest, cust), minutes_in_status: Math.round(age), offer_attempts: n, delay_label: delay };
}
async function answer(question, o) {
  const data = await facts(o);
  const fallback = `Order ${o.id} is ${o.status}. ${data.location ? 'A live rider location is available.' : 'There is no reliable live location right now.'} Delay cause: ${data.delay_label}.`;
  const { AI_API_KEY: key, AI_MODEL: model } = process.env;
  if (!key || !model) return { answer: fallback, source: 'rules', evidence: data };
  const call = async contents => {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ contents,
        systemInstruction: { parts: [{ text: 'Call get_order_facts, then answer only from its result. Never guess a status, location or delay cause.' }] },
        tools: [{ functionDeclarations: [{ name: 'get_order_facts', description: 'Verified status, location, ETA and delay signals for this order' }] }] }) });
    if (!r.ok) throw new Error('AI ' + r.status);
    return (await r.json()).candidates[0].content;
  };
  try {
    const contents = [{ role: 'user', parts: [{ text: question }] }];
    let m = await call(contents);
    const fc = m.parts.find(p => p.functionCall)?.functionCall;
    if (!fc) throw new Error('no tool call');
    contents.push(m, { role: 'user', parts: [{ functionResponse: { id: fc.id, name: fc.name, response: data } }] });
    m = await call(contents);
    const text = m.parts.map(p => p.text || '').join('');
    return { answer: text || fallback, source: 'ai', evidence: data };
  } catch (e) { console.error(e.message); return { answer: fallback, source: 'rules', evidence: data }; }
}
module.exports = { facts, answer };
