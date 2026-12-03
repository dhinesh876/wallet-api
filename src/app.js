'use strict';
const express = require('express');
const { WalletError } = require('./wallet');

//createApp initializes the Express application with the provided wallet instance. It sets up routes for creating accounts, retrieving account details, depositing funds, transferring funds, and auditing the system. It also includes error handling middleware to manage various error scenarios and return appropriate HTTP responses.
function createApp(wallet) {
  const app = express();
  app.use(express.json());

  //idemKey retrieves the Idempotency-Key from the request headers. It validates the key's length and throws a WalletError if it is invalid. If the key is valid, it returns the key; otherwise, it returns undefined.
  const idemKey = (req) => {
    const k = req.get('Idempotency-Key');
    if (k === undefined) return undefined;
    if (k.length === 0 || k.length > 255) {
      throw new WalletError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-255 chars');
    }
    return k;
  };

  //send sends the response to the client. If the response is a replayed idempotent request, it sets the 'Idempotent-Replayed' header to 'true'. It then sends the response with the appropriate status code and JSON body.
  const send = (res, r) => {
    if (r.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(r.status).json(r.body);
  };

  //app.get('/') defines the root route of the application. It responds with a JSON object containing the service name and a list of available endpoints.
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

  //app.post('/accounts') defines the route for creating a new account. It expects a JSON object in the request body. If the request body is an array, it throws a WalletError indicating that the account body must be a JSON object. Otherwise, it creates the account using the wallet instance and responds with a 201 status code and the created account details.
  app.post('/accounts', (req, res) => {
    if (Array.isArray(req.body)) {
      throw new WalletError(400, 'invalid_request', 'account body must be a JSON object');
    }
    res.status(201).json(wallet.createAccount(req.body));
  });

  //app.get('/accounts/:id') defines the route for retrieving account details by ID. It uses the wallet instance to get the account information and responds with a JSON object containing the account details.
  app.get('/accounts/:id', (req, res) => {
    res.json(wallet.getAccount(req.params.id));
  });

  //app.post('/accounts/:id/deposits') defines the route for depositing funds into an account. It expects a JSON object in the request body containing the amount to be deposited. It uses the wallet instance to perform the deposit operation and responds with the result.
  app.post('/accounts/:id/deposits', (req, res) => {
    send(res, wallet.deposit(req.params.id, (req.body || {}).amount, idemKey(req)));
  });

  //app.post('/transfers') defines the route for transferring funds between accounts. It expects a JSON object in the request body containing the source account ID, destination account ID, and the amount to be transferred. It uses the wallet instance to perform the transfer operation and responds with the result.
  app.post('/transfers', (req, res) => {
    send(res, wallet.transfer(req.body || {}, idemKey(req)));
  });

  //app.get('/audit') defines the route for auditing the system. It uses the wallet instance to retrieve audit information and responds with a JSON object containing the audit details.
  app.get('/audit', (_req, res) => res.json(wallet.audit()));

  // eslint-disable-next-line no-unused-vars
  //app.use((err, _req, res, _next) => { ... }) defines the error handling middleware for the application. It checks the type of error and responds with the appropriate HTTP status code and JSON error message. If the error is a WalletError, it responds with the error's status code and message. If the error is related to malformed JSON or request body size, it responds with a 400 or 413 status code, respectively. For any other errors, it logs the error to the console and responds with a 500 status code indicating an internal server error.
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

//module.exports exports the createApp function for use in other modules. This allows other parts of the application to create an Express app instance with the wallet functionality integrated.
module.exports = { createApp };
