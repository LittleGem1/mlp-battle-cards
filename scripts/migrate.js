'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {Client} = require('pg');

async function migrate() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL fehlt: Migration abgebrochen.');
  const db = new Client({connectionString:url, connectionTimeoutMillis:10000});
  const lockId = 81702413;
  let connected = false;
  let locked = false;
  try {
    await db.connect();
    connected = true;
    await db.query('SELECT pg_advisory_lock($1)',[lockId]);
    locked = true;
    await db.query('CREATE TABLE IF NOT EXISTS mlp_schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const dir = path.join(__dirname,'..','migrations');
    const files = (await fs.readdir(dir)).filter(name => /^\d{3}_[A-Za-z0-9_-]+\.sql$/.test(name)).sort();
    if (!files.length) throw new Error('Keine SQL-Migrationen vorhanden.');
    for (const name of files) {
      const current = await db.query('SELECT 1 FROM mlp_schema_migrations WHERE filename=$1',[name]);
      if (current.rowCount) {
        console.log('[db:migrate] Vorhanden: '+name);
        continue;
      }
      const sql = await fs.readFile(path.join(dir,name),'utf8');
      await db.query('BEGIN');
      try {
        await db.query(sql);
        await db.query('INSERT INTO mlp_schema_migrations(filename) VALUES($1)',[name]);
        await db.query('COMMIT');
        console.log('[db:migrate] Installiert: '+name);
      } catch(error) {
        await db.query('ROLLBACK');
        throw new Error('Migration '+name+' fehlgeschlagen: '+error.message);
      }
    }
    console.log('[db:migrate] Datenbank bereit.');
  } finally {
    if (connected) {
      if (locked) {
        try { await db.query('SELECT pg_advisory_unlock($1)',[lockId]); }
        catch(error) { console.warn('[db:migrate] Advisory unlock: '+error.message); }
      }
      await db.end();
    }
  }
}

migrate().catch(error => {
  console.error('[db:migrate] '+error.message);
  process.exitCode = 1;
});
