// Audit for materials deleted from Master Data that open documents still name,
// plus same-name duplicates ("Araldite AV 138M" vs "ARALDITE AV 138 M").
//
// Deleting a material that a PR / PO / inward row still names only deactivates
// it (isActive = false). Before the productResolve fix those rows were stuck:
// direct / cash receipts were refused ("no longer in Master Data") and PO
// inwards put stock on the hidden material.
//
// Sections:
//   A. Deleted materials still named by OPEN lines (inward rows not yet
//      inwarded, PR lines not received / cancelled, PO lines not fully received).
//      --apply repoints those lines to the live twin (same name ignoring case /
//      spaces) or revives the material as "needs master data".
//   B. Deleted materials still holding stock - report only (stock is never moved
//      by a script; decide per material).
//   C. Active duplicates by normalised name - report only (which code to keep is
//      a human call).
//
//   node scripts/audit-deleted-materials.js          -> dry run, report only
//   node scripts/audit-deleted-materials.js --apply  -> also fixes section A

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { normalizeProductName, resolveLineProduct } = require('../src/utils/productResolve');

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const code = (p) => p.materialCode || p.sku;

async function main() {
  const inactive = await prisma.product.findMany({
    where: { isActive: false, isCustomerProperty: false },
    select: { id: true, name: true, sku: true, materialCode: true, unit: true, category: true, currentStock: true },
  });
  const ids = inactive.map((p) => p.id);
  const byId = Object.fromEntries(inactive.map((p) => [p.id, p]));

  const [inwardRows, prItems, poItems] = ids.length ? await Promise.all([
    prisma.materialInwardRegister.findMany({
      where: { productId: { in: ids }, inwardedAt: null },
      select: { id: true, mirNo: true, productId: true, itemDescription: true, uom: true, materialType: true, prNumbers: true, status: true },
    }),
    prisma.purchaseRequestItem.findMany({
      where: {
        productId: { in: ids },
        NOT: [{ itemStatus: 'RECEIVED' }, { itemStatus: 'CANCELLED' }, { itemQuotationStatus: 'CANCELLED' }],
      },
      select: { id: true, productId: true, productName: true, productUnit: true, materialType: true, request: { select: { requestNumber: true, status: true } } },
    }),
    prisma.purchaseOrderItem.findMany({
      where: { productId: { in: ids } },
      select: { id: true, productId: true, productName: true, productUnit: true, quantity: true, receivedQty: true, purchaseOrder: { select: { orderNumber: true, status: true } } },
    }),
  ]) : [[], [], []];
  const openPoItems = poItems.filter((i) => (i.receivedQty || 0) < (i.quantity || 0));

  console.log(`\n=== A. Deleted materials still on open lines ===`);
  const open = [
    ...inwardRows.map((r) => ({ kind: 'INWARD', id: r.id, productId: r.productId, label: `${r.mirNo} (${r.status}) PR ${r.prNumbers || '-'}`, fb: { name: r.itemDescription, unit: r.uom, category: r.materialType } })),
    ...prItems.map((i) => ({ kind: 'PR', id: i.id, productId: i.productId, label: `${i.request.requestNumber} (${i.request.status})`, fb: { name: i.productName, unit: i.productUnit, category: i.materialType } })),
    ...openPoItems.map((i) => ({ kind: 'PO', id: i.id, productId: i.productId, label: `${i.purchaseOrder.orderNumber || '(no PO no.)'} (${i.purchaseOrder.status}) ${i.receivedQty}/${i.quantity} recd`, fb: { name: i.productName, unit: i.productUnit } })),
  ];
  if (!open.length) console.log('  none');
  for (const o of open) {
    const p = byId[o.productId];
    console.log(`  [${o.kind}] ${o.label} -> deleted "${p.name}" (${code(p)})`);
  }

  if (APPLY && open.length) {
    console.log('\n  Applying...');
    for (const o of open) {
      const { product, relinked, revived } = await resolveLineProduct(prisma, o.productId, o.fb);
      if (!product) { console.log(`  [${o.kind}] ${o.label}: could not resolve, left as is`); continue; }
      if (product.id !== o.productId) {
        if (o.kind === 'INWARD') await prisma.materialInwardRegister.update({ where: { id: o.id }, data: { productId: product.id } });
        if (o.kind === 'PR') await prisma.purchaseRequestItem.update({ where: { id: o.id }, data: { productId: product.id } });
        if (o.kind === 'PO') await prisma.purchaseOrderItem.update({ where: { id: o.id }, data: { productId: product.id } });
      }
      const how = relinked ? `moved to live "${product.name}" (${code(product)})`
        : revived ? `"${product.name}" (${code(product)}) brought back as NEEDS MASTER DATA`
        : `already resolved to "${product.name}" (${code(product)})`;
      console.log(`  [${o.kind}] ${o.label}: ${how}`);
    }
  }

  console.log(`\n=== B. Deleted materials still holding stock (report only) ===`);
  const stranded = inactive.filter((p) => (p.currentStock || 0) > 0);
  if (!stranded.length) console.log('  none');
  for (const p of stranded) console.log(`  "${p.name}" (${code(p)}) stock ${p.currentStock} ${p.unit}`);

  console.log(`\n=== C. Active duplicates by name, ignoring case/spaces (report only) ===`);
  const active = await prisma.product.findMany({
    where: { isActive: true, isCustomerProperty: false },
    select: { id: true, name: true, sku: true, materialCode: true, currentStock: true, unit: true, masterDataComplete: true },
  });
  const groups = {};
  for (const p of active) {
    const k = normalizeProductName(p.name);
    if (k) (groups[k] = groups[k] || []).push(p);
  }
  const dups = Object.values(groups).filter((g) => g.length > 1);
  if (!dups.length) console.log('  none');
  for (const g of dups) {
    console.log(`  - ${g.map((p) => `"${p.name}" (${code(p)}, stock ${p.currentStock}${p.masterDataComplete ? '' : ', needs MD'})`).join('  |  ')}`);
  }

  console.log(`\nSummary: ${open.length} open line(s) on deleted materials, ${stranded.length} deleted material(s) with stock, ${dups.length} duplicate group(s).`);
  if (!APPLY && open.length) console.log('Re-run with --apply to fix section A.');
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
