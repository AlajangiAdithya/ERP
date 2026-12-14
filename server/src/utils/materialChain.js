// The "material chain": a material's identity (id, name, UOM, type) is copied
// onto every document that names it - PR lines, quotation lines, PO lines, the
// material pool and inward register rows. Changing it in one place without the
// others leaves the register saying one thing and inventory another.
//
// Two operations, both run inside the caller's transaction:
//
//   renameMaterial    - the material itself changes (name / UOM / type). Every
//                       copy on every document follows. Used by Stock Details
//                       and by a PR-line name edit.
//
//   relinkPrLine      - ONE PR line moves to a different existing material
//                       (picked by material code). Its quotation lines, PO
//                       lines and NOT-YET-INWARDED inward rows move with it, so
//                       the goods are taken IN under the new code. Rows already
//                       inwarded are left alone - their stock is booked on the
//                       old material and moving stock is a Stock Details job.
//
// Both are covert-safe: no notifications, no visible edit history.

const { findActiveTwin } = require('./productResolve');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const codeOf = (p) => p.materialCode || p.sku;

// next = { name?, unit?, category? } - only the keys present are changed.
async function renameMaterial(tx, product, next) {
  const name = next.name !== undefined ? next.name.trim() : product.name;
  const unit = next.unit !== undefined ? next.unit.trim() : product.unit;
  const category = next.category !== undefined ? (next.category || null) : (product.category || null);
  if (!name) throw httpError(400, 'Material name is required');

  const nameChanged = name !== product.name;
  const unitChanged = unit !== product.unit;
  const typeChanged = category !== (product.category || null);
  if (!nameChanged && !unitChanged && !typeChanged) return { changed: false };

  if (nameChanged) {
    // "Araldite AV 138M" → "ARALDITE AV 138 M" must not fork the catalogue.
    const twin = await findActiveTwin(tx, name, { excludeId: product.id });
    if (twin) {
      throw httpError(409, `"${twin.name}" already exists as material code ${codeOf(twin)}. Change the material code to ${codeOf(twin)} instead of renaming.`);
    }
  }

  await tx.product.update({ where: { id: product.id }, data: { name, unit, category } });

  const lineData = {};
  if (nameChanged) lineData.productName = name;
  if (unitChanged) lineData.productUnit = unit;
  if (nameChanged || unitChanged || typeChanged) {
    await tx.purchaseRequestItem.updateMany({
      where: { productId: product.id },
      data: { ...lineData, ...(typeChanged ? { materialType: category } : {}) },
    });
  }
  if (Object.keys(lineData).length) {
    await tx.quotationItem.updateMany({ where: { productId: product.id }, data: lineData });
    await tx.purchaseOrderItem.updateMany({ where: { productId: product.id }, data: lineData });
    await tx.materialPool.updateMany({ where: { productId: product.id }, data: lineData });
  }
  const inwardData = {};
  if (nameChanged) inwardData.itemDescription = name;
  if (unitChanged) inwardData.uom = unit;
  if (typeChanged) inwardData.materialType = category;
  if (Object.keys(inwardData).length) {
    await tx.materialInwardRegister.updateMany({ where: { productId: product.id }, data: inwardData });
  }
  return { changed: true };
}

// Every document downstream of one PR line.
async function collectPrLineChain(tx, prItem) {
  const allocs = await tx.purchaseOrderItemAllocation.findMany({
    where: { purchaseRequestItemId: prItem.id }, select: { purchaseOrderItemId: true },
  });
  const poItems = await tx.purchaseOrderItem.findMany({
    where: { OR: [{ purchaseRequestItemId: prItem.id }, { id: { in: allocs.map((a) => a.purchaseOrderItemId) } }] },
    select: {
      id: true, productId: true, purchaseRequestItemId: true,
      purchaseOrder: { select: { orderNumber: true } },
      allocations: { select: { purchaseRequestItemId: true } },
    },
  });

  // Quotation lines carry no PR-line id; they are tied to the PR (directly or as
  // a union source) and matched on the old material, or named in their
  // per-PR-line allocation breakdown.
  const quotationItems = await tx.quotationItem.findMany({
    where: {
      quotation: {
        OR: [
          { purchaseRequestId: prItem.requestId },
          { sourceRequests: { some: { purchaseRequestId: prItem.requestId } } },
        ],
      },
    },
    select: { id: true, productId: true, productName: true, sourceAllocations: true },
  });
  const quoteHits = quotationItems.filter((q) => {
    const allocs = Array.isArray(q.sourceAllocations) ? q.sourceAllocations : [];
    if (allocs.length) return allocs.some((a) => a?.purchaseRequestItemId === prItem.id);
    return prItem.productId ? q.productId === prItem.productId : q.productName === prItem.productName;
  });

  const inwardRows = await tx.materialInwardRegister.findMany({
    where: {
      OR: [
        ...(poItems.length ? [{ purchaseOrderItemId: { in: poItems.map((p) => p.id) } }] : []),
        { cashPurchaseRequestItemId: prItem.id },
      ],
    },
    select: { id: true, mirNo: true, inwardedAt: true },
  });

  return { poItems, quoteHits, inwardRows };
}

// Move one PR line (and everything downstream of it) onto `target`.
async function relinkPrLine(tx, prItem, target) {
  if (!target.isActive) throw httpError(400, `Material code ${codeOf(target)} has been deleted from Master Data`);
  if (target.isCustomerProperty) throw httpError(400, `Material code ${codeOf(target)} is customer property (FIM), not a catalogue material`);
  if (prItem.productId === target.id) return { changed: false };

  const { poItems, quoteHits, inwardRows } = await collectPrLineChain(tx, prItem);

  // A union PO line is shared by several PR lines (often other PRs). Moving it
  // would silently change those PRs too, so refuse and say which.
  for (const po of poItems) {
    const others = po.allocations.map((a) => a.purchaseRequestItemId).filter((id) => id !== prItem.id);
    if (others.length) {
      const sibling = await tx.purchaseRequestItem.findMany({
        where: { id: { in: others } }, select: { request: { select: { requestNumber: true } } },
      });
      const prs = [...new Set(sibling.map((s) => s.request.requestNumber))].join(', ');
      throw httpError(400, `This line is ordered together with ${prs} on ${po.purchaseOrder.orderNumber || 'a combined PO'}. Change the material on that PO line instead so every PR on it moves together.`);
    }
  }

  const copy = { productId: target.id, productName: target.name, productUnit: target.unit };
  await tx.purchaseRequestItem.update({
    where: { id: prItem.id },
    data: { ...copy, ...(target.category ? { materialType: target.category } : {}) },
  });
  if (quoteHits.length) await tx.quotationItem.updateMany({ where: { id: { in: quoteHits.map((q) => q.id) } }, data: copy });
  if (poItems.length) await tx.purchaseOrderItem.updateMany({ where: { id: { in: poItems.map((p) => p.id) } }, data: copy });

  const pending = inwardRows.filter((r) => !r.inwardedAt);
  const booked = inwardRows.filter((r) => r.inwardedAt);
  if (pending.length) {
    await tx.materialInwardRegister.updateMany({
      where: { id: { in: pending.map((r) => r.id) } },
      data: { productId: target.id, itemDescription: target.name, uom: target.unit, materialType: target.category || null },
    });
  }
  return {
    changed: true,
    quotationLines: quoteHits.length,
    poLines: poItems.length,
    inwardPending: pending.length,
    inwardAlreadyBooked: booked.map((r) => r.mirNo),
  };
}

async function productByCode(tx, code) {
  const c = String(code || '').trim();
  if (!c) return null;
  return tx.product.findFirst({ where: { OR: [{ materialCode: c }, { sku: c }] } });
}

module.exports = { renameMaterial, relinkPrLine, collectPrLineChain, productByCode, codeOf };
