# Wallet API

Small wallet service: accounts hold a balance in **paise** (integer); money moves between them.
Node 22.13+ (tested on 22 and 24), Express, and Node's built-in `node:sqlite`, so there is nothing native to compile.

## Run

```
npm install
npm start      # http://localhost:3000, data in ./wallet.db
npm test
```

Env: `PORT` (default 3000), `DB_PATH` (default `./wallet.db`; use `:memory:` for throwaway data).

Node prints an `ExperimentalWarning` for `node:sqlite`. It is harmless.

## API

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/accounts` | `{ "owner"?: string }` | balance starts at 0 |
| GET | `/accounts/:id` | | read balance |
| POST | `/accounts/:id/deposits` | `{ "amount": 500 }` | |
| POST | `/transfers` | `{ "from", "to", "amount" }` | 422 `insufficient_funds` if it would go below 0 |
| GET | `/audit` | | sum of balances == sum of deposits |

A deposit or transfer that would raise the recipient balance above `Number.MAX_SAFE_INTEGER` paise returns `422 balance_limit_exceeded`. Audit totals above that limit are returned as exact decimal strings.

Deposits and transfers accept an optional `Idempotency-Key` header. A replay returns the original
response with `Idempotent-Replayed: true`. The same key with a different body returns 422.

Errors look like `{ "error": { "code": "insufficient_funds", "message": "..." } }`.

### Example (bash)

```
A=$(curl -s -XPOST localhost:3000/accounts | jq -r .id)
B=$(curl -s -XPOST localhost:3000/accounts | jq -r .id)
curl -XPOST localhost:3000/accounts/$A/deposits -H 'content-type: application/json' -d '{"amount":10000}'
curl -XPOST localhost:3000/transfers -H 'content-type: application/json' -H 'Idempotency-Key: t1' \
  -d "{\"from\":\"$A\",\"to\":\"$B\",\"amount\":2500}"
```

## How correctness is enforced

- The debit is one guarded statement: `UPDATE ... SET balance = balance - ? WHERE id = ? AND balance >= ?`.
  Zero rows changed means the transfer is refused. The `CHECK (balance >= 0)` column constraint is a second line of defence.
- Debit, credit, ledger row and idempotency record commit in one `BEGIN IMMEDIATE` transaction, so a
  transfer is all-or-nothing and a key can't be recorded without its effect (or the reverse).
- Amounts must be positive integers (no floats, so no rounding drift).
- `node:sqlite` is synchronous, so one request's transaction never interleaves with another's.

## Tests (`npm test`)

- A transfer that works, and a transfer that is refused (balances unchanged).
- Validation: bad amounts, unknown accounts, self-transfer.
- Idempotent replay, and rejection of a reused key with a different body.
- 300 HTTP transfers in concurrent waves of 50: total money conserved, no negative balances, some refusals.
  (Waves keep the test from overflowing the OS connection queue on Windows.)
- 20 simultaneous requests with one Idempotency-Key

## What I’d change

I’d add an integration test with two API processes sharing one SQLite file. The existing concurrency test sends simultaneous requests to one process. A second process would exercise SQLite’s write lock and show how the API handles contention across connections.
