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

module.exports = { normalizeProductName, findActiveTwin, resolveLineProduct };
