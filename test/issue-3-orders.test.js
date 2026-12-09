const test = require('node:test');
const assert = require('node:assert/strict');
const orders = require('../lib/orders');
const dates = require('../lib/dates');

function ids(rows, filters) {
  return orders.list({ orders: rows }, filters).map(({ id }) => id);
}

test('issue orders sort chronologically across months and years', () => {
  const rows = [
    { id: 1001, date: '28/12/2021' },
    { id: 1007, date: '04/03/2022' },
    { id: 1004, date: '30/01/2022' },
    { id: 1008, date: '15/03/2022' }
  ];
  assert.deepEqual(ids(rows), [1008, 1007, 1004, 1001]);
});

test('lists newest dates first within a month and leaves the source collection intact', () => {
  const rows = [{ id: 1, date: '01/01/2022' }, { id: 2, date: '31/01/2022' }];
  const before = structuredClone(rows);
  const result = orders.list({ orders: rows });
  assert.notStrictEqual(result, rows);
  assert.deepEqual(result, [before[1], before[0]]);
  assert.deepEqual(rows, before);
});

test('equal dates preserve source order', () => {
  const rows = [1, 2, 3].map((id) => ({ id, date: '15/01/2022' }));
  assert.deepEqual(ids(rows), [1, 2, 3]);
});

test('January range excludes adjacent-month and prior-year orders', () => {
  const rows = [
    { id: 1, date: '01/01/2022' },
    { id: 2, date: '15/01/2022' },
    { id: 3, date: '31/01/2022' },
    { id: 4, date: '28/12/2021' },
    { id: 5, date: '04/02/2022' },
    { id: 6, date: '31/12/2021' }
  ];
  // Calendar membership is IDs 1, 2 and 3.
  assert.deepEqual(ids(rows, { from: '2022-01-01', to: '2022-01-31' }), [3, 2, 1]);
});

test('supports inclusive bounds, either one-sided bound, and no bounds within a month', () => {
  const rows = [10, 15, 20, 25].map((id) => ({ id, date: id + '/01/2022' }));
  assert.deepEqual(ids(rows, { from: '2022-01-15', to: '2022-01-20' }), [20, 15]);
  assert.deepEqual(ids(rows, { from: '2022-01-15' }), [25, 20, 15]);
  assert.deepEqual(ids(rows, { to: '2022-01-20' }), [20, 15, 10]);
  assert.deepEqual(ids(rows, {}), [25, 20, 15, 10]);
});

test('forward cross-month and cross-year ranges include both endpoints', () => {
  const rows = [
    { id: 1, date: '30/01/2022' }, { id: 2, date: '01/02/2022' },
    { id: 3, date: '31/12/2021' }, { id: 4, date: '02/01/2022' }
  ];
  assert.deepEqual(ids(rows, { from: '2022-01-30', to: '2022-02-01' }), [2, 1]);
  assert.deepEqual(ids(rows, { from: '2021-12-31', to: '2022-01-02' }), [4, 3]);
});

test('combines date, status and trimmed search across customer, coupon and ID', () => {
  const rows = [
    { id: 11, date: '10/01/2022', customer: 'Synthetic North' },
    { id: 12, date: '11/01/2022', coupon: 'NORTH10', status: 'completed' },
    { id: 13, date: '12/01/2022', customer: 'Synthetic North', status: 'cancelled' },
    { id: 14, date: '20/01/2022', customer: 'Synthetic North' }
  ];
  const range = { from: '2022-01-10', to: '2022-01-12' };
  assert.deepEqual(ids(rows, { ...range, status: 'completed', search: '  NoRtH  ' }), [12, 11]);
  assert.deepEqual(ids(rows, { ...range, status: 'all', search: 'north' }), [13, 12, 11]);
  assert.deepEqual(ids(rows, { ...range, status: 'cancelled', search: '13' }), [13]);
});

test('malformed and missing dates sort last and are excluded by either date bound', () => {
  const rows = [
    { id: 1, date: '15/01/2022' },
    { id: 2, date: 'invalid' },
    { id: 3 }
  ];
  assert.deepEqual(ids(rows), [1, 2, 3]);
  assert.deepEqual(ids(rows, { from: '2022-01-01' }), [1]);
  assert.deepEqual(ids(rows, { to: '2022-01-31' }), [1]);
});

test('leap-day filtering accepts a real leap day and rejects an impossible one', () => {
  const rows = [
    { id: 1, date: '28/02/2023' },
    { id: 2, date: '29/02/2023' },
    { id: 3, date: '29/02/2024' }
  ];
  assert.deepEqual(ids(rows, { from: '2024-02-29', to: '2024-02-29' }), [3]);
  assert.throws(() => ids(rows, { from: '2023-02-29', to: '2023-02-29' }), orders.DateRangeError);
});

test('preserves fiscal-year rollover in April for picker and stored date formats', () => {
  assert.equal(dates.normalizeDateKey(' 2022-03-31 '), '31/03/2022');
  assert.equal(dates.getFiscalYear('2022-03-31'), 'FY21-22');
  assert.equal(dates.getFiscalYear('01/04/2022'), 'FY22-23');
  assert.equal(dates.getFiscalYear('2022-04-01'), 'FY22-23');
  assert.equal(dates.getFiscalYear('invalid'), 'FY21-22');
});
