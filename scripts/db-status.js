'use strict';
const {Client} = require('pg');
const tables = [
  'mlp_player_profiles',
  'mlp_player_accounts',
  'mlp_player_sessions',
  'mlp_cosmetic_wins',
  'mlp_password_recovery',
  'mlp_schema_migrations'
];
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL fehlt.');
  const db = new Client({connectionString:process.env.DATABASE_URL});
  await db.connect();
  try {
    for (const table of tables) {
      const present = await db.query('SELECT to_regclass($1) IS NOT NULL AS exists',[table]);
      if (!present.rows[0].exists) throw new Error('Fehlende Tabelle: '+table);
      const result = await db.query('SELECT COUNT(*)::integer AS total FROM '+table);
      console.log(table+': '+result.rows[0].total+' Zeilen');
    }
    console.log('Datenbankstruktur erfolgreich geprüft.');
  } finally {
    await db.end();
  }
}
main().catch(error => {console.error(error.message);process.exitCode=1;});
