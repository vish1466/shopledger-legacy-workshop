const test = require('node:test');
const assert = require('node:assert/strict');
const dates = require('../lib/dates');
const orders = require('../lib/orders');

// Synthetic calendar membership only. January contains 1004, 1010, 1011, 1012.
function history() {
  return [
    { id: 1001, date: '28/12/2021' },
    { id: 1004, date: '30/01/2022' },
    { id: 1007, date: '04/03/2022' },
    { id: 1008, date: '15/03/2022' },
    { id: 1010, date: '01/01/2022' },
    { id: 1011, date: '31/01/2022' },
    { id: 1012, date: '02/01/2022' },
    { id: 1013, date: '01/02/2022' },
    { id: 1014, date: '31/12/2021' }
  ];
}

function ids(rows, filters) {
  return orders.list({ orders: rows }, filters).map(({ id }) => id);
}

test('Regression: original four orders sort newest first across months and years', () => {
  assert.deepEqual(ids(history().slice(0, 4)), [1008, 1007, 1004, 1001]);
});

test('Regression: same-day orders retain input order', () => {
  const rows = [3, 1, 2].map(id => ({ id, date: '15/01/2022' }));
  assert.deepEqual(ids(rows), [3, 1, 2]);
});

test('Regression: January includes both boundaries and excludes unrelated months and years', () => {
  assert.deepEqual(ids(history(), { from: '2022-01-01', to: '2022-01-31' }),
    [1011, 1004, 1012, 1010]);
});

test('Regression: forward cross-month and cross-year slices include exact endpoints', () => {
  const rows = history();
  assert.deepEqual({
    month: ids(rows, { from: '2022-01-30', to: '2022-02-01' }),
    year: ids(rows, { from: '2021-12-31', to: '2022-01-02' })
  }, { month: [1013, 1011, 1004], year: [1012, 1010, 1014] });
});

test('Regression: From-only, To-only and unbounded queries sort and filter chronologically', () => {
  const rows = history();
  assert.deepEqual({
    from: ids(rows, { from: '2022-02-01' }),
    to: ids(rows, { to: '2022-01-02' }),
    unbounded: ids(rows)
  }, {
    from: [1008, 1007, 1013],
    to: [1012, 1010, 1014, 1001],
    unbounded: [1008, 1007, 1013, 1011, 1004, 1012, 1010, 1014, 1001]
  });
});

test('Regression: invalid stored dates are stable and last unbounded, and excluded by either bound', () => {
  const rows = [
    { id: 1, date: 'invalid' },
    { id: 2, date: '15/01/2022' },
    { id: 3 },
    { id: 4, date: '29/02/2023' },
    { id: 5, date: '02/01/2022' }
  ];
  assert.deepEqual({
    unbounded: ids(rows),
    from: ids(rows, { from: '2022-01-01' }),
    to: ids(rows, { to: '2022-01-31' })
  }, { unbounded: [2, 5, 1, 3, 4], from: [2, 5], to: [2, 5] });
});

test('Control: status and trimmed search combine with inclusive date bounds', () => {
  const rows = [
    { id: 1, date: '12/01/2022', customer: 'Synthetic North' },
    { id: 2, date: '11/01/2022', coupon: 'NORTH', status: 'completed' },
    { id: 3, date: '10/01/2022', customer: 'Synthetic North', status: 'cancelled' },
    { id: 4, date: '13/01/2022', customer: 'Synthetic North' }
  ];
  const range = { from: '2022-01-10', to: '2022-01-12' };
  assert.deepEqual(ids(rows, { ...range, status: 'completed', search: ' nOrTh ' }), [1, 2]);
  assert.deepEqual(ids(rows, { ...range, status: 'all', search: 'north' }), [1, 2, 3]);
  assert.deepEqual(ids(rows, { ...range, status: 'cancelled', search: '3' }), [3]);
});

test('Control: valid leap-day input matches the stored slash date exactly', () => {
  const rows = [{ id: 1, date: '28/02/2024' }, { id: 2, date: '29/02/2024' }];
  const result = orders.list({ orders: rows }, { from: '2024-02-29', to: '2024-02-29' });
  assert.deepEqual(result, [{ id: 2, date: '29/02/2024' }]);
});

test('Control: listing preserves source order and source records', () => {
  const rows = history();
  const before = structuredClone(rows);
  const listed = orders.list({ orders: rows });
  assert.notStrictEqual(listed, rows);
  assert.deepEqual(rows, before);
});

test('Control: fiscal year rolls over in April and the business date uses the local calendar', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2022, 3, 1, 0, 15) });
  assert.equal(dates.today(), '01/04/2022');
  assert.equal(dates.getFiscalYear('2022-03-31'), 'FY21-22');
  assert.equal(dates.getFiscalYear('2022-04-01'), 'FY22-23');
  assert.equal(dates.getFiscalYear('01/04/2022'), 'FY22-23');
});
