'use strict';
const crypto = require('node:crypto');

const MAX_AMOUNT = 1_000_000_000_000; // 1e12 paise, keeps every value a safe JS integer

class WalletError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id         TEXT PRIMARY KEY,
  owner      TEXT,
  balance    INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL CHECK (type IN ('deposit','transfer')),
  from_id    TEXT REFERENCES accounts(id),
  to_id      TEXT NOT NULL REFERENCES accounts(id),
  amount     INTEGER NOT NULL CHECK (amount > 0),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response     TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
`;

function checkAmount(amount) {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw new WalletError(400, 'invalid_amount',
      `amount must be a positive integer (paise) up to ${MAX_AMOUNT}`);
  }
}

function checkId(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new WalletError(400, 'invalid_request', `${field} must be a non-empty string`);
  }
}

function createWallet(db) {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);

  const q = {
    insertAccount: db.prepare('INSERT INTO accounts (id, owner, balance, created_at) VALUES (?, ?, 0, ?)'),
    getAccount: db.prepare('SELECT id, owner, balance, created_at FROM accounts WHERE id = ?'),
    credit: db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?'),
    // Guarded debit: the WHERE clause is what enforces "never below zero".
    debit: db.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?'),
    insertLedger: db.prepare(
      'INSERT INTO ledger (id, type, from_id, to_id, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    getKey: db.prepare('SELECT request_hash, response FROM idempotency_keys WHERE key = ?'),
    putKey: db.prepare(
      'INSERT INTO idempotency_keys (key, request_hash, response, created_at) VALUES (?, ?, ?, ?)'),
    totalBalance: db.prepare('SELECT COALESCE(SUM(balance), 0) AS total FROM accounts'),
    totalDeposited: db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM ledger WHERE type = 'deposit'"),
  };

  const now = () => new Date().toISOString();
  const uid = () => crypto.randomUUID();

  function mustGet(id) {
    const row = q.getAccount.get(id);
    if (!row) throw new WalletError(404, 'account_not_found', `account ${id} not found`);
    return row;
  }

  // Runs fn inside one write transaction. If an idempotency key is given, the
  // key and the effect commit together, so a replay can never double-apply.
  // Only successes are stored: a refused request is re-evaluated on retry.
  function run(op, params, key, fn) {
    const hash = crypto.createHash('sha256').update(JSON.stringify([op, params])).digest('hex');
    const body = () => {
      if (key) {
        const row = q.getKey.get(key);
        if (row) {
          if (row.request_hash !== hash) {
            throw new WalletError(422, 'idempotency_key_reuse',
              'this Idempotency-Key was already used with a different request');
          }
          return { ...JSON.parse(row.response), replayed: true };
        }
      }
      const result = fn();
      if (key) q.putKey.run(key, hash, JSON.stringify(result), now());
      return { ...result, replayed: false };
    };
    // BEGIN IMMEDIATE takes the write lock up front. node:sqlite is synchronous,
    // so one request's transaction never interleaves with another's.
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    createAccount({ owner } = {}) {
      if (owner !== undefined && typeof owner !== 'string') {
        throw new WalletError(400, 'invalid_request', 'owner must be a string');
      }
      const id = uid();
      q.insertAccount.run(id, owner ?? null, now());
      return q.getAccount.get(id);
    },

    getAccount(id) {
      return mustGet(id);
    },

    deposit(id, amount, key) {
      checkId(id, 'account id');
      checkAmount(amount);
      return run('deposit', { id, amount }, key, () => {
        mustGet(id);
        q.credit.run(amount, id);
        const txId = uid();
        q.insertLedger.run(txId, 'deposit', null, id, amount, now());
        return { status: 201, body: { id: txId, account: id, amount, balance: mustGet(id).balance } };
      });
    },

    transfer({ from, to, amount }, key) {
      checkId(from, 'from');
      checkId(to, 'to');
      checkAmount(amount);
      if (from === to) {
        throw new WalletError(400, 'same_account', 'cannot transfer to the same account');
      }
      return run('transfer', { from, to, amount }, key, () => {
        mustGet(from);
        mustGet(to);
        const debited = q.debit.run(amount, from, amount);
        if (debited.changes === 0) {
          throw new WalletError(422, 'insufficient_funds', 'balance too low for this transfer');
        }
        q.credit.run(amount, to);
        const txId = uid();
        q.insertLedger.run(txId, 'transfer', from, to, amount, now());
        return {
          status: 201,
          body: {
            id: txId, from, to, amount,
            from_balance: mustGet(from).balance,
            to_balance: mustGet(to).balance,
          },
        };
      });
    },

    // Invariant check: money in the system == money ever deposited.
    audit() {
      const balances = q.totalBalance.get().total;
      const deposited = q.totalDeposited.get().total;
      return { balances, deposited, ok: balances === deposited };
    },
  };
}

module.exports = { createWallet, WalletError, MAX_AMOUNT };
