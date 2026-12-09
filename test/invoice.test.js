const assert = require('node:assert/strict');
const test = require('node:test');

const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function mixedSlabOrder() {
  return {
    id: 1001,
    date: '06/12/2026',
    status: 'completed',
    customer: 'Test customer',
    coupon: 'SAVE10',
    items: [
      { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', qty: 2, price: 500 },
      { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', qty: 1, price: 1000 }
    ],
    subtotal: 2000,
    discount: 150,
    tax: 157.25,
    total: 2007.25
  };
}

test('checkout caps the coupon and applies HSN rates after allocating the discount', () => {
  const order = mixedSlabOrder();
  const { lines, ...totals } = pricing.computeTotals(order.items, order.coupon);

  assert.deepEqual(totals, {
    subtotal: 2000,
    discount: 150,
    taxable: 1850,
    tax: 157.25,
    cgst: 78.63,
    sgst: 78.62,
    total: 2007.25
  });
  assert.deepEqual(lines.map(({ gstPercent, discount, taxable, tax }) => ({
    gstPercent, discount, taxable, tax
  })), [
    { gstPercent: 5, discount: 75, taxable: 925, tax: 46.25 },
    { gstPercent: 12, discount: 75, taxable: 925, tax: 111 }
  ]);
});

test('invoice matches the billed total and GST on a mixed-slab order without a coupon', () => {
  const order = { ...mixedSlabOrder(), coupon: '', discount: 0, tax: 170, total: 2170 };
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(figures.total, order.total);
  assert.equal(figures.tax, order.tax);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [50, 120]);
});

test('invoice caps the coupon and uses HSN rates on post-discount amounts', () => {
  const { rows, ...totals } = invoice.computeInvoiceFigures(mixedSlabOrder());

  assert.deepEqual(totals, {
    subtotal: 2000,
    discount: 150,
    tax: 157.25,
    cgst: 78.63,
    sgst: 78.62,
    total: 2007.25
  });
  assert.deepEqual(rows.map(({ hsn, gstPercent, lineTax }) => ({
    hsn, gstPercent, lineTax
  })), [
    { hsn: '1006', gstPercent: 5, lineTax: 46.25 },
    { hsn: '0405', gstPercent: 12, lineTax: 111 }
  ]);
});

test('invoice excludes coupons below the minimum and inactive coupons', () => {
  const items = [{ name: 'Tea', hsn: '0902', qty: 1, price: 100 }];

  for (const coupon of ['FLAT50', 'DIWALI20']) {
    assert.equal(pricing.computeTotals(items, coupon).total, 118, coupon);
    const figures = invoice.computeInvoiceFigures({ items, coupon });
    assert.equal(figures.discount, 0, coupon);
    assert.equal(figures.total, 118, coupon);
  }
});

test('invoice and checkout interpret numeric GST overrides the same way', () => {
  for (const [gstRate, tax] of [
    [12, 12],
    [0.12, 12],
    [0, 0]
  ]) {
    const items = [{ name: 'Test item', qty: 1, price: 100, gstRate }];
    assert.equal(pricing.computeTotals(items).tax, tax, `rate ${gstRate}`);
    assert.equal(invoice.computeInvoiceFigures({ items }).tax, tax, `rate ${gstRate}`);
  }
});

test('invoice GST sums the rounded line GST amounts', () => {
  const items = [
    { name: 'Sample A', qty: 1, price: 0.03 },
    { name: 'Sample B', qty: 1, price: 0.03 }
  ];
  const billed = pricing.computeTotals(items);
  const figures = invoice.computeInvoiceFigures({ items });

  assert.equal(billed.tax, 0.02);
  assert.equal(billed.total, 0.08);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.total, 0.08);
});

test('printable invoice shows the billed GST and total without a mismatch notice', () => {
  const html = invoice.render(mixedSlabOrder());

  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">\u20b9157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">\u20b92007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
  assert.match(invoice.render({ ...mixedSlabOrder(), total: 2007 }), /Accountant Reconciliation Notice:/);
});

test('reconciliation clears matching orders and still flags tax-only differences', () => {
  const matching = {
    id: 1002,
    items: [{ name: 'Tea', hsn: '0902', qty: 1, price: 100 }],
    subtotal: 100,
    discount: 0,
    tax: 18,
    total: 118
  };
  const taxOnly = { ...matching, id: 1003, tax: 17.99 };
  const cancelled = { ...mixedSlabOrder(), id: 1004, status: 'cancelled' };
  const result = reports.getGstReconciliation({
    orders: [mixedSlabOrder(), matching, taxOnly, cancelled]
  });

  assert.equal(result.totalChecked, 3);
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.totalDelta, 0);
  assert.deepEqual(result.rows.map(({ orderId, ledgerTax, invoiceTax, delta, matched }) => ({
    orderId, ledgerTax, invoiceTax, delta, matched
  })), [
    { orderId: 1001, ledgerTax: 157.25, invoiceTax: 157.25, delta: 0, matched: true },
    { orderId: 1002, ledgerTax: 18, invoiceTax: 18, delta: 0, matched: true },
    { orderId: 1003, ledgerTax: 17.99, invoiceTax: 18, delta: 0, matched: false }
  ]);
  assert.doesNotMatch(invoice.render(taxOnly), /Accountant Reconciliation Notice:/);
});
