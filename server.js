/**
 * 个人账本 —— 多用户理财记账 SaaS 原型
 * 后端：Express + SQLite（云数据库，服务端持久化）
 * 隔离规则：所有数据表都带 user_id，所有查询/写入按当前登录用户过滤
 */
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const app = express();
const db = new Database(path.join(__dirname, 'ledger.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  plan_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  parent_id INTEGER,
  type TEXT NOT NULL DEFAULT 'expense'
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('income','expense')),
  category_id INTEGER,
  account_id INTEGER,
  date TEXT NOT NULL,
  note TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_user_date ON transactions(user_id, date);
CREATE INDEX IF NOT EXISTS idx_cat_user ON categories(user_id);
CREATE INDEX IF NOT EXISTS idx_acc_user ON accounts(user_id);
`);

// 兼容迁移：为分类表增加 sort_order 排序字段（保留已有数据）
{
  const cols = db.prepare('PRAGMA table_info(categories)').all().map((c) => c.name);
  if (!cols.includes('sort_order')) {
    db.exec('ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE categories SET sort_order = id WHERE sort_order = 0');
  }
}

// 兼容迁移：为用户表增加 nickname 昵称字段（老用户按手机号尾号生成）
{
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('nickname')) {
    db.exec("ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE users SET nickname = '用户' || substr(phone, -4) WHERE nickname = ''");
  }
}

/* ---------------- 工具函数 ---------------- */
function hashPassword(pw, salt) {
  return crypto.scryptSync(pw, salt, 64).toString('hex');
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  raw.split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function pad2(n) { return String(n).padStart(2, '0'); }
function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}
function isPro(user) {
  // plan 与 plan_expires_at 必须同时有效
  return user.plan === 'pro'
    && !!user.plan_expires_at
    && new Date(user.plan_expires_at).getTime() > Date.now();
}
function publicUser(u) {
  return {
    id: u.id,
    phone: u.phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
    nickname: u.nickname || `用户${String(u.phone).slice(-4)}`,
    plan: isPro(u) ? 'pro' : 'free',
    planExpiresAt: isPro(u) ? u.plan_expires_at : null,
    memberActive: isPro(u)
  };
}
const NICK_MAX = 20;
function cleanNickname(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\r\n\t]/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, NICK_MAX);
}

/* ---------------- 认证中间件 ---------------- */
function auth(req, res, next) {
  const token = parseCookies(req).sid;
  if (!token) return res.status(401).json({ error: '未登录' });
  const row = db.prepare(`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?
  `).get(token);
  if (!row) return res.status(401).json({ error: '登录已失效，请重新登录' });
  req.user = row;
  req.token = token;
  next();
}

// 月份参数校验（历史月份已开放给所有用户）
function checkMonthAccess(req, res) {
  const month = String(req.query.month || currentMonth());
  if (!/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ error: '月份格式应为 YYYY-MM' });
    return null;
  }
  return month;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ---------------- 注册 / 登录 / 会话 ---------------- */
const DEFAULT_CATEGORIES = [
  { name: '餐饮', type: 'expense', children: ['早餐', '午餐', '晚餐', '零食饮料'] },
  { name: '交通', type: 'expense', children: ['公交地铁', '打车', '加油'] },
  { name: '购物', type: 'expense', children: ['日用品', '服饰', '数码'] },
  { name: '娱乐', type: 'expense', children: ['电影', '游戏', '旅行'] },
  { name: '医疗', type: 'expense', children: [] },
  { name: '住房', type: 'expense', children: ['房租', '水电燃气'] },
  { name: '工资', type: 'income', children: [] },
  { name: '奖金', type: 'income', children: [] },
  { name: '理财收益', type: 'income', children: [] },
  { name: '其他', type: 'expense', children: [] }
];
const DEFAULT_ACCOUNTS = ['现金', '银行卡', '支付宝', '微信'];

function seedUserData(userId) {
  const insCat = db.prepare('INSERT INTO categories (user_id, name, parent_id, type, sort_order) VALUES (?,?,?,?,?)');
  const insAcc = db.prepare('INSERT INTO accounts (user_id, name) VALUES (?,?)');
  let order = 0;
  for (const c of DEFAULT_CATEGORIES) {
    const pid = insCat.run(userId, c.name, null, c.type, order++).lastInsertRowid;
    for (const sub of c.children) insCat.run(userId, sub, pid, c.type, order++);
  }
  for (const a of DEFAULT_ACCOUNTS) insAcc.run(userId, a);
}

app.post('/api/register', (req, res) => {
  const { phone, password } = req.body || {};
  if (!/^1\d{10}$/.test(String(phone || ''))) return res.status(400).json({ error: '请输入 11 位手机号' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  const exists = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
  if (exists) return res.status(409).json({ error: '该手机号已注册' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(String(password), salt);
  const nickname = cleanNickname((req.body || {}).nickname) || `用户${String(phone).slice(-4)}`;
  const info = db.prepare(
    'INSERT INTO users (phone, password_hash, salt, nickname) VALUES (?,?,?,?)'
  ).run(phone, hash, salt, nickname);
  seedUserData(info.lastInsertRowid);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?,?)').run(token, user.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ user: publicUser(user) });
});

app.post('/api/login', (req, res) => {
  const { phone, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(String(phone || ''));
  if (!user) return res.status(401).json({ error: '手机号或密码错误' });
  const hash = hashPassword(String(password || ''), user.salt);
  const ok = crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.password_hash));
  if (!ok) return res.status(401).json({ error: '手机号或密码错误' });
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?,?)').run(token, user.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', auth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

/* ---------------- 修改昵称 ---------------- */
app.put('/api/profile', auth, (req, res) => {
  const nickname = cleanNickname((req.body || {}).nickname);
  if (!nickname) return res.status(400).json({ error: '昵称不能为空' });
  db.prepare('UPDATE users SET nickname = ? WHERE id = ?').run(nickname, req.user.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user), message: '昵称已更新' });
});

/* ---------------- 会员模拟开通（仅开发测试） ---------------- */
app.post('/api/membership/activate', auth, (req, res) => {
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  db.prepare("UPDATE users SET plan = 'pro', plan_expires_at = ? WHERE id = ?")
    .run(expires, req.user.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user), message: '已开通 Pro 会员（模拟，365 天）' });
});

/* ---------------- 分类（二级，按用户隔离） ---------------- */
app.get('/api/categories', auth, (req, res) => {
  const rows = db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY sort_order, id').all(req.user.id);
  res.json({ categories: rows });
});

// 拖拽排序：按传入的分类 id 顺序更新 sort_order（同一层级内，一级/二级均可）
app.post('/api/categories/reorder', auth, (req, res) => {
  const ids = (req.body || {}).ids;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: '参数 ids 应为分类 id 数组' });
  const rows = ids
    .map((id) => db.prepare('SELECT id, parent_id FROM categories WHERE id = ? AND user_id = ?')
      .get(Number(id), req.user.id))
    .filter(Boolean);
  if (!rows.length) return res.json({ ok: true });
  const levels = new Set(rows.map((r) => (r.parent_id === null ? 'root' : `p${r.parent_id}`)));
  if (levels.size > 1) return res.status(400).json({ error: '只能对同一层级的分类进行排序' });
  const update = db.prepare('UPDATE categories SET sort_order = ? WHERE id = ? AND user_id = ?');
  db.transaction(() => {
    rows.forEach((r, i) => update.run(i, r.id, req.user.id));
  })();
  res.json({ ok: true });
});

app.post('/api/categories', auth, (req, res) => {
  const { name, parent_id, type } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: '请输入分类名称' });
  let pid = null;
  let t = type === 'income' ? 'income' : 'expense';
  if (parent_id) {
    const parent = db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?')
      .get(parent_id, req.user.id);
    if (!parent) return res.status(404).json({ error: '父分类不存在' });
    if (parent.parent_id) return res.status(400).json({ error: '最多支持两级分类' });
    pid = parent.id;
    t = parent.type;
  }
  const dup = db.prepare('SELECT id FROM categories WHERE user_id = ? AND name = ? AND IFNULL(parent_id,0) = IFNULL(?,0)')
    .get(req.user.id, String(name).trim(), pid);
  if (dup) return res.status(409).json({ error: '同级下已存在同名分类' });
  const nextOrder = db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) + 1 AS o FROM categories WHERE user_id = ? AND parent_id IS ?'
  ).get(req.user.id, pid).o;
  const info = db.prepare('INSERT INTO categories (user_id, name, parent_id, type, sort_order) VALUES (?,?,?,?,?)')
    .run(req.user.id, String(name).trim(), pid, t, nextOrder);
  res.json({ category: db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid) });
});

app.delete('/api/categories/:id', auth, (req, res) => {
  const cat = db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!cat) return res.status(404).json({ error: '分类不存在' });
  const child = db.prepare('SELECT id FROM categories WHERE parent_id = ? LIMIT 1').get(cat.id);
  if (child) return res.status(400).json({ error: '该分类下存在子分类，请先删除子分类' });
  db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').run(cat.id, req.user.id);
  db.prepare('UPDATE transactions SET category_id = NULL WHERE category_id = ? AND user_id = ?')
    .run(cat.id, req.user.id);
  res.json({ ok: true });
});

/* ---------------- 账户（按用户隔离） ---------------- */
app.get('/api/accounts', auth, (req, res) => {
  const rows = db.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY id').all(req.user.id);
  res.json({ accounts: rows });
});

app.post('/api/accounts', auth, (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请输入账户名称' });
  const dup = db.prepare('SELECT id FROM accounts WHERE user_id = ? AND name = ?').get(req.user.id, name);
  if (dup) return res.status(409).json({ error: '账户已存在' });
  const info = db.prepare('INSERT INTO accounts (user_id, name) VALUES (?,?)').run(req.user.id, name);
  res.json({ account: db.prepare('SELECT * FROM accounts WHERE id = ?').get(info.lastInsertRowid) });
});

app.delete('/api/accounts/:id', auth, (req, res) => {
  const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!acc) return res.status(404).json({ error: '账户不存在' });
  db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(acc.id, req.user.id);
  db.prepare('UPDATE transactions SET account_id = NULL WHERE account_id = ? AND user_id = ?')
    .run(acc.id, req.user.id);
  res.json({ ok: true });
});

/* ---------------- 交易（全部按 user_id 隔离） ---------------- */
function validateRefs(req, res) {
  const { category_id, account_id } = req.body || {};
  if (category_id) {
    const c = db.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?')
      .get(category_id, req.user.id);
    if (!c) { res.status(404).json({ error: '分类不存在' }); return false; }
  }
  if (account_id) {
    const a = db.prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ?')
      .get(account_id, req.user.id);
    if (!a) { res.status(404).json({ error: '账户不存在' }); return false; }
  }
  return true;
}

app.get('/api/transactions', auth, (req, res) => {
  const month = req.query.month;
  let rows;
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    rows = db.prepare(`
      SELECT t.*, c.name AS category_name, c.parent_id AS category_parent_id,
             p.name AS parent_category_name, a.name AS account_name
      FROM transactions t
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN categories p ON p.id = c.parent_id
      LEFT JOIN accounts a ON a.id = t.account_id
      WHERE t.user_id = ? AND t.date LIKE ?
      ORDER BY t.date DESC, t.id DESC
    `).all(req.user.id, `${month}-%`);
  } else {
    rows = db.prepare(`
      SELECT t.*, c.name AS category_name, c.parent_id AS category_parent_id,
             p.name AS parent_category_name, a.name AS account_name
      FROM transactions t
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN categories p ON p.id = c.parent_id
      LEFT JOIN accounts a ON a.id = t.account_id
      WHERE t.user_id = ?
      ORDER BY t.date DESC, t.id DESC
      LIMIT 200
    `).all(req.user.id);
  }
  res.json({ transactions: rows });
});

app.post('/api/transactions', auth, (req, res) => {
  const { amount, type, category_id, account_id, date, note } = req.body || {};
  const amt = Number(amount);
  if (!isFinite(amt) || amt <= 0) return res.status(400).json({ error: '请输入有效金额' });
  if (type !== 'income' && type !== 'expense') return res.status(400).json({ error: '类型应为收入或支出' });
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '请选择日期' });
  if (!validateRefs(req, res)) return;
  const info = db.prepare(`
    INSERT INTO transactions (user_id, amount, type, category_id, account_id, date, note)
    VALUES (?,?,?,?,?,?,?)
  `).run(req.user.id, amt, type, category_id || null, account_id || null, date, String(note || ''));
  res.json({ transaction: db.prepare('SELECT * FROM transactions WHERE id = ?').get(info.lastInsertRowid) });
});

app.put('/api/transactions/:id', auth, (req, res) => {
  const tx = db.prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!tx) return res.status(404).json({ error: '记录不存在' });
  const b = req.body || {};
  const amount = b.amount !== undefined ? Number(b.amount) : tx.amount;
  const type = b.type !== undefined ? b.type : tx.type;
  const date = b.date !== undefined ? b.date : tx.date;
  const note = b.note !== undefined ? String(b.note) : tx.note;
  const category_id = b.category_id !== undefined ? (b.category_id || null) : tx.category_id;
  const account_id = b.account_id !== undefined ? (b.account_id || null) : tx.account_id;
  if (!isFinite(amount) || amount <= 0) return res.status(400).json({ error: '请输入有效金额' });
  if (type !== 'income' && type !== 'expense') return res.status(400).json({ error: '类型不合法' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '日期不合法' });
  if (!validateRefs(req, res)) return;
  db.prepare(`
    UPDATE transactions SET amount=?, type=?, category_id=?, account_id=?, date=?, note=?
    WHERE id = ? AND user_id = ?
  `).run(amount, type, category_id, account_id, date, note, tx.id, req.user.id);
  res.json({ ok: true });
});

app.delete('/api/transactions/:id', auth, (req, res) => {
  const info = db.prepare('DELETE FROM transactions WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (info.changes === 0) return res.status(404).json({ error: '记录不存在' });
  res.json({ ok: true });
});

/* ---------------- 日历（按日小计，历史月份需会员） ---------------- */
app.get('/api/summary/calendar', auth, (req, res) => {
  const month = checkMonthAccess(req, res);
  if (!month) return;
  const rows = db.prepare(`
    SELECT date,
           SUM(CASE WHEN type='expense' THEN amount ELSE 0 END) AS expense,
           SUM(CASE WHEN type='income' THEN amount ELSE 0 END)  AS income,
           COUNT(*) AS count
    FROM transactions
    WHERE user_id = ? AND date LIKE ?
    GROUP BY date
  `).all(req.user.id, `${month}-%`);
  res.json({ month, days: rows });
});

/* ---------------- 明细：季度 / 年度按月汇总（按用户隔离） ---------------- */
app.get('/api/detail/monthly', auth, (req, res) => {
  const year = parseInt(req.query.year, 10);
  if (!(year > 0)) return res.status(400).json({ error: '参数应为 year' });
  const hasQ = req.query.quarter !== undefined && req.query.quarter !== '';
  const q = hasQ ? parseInt(req.query.quarter, 10) : null;
  if (hasQ && !(q >= 1 && q <= 4)) return res.status(400).json({ error: 'quarter 应为 1-4' });
  const months = [];
  if (hasQ) {
    for (let i = 1; i <= 3; i++) months.push(`${year}-${pad2((q - 1) * 3 + i)}`);
  } else {
    for (let i = 1; i <= 12; i++) months.push(`${year}-${pad2(i)}`);
  }
  const rows = db.prepare(`
    SELECT substr(date,1,7) AS m,
           SUM(CASE WHEN type='income' THEN amount ELSE 0 END)  AS income,
           SUM(CASE WHEN type='expense' THEN amount ELSE 0 END) AS expense,
           COUNT(*) AS count
    FROM transactions
    WHERE user_id = ? AND date LIKE ?
    GROUP BY m
  `).all(req.user.id, `${year}-%`);
  const map = new Map(rows.map((r) => [r.m, r]));
  let tin = 0, tout = 0, tcount = 0;
  const list = months.map((m) => {
    const r = map.get(m) || { income: 0, expense: 0, count: 0 };
    tin += r.income || 0; tout += r.expense || 0; tcount += r.count || 0;
    return { month: m, income: r.income || 0, expense: r.expense || 0, count: r.count || 0 };
  });
  res.json({
    year,
    quarter: hasQ ? q : null,
    months: list,
    totals: { income: tin, expense: tout, net: tin - tout, count: tcount }
  });
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: '接口不存在' });
  next();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`个人账本已启动: http://0.0.0.0:${PORT}`);
});
