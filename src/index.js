'use strict';
const { DatabaseSync } = require('node:sqlite');
const { createWallet } = require('./wallet');
const { createApp } = require('./app');

const dbPath = process.env.DB_PATH || './wallet.db';
const port = Number(process.env.PORT) || 3000;

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
const app = createApp(createWallet(db));

app.listen(port, () => console.log(`wallet-api on :${port} (db: ${dbPath})`));
