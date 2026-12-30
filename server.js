const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(express.json());
app.use((req, res, next) => {
  if (req.path.endsWith('.html') || req.path === '/') {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

const DEFAULT_DATA = { config: { currency: 'PKR' }, accounts: [], investments: [], bonds: [], savings: [], salaries: [], budget: [] };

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
crud('salaries');
crud('budget');

function parseCSV(text) {
  const lines = text.split('\n').filter(l => l.trim());
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  return lines.slice(1).map(line => {
    const vals = [];
    let cur = '', inQ = false;
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ; continue; }
      if (ch === ',' && !inQ) { vals.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    vals.push(cur.trim());
    const obj = {};
    headers.forEach((h, i) => { obj[h] = vals[i] || ''; });
    return obj;
  });
}

function extractSheetId(url) {
  const m = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : url.trim();
}

app.post('/api/import-sheet', async (req, res) => {
  const { sheetUrl } = req.body;
  if (!sheetUrl) return res.status(400).json({ error: 'Sheet URL required' });
  const sheetId = extractSheetId(sheetUrl);
  if (!sheetId) return res.status(400).json({ error: 'Invalid Google Sheet URL' });

  const results = { accounts: 0, investments: 0, bonds: 0, savings: 0 };

  try {
    const tabs = [
      { name: 'Accounts', gid: '0' },
      { name: 'Investments', gid: '1' },
      { name: 'Bonds', gid: '2' },
      { name: 'Savings', gid: '3' }
    ];

    for (const tab of tabs) {
      let csv;
      try {
        const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${tab.gid}`;
        const resp = await fetch(url);
        if (!resp.ok) continue;
        csv = await resp.text();
      } catch { continue; }

      const rows = parseCSV(csv);
      if (!rows.length) continue;

      if (tab.name === 'Accounts') {
        for (const r of rows) {
          if (!r['Name']) continue;
          const body = { name: r['Name'], type: r['Type'] || 'Other', notes: r['Notes'] || '', createdAt: Date.now(), source: 'sheet' };
          const id = genId();
          if (db) {
            await db.query("INSERT INTO portfolio (collection, id, data) VALUES ($1,$2,$3)", ['accounts', id, JSON.stringify(body)]);
          } else {
            const data = readLocal();
            data.accounts.push({ id, ...body });
            saveLocal(data);
          }
          results.accounts++;
        }
      } else if (tab.name === 'Investments') {
        for (const r of rows) {
          if (!r['Name']) continue;
          const accName = r['Account'] || '';
          let accountId = '';
          if (db) {
            const ar = await db.query("SELECT id, data FROM portfolio WHERE collection='accounts'");
            const match = ar.rows.find(a => a.data.name === accName);
            if (match) accountId = match.id;
          } else {
            const d = readLocal();
            const match = d.accounts.find(a => a.name === accName);
            if (match) accountId = match.id;
          }
          const body = {
            name: r['Name'], accountId, type: r['Type'] || 'Other',
            amountInvested: parseFloat(r['Amount Invested']) || 0,
            currentValue: parseFloat(r['Current Value']) || 0,
            buyDate: r['Buy Date'] || '', notes: r['Notes'] || '', source: 'sheet', updatedAt: Date.now()
          };
          const id = genId();
          if (db) {
            await db.query("INSERT INTO portfolio (collection, id, data) VALUES ($1,$2,$3)", ['investments', id, JSON.stringify(body)]);
          } else {
            const data = readLocal();
            data.investments.push({ id, ...body });
            saveLocal(data);
          }
          results.investments++;
        }
      } else if (tab.name === 'Bonds') {
        for (const r of rows) {
          if (!r['Name']) continue;
          const accName = r['Account'] || '';
          let accountId = '';
          if (db) {
            const ar = await db.query("SELECT id, data FROM portfolio WHERE collection='accounts'");
            const match = ar.rows.find(a => a.data.name === accName);
            if (match) accountId = match.id;
          } else {
            const d = readLocal();
            const match = d.accounts.find(a => a.name === accName);
            if (match) accountId = match.id;
          }
          const body = {
            name: r['Name'], accountId,
            purchasePrice: parseFloat(r['Purchase Price']) || 0,
            faceValue: parseFloat(r['Face Value']) || 0,
            couponRate: parseFloat(r['Coupon Rate']) || 0,
            purchaseDate: r['Purchase Date'] || '', maturityDate: r['Maturity Date'] || '',
            notes: r['Notes'] || '', source: 'sheet'
          };
          const id = genId();
          if (db) {
            await db.query("INSERT INTO portfolio (collection, id, data) VALUES ($1,$2,$3)", ['bonds', id, JSON.stringify(body)]);
          } else {
            const data = readLocal();
            data.bonds.push({ id, ...body });
            saveLocal(data);
          }
          results.bonds++;
        }
      } else if (tab.name === 'Savings') {
        for (const r of rows) {
          if (!r['Amount']) continue;
          const accName = r['Account'] || '';
          let accountId = '';
          if (db) {
            const ar = await db.query("SELECT id, data FROM portfolio WHERE collection='accounts'");
            const match = ar.rows.find(a => a.data.name === accName);
            if (match) accountId = match.id;
          } else {
            const d = readLocal();
            const match = d.accounts.find(a => a.name === accName);
            if (match) accountId = match.id;
          }
          const body = {
            accountId, amount: parseFloat(r['Amount']) || 0,
            month: parseInt(r['Month']) || 1, year: parseInt(r['Year']) || new Date().getFullYear(),
            notes: r['Notes'] || '', source: 'sheet', date: Date.now()
          };
          const id = genId();
          if (db) {
            await db.query("INSERT INTO portfolio (collection, id, data) VALUES ($1,$2,$3)", ['savings', id, JSON.stringify(body)]);
          } else {
            const data = readLocal();
            data.savings.push({ id, ...body });
            saveLocal(data);
          }
          results.savings++;
        }
      }
    }

    if (db) {
      const r = await db.query("SELECT data FROM portfolio WHERE collection='config' AND id='main'");
      const cfg = { ...(r.rows[0]?.data || {}), sheetUrl };
      await db.query("INSERT INTO portfolio (collection, id, data) VALUES ('config','main',$1) ON CONFLICT (collection,id) DO UPDATE SET data=$1", [JSON.stringify(cfg)]);
    } else {
      const data = readLocal();
      data.config.sheetUrl = sheetUrl;
      saveLocal(data);
    }

    res.json({ ok: true, imported: results });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch sheet: ' + err.message });
  }
});

app.get('/api/status', (req, res) => {
  res.json({ storage: db ? 'postgresql' : 'json-file', dbUrl: !!process.env.DATABASE_URL });
});

initDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Family Wealth Portfolio running at http://localhost:${PORT}`);
    if (db) console.log('Using PostgreSQL database');
    else console.log('Using local JSON file storage');
  });
}).catch(err => {
  console.error('Database init failed:', err.message);
  console.log('Falling back to JSON file storage');
  app.listen(PORT, () => {
    console.log(`Family Wealth Portfolio running at http://localhost:${PORT} (JSON file mode)`);
  });
});
