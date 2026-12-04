'use strict';

// crypto is used for generating UUIDs and hashing
const crypto = require('node:crypto');

// MAX_AMOUNT is the maximum allowed amount for deposits and transfers (in paise)
const MAX_AMOUNT = 1_000_000_000_000;

//maximum balance is set to the maximum safe integer in JavaScript
const MAX_BALANCE = Number.MAX_SAFE_INTEGER;

//walletError is a custom error class that extends the built-in Error class. It includes additional properties for HTTP status code and error code.
class WalletError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}


//schema defines the structure of the SQLite database, including tables for accounts, ledger entries, and idempotency keys. It ensures data integrity through constraints and relationships between tables.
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

//checkAmount validates that the amount is a positive integer and does not exceed MAX_AMOUNT. If the validation fails, it throws a WalletError with an appropriate message.
function checkAmount(amount) {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw new WalletError(400, 'invalid_amount',
      `amount must be a positive integer (paise) up to ${MAX_AMOUNT}`);
  }
}

//checkId validates that the provided value is a non-empty string. If the validation fails, it throws a WalletError with an appropriate message.
function checkId(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new WalletError(400, 'invalid_request', `${field} must be a non-empty string`);
  }
}

//createWallet initializes the wallet system with the provided SQLite database. It sets up the necessary tables and prepares SQL statements for various operations like creating accounts, depositing funds, transferring funds, and auditing the system. It also provides methods for handling idempotency keys to prevent duplicate processing of requests.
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
    auditAmounts: db.prepare(`
      SELECT 'balance' AS kind, balance AS amount FROM accounts
      UNION ALL
      SELECT 'deposit', amount FROM ledger WHERE type = 'deposit'
    `),
  };

  //setReadBigInts is called on the auditAmounts prepared statement to ensure that large integer values are read as BigInt instead of Number, preventing potential precision loss for very large amounts.
  q.auditAmounts.setReadBigInts(true);

  const now = () => new Date().toISOString();
  const uid = () => crypto.randomUUID();

  //mustGet retrieves an account by its ID. If the account does not exist, it throws a WalletError indicating that the account was not found.
  function mustGet(id) {
    const row = q.getAccount.get(id);
    if (!row) throw new WalletError(404, 'account_not_found', `account ${id} not found`);
    return row;
  }

  //credit adds the specified amount to the account's balance. It checks if the new balance would exceed MAX_BALANCE and throws a WalletError if it does. Otherwise, it updates the account's balance in the database.
  function credit(account, amount) {
    if (amount > MAX_BALANCE - account.balance) {
      throw new WalletError(422, 'balance_limit_exceeded', 'credit would exceed the account balance limit');
    }
    q.credit.run(amount, account.id);
  }

  // Runs fn inside one write transaction. If an idempotency key is given, the
  // key and the effect commit together, so a replay can never double-apply.
  // Only successes are stored: a refused request is re-evaluated on retry.

  //op is a string representing the operation being performed (e.g., 'deposit' or 'transfer'). params is an object containing the parameters for the operation. key is an optional idempotency key used to prevent duplicate processing of requests. fn is a function that performs the actual operation and returns the result.
  function run(op, params, key, fn) {
    //hash is generated by creating a SHA-256 hash of the JSON stringified array containing the operation and its parameters. This hash is used to ensure that the same request with the same parameters produces the same result, allowing for idempotent behavior when using idempotency keys.
    const hash = crypto.createHash('sha256').update(JSON.stringify([op, params])).digest('hex');
    const body = () => {
      if (key) {
        const row = q.getKey.get(key);
        if (row) {
          if (row.request_hash !== hash) {
            throw new WalletError(422, 'idempotency_key_reuse',
              'this Idempotency-Key was already used with a different request');
          }

          // If the request hash matches, it means the same operation with the same parameters has already been processed with this idempotency key. In this case, the stored response is returned, and a flag indicating that this is a replayed request is set to true. This allows the client to know that the response is from a previous request and not a new operation.
          return { ...JSON.parse(row.response), replayed: true };
        }
      }

      // If the idempotency key is not provided or if it is a new key, the actual operation is executed by calling the fn function. The result of the operation is then stored in the database along with the idempotency key and the request hash. The current timestamp is also recorded. Finally, the result of the operation is returned with a flag indicating that this is not a replayed request.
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
    //createAccount creates a new account with an optional owner name. It generates a unique ID for the account, inserts it into the database, and returns the account details. If the owner is provided, it must be a string; otherwise, a WalletError is thrown.
    createAccount({ owner } = {}) {
      if (owner !== undefined && typeof owner !== 'string') {
        throw new WalletError(400, 'invalid_request', 'owner must be a string');
      }
      const id = uid();
      q.insertAccount.run(id, owner ?? null, now());
      return q.getAccount.get(id);
    },

    //getAccount retrieves an account by its ID. If the account does not exist, it throws a WalletError indicating that the account was not found.
    getAccount(id) {
      return mustGet(id);
    },

    //deposit adds the specified amount to the account's balance. It validates the account ID and amount, then updates the account's balance in the database.
    deposit(id, amount, key) {
      checkId(id, 'account id');
      checkAmount(amount);
      return run('deposit', { id, amount }, key, () => {
        credit(mustGet(id), amount);
        const txId = uid();
        q.insertLedger.run(txId, 'deposit', null, id, amount, now());
        return { status: 201, body: { id: txId, account: id, amount, balance: mustGet(id).balance } };
      });
    },

    //transfer moves the specified amount from one account to another. It validates the source and destination account IDs, the amount, and ensures that the source and destination are not the same. It checks for sufficient funds in the source account and updates both accounts' balances in the database. If successful, it records the transfer in the ledger and returns the transaction details.
    transfer({ from, to, amount }, key) {
      checkId(from, 'from');
      checkId(to, 'to');
      checkAmount(amount);
      if (from === to) {
        throw new WalletError(400, 'same_account', 'cannot transfer to the same account');
      }
      return run('transfer', { from, to, amount }, key, () => {
        mustGet(from);
        const recipient = mustGet(to);
        const debited = q.debit.run(amount, from, amount);
        if (debited.changes === 0) {
          throw new WalletError(422, 'insufficient_funds', 'balance too low for this transfer');
        }
        credit(recipient, amount);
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
      // Read both sets of amounts from the same SQLite snapshot.
      let balances = 0n;
      let deposited = 0n;
      //iterate over the results of the auditAmounts prepared statement, which retrieves both the current balances of all accounts and the total amount ever deposited. It sums up the balances and deposited amounts separately.
      for (const { kind, amount } of q.auditAmounts.iterate()) {
        if (kind === 'balance') balances += amount;
        else deposited += amount;
      }
      const jsonValue = (total) => total <= BigInt(MAX_BALANCE) ? Number(total) : total.toString();
      return { balances: jsonValue(balances), deposited: jsonValue(deposited), ok: balances === deposited };
    },
  };
}

//module.exports exports the createWallet function, WalletError class, and MAX_AMOUNT constant for use in other modules.
module.exports = { createWallet, WalletError, MAX_AMOUNT };
