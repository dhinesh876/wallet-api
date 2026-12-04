'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createWallet } = require('../src/wallet');
const { createApp } = require('../src/app');

// Create a wallet backed by an in-memory SQLite database for testing.
const memWallet = () => createWallet(new DatabaseSync(':memory:'));

// Helper to run a test with a temporary HTTP server for the wallet API.
async function withServer(wallet, fn) {
  const server = createApp(wallet).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  try { await fn(call); } finally { server.close(); }
}

test('transfer that works moves money and conserves the total', () => {
  const w = memWallet();
  const a = w.createAccount({ owner: 'a' });
  const b = w.createAccount({ owner: 'b' });
  w.deposit(a.id, 10_000);
  const r = w.transfer({ from: a.id, to: b.id, amount: 2_500 });
  assert.equal(r.status, 201);
  assert.equal(w.getAccount(a.id).balance, 7_500);
  assert.equal(w.getAccount(b.id).balance, 2_500);
  assert.ok(w.audit().ok);
});

test('transfer that would go below zero is refused and changes nothing', () => {
  const w = memWallet();
  const a = w.createAccount();
  const b = w.createAccount();
  w.deposit(a.id, 1_000);
  assert.throws(
    () => w.transfer({ from: a.id, to: b.id, amount: 1_001 }),
    (e) => e.status === 422 && e.code === 'insufficient_funds',
  );
  assert.equal(w.getAccount(a.id).balance, 1_000);
  assert.equal(w.getAccount(b.id).balance, 0);
});

test('rejects bad amounts, unknown accounts, self-transfer', () => {
  const w = memWallet();
  const a = w.createAccount();
  const b = w.createAccount();
  for (const amount of [0, -5, 1.5, '10', null]) {
    assert.throws(() => w.deposit(a.id, amount), (e) => e.code === 'invalid_amount');
  }
  assert.throws(() => w.deposit('nope', 100), (e) => e.status === 404);
  assert.throws(() => w.transfer({ from: a.id, to: a.id, amount: 1 }), (e) => e.code === 'same_account');
  assert.throws(() => w.transfer({ from: a.id, to: 'nope', amount: 1 }), (e) => e.status === 404);
  assert.equal(w.getAccount(b.id).balance, 0);
});

test('idempotency key: replay has the effect of one; changed body is rejected', () => {
  const w = memWallet();
  const a = w.createAccount();
  const b = w.createAccount();
  w.deposit(a.id, 5_000, 'dep-1');
  const again = w.deposit(a.id, 5_000, 'dep-1');
  assert.equal(again.replayed, true);
  assert.equal(w.getAccount(a.id).balance, 5_000);

  const t1 = w.transfer({ from: a.id, to: b.id, amount: 1_000 }, 'tx-1');
  const t2 = w.transfer({ from: a.id, to: b.id, amount: 1_000 }, 'tx-1');
  assert.deepEqual(t2.body, t1.body);
  assert.equal(w.getAccount(a.id).balance, 4_000);
  assert.throws(
    () => w.transfer({ from: a.id, to: b.id, amount: 999 }, 'tx-1'),
    (e) => e.code === 'idempotency_key_reuse',
  );
});

test('concurrent transfers: no money appears or disappears, no negative balances', async () => {
  const w = memWallet();
  const accts = [w.createAccount(), w.createAccount(), w.createAccount()];
  for (const a of accts) w.deposit(a.id, 10_000);
  const before = 30_000;

  await withServer(w, async (call) => {
    const jobs = [];
    for (let i = 0; i < 300; i++) {
      // accounts 0 and 1 are drained toward 2 far beyond their balance; 2 pays some back
      const [fi, ti] = i % 5 === 0 ? [2, i % 2] : [i % 2, 2];
      const body = { from: accts[fi].id, to: accts[ti].id, amount: 1 + (i % 7) * 400 };
      jobs.push(() => call('POST', '/transfers', body));
    }
    // Waves of 50 simultaneous requests: still concurrent, but small enough not to
    // overflow the OS listen queue (Windows refuses connections beyond it).
    const results = [];
    for (let i = 0; i < jobs.length; i += 50) {
      results.push(...(await Promise.all(jobs.slice(i, i + 50).map((j) => j()))));
    }
    for (const r of results) assert.ok([201, 422].includes(r.status), `unexpected ${r.status}`);
    assert.ok(results.some((r) => r.status === 201));
    assert.ok(results.some((r) => r.status === 422), 'expected some refusals under contention');
  });

  const balances = accts.map((a) => w.getAccount(a.id).balance);
  assert.ok(balances.every((b) => b >= 0));
  assert.equal(balances.reduce((x, y) => x + y, 0), before);
  assert.ok(w.audit().ok);
});

test('concurrent duplicates with the same Idempotency-Key apply once', async () => {
  const w = memWallet();
  const a = w.createAccount();
  const b = w.createAccount();
  w.deposit(a.id, 10_000);
  await withServer(w, async (call) => {
    const rs = await Promise.all(
      Array.from({ length: 20 }, () =>
        call('POST', '/transfers', { from: a.id, to: b.id, amount: 1_000 }, { 'Idempotency-Key': 'same' })),
    );
    assert.ok(rs.every((r) => r.status === 201));
    assert.equal(new Set(rs.map((r) => r.body.id)).size, 1);
  });
  assert.equal(w.getAccount(a.id).balance, 9_000);
  assert.equal(w.getAccount(b.id).balance, 1_000);
});

test('data survives a restart', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-')), 'w.db');
  let db = new DatabaseSync(file);
  let w = createWallet(db);
  const a = w.createAccount();
  w.deposit(a.id, 4_200, 'k1');
  db.close();

  db = new DatabaseSync(file);
  w = createWallet(db);
  assert.equal(w.getAccount(a.id).balance, 4_200);
  assert.equal(w.deposit(a.id, 4_200, 'k1').replayed, true); // keys persist too
  assert.equal(w.getAccount(a.id).balance, 4_200);
  db.close();
});

test('HTTP: full flow and error shapes', async () => {
  await withServer(memWallet(), async (call) => {
    const a = (await call('POST', '/accounts', { owner: 'asha' })).body;
    const b = (await call('POST', '/accounts', {})).body;
    assert.equal((await call('POST', `/accounts/${a.id}/deposits`, { amount: 500 })).status, 201);
    assert.equal((await call('POST', '/transfers', { from: a.id, to: b.id, amount: 200 })).status, 201);
    assert.equal((await call('GET', `/accounts/${b.id}`)).body.balance, 200);
    const refused = await call('POST', '/transfers', { from: a.id, to: b.id, amount: 301 });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.error.code, 'insufficient_funds');
    assert.equal((await call('GET', '/accounts/missing')).status, 404);
  });
});
test('credits at the safe balance limit succeed and larger credits roll back', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const wallet = createWallet(db);
    const sender = wallet.createAccount();
    const recipient = wallet.createAccount();
    wallet.deposit(sender.id, 2);
    const limit = Number.MAX_SAFE_INTEGER;
    db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(limit - 1, recipient.id);
    assert.equal(wallet.deposit(recipient.id, 1).body.balance, limit);

    const isLimitError = (error) => error.status === 422 && error.code === 'balance_limit_exceeded';
    assert.throws(() => wallet.deposit(recipient.id, 1), isLimitError);
    assert.throws(
      () => wallet.transfer({ from: sender.id, to: recipient.id, amount: 1 }, 'too-large'),
      isLimitError,
    );
    assert.equal(wallet.getAccount(sender.id).balance, 2);
    assert.equal(wallet.getAccount(recipient.id).balance, limit);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ledger').get().count, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM idempotency_keys').get().count, 0);
  } finally {
    db.close();
  }
});

test('audit returns exact decimal strings for totals above the safe integer limit', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const wallet = createWallet(db);
    const a = wallet.createAccount();
    const b = wallet.createAccount();
    const limit = Number.MAX_SAFE_INTEGER;
    const setBalance = db.prepare('UPDATE accounts SET balance = ? WHERE id = ?');
    const deposit = db.prepare(
      "INSERT INTO ledger (id, type, to_id, amount, created_at) VALUES (?, 'deposit', ?, ?, ?)",
    );
    const createdAt = new Date().toISOString();
    for (const [account, amount] of [[a, limit], [b, 2]]) {
      setBalance.run(amount, account.id);
      deposit.run(account.id, account.id, amount, createdAt);
    }
    assert.deepEqual(wallet.audit(), {
      balances: '9007199254740993',
      deposited: '9007199254740993',
      ok: true,
    });
  } finally {
    db.close();
  }
});

test('HTTP: empty account requests work, arrays and oversized JSON are rejected', async () => {
  await withServer(memWallet(), async (call) => {
    assert.equal((await call('POST', '/accounts')).status, 201);
    const array = await call('POST', '/accounts', []);
    assert.equal(array.status, 400);
    assert.equal(array.body.error.code, 'invalid_request');
    const oversized = await call('POST', '/accounts', { owner: 'a'.repeat(110_000) });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.body.error.code, 'request_too_large');
  });
});
