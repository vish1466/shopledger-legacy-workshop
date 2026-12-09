const assert = require('node:assert/strict');
const { test } = require('node:test');
const inventory = require('../lib/inventory');
const store = require('../lib/store');
const router = require('../routes/orders');

function fixture(t) {
  const db = {
    products: [
      { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 100, stock: 8, reserved: 3 },
      { id: 2, sku: 'OIL', name: 'Oil', hsn: '1512', price: 200, stock: 6, reserved: 1 },
      { id: 3, sku: 'TEA', name: 'Tea', hsn: '0902', price: 50, stock: 2, reserved: 2 },
      { id: 4, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 300, stock: 1, reserved: 0 }
    ],
    customers: [
      { id: 7, name: 'Test customer', openingBalance: 25, totalBilled: 40, totalSettled: 15, balance: 50 }
    ],
    orders: [],
    auditLog: [],
    nextOrderId: 1001
  };
  // Each request reads a fresh snapshot, so only a write commits its changes.
  const read = t.mock.method(store, 'read', () => structuredClone(db));
  const write = t.mock.method(store, 'write', (updated) => Object.assign(db, structuredClone(updated)));
  return { db, read, write };
}

function post(url, body) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      }
    };
    router.handle({ method: 'POST', url, body }, res, (error) => {
      reject(error || new Error('No route handled POST ' + url));
    });
  });
}

function stockLevels(db) {
  return db.products.map(({ stock, reserved }) => [stock, reserved]);
}

test('sellable stock subtracts wholesale reservations and floors the result at zero', () => {
  assert.equal(inventory.getSellableStock({ stock: 8, reserved: 3 }), 5);
  assert.equal(inventory.getSellableStock({ stock: 1, reserved: 0 }), 1);
  assert.equal(inventory.getSellableStock({ stock: 2, reserved: 2 }), 0);
  assert.equal(inventory.getSellableStock({ stock: 1, reserved: 3 }), 0);
});

test('checkout below sellable stock deducts physical units and preserves wholesale reservations', async (t) => {
  const { db, write } = fixture(t);
  const response = await post('/orders', { items: [{ id: 1, qty: 4 }] });

  assert.equal(response.status, 201);
  assert.equal(response.body.status, 'completed');
  assert.deepEqual(db.orders[0].items, [
    { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 100, qty: 4 }
  ]);
  assert.deepEqual(stockLevels(db), [[4, 3], [6, 1], [2, 2], [1, 0]]);
  assert.equal(inventory.getSellableStock(db.products[0]), 1);
  assert.equal(write.mock.callCount(), 1);
});

for (const { name, id, qty, productIndex, reserved } of [
  { name: 'checkout accepts exactly the sellable stock with reservations', id: 1, qty: 5, productIndex: 0, reserved: 3 },
  { name: 'checkout accepts the last sellable unit without reservations', id: 4, qty: 1, productIndex: 3, reserved: 0 }
]) {
  test(name, async (t) => {
    const { db, write } = fixture(t);
    const response = await post('/orders', { items: [{ id, qty }] });

    assert.equal(response.status, 201);
    assert.equal(write.mock.callCount(), 1);
    assert.deepEqual(stockLevels(db)[productIndex], [reserved, reserved]);
    assert.equal(inventory.getSellableStock(db.products[productIndex]), 0);
  });
}

const rejectedCheckouts = [
  { name: 'checkout rejects a quantity above sellable stock', id: 1, qty: 6, product: 'Rice', sellable: 5 },
  { name: 'checkout rejects a positive quantity when sellable stock is zero', id: 3, qty: 1, product: 'Tea', sellable: 0 }
];

for (const { name, id, qty, product, sellable } of rejectedCheckouts) {
  test(name, async (t) => {
    const { db, read, write } = fixture(t);
    const before = structuredClone(db);
    const response = await post('/orders', {
      items: [{ id, qty }], paymentMode: 'khata', customerId: 7
    });

    assert.deepEqual(response, {
      status: 409,
      body: { error: product + ' is out of stock (' + sellable + ' sellable available)' }
    });
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(read.mock.calls[0].result, before);
    assert.deepEqual(db, before);
  });
}

test('duplicate lines totaling exactly the sellable stock are accepted and stored separately', async (t) => {
  const { db } = fixture(t);
  const response = await post('/orders', { items: [{ id: 1, qty: 2 }, { id: '1', qty: '3.8' }] });

  assert.equal(response.status, 201);
  assert.deepEqual(db.orders[0].items.map(({ id, qty }) => ({ id, qty })), [
    { id: 1, qty: 2 }, { id: 1, qty: 3 }
  ]);
  assert.deepEqual(stockLevels(db)[0], [3, 3]);
  assert.equal(inventory.getSellableStock(db.products[0]), 0);
});

test('duplicate lines above combined sellable stock are rejected without mutation', async (t) => {
  const { db, read, write } = fixture(t);
  const before = structuredClone(db);
  const response = await post('/orders', { items: [{ id: 1, qty: 3 }, { id: '1', qty: '3' }] });

  assert.deepEqual(response, {
    status: 409,
    body: { error: 'Rice is out of stock (5 sellable available)' }
  });
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(read.mock.calls[0].result, before);
  assert.deepEqual(db, before);
});

for (const status of ['pending', 'completed']) {
  test('cancelling a ' + status + ' checkout restores both sold products', async (t) => {
    const { db } = fixture(t);
    const checkout = await post('/orders', {
      status, items: [{ id: 1, qty: 2 }, { id: 2, qty: 3 }]
    });
    assert.equal(checkout.status, 201);
    assert.equal(checkout.body.status, status);
    assert.deepEqual(checkout.body.items.map(({ id, qty }) => ({ id, qty })), [
      { id: 1, qty: 2 }, { id: 2, qty: 3 }
    ]);
    assert.ok(checkout.body.items.every((item) => !Object.hasOwn(item, 'productId')));
    const afterCheckout = [[6, 3], [3, 1], [2, 2], [1, 0]];
    assert.deepEqual(stockLevels(db), afterCheckout);

    const cancellation = await post('/orders/' + checkout.body.id + '/cancel', {});

    assert.equal(cancellation.status, 200);
    assert.equal(cancellation.body.status, 'cancelled');
    assert.deepEqual(stockLevels(db), [[8, 3], [6, 1], [2, 2], [1, 0]]);
    assert.equal(inventory.getSellableStock(db.products[0]), 5);
    assert.equal(inventory.getSellableStock(db.products[1]), 5);
  });
}

test('CURRENT BEHAVIOUR: cancelling synthetic productId lines reduces reservations with a zero floor', async (t) => {
  const { db } = fixture(t);
  // Exercises the release lookup without making a claim about historical orders.
  db.orders.push({
    id: 99, status: 'pending', paymentMode: 'cash',
    items: [{ productId: 1, qty: 2 }, { productId: 2, qty: 2 }]
  });

  const cancellation = await post('/orders/99/cancel', {});

  assert.equal(cancellation.status, 200);
  assert.deepEqual(stockLevels(db), [[8, 1], [6, 0], [2, 2], [1, 0]]);
});

test('cancellation records status, reason, date, Khata reversal and audit once', async (t) => {
  const { db, read, write } = fixture(t);
  const customerBeforeCheckout = structuredClone(db.customers[0]);
  const checkout = await post('/orders', {
    status: 'pending', items: [{ id: 1, qty: 2 }], paymentMode: 'khata', customerId: 7
  });
  assert.equal(checkout.status, 201);
  assert.equal(db.customers[0].totalBilled, customerBeforeCheckout.totalBilled + checkout.body.total);
  assert.equal(db.customers[0].balance, customerBeforeCheckout.balance + checkout.body.total);

  const cancelPath = '/orders/' + checkout.body.id + '/cancel';
  const cancellation = await post(cancelPath, { reason: 'Customer requested cancellation' });

  assert.equal(cancellation.status, 200);
  assert.equal(cancellation.body.status, 'cancelled');
  assert.equal(cancellation.body.cancelReason, 'Customer requested cancellation');
  assert.match(cancellation.body.cancelledAt, /^\d{2}\/\d{2}\/\d{4}$/);
  assert.deepEqual(db.orders[0], cancellation.body);
  assert.deepEqual(db.customers[0], customerBeforeCheckout);
  assert.deepEqual(db.auditLog.map(({ action, details }) => ({ action, details })), [
    { action: 'ORDER_CANCELLED', details: 'Order #' + checkout.body.id + ' cancelled' },
    { action: 'ORDER_CREATED', details: 'Order #' + checkout.body.id + ' (Test customer) ₹' + checkout.body.total.toFixed(2) }
  ]);
  assert.ok(db.auditLog.every(({ ts }) => Number.isFinite(Date.parse(ts))));
  assert.equal(write.mock.callCount(), 2);

  const beforeRepeat = structuredClone(db);
  const repeat = await post(cancelPath, { reason: 'Second attempt' });
  assert.deepEqual(repeat, {
    status: 400,
    body: { error: 'Order #' + checkout.body.id + ' is already cancelled' }
  });
  assert.equal(write.mock.callCount(), 2);
  assert.deepEqual(read.mock.calls[2].result, beforeRepeat);
  assert.deepEqual(db, beforeRepeat);
});

test('cancellation without an explicit reason records the order desk default', async (t) => {
  const { db } = fixture(t);
  const checkout = await post('/orders', { items: [{ id: 1, qty: 1 }] });
  assert.equal(checkout.status, 201);

  const cancellation = await post('/orders/' + checkout.body.id + '/cancel', {});

  assert.equal(cancellation.status, 200);
  assert.equal(db.orders[0].cancelReason, 'Cancelled from order desk');
});
