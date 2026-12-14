// Grouping PR lines "by material" for merged (union) quotations. Shared by the
// Merge PRs workspace and the union quotation form so both agree on what counts
// as the same material.
//
// A catalogue material is matched by its product id; a free-text line (Tools &
// Fixtures) by its name. The UOM is part of the key - 10 kg and 10 nos of the
// same thing can't share one quoted price.

export const materialKeyOf = (item) => {
  const productKey = item.productId
    ? `pid:${item.productId}`
    : `name:${(item.productName || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
  return `${productKey}::${(item.productUnit || 'pcs').toLowerCase().trim()}`;
};

// A line can still be quoted (and pooled) while it waits for, or competes for, a
// quotation. Approved (on a PO), cancelled and cash lines are done.
const OPEN_FOR_QUOTE = ['AWAITING_QUOTATION', 'QUOTATION_SUBMITTED', 'QUOTATION_HELD'];
export const isPoolableLine = (item) => OPEN_FOR_QUOTE.includes(item.itemQuotationStatus)
  // Lines already in a Material Pool are quoted through that pool instead.
  && !item.materialPoolMembership;

export const qtyOf = (item) => item.adminApprovedQty ?? item.requestedQty ?? 0;
