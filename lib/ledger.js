var dates = require('./dates');

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

function toCents(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // Capture two fractional digits at most. Any remaining digits must be zeros.
  var parts = /^([+-]?)(\d*)(?:\.(\d{0,2})0*)?$/.exec(String(value).trim());
  if (!parts || (!parts[2] && !parts[3])) return null;
  // Form an integer before converting to Number so decimal inputs are never rounded to fit.
  var cents = Number(parts[1] + parts[2] + (parts[3] || '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

function asMoney(cents) {
  if (!Number.isSafeInteger(cents)) return null;
  var amount = cents / 100;
  // A safe cent integer can still lose a cent when represented as a decimal Number.
  return toCents(amount) === cents ? amount : null;
}

function storedCents(value) {
  var exact = toCents(value);
  if (exact !== null || !Number.isFinite(value)) return exact;

  var cents = Math.round(value * 100);
  var amount = asMoney(cents);
  // Stored numbers can accumulate residue over many legacy payments.
  // The 2e-9 floor and 1e-7 cap are both in currency units.
  var tolerance = Math.min(1e-7, Math.max(2e-9, 4 * Number.EPSILON * Math.max(1, Math.abs(value))));
  return amount !== null && Math.abs(value - amount) <= tolerance ? cents : null;
}

function balanceCents(opening, billed, settled) {
  if (opening === null || billed === null || settled === null) return null;
  var charged = opening + billed;
  if (!Number.isSafeInteger(charged)) return null;
  var balance = charged - settled;
  return Number.isSafeInteger(balance) ? balance : null;
}

function customerBalanceCents(customer) {
  return balanceCents(
    storedCents(customer.openingBalance), storedCents(customer.totalBilled), storedCents(customer.totalSettled)
  );
}

function customerBalance(customer) {
  var balance = asMoney(customerBalanceCents(customer));
  if (balance !== null) return balance;

  // Preserve the existing read behavior for records outside the settlement policy.
  return round2((customer.openingBalance || 0) + (customer.totalBilled || 0) - (customer.totalSettled || 0));
}

function findCustomer(db, id) {
  if (!id || !db.customers) return null;
  for (var i = 0; i < db.customers.length; i++) {
    if (db.customers[i].id == id) return db.customers[i];
  }
  return null;
}

exports.findCustomer = findCustomer;

exports.listCustomers = function (db) {
  return (db.customers || []).map(function (c) {
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      type: c.type || 'Retail',
      gstin: c.gstin || '',
      creditLimit: c.creditLimit || 5000,
      openingBalance: c.openingBalance || 0,
      totalBilled: c.totalBilled || 0,
      totalSettled: c.totalSettled || 0,
      balance: customerBalance(c)
    };
  });
};

// Null signals that the dashboard needs its legacy projection and aggregation path.
exports.sumCustomerBalances = function (db) {
  var customers = db.customers || [];
  var total = 0n;
  for (var i = 0; i < customers.length; i++) {
    var cents = customerBalanceCents(customers[i]);
    if (asMoney(cents) === null) return null;
    total += BigInt(cents);
  }
  var limit = BigInt(Number.MAX_SAFE_INTEGER);
  if (total < -limit || total > limit) return null;
  return asMoney(Number(total));
};

// Called when an order is placed with paymentMode === 'khata'
exports.chargeOrderToKhata = function (db, customerId, orderTotal) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: false, error: 'Customer account not found for Khata billing' };

  var currentBalance = round2((c.openingBalance || 0) + (c.totalBilled || 0) - (c.totalSettled || 0));
  var projected = round2(currentBalance + Number(orderTotal));

  if (c.creditLimit && projected > c.creditLimit) {
    return {
      ok: false,
      error: 'Khata credit limit exceeded for ' + c.name + ' (Limit: ₹' + c.creditLimit + ', Projected: ₹' + projected.toFixed(2) + ')'
    };
  }

  c.totalBilled = round2((c.totalBilled || 0) + Number(orderTotal));
  c.balance = round2((c.openingBalance || 0) + c.totalBilled - (c.totalSettled || 0));
  return { ok: true, customer: c };
};

exports.reverseOrderDebit = function (db, customerId, orderTotal) {
  var c = findCustomer(db, customerId);
  if (!c) return;
  c.totalBilled = Math.max(0, round2((c.totalBilled || 0) - Number(orderTotal)));
  c.balance = round2((c.openingBalance || 0) + c.totalBilled - (c.totalSettled || 0));
};

// Records a customer payment settling their outstanding Khata balance
exports.recordSettlement = function (db, customerId, amount, mode, note) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: false, error: 'Customer not found' };

  var paymentCents = toCents(amount);
  var payment = asMoney(paymentCents);
  if (payment === null || payment <= 0) {
    return { ok: false, error: 'Settlement amount must be greater than zero' };
  }

  var opening = storedCents(c.openingBalance);
  var billed = storedCents(c.totalBilled);
  var settled = storedCents(c.totalSettled);
  if (opening === null || billed === null || settled === null) {
    return { ok: false, error: 'Customer ledger totals must be valid, safe monetary amounts' };
  }

  var updatedCents = settled + paymentCents;
  var totalSettled = asMoney(updatedCents);
  var balance = asMoney(balanceCents(opening, billed, updatedCents));
  if (totalSettled === null || balance === null) {
    return { ok: false, error: 'Settlement would exceed safe monetary limits' };
  }

  // Update customer ledger totals
  c.totalSettled = totalSettled;
  c.balance = balance;

  var entry = {
    id: db.nextSettlementId++,
    customerId: c.id,
    customerName: c.name,
    date: dates.today(),
    amount: payment,
    mode: mode || 'upi',
    note: note || 'Khata settlement'
  };

  if (!db.settlements) db.settlements = [];
  db.settlements.unshift(entry);

  return {
    ok: true,
    settlement: entry,
    customer: c
  };
};
