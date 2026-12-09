var dates = require('./dates');
var inventory = require('./inventory');
var ledger = require('./ledger');

exports.add = function (db, orderData) {
  var order = {
    id: db.nextOrderId++,
    date: orderData.date || dates.today(),
    customer: orderData.customer || 'Walk-in',
    customerId: orderData.customerId || null,
    paymentMode: orderData.paymentMode || 'cash',
    status: orderData.status || 'completed',
    items: orderData.items || [],
    coupon: orderData.coupon || '',
    subtotal: orderData.subtotal,
    discount: orderData.discount,
    tax: orderData.tax,
    total: orderData.total
  };

  db.orders.push(order);
  return order;
};

exports.get = function (db, id) {
  for (var i = 0; i < db.orders.length; i++) {
    if (db.orders[i].id == id) return db.orders[i];
  }
  return null;
};

// Added Aug 2021 (Rohit): cancel an order and release its inventory
exports.cancel = function (db, id, reason) {
  var order = exports.get(db, id);
  if (!order) return { ok: false, error: 'Order not found' };
  if (order.status === 'cancelled') {
    return { ok: false, error: 'Order #' + order.id + ' is already cancelled' };
  }

  order.status = 'cancelled';
  order.cancelledAt = dates.today();
  order.cancelReason = reason || 'Cancelled by operator';

  // Return items to stock
  inventory.release(db.products, order.items);

  // If billed to customer khata, reverse the debit on their credit account
  if (order.paymentMode === 'khata' && order.customerId) {
    ledger.reverseOrderDebit(db, order.customerId, order.total);
  }

  return { ok: true, order: order };
};

class DateRangeError extends Error {}
exports.DateRangeError = DateRangeError;

function dateBound(value, label) {
  if (value === undefined || value === '') return null;
  var key = dates.calendarKey(value, true);
  if (key === null) throw new DateRangeError('Invalid ' + label + ' date');
  return key;
}

// Lists orders with optional search, status, and date range filters (newest first)
exports.list = function (db, filters) {
  var opts = filters || {};
  var fromKey = dateBound(opts.from, 'From');
  var toKey = dateBound(opts.to, 'To');
  if (fromKey !== null && toKey !== null && fromKey > toKey) {
    throw new DateRangeError('From date must be on or before To date');
  }
  var list = db.orders.slice();

  if (opts.status && opts.status !== 'all') {
    list = list.filter(function (o) {
      return (o.status || 'completed') === opts.status;
    });
  }

  if (opts.search) {
    var q = String(opts.search).toLowerCase().trim();
    list = list.filter(function (o) {
      var idMatch = String(o.id).indexOf(q) !== -1;
      var custMatch = String(o.customer || 'Walk-in').toLowerCase().indexOf(q) !== -1;
      var couponMatch = String(o.coupon || '').toLowerCase().indexOf(q) !== -1;
      return idMatch || custMatch || couponMatch;
    });
  }

  var dated = list.map(function (order) {
    return { order: order, key: dates.calendarKey(order.date) };
  });
  if (fromKey !== null || toKey !== null) {
    dated = dated.filter(function (entry) {
      return entry.key !== null &&
        (fromKey === null || entry.key >= fromKey) &&
        (toKey === null || entry.key <= toKey);
    });
  }

  // Calendar keys are positive. Equal keys retain input order in the stable sort.
  return dated.sort(function (a, b) {
    return (b.key || 0) - (a.key || 0);
  }).map(function (entry) {
    return entry.order;
  });
};
