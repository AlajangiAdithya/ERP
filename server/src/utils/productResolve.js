// Resolving the material a document points at, when that material may have been
// deleted from Master Data since the document was raised.
//
// A material that is still named on a PR / PO / inward row cannot be removed for
// real - the delete route deactivates it instead (isActive = false), which hides
// it from every picker. Before this helper, that hidden row blocked every receipt
// against the old PR ("no longer in Master Data") or, on the PO path, silently
// swallowed the inwarded stock into a material nobody can see.
//
// The same material also turns up twice under names that differ only in case or
// spacing ("Araldite AV 138M" vs "ARALDITE AV 138 M"), so matching is done on a
// normalised key: lower-case letters and digits only.

const normalizeProductName = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// An active catalogue material whose normalised name equals `name`. Prefers the
// one with master data already added, then the oldest (the original entry).
async function findActiveTwin(db, name, { excludeId = null } = {}) {
  const key = normalizeProductName(name);
  if (!key) return null;
  const rows = await db.$queryRaw`
    SELECT id FROM "Product"
    WHERE "isActive" = true
      AND "isCustomerProperty" = false
      AND regexp_replace(lower(name), '[^a-z0-9]', '', 'g') = ${key}
    ORDER BY "masterDataComplete" DESC, "createdAt" ASC
    LIMIT 2`;
  const hit = rows.find((r) => r.id !== excludeId);
  return hit ? db.product.findUnique({ where: { id: hit.id } }) : null;
}

// Returns { product, relinked, revived } for a document line that names
// `productId`. Active material → returned as-is. Deleted (inactive) material →
//   1. the live twin with the same normalised name, if there is one (relinked);
//   2. otherwise the deleted material is brought back with masterDataComplete =
//      false, carrying the document's description / UOM / category, so it lands
//      on Master Data → "Needs master data" and the normal inward hold applies
//      until a unit head / QC fills it in (revived).
// `fallback` = { name, unit, category } from the document line.
async function resolveLineProduct(db, productId, fallback = {}) {
  if (!productId) return { product: null, relinked: false, revived: false };
  const product = await db.product.findUnique({ where: { id: productId } });
  if (!product) return { product: null, relinked: false, revived: false };
  if (product.isActive) return { product, relinked: false, revived: false };
  if (product.isCustomerProperty) return { product: null, relinked: false, revived: false };

  const twin = await findActiveTwin(db, fallback.name || product.name, { excludeId: product.id });
  if (twin) return { product: twin, relinked: true, revived: false };

  const revived = await db.product.update({
    where: { id: product.id },
    data: {
      isActive: true,
      masterDataComplete: false,
      name: (fallback.name || '').trim() || product.name,
      unit: (fallback.unit || '').trim() || product.unit,
      category: fallback.category || product.category,
    },
  });
  return { product: revived, relinked: false, revived: true };
}

// "Smart" material search used by every product list / picker:
//   - each typed word must appear somewhere (any order): "araldite 138" finds
//     "Araldite AV 138M";
//   - OR the whole query, ignoring case / spaces / punctuation, appears in the
//     name + code + SKU run together: "av138m" finds "AV 138 M".
// Searches name, SKU, material code, material type and specification.
// Returns a Prisma where-fragment, or null for an empty query.
// At most 1000 compact-name matches are folded in (LIMIT in the query below).
async function productSearchWhere(db, search) {
  const raw = String(search || '').trim();
  if (!raw) return null;
  const tokens = raw.split(/\s+/).filter(Boolean).slice(0, 8);
  const fieldsFor = (t) => ({
    OR: [
      { name: { contains: t, mode: 'insensitive' } },
      { sku: { contains: t, mode: 'insensitive' } },
      { materialCode: { contains: t, mode: 'insensitive' } },
      { category: { contains: t, mode: 'insensitive' } },
      { description: { contains: t, mode: 'insensitive' } },
    ],
  });
  const or = [{ AND: tokens.map(fieldsFor) }];
  const key = normalizeProductName(raw);
  if (key.length >= 2) {
    const rows = await db.$queryRaw`
      SELECT id FROM "Product"
      WHERE regexp_replace(lower(name || ' ' || coalesce("materialCode", '') || ' ' || sku), '[^a-z0-9]', '', 'g')
        LIKE ${'%' + key + '%'}
      LIMIT 1000`;
    if (rows.length) or.push({ id: { in: rows.map((r) => r.id) } });
  }
  return { OR: or };
}

module.exports = { normalizeProductName, findActiveTwin, resolveLineProduct, productSearchWhere };
