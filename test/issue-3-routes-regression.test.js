const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { compileFunction } = require('node:vm');
const dates = require('../lib/dates');
const ledger = require('../lib/ledger');
const orders = require('../lib/orders');

const timestamp = '2022-03-15T09:00:00.000Z';

function loadModule(path, overrides, clock = Date) {
  const filename = require.resolve(path);
  const localRequire = createRequire(filename);
  const loaded = { exports: {} };
  const run = compileFunction(readFileSync(filename, 'utf8'),
    ['require', 'module', 'exports', '__dirname', 'Date'], { filename });
  run(id => Object.hasOwn(overrides, id) ? overrides[id] : localRequire(id),
    loaded, loaded.exports, dirname(filename), clock);
  return loaded.exports;
}

function fixture(totals = {}) {
  return {
    products: [], orders: [], nextOrderId: 1001, nextSettlementId: 502,
    customers: [{
      id: 1, name: 'Synthetic account', creditLimit: 1250,
      openingBalance: 450, totalBilled: 1982.01, totalSettled: 1200, ...totals
    }],
    settlements: [{ id: 501, customerId: 1, date: '01/03/2022', amount: 1200 }],
    auditLog: [{ action: 'SYNTHETIC_SEED' }]
  };
}

function routeFixture(path, seed) {
  let saved = JSON.stringify(seed);
  let working;
  const writes = [];
  const memoryFs = {
    readFileSync: () => saved,
    writeFileSync: (_path, json) => {
      saved = json;
      writes.push(JSON.parse(json));
    }
  };
  class FixedDate extends Date {
    constructor() {
      super(timestamp);
    }
  }
  const store = loadModule('../lib/store', { fs: memoryFs }, FixedDate);
  const read = store.read;
  store.read = () => {
    working = read();
    return working;
  };
  const handlers = new Map();
  const router = {
    get: (url, handler) => handlers.set('GET ' + url, handler),
    post: (url, handler) => handlers.set('POST ' + url, handler)
  };
  loadModule(path, { express: { Router: () => router }, '../lib/store': store });
  return {
    writes,
    working: () => working,
    persisted: () => JSON.parse(saved),
    request(key, req = {}) {
      let status = 200;
      let body;
      handlers.get(key)(req, {
        status(code) {
          status = code;
          return this;
        },
        json(value) {
          body = JSON.parse(JSON.stringify(value));
        }
      });
      return { status, body };
    }
  };
}

function customerRoutes(totals) {
  return routeFixture('../routes/customers', fixture(totals));
}

function settle(api, body, id = '1') {
  return api.request('POST /customers/:id/settle', {
    params: { id }, body: JSON.parse(JSON.stringify(body))
  });
}

function listCustomers(api) {
  const result = api.request('GET /customers');
  assert.equal(result.status, 200);
  return result.body;
}

function balances(customer) {
  return { settled: customer.totalSettled, due: customer.balance };
}

function checkBalances(api, result, settled, due) {
  assert.equal(result.status, 201);
  const expected = { settled, due };
  assert.deepEqual({
    response: balances(result.body.customer),
    disk: balances(api.persisted().customers[0]),
    freshList: balances(listCustomers(api).customers[0])
  }, { response: expected, disk: expected, freshList: expected });
}

function inspectRejection(api, body, id) {
  const before = api.persisted();
  const result = settle(api, body, id);
  const working = api.working();
  return {
    status: result.status,
    error: typeof result.body.error === 'string' && result.body.error.length > 0,
    customer: isDeepStrictEqual(working.customers, before.customers),
    history: isDeepStrictEqual(working.settlements, before.settlements),
    counter: working.nextSettlementId === before.nextSettlementId,
    audit: isDeepStrictEqual(working.auditLog, before.auditLog),
    persisted: isDeepStrictEqual(api.persisted(), before),
    writes: api.writes.length
  };
}

const rejected = {
  status: 400, error: true, customer: true, history: true, counter: true,
  audit: true, persisted: true, writes: 0
};

test('Regression: bad calendar dates, malformed queries and reversed ranges return HTTP 400', () => {
  const seed = fixture();
  seed.orders = [{ id: 1, date: '15/01/2022' }, { id: 2, date: '29/02/2023' }];
  const api = routeFixture('../routes/orders', seed);
  const cases = {
    impossibleLeapDay: { from: '2023-02-29', to: '2023-02-29' },
    impossibleDay: { to: '2022-04-31' },
    malformed: { from: 'nonsense' },
    reversed: { from: '2022-01-31', to: '2022-01-01' }
  };
  const results = Object.entries(cases).map(([name, query]) => {
    const { status, body } = api.request('GET /orders', { query });
    const error = typeof body?.error === 'string' && body.error.length > 0;
    return { name, status, error, ...(Array.isArray(body) && { ids: body.map(({ id }) => id) }) };
  });
  assert.equal(api.writes.length, 0);
  assert.deepEqual(api.persisted(), seed);
  assert.deepEqual(results, Object.keys(cases).map(name => ({ name, status: 400, error: true })));
});

test('Control: successful order response is an array with unchanged stored date and zero writes', () => {
  const seed = fixture();
  seed.orders = [{ id: 1, date: '29/02/2024' }];
  const api = routeFixture('../routes/orders', seed);
  const query = { from: '2024-02-29', to: '2024-02-29' };
  assert.deepEqual(api.request('GET /orders', { query }), { status: 200, body: seed.orders });
  assert.deepEqual(api.working(), seed);
  assert.deepEqual(api.persisted(), seed);
  assert.equal(api.writes.length, 0);
});

test('Regression: browser payment "500" yields numeric 1700 settled and 732.01 due on fresh read', () => {
  const api = customerRoutes();
  assert.deepEqual(balances(listCustomers(api).customers[0]), { settled: 1200, due: 1232.01 });
  const result = settle(api, { amount: '500' });
  assert.equal(result.body.settlement.amount, 500);
  assert.equal(api.writes.length, 1);
  checkBalances(api, result, 1700, 732.01);
});

const strings = { openingBalance: '450', totalBilled: '1982.01', totalSettled: '1200' };
for (const [name, totals] of [
  ...Object.entries(strings).map(([key, value]) => [key, { [key]: value }]),
  ['all three totals', strings]
]) {
  test('Regression: numeric-string legacy ' + name + ' produces consistent numeric balances', () => {
    const api = customerRoutes(totals);
    const result = settle(api, { amount: 500 });
    checkBalances(api, result, 1700, 732.01);
  });
}

test('Regression: ordinary and trimmed two-decimal payment strings accumulate across fresh reads', () => {
  const api = customerRoutes();
  const first = settle(api, { amount: '12.34' });
  const freshFirst = listCustomers(api).customers[0];
  const second = settle(api, { amount: '  0.56\t' });
  const freshSecond = listCustomers(api).customers[0];
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual({
    amounts: [first.body.settlement.amount, second.body.settlement.amount],
    first: [first.body.customer, api.writes[0].customers[0], freshFirst].map(balances),
    second: [second.body.customer, api.writes[1].customers[0], freshSecond].map(balances)
  }, {
    amounts: [12.34, 0.56],
    first: Array(3).fill({ settled: 1212.34, due: 1219.67 }),
    second: Array(3).fill({ settled: 1212.9, due: 1219.11 })
  });
});

test('Regression: repeated numeric fractional payments leave a two-decimal settled total', () => {
  const api = customerRoutes({ totalSettled: 0 });
  checkBalances(api, settle(api, { amount: 0.1 }), 0.1, 2431.91);
  checkBalances(api, settle(api, { amount: 0.2 }), 0.3, 2431.71);
});

test('Control: numeric decimal and overpayment preserve response shape, history, metadata and audit', (t) => {
  t.mock.method(dates, 'today', () => '15/03/2022');
  const seed = fixture();
  const api = customerRoutes();
  const decimal = settle(api, { amount: 12.34, mode: 'cash', note: 'Synthetic receipt' });
  checkBalances(api, decimal, 1212.34, 1219.67);
  const overpayment = settle(api, { amount: 1300 });
  checkBalances(api, overpayment, 2512.34, -80.33);
  const first = {
    id: 502, customerId: 1, customerName: 'Synthetic account', date: '15/03/2022',
    amount: 12.34, mode: 'cash', note: 'Synthetic receipt'
  };
  const second = { ...first, id: 503, amount: 1300, mode: 'upi', note: 'Khata settlement' };
  assert.deepEqual(decimal.body, {
    ok: true, settlement: first,
    customer: { ...seed.customers[0], totalSettled: 1212.34, balance: 1219.67 }
  });
  assert.deepEqual(overpayment.body, {
    ok: true, settlement: second,
    customer: { ...seed.customers[0], totalSettled: 2512.34, balance: -80.33 }
  });
  const history = [second, first, ...seed.settlements];
  assert.deepEqual(listCustomers(api).settlements, history);
  assert.deepEqual(api.persisted().settlements, history);
  assert.deepEqual(api.writes.map(db => db.nextSettlementId), [503, 504]);
  assert.deepEqual(api.persisted().auditLog, [
    { ts: timestamp, action: 'KHATA_SETTLEMENT', details: 'Synthetic account settled ₹1300 via UPI' },
    { ts: timestamp, action: 'KHATA_SETTLEMENT', details: 'Synthetic account settled ₹12.34 via CASH' },
    ...seed.auditLog
  ]);
});

test('Control: zero, negative, missing, null and empty payments and unknown customers leave no side effects', () => {
  for (const body of [{ amount: 0 }, { amount: -1 }, {}, { amount: null }, { amount: '' }]) {
    assert.deepEqual(inspectRejection(customerRoutes(), body), rejected, JSON.stringify(body));
  }
  assert.deepEqual(inspectRejection(customerRoutes(), { amount: 500 }, '999'), rejected);
});

for (const [name, inputs] of [
  ['malformed and unsupported payment values', ['oops', true, [5], {}]],
  ['hexadecimal and exponent payment strings', ['0x10', '1e2']],
  ['excess-precision and unsafe payment amounts', [1.125, '1.125', Number.MAX_SAFE_INTEGER + 1]]
]) {
  test('Regression: rejects ' + name + ' before mutation or persistence', () => {
    const cases = inputs.map(amount => ({
      amount, ...inspectRejection(customerRoutes(), { amount })
    }));
    assert.deepEqual(cases, inputs.map(amount => ({ amount, ...rejected })));
  });
}

test('Regression: rejects missing, malformed and unsafe required legacy totals without side effects', () => {
  const invalid = [undefined, 'invalid', Number.MAX_SAFE_INTEGER + 1];
  const cases = Object.keys(strings).flatMap(field => invalid.map(value => ({
    field, value,
    ...inspectRejection(customerRoutes({ [field]: value }), { amount: 500 })
  })));
  const expected = Object.keys(strings).flatMap(field => invalid.map(value => ({ field, value, ...rejected })));
  assert.deepEqual(cases, expected);
});

test('Regression: individually safe cent amounts producing unsafe settled totals or balances are rejected', () => {
  // 90 trillion is safe in integer cents. 90.1 trillion exceeds MAX_SAFE_INTEGER cents.
  const cases = [
    { name: 'settled overflow', totals: { totalSettled: 90_000_000_000_000 }, amount: 100_000_000_000 },
    { name: 'balance overflow', totals: {
      openingBalance: 90_000_000_000_000, totalBilled: 100_000_000_000
    }, amount: 500 }
  ];
  assert.deepEqual(cases.map(({ name, totals, amount }) => ({
    name, ...inspectRejection(customerRoutes(totals), { amount })
  })), cases.map(({ name }) => ({ name, ...rejected })));
});

test('Regression: domain rejects nonfinite payments and required totals before any state change', () => {
  const nonfinite = [NaN, Infinity, -Infinity];
  const cases = [
    ...nonfinite.map(amount => ({ field: 'payment', value: amount, totals: {}, amount })),
    ...Object.keys(strings).flatMap(field => nonfinite.map(value => ({
      field, value, totals: { [field]: value }, amount: 500
    })))
  ];
  const observations = cases.map(({ field, value, totals, amount }) => {
    const db = fixture(totals);
    const before = structuredClone(db);
    const response = ledger.recordSettlement(db, 1, amount);
    return {
      field, value, ok: response.ok, error: typeof response.error === 'string',
      unchanged: isDeepStrictEqual(db, before)
    };
  });
  assert.deepEqual(observations, cases.map(({ field, value }) => ({
    field, value, ok: false, error: true, unchanged: true
  })));
});

test('Control: billing enforces the credit limit and cancellation reverses the debit once', () => {
  const db = fixture();
  const before = structuredClone(db);
  assert.equal(ledger.chargeOrderToKhata(db, 1, 20).ok, false);
  assert.deepEqual(db, before);
  assert.equal(ledger.chargeOrderToKhata(db, 1, 17.99).ok, true);
  assert.equal(db.customers[0].totalBilled, 2000);
  assert.equal(db.customers[0].balance, 1250);
  db.products.push({ id: 1, stock: 10, reserved: 4 });
  db.orders.push({ id: 1001, status: 'completed', paymentMode: 'khata',
    customerId: 1, total: 17.99, items: [{ productId: 1, qty: 2 }] });
  assert.equal(orders.cancel(db, 1001, 'Synthetic cancellation').ok, true);
  assert.equal(orders.cancel(db, 1001).ok, false);
  assert.equal(db.orders[0].status, 'cancelled');
  assert.equal(db.products[0].reserved, 2);
  assert.deepEqual(db.customers, [{ ...before.customers[0], balance: 1232.01 }]);
});
