import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import * as nfse from './nfse.js';
import { buildDanfse } from './danfse.js';
import { serproFromEnv } from './serpro.js';
import * as esocial from './esocial.js';
import { pdfText, sitfisMonths } from './pdftext.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const PASSWORD = process.env.APP_PASSWORD;
const SESSION_DAYS = 30;

if (!PASSWORD) {
  console.error('Defina a senha: APP_PASSWORD=suasenha npm start');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// Secret persisted so sessions survive restarts.
const secretFile = path.join(DATA_DIR, 'session.secret');
if (!process.env.SESSION_SECRET && !fs.existsSync(secretFile)) {
  fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
}
const SECRET = process.env.SESSION_SECRET || fs.readFileSync(secretFile, 'utf8').trim();

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'contas.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    description TEXT NOT NULL,
    amount INTEGER NOT NULL,              -- cents
    category TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('once','monthly','installments')),
    start_date TEXT NOT NULL,             -- YYYY-MM-DD, first due date
    installments INTEGER,                 -- only for kind = installments
    end_month TEXT,                       -- YYYY-MM, optional, only for monthly
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS payments (
    bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
    period TEXT NOT NULL,                 -- YYYY-MM
    amount INTEGER NOT NULL,              -- cents actually paid
    paid_at TEXT NOT NULL,                -- YYYY-MM-DD
    PRIMARY KEY (bill_id, period)
  );
  CREATE TABLE IF NOT EXISTS partials (   -- partial payments of one month; the month is paid when they reach the bill amount
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
    period TEXT NOT NULL,                 -- YYYY-MM
    amount INTEGER NOT NULL,              -- cents
    paid_at TEXT NOT NULL                 -- YYYY-MM-DD
  );
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT '#16a34a'
  );
  -- Bring in categories typed on bills before the categories table existed.
  INSERT OR IGNORE INTO categories (name)
    SELECT DISTINCT category FROM bills WHERE category <> '';
`);

// Schema upgrades: bills and categories gain a type (expense = conta a pagar, income = recebimento).
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
if (!hasColumn('bills', 'type')) db.exec("ALTER TABLE bills ADD COLUMN type TEXT NOT NULL DEFAULT 'expense'");
if (!hasColumn('categories', 'type')) db.exec("ALTER TABLE categories ADD COLUMN type TEXT NOT NULL DEFAULT 'expense'");
const TYPES = ['expense', 'income'];

// Customers (tomadores) and issued NFS-e.
db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc TEXT NOT NULL UNIQUE,             -- CNPJ/CPF, digits only
    name TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    cep TEXT NOT NULL DEFAULT '',
    cmun TEXT NOT NULL DEFAULT '',        -- IBGE city code (7 digits)
    city TEXT NOT NULL DEFAULT '',
    street TEXT NOT NULL DEFAULT '',
    number TEXT NOT NULL DEFAULT '',
    complement TEXT NOT NULL DEFAULT '',
    district TEXT NOT NULL DEFAULT '',
    service_desc TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS nfse (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bill_id INTEGER REFERENCES bills(id) ON DELETE SET NULL,
    period TEXT,
    ambiente TEXT NOT NULL,               -- 1 produção, 2 produção restrita (teste)
    serie TEXT NOT NULL,
    ndps INTEGER NOT NULL,
    dps_id TEXT NOT NULL,
    status TEXT NOT NULL,                 -- pending | issued | failed
    chave TEXT,
    numero TEXT,
    customer_name TEXT,
    amount INTEGER,
    competencia TEXT,
    description TEXT,
    xml TEXT,
    pdf BLOB,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (ambiente, serie, ndps)
  );
`);
if (!hasColumn('bills', 'customer_id')) db.exec('ALTER TABLE bills ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL');
db.exec(`
  CREATE TABLE IF NOT EXISTS taxes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,                   -- DAS | DARF | FGTS | OUTRO
    description TEXT NOT NULL DEFAULT '',
    period TEXT NOT NULL,                 -- competência YYYY-MM
    due_date TEXT NOT NULL,
    revenue INTEGER,                      -- DAS: faturamento informado (NULL = soma das NFS-e)
    amount INTEGER,                       -- valor da guia (NULL = ainda sem guia; DAS mostra a estimativa)
    barcode TEXT NOT NULL DEFAULT '',
    pdf BLOB,
    pdf_name TEXT,
    paid_at TEXT,
    paid_amount INTEGER,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS taxes_das ON taxes(period) WHERE kind = 'DAS';
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- DEFIS delivered (from this app, or found at the Receita: then without PDFs)
  CREATE TABLE IF NOT EXISTS defis (ano INTEGER PRIMARY KEY, id TEXT, sent_at TEXT NOT NULL DEFAULT (datetime('now')), pdf BLOB, recibo BLOB, dados TEXT);
  -- eSocial events sent: period = 'S-1000' or AAAA-MM (S-1299). status: sent (waiting), ok, error
  CREATE TABLE IF NOT EXISTS esocial (
    ambiente TEXT NOT NULL, period TEXT NOT NULL, event_id TEXT, protocolo TEXT, recibo TEXT,
    status TEXT NOT NULL, msg TEXT, sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (ambiente, period)
  );
`);
if (!hasColumn('taxes', 'decl_id')) db.exec('ALTER TABLE taxes ADD COLUMN decl_id TEXT; ALTER TABLE taxes ADD COLUMN decl_at TEXT; ALTER TABLE taxes ADD COLUMN decl_pdf BLOB; ALTER TABLE taxes ADD COLUMN decl_recibo BLOB');
if (!hasColumn('taxes', 'doc_number')) db.exec('ALTER TABLE taxes ADD COLUMN doc_number TEXT; ALTER TABLE taxes ADD COLUMN pay_until TEXT; ALTER TABLE taxes ADD COLUMN rf_declared INTEGER; ALTER TABLE taxes ADD COLUMN rf_paid INTEGER; ALTER TABLE taxes ADD COLUMN rf_checked_at TEXT');
// Scheduled NFS-e: day of the month to emit automatically (NULL = off).
if (!hasColumn('bills', 'nf_day')) db.exec('ALTER TABLE bills ADD COLUMN nf_day INTEGER');
if (!hasColumn('nfse', 'source')) db.exec('ALTER TABLE nfse ADD COLUMN source TEXT'); // NULL = emitted here, portal = imported
if (!hasColumn('nfse', 'cancelled_at')) db.exec('ALTER TABLE nfse ADD COLUMN cancelled_at TEXT; ALTER TABLE nfse ADD COLUMN cancel_reason TEXT; ALTER TABLE nfse ADD COLUMN cancel_xml TEXT; ALTER TABLE nfse ADD COLUMN auto INTEGER NOT NULL DEFAULT 0');

// NFS-e settings: the .env values, overridden by what was saved in the panel (settings table, same key names).
// The certificate and its password stay in the .env only.
const NFSE_KEYS = ['NFSE_AMBIENTE', 'NFSE_SERIE', 'NFSE_COD_MUNICIPIO', 'NFSE_FONE', 'NFSE_EMAIL', 'NFSE_OP_SIMPLES', 'NFSE_REG_AP_TRIB_SN',
  'NFSE_REG_ESP_TRIB', 'NFSE_COD_TRIB_NAC', 'NFSE_COD_TRIB_MUN', 'NFSE_COD_NBS', 'NFSE_PIS_COFINS_CST', 'NFSE_P_TOT_TRIB_SN'];
function nfseEnv() {
  const env = { ...process.env };
  for (const r of db.prepare(`SELECT key, value FROM settings WHERE key IN (${NFSE_KEYS.map(() => '?').join()})`).all(...NFSE_KEYS)) env[r.key] = r.value;
  return env;
}
// NFS-e is optional: enabled only when a certificate is configured.
const NFSE = (() => {
  if (!process.env.NFSE_CERT_PATH) return { error: 'NFS-e não configurada (NFSE_CERT_PATH)' };
  let cred;
  try {
    cred = nfse.loadCertificate(process.env.NFSE_CERT_PATH, process.env.NFSE_CERT_PASSWORD || '');
  } catch (err) {
    return { error: err.message };
  }
  try {
    return { cred, cfg: nfse.readConfig(nfseEnv(), cred.cnpj) };
  } catch (err) {
    return { cred, error: err.message }; // certificate ok, settings missing: fill them in the panel
  }
})();
// Receita Federal via SERPRO Integra Contador (optional: needs the Consumer Key/Secret and the certificate).
const SERPRO = serproFromEnv(process.env, NFSE.cred);
console.log(SERPRO ? `Integra Contador ativo${SERPRO.trial ? ' (DEMONSTRAÇÃO, dados fictícios)' : ''}` : 'Integra Contador desativado (SERPRO_CONSUMER_KEY/SECRET)');
console.log(NFSE.cfg
  ? `NFS-e ativa: ${NFSE.cred.name} (${NFSE.cred.cnpj}), ambiente ${NFSE.cfg.ambiente === '1' ? 'PRODUÇÃO' : 'teste'}, certificado válido até ${NFSE.cred.validTo.toISOString().slice(0, 10)}`
  : `NFS-e desativada: ${NFSE.error}`);

// Default categories, inserted once on a new database (user_version tracks it,
// so categories the user deletes do not come back on restart).
const DEFAULT_CATEGORIES = [
  ['Moradia', '#7c3aed'],
  ['Água', '#0891b2'],
  ['Luz', '#eab308'],
  ['Gás', '#ea580c'],
  ['Internet e telefone', '#2563eb'],
  ['Cartão de crédito', '#dc2626'],
  ['Mercado', '#16a34a'],
  ['Transporte', '#475569'],
  ['Saúde', '#db2777'],
  ['Educação', '#4f46e5'],
  ['Seguros', '#0d9488'],
  ['Impostos e taxas', '#b45309'],
  ['Assinaturas', '#9333ea'],
  ['Empréstimos e financiamentos', '#be123c'],
  ['Lazer', '#65a30d'],
  ['Pets', '#a16207'],
  ['Outros', '#64748b'],
];
if (db.prepare('PRAGMA user_version').get().user_version < 1) {
  const ins = db.prepare('INSERT OR IGNORE INTO categories (name, color) VALUES (?, ?)');
  db.exec('BEGIN');
  for (const [name, color] of DEFAULT_CATEGORIES) ins.run(name, color);
  db.exec('PRAGMA user_version = 1; COMMIT');
}
const DEFAULT_INCOME_CATEGORIES = [
  ['Salário', '#16a34a'],
  ['Freelance e serviços', '#2563eb'],
  ['Aluguel recebido', '#7c3aed'],
  ['Rendimentos', '#0d9488'],
  ['Vendas', '#d97706'],
  ['Reembolsos', '#0891b2'],
  ['Outras receitas', '#64748b'],
];
if (db.prepare('PRAGMA user_version').get().user_version < 2) {
  const ins = db.prepare("INSERT OR IGNORE INTO categories (name, color, type) VALUES (?, ?, 'income')");
  db.exec('BEGIN');
  for (const [name, color] of DEFAULT_INCOME_CATEGORIES) ins.run(name, color);
  db.exec('PRAGMA user_version = 2; COMMIT');
}

const isColor = (s) => typeof s === 'string' && /^#[0-9a-fA-F]{6}$/.test(s);
const categoryByName = db.prepare('SELECT * FROM categories WHERE name = ?');

function parseCategory(body) {
  const name = String(body.name || '').trim().slice(0, 60);
  const color = isColor(body.color) ? body.color.toLowerCase() : '#16a34a';
  const type = TYPES.includes(body.type) ? body.type : 'expense';
  return { name, color, type, error: name ? null : 'Nome obrigatório' };
}

// ---------- Date helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const monthIndex = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return y * 12 + (m - 1);
};
const fromIndex = (i) => `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
const isPeriod = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

// Due date of a bill in a given month, or null if it has no occurrence there.
function occurrence(bill, period) {
  const [sy, sm, sd] = bill.start_date.split('-').map(Number);
  const diff = monthIndex(period) - (sy * 12 + sm - 1);
  if (diff < 0) return null;
  let label = null;
  if (bill.kind === 'once' && diff !== 0) return null;
  if (bill.kind === 'installments') {
    if (diff >= bill.installments) return null;
    label = `${diff + 1}/${bill.installments}`;
  }
  if (bill.kind === 'monthly' && bill.end_month && period > bill.end_month) return null;
  const [py, pm] = period.split('-').map(Number);
  const day = Math.min(sd, new Date(py, pm, 0).getDate());
  return { due: `${period}-${pad(day)}`, label };
}

const stmtBills = db.prepare('SELECT * FROM bills ORDER BY description');
const stmtPaymentsRange = db.prepare('SELECT * FROM payments WHERE period BETWEEN ? AND ?');
const stmtPartialsRange = db.prepare('SELECT id, bill_id, period, amount, paid_at FROM partials WHERE period BETWEEN ? AND ? ORDER BY paid_at, id');

function itemsFor(periods, bills, payments, partialRows = []) {
  const paid = new Map(payments.map((p) => [`${p.bill_id}|${p.period}`, p]));
  const parts = new Map();
  for (const r of partialRows) {
    const k = `${r.bill_id}|${r.period}`;
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k).push({ id: r.id, amount: r.amount, paid_at: r.paid_at });
  }
  const colors = new Map(db.prepare('SELECT name, color FROM categories').all().map((c) => [c.name.toLowerCase(), c.color]));
  // Production notes sort last, so they win over test notes for the same item.
  const notes = new Map(db.prepare("SELECT id, bill_id, period, numero, ambiente, status FROM nfse WHERE status IN ('issued', 'pending') ORDER BY ambiente DESC, id")
    .all().map((n) => [`${n.bill_id}|${n.period}`, n]));
  const now = today();
  const items = [];
  for (const period of periods) {
    for (const b of bills) {
      const occ = occurrence(b, period);
      if (!occ) continue;
      const pay = paid.get(`${b.id}|${period}`) || null;
      const partials = parts.get(`${b.id}|${period}`) || [];
      const partial_paid = partials.reduce((s, x) => s + x.amount, 0);
      items.push({
        bill_id: b.id,
        type: b.type,
        period,
        description: b.description,
        category: b.category,
        category_color: colors.get(b.category.toLowerCase()) || null,
        kind: b.kind,
        label: occ.label,
        due: occ.due,
        amount: b.amount,
        notes: b.notes,
        customer_id: b.customer_id,
        nf_day: b.nf_day,
        nfse: notes.get(`${b.id}|${period}`) || null,
        payment: pay && { amount: pay.amount, paid_at: pay.paid_at },
        partials,
        partial_paid,
        remaining: pay ? 0 : Math.max(0, b.amount - partial_paid),
        status: pay ? 'paid' : occ.due < now ? 'late' : 'pending',
      });
    }
  }
  return items.sort((a, b) => a.due.localeCompare(b.due) || a.description.localeCompare(b.description));
}

function monthView(period) {
  const bills = stmtBills.all();
  const idx = monthIndex(period);
  const from = fromIndex(idx - 24);
  const payments = stmtPaymentsRange.all(from, period);
  const partialRows = stmtPartialsRange.all(from, period);

  const items = itemsFor([period], bills, payments, partialRows);
  const prev = [];
  for (let i = idx - 24; i < idx; i++) prev.push(fromIndex(i));
  const overdue = itemsFor(prev, bills, payments, partialRows).filter((i) => i.status === 'late');

  const sum = (arr, fn) => arr.reduce((s, x) => s + fn(x), 0);
  const totalsFor = (type) => {
    const its = items.filter((i) => i.type === type);
    return {
      total: sum(its, (i) => (i.payment ? i.payment.amount : i.amount)),
      paid: sum(its, (i) => (i.payment ? i.payment.amount : i.partial_paid)),
      open: sum(its, (i) => i.remaining),
      late: sum(its.filter((i) => i.status === 'late'), (i) => i.remaining),
      overdue_previous: sum(overdue.filter((i) => i.type === type), (i) => i.remaining),
    };
  };
  const expense = totalsFor('expense');
  const income = totalsFor('income');
  const balance = {
    realized: income.paid - expense.paid, // recebido - pago
    forecast: income.total - expense.total, // previsto no mês
  };
  return { period, today: today(), items, overdue, totals: { expense, income }, balance, taxes: taxesForMonth(period) };
}

// ---------- Validation ----------
function parseBill(body) {
  const errors = [];
  const description = String(body.description || '').trim().slice(0, 200);
  let category = String(body.category || '').trim().slice(0, 60);
  if (category) {
    const cat = categoryByName.get(category);
    if (!cat) errors.push('Categoria não cadastrada');
    else category = cat.name;
  }
  const notes = String(body.notes || '').trim().slice(0, 1000);
  const amount = Math.round(Number(body.amount));
  const kind = body.kind;
  const type = TYPES.includes(body.type) ? body.type : 'expense';
  const start_date = body.start_date;
  let installments = null;
  let end_month = null;

  if (!description) errors.push('Descrição obrigatória');
  if (!Number.isFinite(amount) || amount <= 0) errors.push('Valor inválido');
  if (!['once', 'monthly', 'installments'].includes(kind)) errors.push('Tipo inválido');
  if (!isDate(start_date)) errors.push('Data de vencimento inválida');
  if (kind === 'installments') {
    installments = Number(body.installments);
    if (!Number.isInteger(installments) || installments < 2 || installments > 480) errors.push('Parcelas: entre 2 e 480');
  }
  if (kind === 'monthly' && body.end_month) {
    if (!isPeriod(body.end_month)) errors.push('Mês final inválido');
    else end_month = body.end_month;
  }
  let customer_id = null;
  if (type === 'income' && body.customer_id) {
    customer_id = Number(body.customer_id);
    if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(customer_id)) errors.push('Cliente não encontrado');
  }
  let nf_day = null;
  if (body.nf_day) {
    nf_day = Number(body.nf_day);
    if (!customer_id) errors.push('Emissão automática exige um cliente');
    else if (!Number.isInteger(nf_day) || nf_day < 1 || nf_day > 28) errors.push('Dia da emissão automática: entre 1 e 28');
  }
  return { errors, bill: { type, description, category, notes, amount, kind, start_date, installments, end_month, customer_id, nf_day } };
}

// ---------- Auth ----------
function sign(exp) {
  return crypto.createHmac('sha256', SECRET).update(`session:${exp}`).digest('hex');
}
function makeToken() {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return `${exp}.${sign(exp)}`;
}
function validToken(token) {
  if (!token) return false;
  const [exp, mac] = token.split('.');
  if (!exp || !mac || Number(exp) < Date.now()) return false;
  const a = Buffer.from(mac);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
function cookie(value, maxAge) {
  const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  return `sid=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

// ---------- HTTP helpers ----------
function send(res, status, data, headers = {}) {
  const body = data === undefined ? '' : JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
  return true; // route helpers return send(...): non-undefined means "handled"
}
function readJson(req, max = 100_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error('Corpo muito grande'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON inválido'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Company shown in the header and the tab: COMPANY_NAME, else the certificate holder without the legal suffix.
const COMPANY = (process.env.COMPANY_NAME || NFSE.cred?.name?.replace(/\s+(LTDA|EIRELI|S\/?A|ME|EPP|SLU)\.?$/i, '') || 'Minha empresa').trim();
const escHtml = (t) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const indexHtml = () => fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replaceAll('{{COMPANY}}', escHtml(COMPANY));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method;

  if (method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    return res.end(indexHtml());
  }
  if (method === 'GET' && p === '/health') return send(res, 200, { ok: true });

  if (!p.startsWith('/api/')) return send(res, 404, { error: 'Não encontrado' });

  if (method === 'POST' && p === '/api/login') {
    const body = await readJson(req);
    if (!safeEqual(body.password || '', PASSWORD)) {
      await sleep(800); // slow down guessing
      return send(res, 401, { error: 'Senha incorreta' });
    }
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(makeToken(), SESSION_DAYS * 86400) });
  }
  if (method === 'POST' && p === '/api/logout') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
  }

  if (!validToken(getCookie(req, 'sid'))) return send(res, 401, { error: 'Não autenticado' });

  if (method === 'GET' && p === '/api/me') return send(res, 200, { ok: true });
  if (method === 'GET' && p === '/api/backup') {
    // Fresh consistent copy for download (keep it somewhere outside this machine).
    const tmp = path.join(DATA_DIR, `download-${crypto.randomUUID()}.db`);
    try {
      db.exec(`VACUUM INTO ${sqlPath(tmp)}`);
      const buf = fs.readFileSync(tmp);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="contas-${today()}.db"` });
      res.end(buf);
      return true;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  if (method === 'GET' && p === '/api/month') {
    const m = url.searchParams.get('m') || today().slice(0, 7);
    if (!isPeriod(m)) return send(res, 400, { error: 'Mês inválido' });
    return send(res, 200, monthView(m));
  }

  if (method === 'GET' && p === '/api/bills') return send(res, 200, stmtBills.all());

  if (method === 'GET' && p === '/api/categories') {
    const rows = db
      .prepare(`SELECT c.id, c.name, c.color, c.type,
                  (SELECT COUNT(*) FROM bills b WHERE b.category = c.name COLLATE NOCASE) AS bills
                FROM categories c ORDER BY c.name COLLATE NOCASE`)
      .all();
    return send(res, 200, rows);
  }

  if (method === 'POST' && p === '/api/categories') {
    const c = parseCategory(await readJson(req));
    if (c.error) return send(res, 400, { error: c.error });
    if (categoryByName.get(c.name)) return send(res, 409, { error: 'Categoria já existe' });
    const r = db.prepare('INSERT INTO categories (name, color, type) VALUES (?, ?, ?)').run(c.name, c.color, c.type);
    return send(res, 201, { id: Number(r.lastInsertRowid), name: c.name, color: c.color, type: c.type });
  }

  const catMatch = p.match(/^\/api\/categories\/(\d+)$/);
  if (catMatch) {
    const id = Number(catMatch[1]);
    const existing = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
    if (!existing) return send(res, 404, { error: 'Categoria não encontrada' });
    if (method === 'PUT') {
      const c = parseCategory(await readJson(req));
      if (c.error) return send(res, 400, { error: c.error });
      const clash = categoryByName.get(c.name);
      if (clash && clash.id !== id) return send(res, 409, { error: 'Categoria já existe' });
      // Rename on bills too, atomically.
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE categories SET name = ?, color = ?, type = ? WHERE id = ?').run(c.name, c.color, c.type, id);
        db.prepare('UPDATE bills SET category = ? WHERE category = ? COLLATE NOCASE').run(c.name, existing.name);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') {
      db.exec('BEGIN');
      try {
        db.prepare("UPDATE bills SET category = '' WHERE category = ? COLLATE NOCASE").run(existing.name);
        db.prepare('DELETE FROM categories WHERE id = ?').run(id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return send(res, 200, { ok: true });
    }
  }

  if (method === 'POST' && p === '/api/bills') {
    const { errors, bill } = parseBill(await readJson(req));
    if (errors.length) return send(res, 400, { error: errors.join('. ') });
    const r = db
      .prepare(`INSERT INTO bills (type, description, amount, category, kind, start_date, installments, end_month, notes, customer_id, nf_day)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bill.type, bill.description, bill.amount, bill.category, bill.kind, bill.start_date, bill.installments, bill.end_month, bill.notes, bill.customer_id, bill.nf_day);
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }

  const billMatch = p.match(/^\/api\/bills\/(\d+)$/);
  if (billMatch) {
    const id = Number(billMatch[1]);
    const existing = db.prepare('SELECT * FROM bills WHERE id = ?').get(id);
    if (!existing) return send(res, 404, { error: 'Conta não encontrada' });
    if (method === 'GET') return send(res, 200, existing);
    if (method === 'PUT') {
      const { errors, bill } = parseBill(await readJson(req));
      if (errors.length) return send(res, 400, { error: errors.join('. ') });
      db.prepare(`UPDATE bills SET type=?, description=?, amount=?, category=?, kind=?, start_date=?, installments=?, end_month=?, notes=?, customer_id=?, nf_day=?
                  WHERE id=?`)
        .run(bill.type, bill.description, bill.amount, bill.category, bill.kind, bill.start_date, bill.installments, bill.end_month, bill.notes, bill.customer_id, bill.nf_day, id);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM bills WHERE id = ?').run(id);
      return send(res, 200, { ok: true });
    }
  }

  if (method === 'POST' && p === '/api/payments') {
    const body = await readJson(req);
    const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(Number(body.bill_id));
    if (!bill) return send(res, 404, { error: 'Conta não encontrada' });
    if (!isPeriod(body.period) || !occurrence(bill, body.period)) return send(res, 400, { error: 'Mês inválido para esta conta' });
    const amount = body.amount == null ? bill.amount : Math.round(Number(body.amount));
    if (!Number.isFinite(amount) || amount < 0) return send(res, 400, { error: 'Valor inválido' });
    const paid_at = body.paid_at || today();
    if (!isDate(paid_at)) return send(res, 400, { error: 'Data de pagamento inválida' });
    const before = db.prepare('SELECT COALESCE(SUM(amount), 0) AS v FROM partials WHERE bill_id = ? AND period = ?').get(bill.id, body.period).v;
    const upsertPayment = db.prepare(`INSERT INTO payments (bill_id, period, amount, paid_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(bill_id, period) DO UPDATE SET amount = excluded.amount, paid_at = excluded.paid_at`);
    if (body.partial) {
      if (amount <= 0) return send(res, 400, { error: 'Valor inválido' });
      db.prepare('INSERT INTO partials (bill_id, period, amount, paid_at) VALUES (?, ?, ?, ?)').run(bill.id, body.period, amount, paid_at);
      // Reaching the bill amount closes the month as paid, with the sum of the parts.
      const done = before + amount >= bill.amount;
      if (done) upsertPayment.run(bill.id, body.period, before + amount, paid_at);
      return send(res, 200, { ok: true, done });
    }
    // Amount is what is paid now; earlier parts count toward the month total.
    upsertPayment.run(bill.id, body.period, before + amount, paid_at);
    return send(res, 200, { ok: true });
  }

  const partMatch = p.match(/^\/api\/partials\/(\d+)$/);
  if (method === 'DELETE' && partMatch) {
    const part = db.prepare('SELECT * FROM partials WHERE id = ?').get(Number(partMatch[1]));
    if (!part) return send(res, 404, { error: 'Pagamento parcial não encontrado' });
    db.prepare('DELETE FROM partials WHERE id = ?').run(part.id);
    db.prepare('DELETE FROM payments WHERE bill_id = ? AND period = ?').run(part.bill_id, part.period); // month reopens
    return send(res, 200, { ok: true });
  }

  const taxResult = await taxRoutes(req, res, method, p);
  if (taxResult !== undefined) return taxResult;
  const custResult = await customerRoutes(req, res, method, p);
  if (custResult !== undefined) return custResult;
  const nfseResult = await nfseRoutes(req, res, method, p);
  if (nfseResult !== undefined) return nfseResult;

  const payMatch = p.match(/^\/api\/payments\/(\d+)\/(\d{4}-\d{2})$/);
  if (method === 'DELETE' && payMatch) {
    db.prepare('DELETE FROM payments WHERE bill_id = ? AND period = ?').run(Number(payMatch[1]), payMatch[2]);
    db.prepare('DELETE FROM partials WHERE bill_id = ? AND period = ?').run(Number(payMatch[1]), payMatch[2]);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Não encontrado' });
}

// ---------- Customers ----------
const CUSTOMER_FIELDS = ['doc', 'name', 'email', 'cep', 'cmun', 'city', 'street', 'number', 'complement', 'district', 'service_desc'];
function parseCustomer(body) {
  const c = {};
  for (const f of CUSTOMER_FIELDS) c[f] = String(body[f] ?? '').trim().slice(0, f === 'service_desc' ? 1000 : 150);
  c.doc = c.doc.replace(/\D/g, '');
  c.cep = c.cep.replace(/\D/g, '');
  c.cmun = c.cmun.replace(/\D/g, '');
  const errors = [];
  if (![11, 14].includes(c.doc.length)) errors.push('CNPJ/CPF inválido');
  if (!c.name) errors.push('Nome obrigatório');
  if (c.cmun && c.cmun.length !== 7) errors.push('Código IBGE do município deve ter 7 dígitos');
  if (c.cmun && c.cep.length !== 8) errors.push('CEP deve ter 8 dígitos');
  if (c.cmun && (!c.street || !c.district)) errors.push('Endereço: logradouro e bairro obrigatórios');
  return { c, errors };
}

async function customerRoutes(req, res, method, p) {
  if (p === '/api/customers' && method === 'GET') {
    return send(res, 200, db.prepare(`SELECT c.*,
        (SELECT COUNT(*) FROM bills b WHERE b.customer_id = c.id) AS bills,
        (SELECT COUNT(*) FROM nfse n JOIN bills b ON b.id = n.bill_id WHERE b.customer_id = c.id AND n.status = 'issued') AS notes,
        (SELECT COALESCE(SUM(n.amount), 0) FROM nfse n JOIN bills b ON b.id = n.bill_id WHERE b.customer_id = c.id AND n.status = 'issued' AND n.ambiente = '1') AS billed
      FROM customers c ORDER BY c.name`).all());
  }
  if (p === '/api/customers' && method === 'POST') {
    const { c, errors } = parseCustomer(await readJson(req));
    if (errors.length) return send(res, 400, { error: errors.join('. ') });
    if (db.prepare('SELECT 1 FROM customers WHERE doc = ?').get(c.doc)) return send(res, 409, { error: 'Cliente já cadastrado' });
    const r = db.prepare(`INSERT INTO customers (${CUSTOMER_FIELDS.join(',')}) VALUES (${CUSTOMER_FIELDS.map(() => '?').join(',')})`)
      .run(...CUSTOMER_FIELDS.map((f) => c[f]));
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  const lookup = p.match(/^\/api\/customers\/lookup\/(\d{14})$/);
  if (lookup && method === 'GET') {
    // Public CNPJ registry (BrasilAPI) to fill name and address, including the IBGE code.
    try {
      const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${lookup[1]}`, { signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'contas-a-pagar/1.0' } });
      if (!r.ok) return send(res, 404, { error: 'CNPJ não encontrado' });
      const d = await r.json();
      return send(res, 200, {
        name: d.razao_social || '', email: (d.email || '').toLowerCase(), cep: String(d.cep || ''), cmun: String(d.codigo_municipio_ibge || ''),
        city: d.municipio ? `${d.municipio}/${d.uf}` : '', street: [d.descricao_tipo_de_logradouro, d.logradouro].filter(Boolean).join(' '),
        number: d.numero || '', complement: (d.complemento || '').replace(/\s+/g, ' ').trim(), district: d.bairro || '',
      });
    } catch {
      return send(res, 502, { error: 'Consulta de CNPJ indisponível, preencha manualmente' });
    }
  }
  const m = p.match(/^\/api\/customers\/(\d+)$/);
  if (!m) return undefined;
  const id = Number(m[1]);
  if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(id)) return send(res, 404, { error: 'Cliente não encontrado' });
  if (method === 'PUT') {
    const { c, errors } = parseCustomer(await readJson(req));
    if (errors.length) return send(res, 400, { error: errors.join('. ') });
    if (db.prepare('SELECT 1 FROM customers WHERE doc = ? AND id <> ?').get(c.doc, id)) return send(res, 409, { error: 'CNPJ/CPF já usado em outro cliente' });
    db.prepare(`UPDATE customers SET ${CUSTOMER_FIELDS.map((f) => f + '=?').join(',')} WHERE id = ?`).run(...CUSTOMER_FIELDS.map((f) => c[f]), id);
    return send(res, 200, { ok: true });
  }
  if (method === 'DELETE') {
    db.prepare('DELETE FROM customers WHERE id = ?').run(id);
    return send(res, 200, { ok: true });
  }
  return undefined;
}

// ---------- Impostos (DAS, DARF, guias) ----------
const TAX_KINDS = ['DAS', 'DARF', 'FGTS', 'OUTRO'];
const setting = (key, def) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? def;
const setSetting = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
const taxSettings = () => ({
  anexo: setting('simples_anexo', 'FATOR_R'), // III, IV, V or FATOR_R (III/V by the Fator R, e.g. software)
  das_start: setting('das_start', today().slice(0, 7)), // primeira competência acompanhada
  prolabore: Number(setting('prolabore', '0')), // cents per month, 0 = none
  prolabore_start: setting('prolabore_start', today().slice(0, 7)),
  inss_outro: setting('inss_outro', '0') === '1', // partner already contributes up to the INSS ceiling elsewhere
});

// Simples Nacional service annexes (LC 123, art. 18). FATOR_R: activities like software development
// (CNAE 6201-5/01) fall in Anexo V, or Anexo III when payroll / revenue of the 12 previous months is at least 28%.
// Anexo IV pays the employer INSS (CPP) outside the DAS; that is not estimated here.
const ANEXO = {
  III: [[180_000, 6, 0], [360_000, 11.2, 9_360], [720_000, 13.5, 17_640], [1_800_000, 16, 35_640], [3_600_000, 21, 125_640], [4_800_000, 33, 648_000]],
  IV: [[180_000, 4.5, 0], [360_000, 9, 8_100], [720_000, 10.2, 12_420], [1_800_000, 14, 39_780], [3_600_000, 22, 183_780], [4_800_000, 33, 828_000]],
  V: [[180_000, 15.5, 0], [360_000, 18, 4_500], [720_000, 19.5, 9_900], [1_800_000, 20.5, 17_100], [3_600_000, 23, 62_100], [4_800_000, 30.5, 540_000]],
};
// Revenue = production notes issued in the app or imported from the portal. Payroll = pró-labore setting.
// shortcut: pró-labore history is "amount x months since start"; a change of amount rewrites the past.
function simplesRate(period, cfg = taxSettings()) {
  let rbt12 = 0, fs12 = 0;
  for (let i = monthIndex(period) - 12; i < monthIndex(period); i++) {
    rbt12 += nfseRevenue.get(fromIndex(i)).v;
    if (cfg.prolabore && fromIndex(i) >= cfg.prolabore_start) fs12 += cfg.prolabore;
  }
  const fatorR = rbt12 ? fs12 / rbt12 : 0;
  const anexo = cfg.anexo === 'FATOR_R' ? (fatorR >= 0.28 ? 'III' : 'V') : cfg.anexo;
  const reais = rbt12 / 100;
  const [, nominal, ded] = ANEXO[anexo].find(([lim]) => reais <= lim) || ANEXO[anexo].at(-1);
  const rate = reais ? Math.max(0, (reais * nominal / 100 - ded) / reais * 100) : nominal;
  return { anexo, rbt12, fs12, fator_r: Math.round(fatorR * 1000) / 10, rate: Math.round(rate * 100) / 100 };
}

// Pró-labore: 11% INSS withheld from the partner (up to the ceiling) + IRRF, paid by DARF from the DCTFWeb.
// shortcut: 2026 values (ceiling R$ 8.475,55; IR table + Lei 15.270/2025 reduction); update every January.
const INSS_TETO = 847_555;
function prolaboreTaxes(cents, inssOutro) {
  const v = cents / 100;
  const inss = inssOutro ? 0 : Math.round(Math.min(cents, INSS_TETO) * 0.11) / 100;
  const base = v - Math.max(inss, 607.2); // legal deductions or the simplified monthly discount, whichever is larger
  const [, a, d] = [[2428.8, 0, 0], [2826.65, 7.5, 182.16], [3751.05, 15, 394.16], [4664.68, 22.5, 675.49], [Infinity, 27.5, 908.73]].find(([lim]) => base <= lim);
  let ir = Math.max(0, base * a / 100 - d);
  ir = v <= 5000 ? 0 : v <= 7350 ? Math.max(0, ir - (978.62 - 0.133145 * v)) : ir;
  return { inss: Math.round(inss * 100), irrf: Math.round(ir * 100) };
}
// DCTFWeb DARF: day 20 of the next month, moved back to the previous business day.
function darfDue(period) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(y, m, 20);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const INSS_DESC = 'INSS/IRRF pró-labore (DCTFWeb)';
// PGDAS-D activity code. shortcut: all revenue in one activity, ISS due to the company's own municipality and
// not withheld by the client (the usual case); clients that withhold ISS or other cities need another code.
const pgdasAtividade = (cfg) => ({ III: 14, IV: 17 })[cfg.anexo] || 11; // 11 = sujeito ao fator "r" (Anexo III/V)
function ensureProlabore() {
  const cfg = taxSettings();
  if (!cfg.prolabore) return;
  const { inss, irrf } = prolaboreTaxes(cfg.prolabore, cfg.inss_outro);
  if (!inss && !irrf) return;
  const has = db.prepare('SELECT 1 FROM taxes WHERE kind = ? AND period = ? AND description = ?');
  const ins = db.prepare("INSERT INTO taxes (kind, description, period, due_date, amount, notes) VALUES ('DARF', ?, ?, ?, ?, ?)");
  for (let i = monthIndex(cfg.prolabore_start), end = monthIndex(today().slice(0, 7)); i <= end; i++) {
    const per = fromIndex(i);
    if (!has.get('DARF', per, INSS_DESC)) ins.run(INSS_DESC, per, darfDue(per), inss + irrf, `Pró-labore ${(cfg.prolabore / 100).toFixed(2)}: INSS ${(inss / 100).toFixed(2)} + IRRF ${(irrf / 100).toFixed(2)}. Gerado pela DCTFWeb depois do eSocial do mês.`);
  }
}
// DAS: day 20 of the month after the competência; a weekend moves it to Monday (CGSN 140, art. 40 §3: next business day).
// shortcut: bank holidays are not considered; the date on the guia wins (edit the due date).
function dasDue(period) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(y, m, 20);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// One DAS row per competência, from the start setting up to the current month.
function ensureDas() {
  const { das_start } = taxSettings();
  const ins = db.prepare("INSERT OR IGNORE INTO taxes (kind, description, period, due_date) VALUES ('DAS', 'DAS - Simples Nacional', ?, ?)");
  for (let i = monthIndex(das_start), end = monthIndex(today().slice(0, 7)); i <= end; i++) ins.run(fromIndex(i), dasDue(fromIndex(i)));
}
const nfseRevenue = db.prepare("SELECT COALESCE(SUM(amount), 0) AS v FROM nfse WHERE ambiente = '1' AND status = 'issued' AND substr(competencia, 1, 7) = ?");
function taxPublic(t, cfg = taxSettings()) {
  const revenueAuto = t.kind === 'DAS' ? nfseRevenue.get(t.period).v : null;
  const revenue = t.kind === 'DAS' ? (t.revenue ?? revenueAuto) : null;
  const calc = t.kind === 'DAS' ? simplesRate(t.period, cfg) : null;
  const estimate = t.kind === 'DAS' ? Math.round((revenue * calc.rate) / 100) : null;
  const value = t.amount ?? estimate ?? 0;
  const now = today();
  // A DAS with no guia and no revenue in the app (e.g. notes issued elsewhere) is not called late: nothing known to pay.
  const empty = t.kind === 'DAS' && t.amount == null && !estimate && !t.paid_at;
  // An updated guia (with fine and interest) that can still be paid is not "late": it is due on its pay-until date.
  const late = t.due_date < now && !(t.pay_until && t.pay_until >= now);
  return { id: t.id, kind: t.kind, description: t.description, period: t.period, due_date: t.due_date, revenue, revenue_auto: t.revenue == null,
    amount: t.amount, estimate, value, calc, barcode: t.barcode, has_pdf: !!t.pdf_name, pdf_name: t.pdf_name, paid_at: t.paid_at, paid_amount: t.paid_amount,
    notes: t.notes, doc_number: t.doc_number, pay_until: t.pay_until,
    rf: t.rf_checked_at ? { declared: !!t.rf_declared, paid: !!t.rf_paid, checked_at: t.rf_checked_at } : null,
    decl: t.decl_id ? { id: t.decl_id, at: t.decl_at, recibo: !!t.decl_recibo } : null,
    status: t.paid_at ? 'paid' : empty ? 'empty' : late ? 'late' : 'open',
    days_late: !t.paid_at && !empty && late ? Math.round((Date.parse(now) - Date.parse(t.due_date)) / 86_400_000) : 0 };
}
// For the month screen: taxes due in the month plus any late one.
function taxesForMonth(period) {
  ensureDas(); ensureProlabore();
  const cfg = taxSettings();
  return db.prepare("SELECT * FROM taxes WHERE substr(due_date, 1, 7) = ? OR (paid_at IS NULL AND due_date < ?) ORDER BY due_date")
    .all(period, today()).map((t) => taxPublic(t, cfg)).filter((t) => t.value > 0 || t.status === 'late' || t.amount != null);
}
function parseTax(body, existing) {
  const errors = [];
  const kind = existing ? existing.kind : String(body.kind || '');
  if (!TAX_KINDS.includes(kind)) errors.push('Tipo de guia inválido');
  const description = String(body.description ?? existing?.description ?? '').trim().slice(0, 120) || (kind === 'DAS' ? 'DAS - Simples Nacional' : kind);
  const period = existing?.kind === 'DAS' ? existing.period : body.period;
  if (!isPeriod(period)) errors.push('Competência inválida');
  const due_date = body.due_date;
  if (!isDate(due_date)) errors.push('Vencimento inválido');
  const cents = (v, name) => {
    if (v === '' || v == null) return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 0) errors.push(`${name} inválido`);
    return n;
  };
  const amount = cents(body.amount, 'Valor da guia');
  const revenue = kind === 'DAS' ? cents(body.revenue, 'Faturamento') : null;
  const barcode = String(body.barcode || '').replace(/[^\d]/g, '').slice(0, 60);
  const notes = String(body.notes || '').trim().slice(0, 500);
  let paid_at = body.paid_at || null, paid_amount = null;
  if (paid_at) {
    if (!isDate(paid_at)) errors.push('Data de pagamento inválida');
    paid_amount = cents(body.paid_amount ?? amount, 'Valor pago');
  }
  return { errors, tax: { kind, description, period, due_date, amount, revenue, barcode, notes, paid_at, paid_amount } };
}

async function taxRoutes(req, res, method, p) {
  if (!p.startsWith('/api/taxes')) return undefined;
  if (p === '/api/taxes/settings' && method === 'GET') {
    const cfg = taxSettings(), now = today().slice(0, 7);
    return send(res, 200, { ...cfg, current: simplesRate(now, cfg), msgs_new: setting('rf_msgs_new', '0') === '1', esocial: !!NFSE.cred, prolabore_taxes: prolaboreTaxes(cfg.prolabore, cfg.inss_outro), serpro: SERPRO ? { trial: SERPRO.trial } : null });
  }
  const dp = p.match(/^\/api\/taxes\/(\d+)\/(declaracao|recibo)$/);
  if (dp && method === 'GET') {
    const t = db.prepare('SELECT period, decl_pdf, decl_recibo FROM taxes WHERE id = ?').get(Number(dp[1]));
    const pdf = t && (dp[2] === 'recibo' ? t.decl_recibo : t.decl_pdf);
    if (!pdf) return send(res, 404, { error: 'Documento não encontrado' });
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="PGDAS-D-${t.period}-${dp[2]}.pdf"` });
    res.end(Buffer.from(pdf));
    return true;
  }
  if (p.startsWith('/api/taxes/defis')) {
    if (!SERPRO) return send(res, 400, { error: 'Integra Contador não configurado' });
    try {
      return await defisRoutes(req, res, method, p);
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }
  if (p.startsWith('/api/taxes/esocial')) {
    if (!NFSE.cred) return send(res, 400, { error: 'Certificado digital não configurado' });
    try {
      return await esocialRoutes(req, res, method, p);
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }
  if (p.startsWith('/api/taxes/rf') || /^\/api\/taxes\/\d+\/(gerar|declarar)$/.test(p)) {
    if (!SERPRO) return send(res, 400, { error: 'Integra Contador não configurado' });
    try {
      return await serproRoutes(req, res, method, p);
    } catch (err) {
      console.error(`Receita (${method} ${p}):`, err.message); // keep the Receita's answer for support
      return send(res, 502, { error: err.message });
    }
  }
  if (p === '/api/taxes/settings' && method === 'PUT') {
    const body = await readJson(req);
    if (!isPeriod(body.das_start) || body.das_start > today().slice(0, 7)) return send(res, 400, { error: 'Mês inicial inválido' });
    const pl = Math.round(Number(body.prolabore || 0));
    if (!Number.isFinite(pl) || pl < 0 || pl > 10_000_000) return send(res, 400, { error: 'Pró-labore inválido' });
    if (pl && !isPeriod(body.prolabore_start)) return send(res, 400, { error: 'Mês de início do pró-labore inválido' });
    if (body.anexo != null && !['FATOR_R', 'III', 'IV', 'V'].includes(body.anexo)) return send(res, 400, { error: 'Anexo inválido' });
    setSetting('das_start', body.das_start);
    if (body.anexo) setSetting('simples_anexo', body.anexo);
    setSetting('prolabore', pl);
    if (pl) setSetting('prolabore_start', body.prolabore_start);
    setSetting('inss_outro', body.inss_outro ? '1' : '0');
    // Unpaid, untouched pró-labore DARFs follow the new setting (recreated on the next read).
    db.prepare("DELETE FROM taxes WHERE kind = 'DARF' AND description = ? AND paid_at IS NULL AND pdf_name IS NULL AND barcode = ''").run(INSS_DESC);
    // DAS rows before the new start that were never touched go away; anything with data stays.
    db.prepare("DELETE FROM taxes WHERE kind = 'DAS' AND period < ? AND amount IS NULL AND revenue IS NULL AND paid_at IS NULL AND pdf_name IS NULL AND barcode = ''").run(body.das_start);
    return send(res, 200, taxSettings());
  }
  if (p === '/api/taxes' && method === 'GET') {
    ensureDas(); ensureProlabore();
    const cfg = taxSettings();
    return send(res, 200, db.prepare('SELECT * FROM taxes ORDER BY due_date DESC, kind').all().map((t) => taxPublic(t, cfg)));
  }
  if (p === '/api/taxes' && method === 'POST') {
    const { errors, tax } = parseTax(await readJson(req));
    if (!errors.length && tax.kind === 'DAS' && db.prepare("SELECT 1 FROM taxes WHERE kind = 'DAS' AND period = ?").get(tax.period)) errors.push('Já existe o DAS desta competência');
    if (errors.length) return send(res, 400, { error: errors.join('. ') });
    const r = db.prepare(`INSERT INTO taxes (kind, description, period, due_date, amount, revenue, barcode, notes, paid_at, paid_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(tax.kind, tax.description, tax.period, tax.due_date, tax.amount, tax.revenue, tax.barcode, tax.notes, tax.paid_at, tax.paid_amount);
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  const m = p.match(/^\/api\/taxes\/(\d+)(?:\/(pdf|pay))?$/);
  if (!m) return undefined;
  const t = db.prepare('SELECT * FROM taxes WHERE id = ?').get(Number(m[1]));
  if (!t) return send(res, 404, { error: 'Guia não encontrada' });
  if (!m[2] && method === 'PUT') {
    const { errors, tax } = parseTax(await readJson(req), t);
    if (errors.length) return send(res, 400, { error: errors.join('. ') });
    db.prepare('UPDATE taxes SET description=?, due_date=?, amount=?, revenue=?, barcode=?, notes=?, paid_at=?, paid_amount=? WHERE id=?')
      .run(tax.description, tax.due_date, tax.amount, tax.revenue, tax.barcode, tax.notes, tax.paid_at, tax.paid_amount, t.id);
    return send(res, 200, { ok: true });
  }
  if (!m[2] && method === 'DELETE') {
    if (t.kind === 'DAS') return send(res, 400, { error: 'O DAS mensal não pode ser excluído (ajuste o mês inicial em Configurar)' });
    db.prepare('DELETE FROM taxes WHERE id = ?').run(t.id);
    return send(res, 200, { ok: true });
  }
  if (m[2] === 'pay' && method === 'POST') {
    const body = await readJson(req);
    const paid_at = body.paid_at || today();
    const paid_amount = Math.round(Number(body.paid_amount));
    if (!isDate(paid_at)) return send(res, 400, { error: 'Data de pagamento inválida' });
    if (!Number.isFinite(paid_amount) || paid_amount <= 0) return send(res, 400, { error: 'Valor pago inválido' });
    db.prepare('UPDATE taxes SET paid_at = ?, paid_amount = ? WHERE id = ?').run(paid_at, paid_amount, t.id);
    return send(res, 200, { ok: true });
  }
  if (m[2] === 'pay' && method === 'DELETE') {
    db.prepare('UPDATE taxes SET paid_at = NULL, paid_amount = NULL WHERE id = ?').run(t.id);
    return send(res, 200, { ok: true });
  }
  if (m[2] === 'pdf' && method === 'GET') {
    if (!t.pdf) return send(res, 404, { error: 'Sem PDF anexado' });
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${(t.pdf_name || 'guia.pdf').replace(/[^\w.-]/g, '_')}"` });
    res.end(Buffer.from(t.pdf));
    return true;
  }
  if (m[2] === 'pdf' && method === 'PUT') {
    const body = await readJson(req, 7_000_000); // base64 of up to ~5 MB
    const pdf = Buffer.from(String(body.data || ''), 'base64');
    if (pdf.length > 5_000_000) return send(res, 413, { error: 'PDF maior que 5 MB' });
    if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') return send(res, 400, { error: 'O arquivo não é um PDF' });
    db.prepare('UPDATE taxes SET pdf = ?, pdf_name = ? WHERE id = ?').run(pdf, String(body.name || 'guia.pdf').slice(0, 120), t.id);
    return send(res, 200, { ok: true });
  }
  if (m[2] === 'pdf' && method === 'DELETE') {
    db.prepare('UPDATE taxes SET pdf = NULL, pdf_name = NULL WHERE id = ?').run(t.id);
    return send(res, 200, { ok: true });
  }
  return undefined;
}

// Receita (Integra Contador): generate the DAS, check declarations/payments, tax situation report.
// ---------- DEFIS (annual, due 31/03 of the next year) ----------
// IRPJ share of the DAS by anexo and faixa (LC 123, annexes): used for the tax-free profit limit.
const IRPJ_SHARE = { III: [4, 4, 4, 4, 4, 35], IV: [18.8, 19.8, 20.8, 17.8, 18.8, 53.5], V: [25, 23, 24, 21, 23, 35] };
const isCpf = (c) => {
  if (!/^\d{11}$/.test(c) || /^(\d)\1+$/.test(c)) return false;
  const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += Number(c[i]) * (n + 1 - i); return ((s * 10) % 11) % 10; };
  return dv(9) === Number(c[9]) && dv(10) === Number(c[10]);
};

async function defisDelivered() {
  // Once a day, ask the Receita which years were delivered (also catches ones sent by an accountant).
  if (setting('defis_checked', '') !== today() && !SERPRO.trial) {
    try {
      for (const d of await SERPRO.defisEntregues()) db.prepare('INSERT OR IGNORE INTO defis (ano, id, sent_at) VALUES (?, ?, ?)').run(d.ano, d.id, d.dataHora ? `${d.dataHora.slice(0, 4)}-${d.dataHora.slice(4, 6)}-${d.dataHora.slice(6, 8)}` : today());
      setSetting('defis_checked', today());
    } catch (err) { console.error('DEFIS:', err.message); }
  }
  return new Set(db.prepare('SELECT ano FROM defis').all().map((r) => r.ano));
}

function defisInfo(ano) {
  const cfg = taxSettings();
  let receita = 0, irpj = 0, prolabore = 0;
  const pendentes = [];
  for (let m = 1; m <= 12; m++) {
    const p = `${ano}-${pad(m)}`;
    const t = db.prepare("SELECT revenue, decl_id, rf_declared FROM taxes WHERE kind = 'DAS' AND period = ?").get(p);
    const r = t?.revenue ?? nfseRevenue.get(p).v;
    receita += r;
    if (r) {
      const c = simplesRate(p, cfg), i = ANEXO[c.anexo].findIndex(([lim]) => c.rbt12 / 100 <= lim);
      irpj += (r * c.rate / 100) * IRPJ_SHARE[c.anexo][i < 0 ? 5 : i] / 100;
    }
    if (t && !t.decl_id && !t.rf_declared && p < today().slice(0, 7)) pendentes.push(p);
    if (cfg.prolabore && isPeriod(cfg.prolabore_start) && p >= cfg.prolabore_start) prolabore += cfg.prolabore;
  }
  const despesas = db.prepare("SELECT COALESCE(SUM(COALESCE(paid_amount, amount, 0)), 0) AS v FROM taxes WHERE substr(paid_at, 1, 4) = ? AND description != ?").get(String(ano), INSS_DESC).v;
  const sent = db.prepare('SELECT ano, id, sent_at, recibo IS NOT NULL AS recibo FROM defis WHERE ano = ?').get(ano);
  return { ano, prazo: `${ano + 1}-03-31`, aberta: today() >= `${ano + 1}-01-01`, receita, despesas, prolabore,
    limite: Math.max(0, Math.round(receita * 0.32 - irpj)), pendentes, enviada: sent || null,
    socios: JSON.parse(setting('socios', '[]')), saldo_inicial: Number(setting(`defis_saldo_${ano - 1}`, '')) || null };
}

// Profit paid to the partners = cash in - cash out - what is left in the bank. Up to the limit it is tax-free;
// the rest (and the pró-labore) is taxable income of the partner.
function defisSplit(info, b) {
  const lucro = Math.max(0, b.saldo_inicial + info.receita - b.despesas - info.prolabore - b.saldo_final);
  const isento = Math.min(lucro, info.limite), excesso = lucro - isento;
  const socios = b.socios.map((x) => ({ cpf: x.cpf, pct: x.pct, isentos: Math.round(isento * x.pct / 100),
    tributaveis: Math.round((excesso + info.prolabore) * x.pct / 100) }));
  return { lucro, isento, excesso, socios };
}

async function defisRoutes(req, res, method, p) {
  if (p === '/api/taxes/defis' && method === 'GET') {
    const done = await defisDelivered();
    const y = Number(today().slice(0, 4));
    // The one to do now is last year's; if it is delivered, show this year's (opens in January).
    const ano = done.has(y - 1) ? y : y - 1;
    return send(res, 200, defisInfo(ano));
  }
  const dr = p.match(/^\/api\/taxes\/defis\/(\d{4})\/(declaracao|recibo)$/);
  if (dr && method === 'GET') {
    const row = db.prepare('SELECT pdf, recibo FROM defis WHERE ano = ?').get(Number(dr[1]));
    const pdf = row && (dr[2] === 'recibo' ? row.recibo : row.pdf);
    if (!pdf) return send(res, 404, { error: 'Documento não encontrado' });
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="DEFIS-${dr[1]}-${dr[2]}.pdf"` });
    res.end(Buffer.from(pdf));
    return true;
  }
  if (p === '/api/taxes/defis' && method === 'POST') {
    const b = await readJson(req);
    const ano = Number(b.ano), info = defisInfo(ano);
    const money = (v) => Number.isInteger(v) && Math.abs(v) < 1e12;
    if (!info.aberta) return send(res, 400, { error: `A DEFIS ${ano} só pode ser entregue a partir de 01/01/${ano + 1}` });
    if (!money(b.saldo_inicial) || !money(b.saldo_final) || !money(b.despesas) || b.despesas < 0) return send(res, 400, { error: 'Valores inválidos' });
    const socios = (Array.isArray(b.socios) ? b.socios : []).map((x) => ({ cpf: String(x.cpf || '').replace(/\D/g, ''), pct: Math.round(Number(x.pct) * 100) / 100 }));
    if (!socios.length || socios.some((x) => !isCpf(x.cpf))) return send(res, 400, { error: 'CPF de sócio inválido' });
    if (Math.abs(socios.reduce((a, x) => a + x.pct, 0) - 100) > 0.001) return send(res, 400, { error: 'A participação dos sócios precisa somar 100%' });
    const split = defisSplit(info, { ...b, socios });
    if (!b.transmitir) return send(res, 200, { ...info, ...split }); // summary for the user to confirm
    if (info.pendentes.length) return send(res, 400, { error: 'Declare antes o Simples (PGDAS-D) de todos os meses do ano' });
    setSetting('socios', JSON.stringify(socios));
    const r = await SERPRO.entregarDefis({ ano, socios: split.socios, saldoInicial: b.saldo_inicial, saldoFinal: b.saldo_final, despesas: b.despesas });
    db.prepare(`INSERT INTO defis (ano, id, pdf, recibo, dados) VALUES (?, ?, ?, ?, ?) ON CONFLICT (ano) DO UPDATE SET id = excluded.id,
      sent_at = datetime('now'), pdf = excluded.pdf, recibo = excluded.recibo, dados = excluded.dados`).run(ano, r.id, r.pdf, r.recibo, JSON.stringify({ ...b, ...split }));
    setSetting(`defis_saldo_${ano}`, String(b.saldo_final)); // next year's opening balance
    return send(res, 200, { id: r.id, recibo: !!r.recibo });
  }
  return send(res, 404, { error: 'Não encontrado' });
}

// ---------- eSocial "sem movimento" (also clears the DCTFWeb of each month) ----------
const ES_AMB = process.env.ESOCIAL_AMBIENTE === '2' ? 2 : 1;
const ES_DONE = { 537: 'cadastro já existia', 620: 'mês já estava fechado' }; // eSocial codes that mean "already done"

// Months that still need an S-1299: from the start month to last month, stopping where the pró-labore begins.
function esocialEnd() {
  const cfg = taxSettings();
  let end = monthIndex(today().slice(0, 7)) - 1;
  if (cfg.prolabore && isPeriod(cfg.prolabore_start)) end = Math.min(end, monthIndex(cfg.prolabore_start) - 1);
  return end;
}
function esocialPending() {
  const start = setting('esocial_start', '');
  if (!isPeriod(start)) return null;
  const end = esocialEnd();
  const done = new Set(db.prepare("SELECT period FROM esocial WHERE ambiente = ? AND status IN ('ok', 'sent')").all(String(ES_AMB)).map((r) => r.period));
  const out = [];
  for (let i = monthIndex(start); i <= end; i++) if (!done.has(fromIndex(i))) out.push(fromIndex(i));
  return out;
}

const saveEsocial = db.prepare(`INSERT INTO esocial (ambiente, period, event_id, protocolo, recibo, status, msg) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (ambiente, period) DO UPDATE SET event_id = excluded.event_id, protocolo = excluded.protocolo, recibo = excluded.recibo,
  status = excluded.status, msg = excluded.msg, sent_at = datetime('now')`);

// Sends one lote and waits for the result (usually seconds). Unfinished lotes stay 'sent' and are checked later.
async function esocialSend(grupo, items) {
  const cnpj = NFSE.cred.cnpj, now = new Date();
  const events = items.map((it, i) => {
    const id = esocial.eventId(cnpj, now, i + 1);
    return { ...it, id, xml: it.build(id) };
  });
  const protocolo = await esocial.enviar(ES_AMB, NFSE.cred, cnpj, grupo, events);
  for (const e of events) saveEsocial.run(String(ES_AMB), e.period, e.id, protocolo, null, 'sent', null);
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    if (await esocialCheck(protocolo)) break;
  }
  return events.map((e) => db.prepare('SELECT * FROM esocial WHERE ambiente = ? AND period = ?').get(String(ES_AMB), e.period));
}

async function esocialCheck(protocolo) {
  const result = await esocial.consultar(ES_AMB, NFSE.cred, protocolo);
  if (!result) return false;
  for (const r of result) {
    const row = db.prepare('SELECT period FROM esocial WHERE ambiente = ? AND event_id = ?').get(String(ES_AMB), r.id);
    if (!row) continue;
    const done = ES_DONE[r.codigo] || (r.ok ? null : Object.keys(ES_DONE).find((c) => r.erros.some((m) => m.startsWith(c + ':'))));
    saveEsocial.run(String(ES_AMB), row.period, r.id, protocolo, r.recibo, r.ok || done ? 'ok' : 'error', r.ok ? null : done ? ES_DONE[done] : r.erros.join(' | '));
  }
  return true;
}

// The Receita's tax situation report lists the months without DCTFWeb: the oldest one is where the eSocial starts.
function learnSitfis(pdf) {
  try {
    const months = sitfisMonths(pdfText(pdf), 'Omissão de DCTFWeb');
    const start = setting('esocial_start', '');
    if (months.length && (!isPeriod(start) || months[0] < start)) setSetting('esocial_start', months[0]);
    else if (!months.length && !isPeriod(start)) setSetting('esocial_start', fromIndex(esocialEnd())); // nothing late: from last month on
  } catch (err) {
    console.error('Situação fiscal: não consegui ler o relatório:', err.message);
  }
}

async function esocialRoutes(req, res, method, p) {
  if (p === '/api/taxes/esocial' && method === 'GET') {
    // First time: read the months from the Situação fiscal report (once a day at most, it is a paid call).
    if (!isPeriod(setting('esocial_start', '')) && SERPRO && !SERPRO.trial && setting('sitfis_auto', '') !== today()) {
      setSetting('sitfis_auto', today());
      try { learnSitfis(await SERPRO.sitfis()); } catch (err) { console.error('Situação fiscal:', err.message); }
    }
    for (const { protocolo } of db.prepare("SELECT DISTINCT protocolo FROM esocial WHERE ambiente = ? AND status = 'sent'").all(String(ES_AMB))) await esocialCheck(protocolo).catch(() => {});
    const rows = db.prepare("SELECT period, recibo, status, msg, sent_at FROM esocial WHERE ambiente = ? ORDER BY period DESC").all(String(ES_AMB));
    return send(res, 200, { ambiente: ES_AMB, start: setting('esocial_start', ''), end: fromIndex(esocialEnd()), pending: esocialPending(), rows });
  }
  if (p === '/api/taxes/esocial/sitfis' && method === 'POST') {
    if (!SERPRO) return send(res, 400, { error: 'Integra Contador não configurado' });
    learnSitfis(await SERPRO.sitfis());
    return send(res, 200, { start: setting('esocial_start', '') });
  }
  if (p === '/api/taxes/esocial/sem-movimento' && method === 'POST') {
    const body = await readJson(req);
    // The confirmed list must be the one on screen (it may have changed meanwhile).
    const pending = esocialPending();
    if (!pending) return send(res, 400, { error: 'Ainda não sei desde quando enviar: gere o relatório "Situação fiscal"' });
    if (Array.isArray(body.months) && body.months.join() !== pending.join()) return send(res, 409, { error: 'A lista de meses mudou: confira de novo antes de enviar' });
    body.start = setting('esocial_start', '');
    if (!pending.length) return send(res, 400, { error: 'Não há mês pendente para enviar' });
    const cnpj = NFSE.cred.cnpj;
    // 1) Company registration (once). "Already exists" counts as done.
    const reg = db.prepare("SELECT status FROM esocial WHERE ambiente = ? AND period = 'S-1000'").get(String(ES_AMB));
    if (reg?.status !== 'ok') {
      const [r] = await esocialSend(1, [{ period: 'S-1000', build: (id) => esocial.s1000({ cnpj, ambiente: ES_AMB, iniValid: body.start }, id, NFSE.cred) }]);
      if (r.status !== 'ok') return send(res, 502, { error: r.status === 'sent' ? 'O eSocial ainda está processando o cadastro da empresa. Tente de novo em alguns minutos.' : `Cadastro da empresa no eSocial recusado: ${r.msg}` });
    }
    // 2) One S-1299 per month, up to 50 per lote.
    const rows = [];
    for (let i = 0; i < pending.length; i += 50) {
      rows.push(...await esocialSend(3, pending.slice(i, i + 50).map((period) => ({ period, build: (id) => esocial.s1299({ cnpj, ambiente: ES_AMB, period }, id, NFSE.cred) }))));
    }
    return send(res, 200, { ok: rows.filter((r) => r.status === 'ok').length, waiting: rows.filter((r) => r.status === 'sent').length,
      errors: rows.filter((r) => r.status === 'error').map((r) => ({ period: r.period, msg: r.msg })) });
  }
  return send(res, 404, { error: 'Não encontrado' });
}

async function serproRoutes(req, res, method, p) {
  const g = p.match(/^\/api\/taxes\/(\d+)\/gerar$/);
  if (g && method === 'POST') {
    const t = db.prepare('SELECT * FROM taxes WHERE id = ?').get(Number(g[1]));
    if (!t) return send(res, 404, { error: 'Guia não encontrada' });
    if (t.kind !== 'DAS') return send(res, 400, { error: 'Só o DAS é gerado pela Receita' });
    if (t.paid_at) return send(res, 400, { error: 'Guia já paga' });
    const d = await SERPRO.gerarDas(t.period);
    const notes = `Gerada na Receita em ${today().split('-').reverse().join('/')}: principal ${(d.principal / 100).toFixed(2)}` +
      (d.multa || d.juros ? `, multa ${(d.multa / 100).toFixed(2)}, juros ${(d.juros / 100).toFixed(2)}` : '') + (d.observacao ? `. ${d.observacao}` : '');
    db.prepare(`UPDATE taxes SET amount = ?, barcode = ?, pdf = ?, pdf_name = ?, doc_number = ?, pay_until = ?, due_date = COALESCE(?, due_date), notes = ? WHERE id = ?`)
      .run(d.total, d.linhaDigitavel, d.pdf, `DAS-${t.period}.pdf`, d.numero, d.pagarAte, d.vencimento, notes.slice(0, 500), t.id);
    return send(res, 200, { total: d.total, pagar_ate: d.pagarAte, linha: !!d.linhaDigitavel, demo: SERPRO.trial });
  }
  const dc = p.match(/^\/api\/taxes\/(\d+)\/declarar$/);
  if (dc && method === 'POST') {
    const body = await readJson(req);
    const t = db.prepare('SELECT * FROM taxes WHERE id = ?').get(Number(dc[1]));
    if (!t || t.kind !== 'DAS') return send(res, 404, { error: 'DAS não encontrado' });
    if (t.period >= today().slice(0, 7)) return send(res, 400, { error: 'O mês ainda não terminou: declare a partir do dia 1º do mês seguinte' });
    const cfg = taxSettings();
    const receita = t.revenue ?? nfseRevenue.get(t.period).v;
    const folhas = [];
    // 12 months before the competência plus the competência itself (MSG_ISN_029 asks for it on Fator R activities)
    for (let i = monthIndex(t.period) - 12; i <= monthIndex(t.period); i++) {
      const per = fromIndex(i);
      folhas.push({ period: per, cents: cfg.prolabore && per >= cfg.prolabore_start ? cfg.prolabore : 0 });
    }
    const args = { period: t.period, tipo: t.rf_declared || t.decl_id ? 2 : 1, receita, folhas, idAtividade: pgdasAtividade(cfg), transmitir: !!body.transmitir };
    if (body.transmitir) {
      if (!Array.isArray(body.valores)) return send(res, 400, { error: 'Calcule antes de transmitir' });
      args.valores = body.valores.map((v) => ({ codigo: Number(v.codigo), cents: Math.round(Number(v.cents)) }));
    }
    const r = await SERPRO.declarar(args);
    const notas = db.prepare("SELECT COUNT(*) AS n FROM nfse WHERE ambiente = '1' AND status = 'issued' AND substr(competencia, 1, 7) = ?").get(t.period).n;
    if (!body.transmitir) return send(res, 200, { receita, notas, tipo: args.tipo, valores: r.valores, total: r.total, late: today() > dasDue(t.period), manual_revenue: t.revenue != null });
    db.prepare("UPDATE taxes SET decl_id = ?, decl_at = datetime('now'), decl_pdf = ?, decl_recibo = ?, rf_declared = 1, rf_checked_at = datetime('now'), revenue = COALESCE(revenue, ?) WHERE id = ?")
      .run(r.id || 'transmitida', r.pdfDeclaracao, r.pdfRecibo, receita, t.id);
    // Late delivery: the fine (MAED) comes as its own DARF.
    if (r.maed?.total) {
      db.prepare("INSERT INTO taxes (kind, description, period, due_date, amount, barcode, pdf, pdf_name, doc_number, notes) VALUES ('DARF', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(`Multa por atraso PGDAS-D ${t.period.slice(5)}/${t.period.slice(0, 4)}`, t.period, r.maed.vencimento || today(), r.maed.total, r.maed.linhaDigitavel || '', r.maed.pdf,
          `MAED-${t.period}.pdf`, r.maed.numero || null, 'Multa por entrega da declaração fora do prazo (pague até o vencimento para manter a redução).');
    }
    return send(res, 200, { id: r.id, total: r.total, maed: r.maed?.total || 0, demo: SERPRO.trial });
  }
  if (p === '/api/taxes/rf/cobranca' && method === 'POST') {
    const { period } = await readJson(req);
    if (!isPeriod(period) || period >= today().slice(0, 7)) return send(res, 400, { error: 'Competência inválida' });
    const d = await SERPRO.gerarDasCobranca(period);
    const label = `${period.slice(5)}/${period.slice(0, 4)}`;
    const ex = db.prepare("SELECT id FROM taxes WHERE kind = 'OUTRO' AND period = ? AND description LIKE 'DAS de cobrança%' AND paid_at IS NULL").get(period);
    const vals = [d.total, d.linhaDigitavel, d.pdf, `DAS-cobranca-${period}.pdf`, d.numero, d.pagarAte, d.vencimento || today(),
      `Débito do Simples ${label} em cobrança: principal ${(d.principal / 100).toFixed(2)}, multa ${(d.multa / 100).toFixed(2)}, juros ${(d.juros / 100).toFixed(2)}.`];
    if (ex) db.prepare('UPDATE taxes SET amount = ?, barcode = ?, pdf = ?, pdf_name = ?, doc_number = ?, pay_until = ?, due_date = ?, notes = ? WHERE id = ?').run(...vals, ex.id);
    else db.prepare("INSERT INTO taxes (kind, description, period, amount, barcode, pdf, pdf_name, doc_number, pay_until, due_date, notes) VALUES ('OUTRO', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(`DAS de cobrança ${label}`, period, ...vals);
    return send(res, 200, { total: d.total, pagar_ate: d.pagarAte, demo: SERPRO.trial });
  }
  if (p === '/api/taxes/rf/mensagens' && method === 'GET') {
    const list = await SERPRO.mensagens();
    setSetting('rf_msgs_new', list.some((m) => !m.lida) ? '1' : '0');
    return send(res, 200, list);
  }
  const mm = p.match(/^\/api\/taxes\/rf\/mensagens\/(\d+)$/);
  if (mm && method === 'GET') {
    const msg = await SERPRO.mensagem(mm[1]);
    return send(res, 200, msg);
  }
  if (p === '/api/taxes/rf/check' && method === 'POST') {
    // Declarations and DAS payments of the years that have DAS rows (one billed call per year).
    const years = db.prepare("SELECT DISTINCT substr(period, 1, 4) AS y FROM taxes WHERE kind = 'DAS' ORDER BY y").all().map((r) => r.y);
    let marked = 0, checked = 0;
    for (const y of years) {
      const decl = await SERPRO.declaracoes(y);
      for (const t of db.prepare("SELECT * FROM taxes WHERE kind = 'DAS' AND substr(period, 1, 4) = ?").all(y)) {
        const info = decl[t.period];
        db.prepare("UPDATE taxes SET rf_declared = ?, rf_paid = ?, rf_checked_at = datetime('now') WHERE id = ?").run(info?.declarado ? 1 : 0, info?.pago ? 1 : 0, t.id);
        checked++;
        // Paid at the Receita but not marked here: mark it (the service does not give the payment date).
        if (info?.pago && !t.paid_at) {
          db.prepare('UPDATE taxes SET paid_at = ?, paid_amount = COALESCE(amount, paid_amount), notes = trim(notes || ?) WHERE id = ?')
            .run(today(), ' Pagamento confirmado na Receita (data real não informada pelo serviço).', t.id);
          marked++;
        }
      }
    }
    return send(res, 200, { checked, marked, years, demo: SERPRO.trial });
  }
  if (p === '/api/taxes/rf/sitfis' && method === 'GET') {
    const pdf = await SERPRO.sitfis();
    learnSitfis(pdf);
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="situacao-fiscal-${today()}${SERPRO.trial ? '-DEMO' : ''}.pdf"` });
    res.end(pdf);
    return true;
  }
  return send(res, 404, { error: 'Não encontrado' });
}

// ---------- NFS-e ----------
const nfsePublic = (n) => n && { id: n.id, bill_id: n.bill_id, period: n.period, ambiente: n.ambiente, status: n.status, chave: n.chave,
  numero: n.numero, customer_name: n.customer_name, amount: n.amount, competencia: n.competencia, description: n.description, error: n.error,
  created_at: n.created_at, cancelled_at: n.cancelled_at, cancel_reason: n.cancel_reason, auto: n.auto, source: n.source };
const nfseById = db.prepare('SELECT * FROM nfse WHERE id = ?');
const httpError = (status, message) => Object.assign(new Error(message), { status });

// Same text the emit dialog proposes: "<service> Ref. <Previous month YYYY>".
function defaultDescription(bill, customer, period) {
  const [y, m] = period.split('-').map(Number);
  const ref = new Date(y, m - 2, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }).replace(' de ', ' ');
  return `${customer.service_desc || bill.description} Ref. ${ref.charAt(0).toUpperCase()}${ref.slice(1)}`;
}

// Emits one note for a receipt occurrence. Throws an error with .status for the HTTP answer.
async function emitNfse(bill, period, { amount, competencia, description }, auto = false) {
  if (!NFSE.cfg) throw httpError(400, NFSE.error);
  if (!bill || bill.type !== 'income') throw httpError(404, 'Recebimento não encontrado');
  if (!isPeriod(period) || !occurrence(bill, period)) throw httpError(400, 'Mês inválido para este recebimento');
  const customer = bill.customer_id && db.prepare('SELECT * FROM customers WHERE id = ?').get(bill.customer_id);
  if (!customer) throw httpError(400, 'Defina o cliente (tomador) no recebimento antes de emitir');
  if (!customer.cmun) throw httpError(400, 'Complete o endereço do cliente antes de emitir');
  amount = Math.round(Number(amount));
  description = String(description || '').trim();
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, 'Valor inválido');
  if (!description || description.length > 2000) throw httpError(400, 'Descrição do serviço obrigatória (até 2000 caracteres)');
  if (!isDate(competencia) || competencia > today()) throw httpError(400, 'Competência inválida (não pode ser futura)');

  const { cfg, cred } = NFSE;
  const existing = db.prepare("SELECT * FROM nfse WHERE bill_id = ? AND period = ? AND ambiente = ? AND status IN ('issued', 'pending')").get(bill.id, period, cfg.ambiente);
  if (existing) {
    throw httpError(409, existing.status === 'issued'
      ? `Já existe a NFS-e nº ${existing.numero} para este recebimento`
      : 'Há uma emissão aguardando confirmação para este recebimento. Use "Verificar".');
  }

  // Reserve the DPS number first, so a crash never reuses it.
  const last = db.prepare('SELECT MAX(ndps) AS n FROM nfse WHERE ambiente = ? AND serie = ?').get(cfg.ambiente, cfg.serie).n;
  // Test env starts at 100: numbers below were used by setup tests and Sefin refuses a repeated DPS.
  const nDPS = last ? last + 1 : Number(process.env.NFSE_NDPS_INICIAL || (cfg.ambiente === '2' ? 100 : 1));
  const { id: dpsId, xml } = nfse.buildInfDps(cfg, {
    nDPS,
    dhEmi: nfse.isoWithOffset(new Date(Date.now() - 30_000)), // a little in the past: Sefin rejects future dhEmi
    dCompet: competencia,
    toma: customer,
    description,
    amount,
  });
  const rowId = Number(db.prepare(`INSERT INTO nfse (bill_id, period, ambiente, serie, ndps, dps_id, status, customer_name, amount, competencia, description, auto)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`).run(bill.id, period, cfg.ambiente, cfg.serie, nDPS, dpsId, customer.name, amount, competencia, description, auto ? 1 : 0).lastInsertRowid);
  try {
    const r = await nfse.sendDps(cfg.ambiente, cred, nfse.signDps(xml, dpsId, cred), dpsId);
    db.prepare("UPDATE nfse SET status = 'issued', chave = ?, numero = ?, xml = ?, error = NULL WHERE id = ?").run(r.chave, r.numero, r.xml, rowId);
    return { ...nfsePublic(nfseById.get(rowId)), alertas: r.alertas };
  } catch (err) {
    db.prepare('UPDATE nfse SET status = ?, error = ? WHERE id = ?').run(err.rejected ? 'failed' : 'pending', err.message, rowId);
    throw httpError(err.rejected ? 422 : 502, err.message);
  }
}

// Receipts with automatic emission and what happens with them this month.
function schedules() {
  const period = today().slice(0, 7);
  const [y, m] = period.split('-').map(Number);
  return db.prepare(`SELECT b.*, c.name AS customer_name FROM bills b LEFT JOIN customers c ON c.id = b.customer_id
                     WHERE b.type = 'income' AND b.nf_day IS NOT NULL ORDER BY b.nf_day, b.description`).all().map((b) => {
    const note = NFSE.cfg && db.prepare('SELECT * FROM nfse WHERE bill_id = ? AND period = ? AND ambiente = ? ORDER BY id DESC')
      .get(b.id, period, NFSE.cfg.ambiente);
    // Next month with an occurrence (up to a year ahead).
    let next = null;
    for (let k = note ? 1 : 0; k < 13 && !next; k++) {
      const per = `${new Date(y, m - 1 + k, 1).getFullYear()}-${pad(new Date(y, m - 1 + k, 1).getMonth() + 1)}`;
      if (occurrence(b, per)) next = `${per}-${pad(b.nf_day)}`;
    }
    return { bill_id: b.id, description: b.description, customer_name: b.customer_name, amount: b.amount, nf_day: b.nf_day,
      next, this_month: note ? nfsePublic(note) : null };
  });
}

// Runs every few minutes: emits the current month's note of each scheduled receipt once its day arrives.
// Only the current month (never past ones), and only if the month has no note at all: a failed or
// cancelled one is not redone automatically, it waits for the user.
let scheduling = false;
async function runSchedules() {
  if (!NFSE.cfg || scheduling) return;
  scheduling = true;
  try {
    const now = today();
    const period = now.slice(0, 7);
    for (const bill of db.prepare("SELECT * FROM bills WHERE type = 'income' AND nf_day IS NOT NULL AND customer_id IS NOT NULL").all()) {
      if (Number(now.slice(8)) < bill.nf_day || !occurrence(bill, period)) continue;
      if (db.prepare('SELECT 1 FROM nfse WHERE bill_id = ? AND period = ? AND ambiente = ?').get(bill.id, period, NFSE.cfg.ambiente)) continue;
      const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(bill.customer_id);
      // A note for this client already issued this month elsewhere (Emissor Nacional) also counts: never duplicate.
      if (db.prepare("SELECT 1 FROM nfse WHERE ambiente = ? AND status IN ('issued', 'pending') AND substr(competencia, 1, 7) = ? AND instr(xml, ?) > 0")
        .get(NFSE.cfg.ambiente, period, customer.doc.length === 11 ? `<CPF>${customer.doc}</CPF>` : `<CNPJ>${customer.doc}</CNPJ>`)) continue;
      const pay = db.prepare('SELECT amount FROM payments WHERE bill_id = ? AND period = ?').get(bill.id, period);
      try {
        const n = await emitNfse(bill, period, { amount: pay ? pay.amount : bill.amount, competencia: now, description: defaultDescription(bill, customer, period) }, true);
        console.log(`NFS-e agendada emitida: nº ${n.numero} · ${bill.description} · ${period}`);
      } catch (err) {
        console.error(`NFS-e agendada falhou (${bill.description} ${period}): ${err.message}`);
      }
    }
  } finally {
    scheduling = false;
  }
}
// Brings the notes issued outside the app (Emissor Nacional web/app) and their cancellations from the
// national portal into the nfse table, so they show in Notas fiscais and count as revenue. Only notes the
// company issued (received ones are ignored). Incremental by NSU, saved in settings.
// Ties a note issued outside the app to its receipt (same client CNPJ/CPF, receipt due in the competência month),
// so the month screen shows it as issued and nobody emits it twice.
function linkPortalNote(n) {
  const toma = n.xml?.match(/<toma>[\s\S]*?<(?:CNPJ|CPF)>(\d+)</)?.[1];
  const period = n.competencia?.slice(0, 7);
  if (!toma || !period) return;
  const bills = db.prepare("SELECT b.* FROM bills b JOIN customers c ON c.id = b.customer_id WHERE b.type = 'income' AND c.doc = ?").all(toma)
    .filter((b) => occurrence(b, period));
  if (bills.length === 1) db.prepare('UPDATE nfse SET bill_id = ?, period = ? WHERE id = ?').run(bills[0].id, period, n.id);
}
for (const n of db.prepare("SELECT id, xml, competencia FROM nfse WHERE source = 'portal' AND bill_id IS NULL").all()) linkPortalNote(n);

let syncing = false;
async function syncNfse() {
  if (!NFSE.cfg || syncing) return { imported: 0, cancelled: 0 };
  syncing = true;
  try {
    const val = (x, n) => x.match(new RegExp(`<${n}(?:\\s[^>]*)?>([^<]*)</${n}>`))?.[1] ?? '';
    const part = (x, n) => x.match(new RegExp(`<${n}[\\s>][\\s\\S]*?</${n}>`))?.[0] ?? '';
    const unesc = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    const utc = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
    const nsuKey = NFSE.cfg.ambiente === '1' ? 'adn_nsu' : 'adn_nsu_2'; // each environment has its own sequence
    let nsu = Number(db.prepare('SELECT value FROM settings WHERE key = ?').get(nsuKey)?.value || 0);
    let imported = 0, cancelled = 0;
    const ins = db.prepare(`INSERT OR IGNORE INTO nfse (period, ambiente, serie, ndps, dps_id, status, chave, numero, customer_name, amount, competencia, description, xml, created_at, source)
      VALUES (?, '1', ?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?, ?, 'portal')`);
    for (let page = 0; page < 200; page++) {
      const docs = await nfse.distribution('1', NFSE.cred, nsu);
      if (!docs.length) break;
      for (const d of docs) {
        nsu = Math.max(nsu, d.nsu);
        if (d.tipo === 'NFSE') {
          const dps = part(d.xml, 'infDPS');
          if (val(part(d.xml, 'emit'), 'CNPJ') !== NFSE.cred.cnpj || db.prepare('SELECT 1 FROM nfse WHERE chave = ?').get(d.chave)) continue;
          const compet = val(dps, 'dCompet');
          const r = ins.run(compet.slice(0, 7), val(dps, 'serie'), Number(val(dps, 'nDPS')), dps.match(/Id="([^"]+)"/)?.[1] || d.chave, d.chave, val(d.xml, 'nNFSe'),
            unesc(val(part(dps, 'toma'), 'xNome')), Math.round(Number(val(dps, 'vServ')) * 100), compet, unesc(val(dps, 'xDescServ')), d.xml,
            utc(val(d.xml, 'dhProc') || val(dps, 'dhEmi')));
          imported += r.changes;
          if (r.changes) linkPortalNote({ id: Number(r.lastInsertRowid), xml: d.xml, competencia: compet });
        } else if (d.tipo === 'EVENTO' && /<e10(1101|5102)>/.test(d.xml)) {
          const reason = (/<e105102>/.test(d.xml) ? 'Substituída por outra nota: ' : '') + unesc(val(d.xml, 'xMotivo'));
          cancelled += db.prepare("UPDATE nfse SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, cancel_xml = ? WHERE chave = ? AND status <> 'cancelled'")
            .run(utc(val(d.xml, 'dhProc') || val(d.xml, 'dhEvento')), reason, d.xml, val(d.xml, 'chNFSe')).changes;
        }
      }
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(nsuKey, String(nsu));
    }
    if (imported || cancelled) console.log(`Portal Nacional: ${imported} nota(s) importada(s), ${cancelled} cancelamento(s)`);
    return { imported, cancelled };
  } finally {
    syncing = false;
  }
}
// Every 6 h; after a failure (portal or DNS down) it tries again in 10 min.
function syncLoop() {
  syncNfse().then(() => setTimeout(syncLoop, 6 * 3600_000), (e) => { console.error('Importar notas do portal:', e.message); setTimeout(syncLoop, 10 * 60_000); });
}
setTimeout(syncLoop, 5_000);

// Automatic backup: one copy of the database per day (VACUUM INTO, consistent while running), keeps the last
// BACKUP_KEEP days. BACKUP_DIR can point to a folder outside the data volume (another disk, a synced folder).
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP) || 14);
const sqlPath = (f) => `'${f.replace(/'/g, "''")}'`;
function backupDaily() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.join(BACKUP_DIR, `contas-${today()}.db`);
    if (!fs.existsSync(file)) {
      db.exec(`VACUUM INTO ${sqlPath(file)}`);
      console.log(`Backup salvo: ${file}`);
    }
    const all = fs.readdirSync(BACKUP_DIR).filter((f) => /^contas-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    for (const old of all.slice(0, -BACKUP_KEEP)) fs.unlinkSync(path.join(BACKUP_DIR, old));
  } catch (err) {
    console.error('Backup automático falhou:', err.message);
  }
}
setTimeout(backupDaily, 30_000);

// Once a day: is there a new message from the Receita in the Caixa Postal? (one cheap SERPRO call; SERPRO_CHECK_MSGS=0 turns it off)
async function checkRfMessages() {
  if (!SERPRO || SERPRO.trial || process.env.SERPRO_CHECK_MSGS === '0' || setting('rf_msgs_checked', '') === today()) return;
  try {
    const n = await SERPRO.novasMensagens();
    setSetting('rf_msgs_new', n > 0 ? '1' : '0');
    setSetting('rf_msgs_checked', today());
    if (n) console.log('Caixa Postal: há mensagem nova da Receita');
  } catch (err) {
    console.error('Caixa Postal:', err.message);
  }
}
setTimeout(checkRfMessages, 60_000);
setInterval(checkRfMessages, 3600_000);
setInterval(backupDaily, 3600_000);
setTimeout(runSchedules, 20_000);
setInterval(runSchedules, 10 * 60_000);

// Allowed values of each panel field (empty = use the default).
const NFSE_RULES = {
  NFSE_AMBIENTE: [/^[12]$/, 'Ambiente inválido'],
  NFSE_SERIE: [/^\d{1,5}$/, 'Série: até 5 números'],
  NFSE_COD_MUNICIPIO: [/^\d{7}$/, 'Escolha o município'],
  NFSE_FONE: [/^(\d{10,11})?$/, 'Telefone: DDD + número'],
  NFSE_EMAIL: [/^([^\s@]+@[^\s@]+\.[^\s@]+)?$/, 'E-mail inválido'],
  NFSE_OP_SIMPLES: [/^[123]$/, 'Situação no Simples inválida'],
  NFSE_REG_AP_TRIB_SN: [/^[123]$/, 'Forma de apuração inválida'],
  NFSE_REG_ESP_TRIB: [/^[0-69]$/, 'Regime especial inválido'],
  NFSE_COD_TRIB_NAC: [/^\d{6}$/, 'Código do serviço: 6 números (ex.: 010101)'],
  NFSE_COD_TRIB_MUN: [/^(\d{3})?$/, 'Código municipal: 3 números'],
  NFSE_COD_NBS: [/^(\d{9})?$/, 'Código NBS: 9 números'],
  NFSE_PIS_COFINS_CST: [/^(\d{2})?$/, 'CST do PIS/COFINS: 2 números'],
  NFSE_P_TOT_TRIB_SN: [/^(\d{1,2}(\.\d{1,2})?)?$/, 'Percentual de tributos inválido'],
};

async function nfseRoutes(req, res, method, p) {
  if (p === '/api/nfse/config' && method === 'GET') {
    const env = nfseEnv();
    return send(res, 200, { values: Object.fromEntries(NFSE_KEYS.map((k) => [k, env[k] || ''])),
      cert: NFSE.cred ? { cnpj: NFSE.cred.cnpj, name: NFSE.cred.name } : null, error: NFSE.cfg ? null : NFSE.error });
  }
  if (p === '/api/nfse/config' && method === 'PUT') {
    if (!NFSE.cred) return send(res, 400, { error: NFSE.error || 'Certificado digital não configurado' });
    const body = await readJson(req), values = {};
    for (const k of NFSE_KEYS) {
      let v = String(body[k] ?? '').trim();
      if (k === 'NFSE_FONE') v = v.replace(/\D/g, '');
      if (k === 'NFSE_P_TOT_TRIB_SN') v = v.replace(',', '.');
      if (!NFSE_RULES[k][0].test(v)) return send(res, 400, { error: NFSE_RULES[k][1] });
      values[k] = v;
    }
    let cfg;
    try {
      cfg = nfse.readConfig({ ...nfseEnv(), ...values }, NFSE.cred.cnpj);
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
    for (const [k, v] of Object.entries(values)) setSetting(k, v);
    NFSE.cfg = cfg; // takes effect now, no restart
    delete NFSE.error;
    console.log(`NFS-e: configuração salva no painel, ambiente ${cfg.ambiente === '1' ? 'PRODUÇÃO' : 'teste'}`);
    return send(res, 200, { ok: true, ambiente: cfg.ambiente });
  }
  if (p === '/api/nfse/status' && method === 'GET') {
    if (!NFSE.cfg) return send(res, 200, { enabled: false, error: NFSE.error });
    return send(res, 200, { enabled: true, ambiente: NFSE.cfg.ambiente, cnpj: NFSE.cred.cnpj, name: NFSE.cred.name, valid_to: NFSE.cred.validTo.toISOString().slice(0, 10) });
  }
  if (p === '/api/nfse' && method === 'GET') {
    return send(res, 200, db.prepare('SELECT * FROM nfse ORDER BY COALESCE(competencia, created_at) DESC, id DESC LIMIT 500').all().map(nfsePublic));
  }
  if (p === '/api/nfse/schedules' && method === 'GET') return send(res, 200, schedules());
  if (p === '/api/nfse/sync' && method === 'POST') {
    if (!NFSE.cfg) return send(res, 400, { error: NFSE.error });
    try { return send(res, 200, await syncNfse()); } catch (err) { return send(res, 502, { error: err.message }); }
  }
  if (p === '/api/nfse' && method === 'POST') {
    const body = await readJson(req);
    try {
      const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(Number(body.bill_id));
      return send(res, 201, await emitNfse(bill, body.period, body));
    } catch (err) {
      if (!err.status) throw err;
      return send(res, err.status, { error: err.message });
    }
  }
  const m = p.match(/^\/api\/nfse\/(\d+)\/(xml|pdf|check|cancel)$/);
  if (!m) return undefined;
  const n = nfseById.get(Number(m[1]));
  if (!n) return send(res, 404, { error: 'NFS-e não encontrada' });
  const who = (n.customer_name || '').normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const fileName = `NFSe-${n.numero || 'dps' + n.ndps}${who ? '-' + who : ''}${n.ambiente === '2' ? '-TESTE' : ''}${n.status === 'cancelled' ? '-CANCELADA' : ''}`;
  if (m[2] === 'xml' && method === 'GET') {
    if (!n.xml) return send(res, 404, { error: 'XML indisponível' });
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${fileName}.xml"` });
    res.end(n.xml);
    return true;
  }
  if (m[2] === 'pdf' && method === 'GET') {
    if (!n.xml) return send(res, 404, { error: 'Nota sem XML autorizado' });
    let pdf = n.pdf && Buffer.from(n.pdf);
    // Official DANFSe from the government when it answers (cached); otherwise built here from the XML.
    if (!pdf && NFSE.cfg && n.status === 'issued') {
      try {
        pdf = await nfse.fetchDanfse(n.ambiente, NFSE.cred, n.chave);
        db.prepare('UPDATE nfse SET pdf = ? WHERE id = ?').run(pdf, n.id);
      } catch { /* service down: local version below */ }
    }
    if (!pdf) {
      const city = db.prepare('SELECT c.city FROM bills b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').get(n.bill_id)?.city;
      const fmt = (s) => s && new Date(s.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      pdf = buildDanfse(n.xml, { tomaCity: city, cancelled: n.status === 'cancelled' && { at: fmt(n.cancelled_at), reason: n.cancel_reason } });
    }
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${fileName}.pdf"` });
    res.end(pdf);
    return true;
  }
  if (m[2] === 'check' && method === 'POST') {
    if (n.status !== 'pending') return send(res, 200, nfsePublic(n));
    if (!NFSE.cfg) return send(res, 400, { error: NFSE.error });
    try {
      const r = await nfse.recoverByDps(n.ambiente, NFSE.cred, n.dps_id);
      if (r) db.prepare("UPDATE nfse SET status = 'issued', chave = ?, numero = ?, xml = ?, error = NULL WHERE id = ?").run(r.chave, r.numero, r.xml, n.id);
      else db.prepare("UPDATE nfse SET status = 'failed', error = 'Não foi gerada (confirmado na Sefin)' WHERE id = ?").run(n.id);
      return send(res, 200, nfsePublic(nfseById.get(n.id)));
    } catch (err) {
      return send(res, 502, { error: `Não foi possível verificar agora: ${err.message}` });
    }
  }
  if (m[2] === 'cancel' && method === 'POST') {
    if (!NFSE.cfg) return send(res, 400, { error: NFSE.error });
    if (n.status !== 'issued' || !n.chave) return send(res, 400, { error: 'Só é possível cancelar uma nota emitida' });
    const body = await readJson(req);
    const cMotivo = String(body.cMotivo || '');
    const xMotivo = String(body.xMotivo || '').trim().replace(/\s+/g, ' ');
    if (!nfse.CANCEL_REASONS[cMotivo]) return send(res, 400, { error: 'Motivo inválido' });
    if (xMotivo.length < 15 || xMotivo.length > 255) return send(res, 400, { error: 'Justificativa: entre 15 e 255 caracteres' });
    try {
      const signed = nfse.buildCancel({ ...NFSE.cfg, ambiente: n.ambiente }, NFSE.cred,
        { chave: n.chave, cMotivo, xMotivo, dhEvento: nfse.isoWithOffset(new Date(Date.now() - 30_000)) });
      const r = await nfse.sendCancel(n.ambiente, NFSE.cred, signed, n.chave);
      db.prepare("UPDATE nfse SET status = 'cancelled', cancelled_at = datetime('now'), cancel_reason = ?, cancel_xml = ?, pdf = NULL WHERE id = ?")
        .run(`${nfse.CANCEL_REASONS[cMotivo]}: ${xMotivo}`, r.xml, n.id);
      return send(res, 200, nfsePublic(nfseById.get(n.id)));
    } catch (err) {
      return send(res, err.rejected ? 422 : 502, { error: err.message });
    }
  }
  return undefined;
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!err.status) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Erro interno' });
  });
});

server.listen(PORT, () => console.log(`Contas a pagar rodando em http://localhost:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}
