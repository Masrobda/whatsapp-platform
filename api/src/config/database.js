const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  min: parseInt(process.env.DB_POOL_MIN) || 1,
  // Limiter à 5 connexions max par défaut pour les workers/crons (au lieu de 20)
  max: parseInt(process.env.DB_POOL_MAX) || 5,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 30000,
  application_name: process.env.PM2_APP_NAME || 'numericexport-service',
});

// Test de connexion
pool.on('connect', () => {
  // Optionnel: log léger uniquement en dev
});

// NE PAS FAIRE process.exit() ICI !
// Gérer l'erreur proprement sans tuer le processus Node
pool.on('error', (err) => {
  console.error('⚠️ Erreur inattendue sur un client PostgreSQL inactif (pool):', err.message);
});

// Helper pour les requêtes simples
const query = async (text, params) => {
  const start = Date.now();
  try {
    const res = await pool.query(text, params);
    const duration = Date.now() - start;
    if (duration > 200) {
      console.warn('⚠️ Slow query', { duration, text: text.substring(0, 80) });
    }
    return res;
  } catch (error) {
    console.error('Database query error:', error.message);
    throw error;
  }
};

// Fonction pour les transactions
const transaction = async (callback) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// Helper client court
const getClient = async () => {
  const client = await pool.connect();
  const release = client.release.bind(client);

  const timeout = setTimeout(() => {
    console.error('⚠️ Client checkout timeout — client non relâché après 10s');
  }, 10000);

  client.release = () => {
    clearTimeout(timeout);
    client.removeAllListeners();
    release();
  };

  return client;
};

module.exports = {
  pool,
  query,
  getClient,
  transaction
};
