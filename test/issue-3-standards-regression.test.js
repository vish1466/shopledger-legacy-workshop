const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname } = require('node:path');
const { compileFunction } = require('node:vm');
const dates = require('../lib/dates');
const ledger = require('../lib/ledger');
const reports = require('../lib/reports');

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
    products: [], orders: [], nextOrderId: 1001, nextSettlementId: 501,
    customers: [{
      id: 1, name: 'Synthetic account',
      openingBalance: 450, totalBilled: 1982.01, totalSettled: 1200, ...totals
    }],
    settlements: [],
    auditLog: [{ action: 'SYNTHETIC_SEED' }]
  };
}

function routes(seed) {
  let saved = JSON.stringify(seed);
  let working;
  const writes = [];
  class FixedDate extends Date {
    constructor() {
      super(timestamp);
    }
  }
  const store = loadModule('../lib/store', {
    fs: {
      readFileSync: () => saved,
      writeFileSync: (_path, json) => {
        saved = json;
        writes.push(JSON.parse(json));
      }
    }
  }, FixedDate);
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
  loadModule('../routes/customers', { express: { Router: () => router }, '../lib/store': store });

  function request(key, req) {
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
  return {
    writes,
    current: () => working,
    persisted: () => JSON.parse(saved),
    settle: (amount, mode = 'cash', note = 'Synthetic receipt') => request('POST /customers/:id/settle', {
      params: { id: '1' }, body: JSON.parse(JSON.stringify({ amount, mode, note }))
    }),
    list: () => request('GET /customers', {})
  };
}

function assertBalances(api, response, totalSettled, balance) {
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const list = api.list();
  assert.equal(list.status, 200);
  for (const customer of [response.body.customer, api.persisted().customers[0], list.body.customers[0]]) {
    assert.deepEqual({ totalSettled: customer.totalSettled, balance: customer.balance },
      { totalSettled, balance });
  }
  return list.body;
}

function assertRejected(api, amount) {
  const before = api.persisted();
  const response = api.settle(amount);
  assert.equal(response.status, 400, JSON.stringify(response.body));
  assert.match(response.body.error, /\S/);
  assert.deepEqual(api.current(), before);
  assert.deepEqual(api.persisted(), before);
  assert.equal(api.writes.length, 0);
}

test('Regression: a new cent settles against the persisted total from two baseline numeric payments', (t) => {
  t.mock.method(dates, 'today', () => '15/03/2022');
  const seed = fixture({ totalSettled: 0 });
  for (const [amount, date] of [[0.1, '13/03/2022'], [0.2, '14/03/2022']]) {
    // Replay the baseline ledger's addition and prepend the corresponding history.
    seed.customers[0].totalSettled += amount;
    seed.settlements.unshift({
      id: seed.nextSettlementId++, customerId: 1, customerName: 'Synthetic account',
      date, amount, mode: 'cash', note: 'Synthetic legacy payment'
    });
  }
  assert.equal(seed.customers[0].totalSettled, 0.30000000000000004);
  const api = routes(seed);
  assert.equal(api.persisted().customers[0].totalSettled, 0.30000000000000004);

  const response = api.settle(0.01);
  const listed = assertBalances(api, response, 0.31, 2431.70);
  const settlement = {
    id: 503, customerId: 1, customerName: 'Synthetic account', date: '15/03/2022',
    amount: 0.01, mode: 'cash', note: 'Synthetic receipt'
  };
  assert.equal(response.body.ok, true);
  assert.deepEqual(response.body.settlement, settlement);
  assert.deepEqual(api.persisted().settlements, [settlement, ...seed.settlements]);
  assert.deepEqual(listed.settlements, [settlement, ...seed.settlements]);
  assert.equal(api.persisted().nextSettlementId, 504);
  assert.deepEqual(api.persisted().auditLog, [
    { ts: timestamp, action: 'KHATA_SETTLEMENT', details: 'Synthetic account settled ₹0.01 via CASH' },
    ...seed.auditLog
  ]);
  assert.equal(api.writes.length, 1);
});

for (const field of ['openingBalance', 'totalBilled']) {
  test('Regression: stored numeric addition residue is accepted in ' + field, () => {
    const totals = { openingBalance: 0.2, totalBilled: 0.2, [field]: 0.1 + 0.2, totalSettled: 0 };
    const api = routes(fixture(totals));
    assertBalances(api, api.settle(0.01), 0.01, 0.49);
  });
}

for (const amount of ['12.340', '12.34000']) {
  test('Regression: accepts exact-cent payment string ' + amount, () => {
    const api = routes(fixture());
    const response = api.settle(amount);
    assertBalances(api, response, 1212.34, 1219.67);
    assert.equal(response.body.settlement.amount, 12.34);
  });
}

for (const [field, value] of [
  ['openingBalance', '450.000'], ['totalBilled', '1982.01000'], ['totalSettled', '1200.000']
]) {
  test('Regression: accepts a padded stored decimal in ' + field, () => {
    const api = routes(fixture({ [field]: value }));
    assertBalances(api, api.settle(500), 1700, 732.01);
  });
}

test('Control: invalid payments, including incoming numeric residue, reject without side effects', () => {
  for (const amount of ['1.125', '12.34001', '0x10', '1e2', true, [5], {}, null,
    0.1 + 0.2, Number.MAX_SAFE_INTEGER + 1]) {
    assertRejected(routes(fixture()), amount);
  }
});

test('Control: excessive precision, malformed and unsafe stored totals reject without side effects', () => {
  for (const field of ['openingBalance', 'totalBilled', 'totalSettled']) {
    for (const value of [1.125, '12.34001', 'invalid', Number.MAX_SAFE_INTEGER + 1]) {
      assertRejected(routes(fixture({ [field]: value })), 0.01);
    }
  }
});

test('Control: non-finite payments and stored totals reject in the domain without mutation', () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    const cases = [
      [fixture(), value],
      ...['openingBalance', 'totalBilled', 'totalSettled'].map(field => [fixture({ [field]: value }), 0.01])
    ];
    for (const [db, amount] of cases) {
      const before = structuredClone(db);
      const result = ledger.recordSettlement(db, 1, amount);
      assert.equal(result.ok, false);
      assert.match(result.error, /\S/);
      assert.deepEqual(db, before);
    }
  }
});

test('Regression: dashboard preserves the exact balance after a cent settlement at a large magnitude', () => {
  const expected = 40000000000000.02;
  const api = routes(fixture({ openingBalance: 40000000000000.03, totalBilled: 0, totalSettled: 0 }));
  assertBalances(api, api.settle(0.01), 0.01, expected);
  assert.equal(reports.getDashboardSummary(api.persisted()).totalKhataReceivable, expected);
});

test('Control: dashboard combines ordinary balances and an overpayment and preserves unrelated metrics', () => {
  const seed = fixture({ openingBalance: 1, totalBilled: 0, totalSettled: 0 });
  seed.customers.push({ id: 2, openingBalance: 0.2, totalBilled: 0.3, totalSettled: 0 });
  seed.products.push({ id: 1, stock: 5, price: 2 });
  seed.orders.push({ id: 1001, status: 'completed', total: 11, tax: 1, discount: 2, subtotal: 12, items: [] });
  const api = routes(seed);
  assertBalances(api, api.settle(1.25), 1.25, -0.25);
  const { totalKhataReceivable, ...other } = reports.getDashboardSummary(api.persisted());
  assert.equal(totalKhataReceivable, 0.25);
  assert.deepEqual(other, {
    grossRevenue: 11, totalTaxCollected: 1, totalDiscountGiven: 2,
    totalOrders: 1, activeOrdersCount: 1, pendingCount: 0, cancelledCount: 0,
    inventory: { totalSkus: 1, outOfStockCount: 0, lowStockCount: 1, totalValuation: 10 },
    reconciliationMismatchCount: 1, reconciliationTotalDelta: 11
  });
});

test('Control: dashboard sums multiple large balances when the aggregate is representable', () => {
  const seed = fixture({ openingBalance: 40000000000000, totalBilled: 0, totalSettled: 0 });
  seed.customers.push({ id: 2, openingBalance: 20000000000000.25, totalBilled: 0, totalSettled: 0 });
  assert.equal(reports.getDashboardSummary(seed).totalKhataReceivable, 60000000000000.25);
});
