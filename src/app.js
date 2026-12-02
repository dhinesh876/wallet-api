'use strict';
const express = require('express');
const { WalletError } = require('./wallet');

function createApp(wallet) {
  const app = express();
  app.use(express.json());

  const idemKey = (req) => {
    const k = req.get('Idempotency-Key');
    if (k === undefined) return undefined;
    if (k.length === 0 || k.length > 255) {
      throw new WalletError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-255 chars');
    }
    return k;
  };

  const send = (res, r) => {
    if (r.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(r.status).json(r.body);
  };

  app.get('/', (_req, res) => {
    res.json({
      service: 'wallet-api',
      endpoints: [
        'POST /accounts',
        'GET /accounts/:id',
        'POST /accounts/:id/deposits',
        'POST /transfers',
        'GET /audit',
      ],
    });
  });

  app.post('/accounts', (req, res) => {
    if (Array.isArray(req.body)) {
      throw new WalletError(400, 'invalid_request', 'account body must be a JSON object');
    }
    res.status(201).json(wallet.createAccount(req.body));
  });

  app.get('/accounts/:id', (req, res) => {
    res.json(wallet.getAccount(req.params.id));
  });

  app.post('/accounts/:id/deposits', (req, res) => {
    send(res, wallet.deposit(req.params.id, (req.body || {}).amount, idemKey(req)));
  });

  app.post('/transfers', (req, res) => {
    send(res, wallet.transfer(req.body || {}, idemKey(req)));
  });

  app.get('/audit', (_req, res) => res.json(wallet.audit()));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof WalletError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'invalid_json', message: 'malformed JSON body' } });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'request_too_large', message: 'request body is too large' } });
    }
    console.error(err);
    res.status(500).json({ error: { code: 'internal', message: 'internal error' } });
  });

  return app;
}

module.exports = { createApp };
