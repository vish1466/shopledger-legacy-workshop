const test = require('node:test');
const assert = require('node:assert/strict');
const ledger = require('../lib/ledger');
const reports = require('../lib/reports');

function customer(id, openingBalance, totalSettled = 0) {
  return { id, name: 'Synthetic account', openingBalance, totalBilled: 0, totalSettled };
}

function settleFixture(totalSettled) {
  return { customers: [customer(1, 450, totalSettled)], nextSettlementId: 501, settlements: [] };
}

function dashboard(customers) {
  return reports.getDashboardSummary({ customers }).totalKhataReceivable;
}

test('stored numbers tolerate bounded residue around zero and around a larger exact amount', () => {
  for (const [stored, expected] of [[0.3 - 0.2 - 0.1, 0.01], [100000000.00000007, 100000000.01]]) {
    const db = settleFixture(stored);
    const result = ledger.recordSettlement(db, 1, 0.01);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.customer.totalSettled, expected);
    const fresh = ledger.listCustomers(JSON.parse(JSON.stringify(db)))[0];
    assert.equal(fresh.totalSettled, expected);
    assert.equal(fresh.balance, result.customer.balance);
  }
});

test('stored numeric tolerance is capped at large magnitudes and excludes decimal strings', () => {
  for (const stored of [1000000000.0000002, '0.30000000000000004']) {
    const db = settleFixture(stored);
    const before = structuredClone(db);
    const result = ledger.recordSettlement(db, 1, 0.01);
    assert.equal(result.ok, false);
    assert.match(result.error, /\S/);
    assert.deepEqual(db, before);
  }
});

test('dashboard aggregates signed cents independent of order or unsafe running subtotals', () => {
  const customers = [
    customer(1, 50000000000000), customer(2, 0.01), customer(3, 50000000000000),
    customer(4, 0, 90000000000000)
  ];
  assert.equal(dashboard(customers), 10000000000000.01);
  assert.equal(dashboard(customers.slice().reverse()), 10000000000000.01);
});

test('dashboard keeps the legacy numeric response when aggregate cents are unsafe or cannot round-trip', () => {
  assert.equal(dashboard([customer(1, 50000000000000), customer(2, 50000000000000)]), 100000000000000);
  assert.equal(dashboard([customer(1, 90071992547409.90), customer(2, 0.01)]), 90071992547409.92);
});

test('dashboard keeps the legacy aggregation and projection behavior for malformed and missing totals', () => {
  const malformed = { ...customer(2, 0), totalBilled: 'invalid' };
  const missing = { id: 3, totalBilled: 2, totalSettled: 0 };
  const customers = [customer(1, 40000000000000.02), malformed, missing];
  assert.deepEqual(ledger.listCustomers({ customers }).map(row => row.balance), [40000000000000.02, NaN, 2]);
  assert.equal(dashboard(customers), 40000000000002.03);
});
