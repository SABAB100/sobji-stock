// /api/sales
//   GET    -> recent sales, newest first (max 200, matching the
//             LTRIM cap in api/sell.js, so Select-all really is all).
//   DELETE -> delete one sale by id (body: { id }), several at once
//             (body: { ids: [...] }), or the whole history
//             (body: { all: true }), adding the sold
//             quantity back to that vegetable's stock, so the books
//             stay correct. The history entry is removed from the Redis
//             list with LREM using the exact stored string (count 1).
//             Fallbacks: entries made before `amount` was stored are
//             restored by parsing qtyText ("500 g" -> 500 g, "0.5 kg" ->
//             500 g, "2 pcs" -> 2 pieces). If the quantity cannot be
//             parsed, or the vegetable no longer exists, only the record
//             is deleted and the response says stock was not restored.
const { redis, hgetallToObject } = require('./_lib/store');
const { send, sendError, readBody, badRequest, notFound } = require('./_lib/http');
const { requireAuth } = require('./_lib/auth');

// Parse an old-format sale's qtyText into minor units (grams / pieces).
// Returns null when the text cannot be parsed.
function parseQtyText(qtyText) {
  if (typeof qtyText !== 'string') return null;
  const m = qtyText.trim().match(/^([\d.]+)\s*(kg|g|pcs?|pieces?)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit === 'kg') return Math.round(n * 1000);
  return Math.round(n); // 'g' -> grams as-is; 'pcs'/'pc' -> pieces as-is
}

async function handleDelete(req, res) {
  const body = await readBody(req);
  if (body.all === true || Array.isArray(body.ids)) {
    return handleBulkDelete(req, res, body);
  }
  if (!body.id || typeof body.id !== 'string') {
    throw badRequest('Missing sale id.');
  }
  const rawList = await redis('LRANGE', 'sales', 0, -1);
  const list = Array.isArray(rawList) ? rawList : [];
  let index = -1;
  let sale = null;
  for (let i = 0; i < list.length; i++) {
    try {
      const parsed = JSON.parse(list[i]);
      if (parsed && parsed.id === body.id) {
        index = i;
        sale = parsed;
        break;
      }
    } catch (_) {
      // Skip unparseable entries; they are not the one being deleted.
    }
  }
  if (index === -1) throw notFound('Sale not found.');

  // Remove exactly that one entry, using the exact stored string.
  const removed = await redis('LREM', 'sales', 1, list[index]);
  if (!removed) throw notFound('Sale not found.');

  // Restore the sold quantity to stock when possible.
  let amount = null;
  if (typeof sale.amount === 'number' && Number.isFinite(sale.amount) && sale.amount > 0) {
    amount = Math.round(sale.amount);
  } else {
    amount = parseQtyText(sale.qtyText);
  }
  let stockRestored = false;
  if (amount !== null && sale.itemId) {
    const rawItem = await redis('HGET', 'items', sale.itemId);
    if (rawItem) {
      const item = JSON.parse(rawItem);
      item.stock += amount;
      await redis('HSET', 'items', item.id, JSON.stringify(item));
      stockRestored = true;
    }
    // Vegetable no longer exists: record deleted, stock untouched.
  }
  return send(res, 200, { deleted: true, stockRestored, restoredAmount: stockRestored ? amount : null });
}

// Delete many sales in ONE request. The old frontend looped one
// DELETE per sale (78+ round trips), which was slow and could stop
// part-way, leaving history half-deleted. Here the whole list is read
// once, split into keep/delete, stock is restored in aggregate, and
// the kept entries are written back in one go.
async function handleBulkDelete(req, res, body) {
  const deleteAll = body.all === true;
  const ids = Array.isArray(body.ids)
    ? body.ids.filter((id) => typeof id === 'string' && id)
    : [];
  if (!deleteAll && !ids.length) throw badRequest('Missing sale ids.');
  const wanted = new Set(ids);

  const rawList = await redis('LRANGE', 'sales', 0, -1);
  const list = Array.isArray(rawList) ? rawList : [];
  const keep = [];
  const removedSales = [];
  for (const raw of list) {
    let sale = null;
    try { sale = JSON.parse(raw); } catch (_) { sale = null; }
    if (sale && (deleteAll || wanted.has(sale.id))) removedSales.push(sale);
    else keep.push(raw);
  }
  if (!removedSales.length) throw notFound('Sale not found.');

  // Aggregate quantities to restore per vegetable.
  const restoreByItem = {};
  let notRestored = 0;
  for (const sale of removedSales) {
    let amount = null;
    if (typeof sale.amount === 'number' && Number.isFinite(sale.amount) && sale.amount > 0) {
      amount = Math.round(sale.amount);
    } else {
      amount = parseQtyText(sale.qtyText);
    }
    if (amount !== null && sale.itemId) {
      restoreByItem[sale.itemId] = (restoreByItem[sale.itemId] || 0) + amount;
    } else {
      notRestored++;
    }
  }

  // Rewrite the history list with only the kept entries (order kept).
  await redis('DEL', 'sales');
  if (keep.length) await redis('RPUSH', 'sales', ...keep);

  // Add quantities back to stock, one write per affected vegetable.
  const itemIds = Object.keys(restoreByItem);
  if (itemIds.length) {
    const items = hgetallToObject(await redis('HGETALL', 'items'));
    for (const itemId of itemIds) {
      if (!items[itemId]) { notRestored++; continue; }
      const item = JSON.parse(items[itemId]);
      item.stock += restoreByItem[itemId];
      await redis('HSET', 'items', item.id, JSON.stringify(item));
    }
  }
  return send(res, 200, {
    deleted: removedSales.length,
    stockRestored: notRestored === 0,
    notRestored,
    remaining: keep.length,
  });
}

module.exports = async (req, res) => {
  try {
    if (!requireAuth(req, res)) return;
    if (req.method === 'GET') {
      const raw = await redis('LRANGE', 'sales', 0, 199);
      const sales = (Array.isArray(raw) ? raw : [])
        .map((v) => {
          try {
            return JSON.parse(v);
          } catch (_) {
            return null;
          }
        })
        .filter(Boolean);
      return send(res, 200, { sales });
    }
    if (req.method === 'DELETE') {
      // NOTE: `return await`, not bare `return` — a bare return of the
      // promise would let handleDelete's rejections (404/400) escape
      // this try/catch instead of becoming JSON error responses.
      return await handleDelete(req, res);
    }
    res.setHeader('Allow', 'GET, DELETE');
    return send(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    return sendError(res, err);
  }
};
