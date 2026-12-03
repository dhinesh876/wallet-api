// Enable strict mode for this CommonJS module.
'use strict';

// eslint-disable-next-line node/no-unpublished-require
const { DatabaseSync } = require('node:sqlite');

//createWallet and createApp are imported from their respective modules
const { createWallet } = require('./wallet');

//createApp is imported from the app module
const { createApp } = require('./app');

//dpath and port are set from environment variables or default values
const dbPath = process.env.DB_PATH || './wallet.db';

//port is set from environment variables or default values
const port = Number(process.env.PORT) || 3000;

//create a new DatabaseSync instance with the specified dbPath
const db = new DatabaseSync(dbPath);

//set the journal mode to WAL for better concurrency
db.exec('PRAGMA journal_mode = WAL');

//application is created by passing the wallet instance to createApp
const app = createApp(createWallet(db));

//app listens on the specified port and logs a message indicating the service is running
app.listen(port, () => console.log(`wallet-api on :${port} (db: ${dbPath})`));
