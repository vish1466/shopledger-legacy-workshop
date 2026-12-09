const test = require('node:test');
const assert = require('node:assert/strict');
const ledger = require('../lib/ledger');
const orders = require('../lib/orders');

function fixture(totals = {}) {
  return {
    customers: [{
      id: 1, name: 'Synthetic account', creditLimit: 1250,
      openingBalance: 450, totalBilled: 1982.01, totalSettled: 1200, ...totals
    }],
    settlements: [],
    nextSettlementId: 501
  };
}

test('the reported string and numeric payments reduce due by the same amount', () => {
  const stringPayment = fixture();
  const numericPayment = fixture();
  assert.equal(ledger.listCustomers(stringPayment)[0].balance, 1232.01);
  const stringResult = ledger.recordSettlement(stringPayment, 1, '500');
  const numericResult = ledger.recordSettlement(numericPayment, 1, 500);
  assert.equal(stringResult.ok, true);
  assert.equal(stringResult.customer.totalSettled, 1700);
  assert.equal(stringResult.customer.balance, 732.01);
  assert.equal(stringResult.settlement.amount, 500);
  assert.equal(numericResult.ok, true);
  assert.equal(numericResult.customer.totalSettled, 1700);
  assert.equal(numericResult.customer.balance, 732.01);
});

test('accepts numeric decimal payments and allows overpayment', () => {
  const db = fixture();
  const decimal = ledger.recordSettlement(db, 1, 12.34);
  assert.equal(decimal.ok, true);
  assert.equal(decimal.settlement.amount, 12.34);
  assert.equal(decimal.customer.totalSettled, 1212.34);
  assert.equal(decimal.customer.balance, 1219.67);
  const overpayment = ledger.recordSettlement(db, 1, 1300);
  assert.equal(overpayment.ok, true);
  assert.equal(overpayment.customer.totalSettled, 2512.34);
  assert.equal(overpayment.customer.balance, -80.33);
});

test('rejects falsy and nonpositive payments and unknown customers before mutation', () => {
  const db = fixture();
  const before = structuredClone(db);
  for (const amount of [0, -1, '', ' ', '0', '-1', null, false, undefined, NaN]) {
    assert.deepEqual(ledger.recordSettlement(db, 1, amount), {
      ok: false, error: 'Settlement amount must be greater than zero'
    });
    assert.deepEqual(db, before);
  }
  assert.deepEqual(ledger.recordSettlement(db, 999, 10), { ok: false, error: 'Customer not found' });
  assert.deepEqual(db, before);
});

test('payment validation rejects malformed, coerced, imprecise, and unsafe amounts', () => {
  const cases = ['oops', true, [5], {}, Infinity, '0x10', '1e2', 1.125, 2 ** 53];
  for (const input of cases) {
    const db = fixture();
    const before = structuredClone(db);
    const result = ledger.recordSettlement(db, 1, input);
    assert.equal(result.ok, false);
    assert.match(result.error, /\S/);
    assert.deepEqual(db, before);
  }
});

test('decimal payment text is stored as a number in history and added numerically', () => {
  const trimmed = ledger.recordSettlement(fixture(), 1, '12.34');
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.settlement.amount, 12.34);
  assert.equal(trimmed.customer.totalSettled, 1212.34);
  assert.equal(trimmed.customer.balance, 1219.67);
  const spaced = ledger.recordSettlement(fixture(), 1, ' 12.34 ');
  assert.equal(spaced.ok, true);
  assert.equal(spaced.settlement.amount, 12.34);
  assert.equal(spaced.customer.totalSettled, 1212.34);
  assert.equal(spaced.customer.balance, 1219.67);
});

test('adding a numeric payment to a legacy string settled total yields a numeric total', () => {
  const db = fixture({ totalSettled: '1200' });
  const result = ledger.recordSettlement(db, 1, 500);
  assert.equal(result.customer.totalSettled, 1700);
  assert.equal(result.customer.balance, 732.01);
  assert.equal(ledger.listCustomers(db)[0].balance, result.customer.balance);
});

test('missing, malformed, nonfinite and unsafe legacy totals reject settlement without changes', () => {
  const cases = [
    { openingBalance: undefined },
    { totalBilled: 'invalid' },
    { totalSettled: undefined },
    { openingBalance: Infinity },
    { totalSettled: 2 ** 53 }
  ];
  for (const totals of cases) {
    const db = fixture(totals);
    const before = structuredClone(db);
    const result = ledger.recordSettlement(db, 1, 500);
    assert.equal(result.ok, false);
    assert.match(result.error, /\S/);
    assert.deepEqual(db, before);
  }
});

test('preserves numeric Khata billing, credit-limit rejection and cancellation debit reversal', () => {
  const db = fixture();
  const before = structuredClone(db);
  assert.match(ledger.chargeOrderToKhata(db, 1, 20).error, /credit limit exceeded/);
  assert.deepEqual(db, before);
  assert.equal(ledger.chargeOrderToKhata(db, 1, '17.99').ok, true);
  assert.equal(db.customers[0].totalBilled, 2000);
  assert.equal(db.customers[0].balance, 1250);
  db.products = [{ id: 101, stock: 10, reserved: 4 }];
  db.orders = [{
    id: 1001, status: 'completed', paymentMode: 'khata', customerId: 1,
    total: 17.99, items: [{ productId: 101, qty: 2 }]
  }];
  const cancelled = orders.cancel(db, 1001, 'Synthetic cancellation');
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.order.status, 'cancelled');
  assert.equal(cancelled.order.cancelReason, 'Synthetic cancellation');
  assert.equal(db.products[0].reserved, 2);
  assert.deepEqual(db.customers[0], { ...before.customers[0], balance: 1232.01 });
  assert.equal(orders.cancel(db, 1001).ok, false);
  assert.equal(db.customers[0].balance, 1232.01);
});
