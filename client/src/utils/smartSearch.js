// One search rule for every material / product list in the app (mirrors the
// server's productSearchWhere in server/src/utils/productResolve.js):
//   - every typed word must appear somewhere, in any order:
//       "araldite 138"  → "Araldite AV 138M"
//   - or the whole query, ignoring case / spaces / punctuation, appears in the
//     fields run together:
//       "av138m"        → "AV 138 M"
// `fields` is the list of values to look in (name, code, SKU, type …).

const compact = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function matchesSearch(query, fields) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  const hay = fields.map((f) => String(f ?? '').toLowerCase()).join(' ');
  const words = q.split(/\s+/).filter(Boolean);
  if (words.every((w) => hay.includes(w))) return true;
  const key = compact(q);
  return key.length >= 2 && compact(hay).includes(key);
}

// The fields a material is searched on.
export const productSearchFields = (p) => [
  p?.name, p?.productName, p?.materialCode, p?.sku, p?.category, p?.description,
  p?.product?.name, p?.product?.materialCode, p?.product?.sku,
];
