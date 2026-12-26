const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DEFAULT_DATA = { config: { currency: 'PKR' }, accounts: [], investments: [], bonds: [], savings: [] };

let db = null;

async function initDB() {
  if (!process.env.DATABASE_URL) return;
  const { Pool } = require('pg');
  db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await db.query(`CREATE TABLE IF NOT EXISTS portfolio (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    data JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (collection, id)
  )`);
  const cfg = await db.query("SELECT data FROM portfolio WHERE collection='config' AND id='main'");
  if (cfg.rows.length === 0) {
    await db.query("INSERT INTO portfolio (collection, id, data) VALUES ('config', 'main', $1)", [JSON.stringify({ currency: 'PKR' })]);
  }
}

function readLocal() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8')); }
  catch { return { ...DEFAULT_DATA }; }
}
function saveLocal(data) { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); }
function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

app.get('/api/config', async (req, res) => {
  if (db) {
    const r = await db.query("SELECT data FROM portfolio WHERE collection='config' AND id='main'");
    return res.json(r.rows[0]?.data || { currency: 'PKR' });
  }
  res.json(readLocal().config);
});

app.put('/api/config', async (req, res) => {
  if (db) {
    const r = await db.query("SELECT data FROM portfolio WHERE collection='config' AND id='main'");
    const merged = { ...(r.rows[0]?.data || {}), ...req.body };
    await db.query("INSERT INTO portfolio (collection, id, data) VALUES ('config','main',$1) ON CONFLICT (collection,id) DO UPDATE SET data=$1", [JSON.stringify(merged)]);
    return res.json(merged);
  }
  const data = readLocal();
  Object.assign(data.config, req.body);
  saveLocal(data);
  res.json(data.config);
});

function crud(name) {
  app.get(`/api/${name}`, async (req, res) => {
    if (db) {
      const r = await db.query("SELECT id, data FROM portfolio WHERE collection=$1 ORDER BY id", [name]);
      return res.json(r.rows.map(row => ({ id: row.id, ...row.data })));
    }
    res.json(readLocal()[name] || []);
  });

  app.post(`/api/${name}`, async (req, res) => {
    const id = genId();
    if (db) {
      await db.query("INSERT INTO portfolio (collection, id, data) VALUES ($1,$2,$3)", [name, id, JSON.stringify(req.body)]);
      return res.status(201).json({ id, ...req.body });
    }
    const data = readLocal();
    const item = { id, ...req.body };
    if (!data[name]) data[name] = [];
    data[name].push(item);
    saveLocal(data);
    res.status(201).json(item);
  });

  app.put(`/api/${name}/:id`, async (req, res) => {
    if (db) {
      const r = await db.query("SELECT data FROM portfolio WHERE collection=$1 AND id=$2", [name, req.params.id]);
      if (r.rows.length === 0) return res.status(404).json({ error: 'Not found' });
      const merged = { ...r.rows[0].data, ...req.body };
      await db.query("UPDATE portfolio SET data=$1 WHERE collection=$2 AND id=$3", [JSON.stringify(merged), name, req.params.id]);
      return res.json({ id: req.params.id, ...merged });
    }
    const data = readLocal();
    const idx = (data[name] || []).findIndex(x => x.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Not found' });
    data[name][idx] = { ...data[name][idx], ...req.body };
    saveLocal(data);
    res.json(data[name][idx]);
  });

  app.delete(`/api/${name}/:id`, async (req, res) => {
    if (db) {
      await db.query("DELETE FROM portfolio WHERE collection=$1 AND id=$2", [name, req.params.id]);
      return res.json({ ok: true });
    }
    const data = readLocal();
    data[name] = (data[name] || []).filter(x => x.id !== req.params.id);
    saveLocal(data);
    res.json({ ok: true });
  });
}

crud('accounts');
crud('investments');
crud('bonds');
crud('savings');

initDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Family Wealth Portfolio running at http://localhost:${PORT}`);
    if (db) console.log('Using PostgreSQL database');
    else console.log('Using local JSON file storage');
  });
}).catch(err => {
  console.error('Database init failed:', err.message);
  process.exit(1);
});
