// One-time repair for PRs locked by the old "stamp the whole PR" behaviour.
//
// Before the fix, placing an order / goods arriving / QC passing / inward on
// ONE line set the WHOLE PR to that stage. Any other line on the PR still
// waiting for a quote could then never be quoted, sent or approved.
//
// This finds PRs at ORDER_PLACED / GOODS_ARRIVED / QC_PASSED / INWARD_DONE that
// still have a line needing a quote (on the quotation track AND on no purchase
// order) and moves them back to a quotation-stage status, using the same rule
// the live code now applies.
//
//   node scripts/repair-stuck-pr-status.js          -> dry run, lists them
//   node scripts/repair-stuck-pr-status.js --apply  -> fixes them

require('dotenv').config();
const prisma = require('../src/config/db');
const { POST_QUOTATION_STAGES, prHasOpenQuoteLines, advancePRStage } = require('../src/utils/prClosure');

const APPLY = process.argv.includes('--apply');

async function main() {
  const candidates = await prisma.purchaseRequest.findMany({
    where: { status: { in: POST_QUOTATION_STAGES } },
    select: { id: true, requestNumber: true, status: true },
    orderBy: { createdAt: 'asc' },
  });

  const stuck = [];
  for (const pr of candidates) {
    if (await prHasOpenQuoteLines(prisma, pr.id)) stuck.push(pr);
  }

  console.log(`Checked ${candidates.length} PR(s) past the quotation stage; ${stuck.length} have a line still waiting for a quote.`);
  for (const pr of stuck) console.log(`  ${pr.requestNumber}  (${pr.status})`);

  if (!APPLY) {
    if (stuck.length) console.log('\nDry run - nothing changed. Re-run with --apply to fix them.');
    return;
  }

  for (const pr of stuck) {
    await prisma.$transaction(async (tx) => {
      await advancePRStage(tx, [pr.id], null);
    });
    const after = await prisma.purchaseRequest.findUnique({ where: { id: pr.id }, select: { status: true } });
    await prisma.auditLog.create({
      data: {
        action: 'REPAIR_PR_STATUS',
        entity: 'PurchaseRequest',
        entityId: pr.id,
        details: { requestNumber: pr.requestNumber, from: pr.status, to: after.status, reason: 'Line still waiting for a quotation was locked by a whole-PR stage stamp' },
      },
    });
    console.log(`  fixed ${pr.requestNumber}: ${pr.status} -> ${after.status}`);
  }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
