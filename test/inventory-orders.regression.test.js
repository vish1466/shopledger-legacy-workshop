const assert = require('node:assert/strict');
const { test } = require('node:test');
const dates = require('../lib/dates');
const inventory = require('../lib/inventory');
const store = require('../lib/store');
const router = require('../routes/orders');

function fixture(t) {
  const db = {
    products: [
      { id: 1, sku: 'DRY-001', name: 'A2 Gir Cow Ghee 500ml', hsn: '0405', price: 100, stock: 1, reserved: 0 },
      { id: 2, sku: 'SPC-001', name: 'Byadgi Kashmiri Chilli Powder 500g', hsn: '0904', price: 100, stock: 4, reserved: 3 },
      { id: 3, sku: 'DUP', name: 'Duplicate Rice', hsn: '1006', price: 100, stock: 8, reserved: 3 },
      { id: 4, sku: 'GHEE-C', name: 'Fixture Ghee', hsn: '0405', price: 100, stock: 8, reserved: 2 },
      { id: 5, sku: 'OIL-C', name: 'Fixture Sunflower Oil', hsn: '1512', price: 100, stock: 9, reserved: 3 },
      { id: 6, sku: 'HELD', name: 'Fully reserved rice', hsn: '1006', price: 100, stock: 2, reserved: 2 }
    ],
    customers: [{ id: 7, name: 'Fixture Khata', openingBalance: 20, totalBilled: 40, totalSettled: 10, balance: 50, creditLimit: 5000 }],
    orders: [],
    auditLog: [],
    nextOrderId: 2001
  };
  // Simulate fresh reads and committed writes while leaving appendAudit real.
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

function stockFor(db, sku) {
  const product = db.products.find((entry) => entry.sku === sku);
  return {
    physical: product.stock,
    reserved: product.reserved,
    sellable: inventory.getSellableStock(product)
  };
}

for (const { sku, id, physical, reserved } of [
  { sku: 'DRY-001', id: 1, physical: 1, reserved: 0 },
  { sku: 'SPC-001', id: 2, physical: 4, reserved: 3 }
]) {
  test(sku + ' can sell its final sellable unit', async (t) => {
    const { db, write } = fixture(t);
    assert.deepEqual(stockFor(db, sku), { physical, reserved, sellable: 1 });

    const response = await post('/orders', { items: [{ id, qty: 1 }] });

    assert.equal(response.status, 201, sku + ' final-unit checkout should return 201');
    assert.equal(write.mock.callCount(), 1);
    assert.deepEqual(stockFor(db, sku), { physical: physical - 1, reserved, sellable: 0 });
    assert.deepEqual(db.orders[0].items.map((item) => [item.id, item.qty]), [[id, 1]]);
  });
}

for (const { label, items } of [
  { label: 'above-sellable single line', items: [{ id: 2, qty: 2 }] },
  { label: 'positive quantity with zero sellable units', items: [{ id: 6, qty: 1 }] },
  { label: 'duplicate lines totaling six of five sellable units', items: [{ id: 3, qty: 3 }, { id: '3', qty: '3' }] }
]) {
  test('checkout rejects ' + label + ' without mutation', async (t) => {
    const { db, read, write } = fixture(t);
    const before = structuredClone(db);

    const response = await post('/orders', { items, paymentMode: 'khata', customerId: 7 });

    assert.equal(response.status, 409, label + ' should return 409');
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(read.mock.calls[0].result, before);
    assert.deepEqual(db, before);
  });
}

test('duplicates totaling exactly the normalized sellable quantity keep separate order lines', async (t) => {
  const { db } = fixture(t);
  const response = await post('/orders', {
    items: [{ id: 3, qty: 2 }, { id: '3', qty: '3.8' }]
  });

  assert.equal(response.status, 201);
  const catalogFields = { id: 3, sku: 'DUP', name: 'Duplicate Rice', hsn: '1006', price: 100 };
  const expectedLines = [{ ...catalogFields, qty: 2 }, { ...catalogFields, qty: 3 }];
  assert.deepEqual(response.body.items, expectedLines);
  assert.deepEqual(db.orders[0].items, expectedLines);
  assert.deepEqual(stockFor(db, 'DUP'), { physical: 3, reserved: 3, sellable: 0 });
});

const standardLines = [{ id: 4, qty: 2 }, { id: 5, qty: 2 }];
for (const { label, status, items } of [
  { label: 'a pending multi-item order', status: 'pending', items: standardLines },
  { label: 'a completed multi-item order', status: 'completed', items: standardLines },
  { label: 'an order with repeated product lines', status: 'pending', items: [{ id: 4, qty: 1 }, { id: '4', qty: 1 }, { id: 5, qty: 2 }] }
]) {
  test('cancelling ' + label + ' restores all sold units exactly once', async (t) => {
    const { db, read, write } = fixture(t);
    const cancelledAt = '08/12/2026';
    const cancelReason = 'Customer requested cancellation';
    t.mock.method(dates, 'today', () => cancelledAt);
    const customerBefore = structuredClone(db.customers[0]);
    const stock = () => [stockFor(db, 'GHEE-C'), stockFor(db, 'OIL-C')];
    const before = stock();
    assert.deepEqual(before, [
      { physical: 8, reserved: 2, sellable: 6 },
      { physical: 9, reserved: 3, sellable: 6 }
    ]);

    const checkout = await post('/orders', { items, status, paymentMode: 'khata', customerId: 7 });
    assert.equal(checkout.status, 201);
    assert.equal(checkout.body.status, status);
    assert.deepEqual(checkout.body.items.map((item) => [item.id, item.qty]),
      items.map((item) => [Number(item.id), item.qty]));
    assert.deepEqual(stock(), [
      { physical: 6, reserved: 2, sellable: 4 },
      { physical: 7, reserved: 3, sellable: 4 }
    ]);
    assert.equal(db.customers[0].totalBilled, 474);
    assert.equal(db.customers[0].balance, 484);

    const orderId = checkout.body.id;
    const cancelPath = '/orders/' + orderId + '/cancel';
    const cancel = await post(cancelPath, { reason: cancelReason });
    assert.equal(cancel.status, 200);
    assert.deepEqual(cancel.body, { ...checkout.body, status: 'cancelled', cancelledAt, cancelReason });
    assert.deepEqual(db.orders[0], cancel.body);
    assert.deepEqual(db.customers[0], customerBefore);
    assert.deepEqual(db.auditLog.map(({ action, details }) => [action, details]), [
      ['ORDER_CANCELLED', 'Order #' + orderId + ' cancelled'],
      ['ORDER_CREATED', 'Order #' + orderId + ' (Fixture Khata) ₹434.00']
    ]);
    assert.ok(db.auditLog.every(({ ts }) => Number.isFinite(Date.parse(ts))));
    assert.equal(write.mock.callCount(), 2);

    const afterCancellation = structuredClone(db);
    const restoredStock = stock();
    const repeat = await post(cancelPath, { reason: 'Second attempt' });
    assert.deepEqual(repeat, { status: 400, body: { error: 'Order #' + orderId + ' is already cancelled' } });
    assert.equal(write.mock.callCount(), 2);
    assert.deepEqual(read.mock.calls[2].result, afterCancellation);
    assert.deepEqual(db, afterCancellation);
    assert.deepEqual(restoredStock, before, 'physical and sellable stock should be restored with reservations preserved');
  });
}
