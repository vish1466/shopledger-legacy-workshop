const assert = require('node:assert/strict');
const { test } = require('node:test');
const store = require('../lib/store');
const router = require('../routes/orders');

function fixture(t, secondLine) {
  const original = {
    products: [{ id: 1, stock: 6, reserved: 2 }, { id: 2, stock: 7, reserved: 3 }],
    orders: [{
      id: 2001, status: 'pending', paymentMode: 'khata', customerId: 7, total: 434,
      items: [{ id: 1, qty: 2 }, secondLine]
    }],
    customers: [{ id: 7, openingBalance: 20, totalBilled: 474, totalSettled: 10, balance: 484 }],
    auditLog: [{ action: 'ORDER_CREATED', details: 'Order #2001 created' }]
  };
  const working = structuredClone(original);
  const persisted = structuredClone(original);
  t.mock.method(store, 'read', () => working);
  const write = t.mock.method(store, 'write', (db) => Object.assign(persisted, structuredClone(db)));
  return { original, working, persisted, write };
}

function cancel() {
  return new Promise((resolve, reject) => {
    const response = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        resolve({ status: this.statusCode, body });
        return this;
      }
    };
    router.handle({
      method: 'POST', url: '/orders/2001/cancel', body: { reason: 'Customer request' }
    }, response, (error) => reject(error || new Error('Cancellation route was not handled')));
  });
}

const invalidLines = [
  ['nonnumeric string', { qty: 'bad' }],
  ['negative quantity', { qty: -2 }],
  ['zero', { qty: 0 }],
  ['missing quantity', {}],
  ['null', { qty: null }],
  ['empty string', { qty: '' }],
  ['non-finite quantity', { qty: Infinity }],
  ['fractional number', { qty: 1.5 }],
  ['fractional numeric string', { qty: '1.5' }],
  ['fractional string that would round to a whole number', { qty: '1.00000000000000001' }],
  ['boolean', { qty: true }],
  ['array', { qty: [2] }],
  ['object', { qty: { units: 2 } }],
  ['unsafe integer', { qty: Number.MAX_SAFE_INTEGER + 1 }],
  ['unsafe cumulative stock from repeated lines', { id: '1', qty: Number.MAX_SAFE_INTEGER - 7 }]
];

for (const [label, fields] of invalidLines) {
  test('cancellation rejects ' + label + ' after a valid line without any mutation', async (t) => {
    const { original, working, persisted, write } = fixture(t, { id: 2, ...fields });

    const response = await cancel();

    assert.deepEqual({
      status: response.status,
      physical: working.products.map((product) => product.stock),
      reserved: working.products.map((product) => product.reserved),
      orderStatus: working.orders[0].status,
      hasCancellationMetadata: ['cancelledAt', 'cancelReason'].some((key) => Object.hasOwn(working.orders[0], key)),
      khata: working.customers.map(({ totalBilled, balance }) => [totalBilled, balance]),
      audit: working.auditLog.map(({ action }) => action),
      writes: write.mock.callCount()
    }, {
      status: 400,
      physical: [6, 7],
      reserved: [2, 3],
      orderStatus: 'pending',
      hasCancellationMetadata: false,
      khata: [[474, 484]],
      audit: ['ORDER_CREATED'],
      writes: 0
    });
    assert.equal(typeof response.body.error, 'string');
    assert.ok(response.body.error.trim());
    assert.deepEqual(working, original);
    assert.deepEqual(persisted, original);
  });
}

test('cancellation restores stock for positive whole numbers and numeric strings', async (t) => {
  const { persisted, write } = fixture(t, { id: 2, qty: '2' });

  const response = await cancel();

  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'cancelled');
  assert.deepEqual(persisted.products, [{ id: 1, stock: 8, reserved: 2 }, { id: 2, stock: 9, reserved: 3 }]);
  assert.equal(persisted.customers[0].totalBilled, 40);
  assert.equal(persisted.customers[0].balance, 50);
  assert.deepEqual(persisted.auditLog.map(({ action }) => action), ['ORDER_CANCELLED', 'ORDER_CREATED']);
  assert.equal(write.mock.callCount(), 1);
});
