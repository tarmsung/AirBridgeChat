require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

async function run() {
  try {
    const clients = await pool.query('SELECT * FROM customers;');
    console.log('--- CUSTOMERS ---');
    console.table(clients.rows);
    
    const floats = await pool.query('SELECT * FROM float_accounts;');
    console.log('\n--- FLOAT ACCOUNTS ---');
    console.table(floats.rows);

    const tx = await pool.query('SELECT * FROM transactions LIMIT 10;');
    console.log('\n--- RECENT TRANSACTIONS ---');
    console.table(tx.rows);

  } catch (err) {
    console.error(err);
  } finally {
    await pool.end();
  }
}

run();
