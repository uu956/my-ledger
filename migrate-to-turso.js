/**
 * 数据迁移脚本：本地 SQLite（ledger.db）→ Turso 云数据库
 *
 * 用法（先在 Turso 建好数据库并拿到凭证）：
 *   TURSO_DATABASE_URL=libsql://xxx-xxx.turso.io \
 *   TURSO_AUTH_TOKEN=eyJ... \
 *   node migrate-to-turso.js
 *
 * 说明：
 * - 幂等可重跑：先建表（IF NOT EXISTS），已存在的用户数据按 id 跳过
 * - 迁移完成后自动把自增序号（sqlite_sequence）对齐到各表最大 id
 */
const { createClient } = require('@libsql/client');

const TABLES = ['users', 'sessions', 'categories', 'accounts', 'transactions', 'upload_files'];

const SCHEMA = `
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
  type TEXT NOT NULL DEFAULT 'expense',
  sort_order INTEGER NOT NULL DEFAULT 0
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
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  image_url TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tx_user_date ON transactions(user_id, date);
CREATE INDEX IF NOT EXISTS idx_cat_user ON categories(user_id);
CREATE INDEX IF NOT EXISTS idx_acc_user ON accounts(user_id);
CREATE TABLE IF NOT EXISTS upload_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_upload_user ON upload_files(user_id, created_at);
`;

(async () => {
  const url = process.env.TURSO_DATABASE_URL;
  const token = process.env.TURSO_AUTH_TOKEN;
  if (!url) {
    console.error('请设置环境变量 TURSO_DATABASE_URL（和 TURSO_AUTH_TOKEN）');
    process.exit(1);
  }
  const local = createClient({ url: 'file:./ledger.db' });
  const remote = createClient({ url, authToken: token || undefined });

  // 1. 远端建表
  for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) {
    await remote.execute(stmt);
  }
  console.log('✓ 远端表结构已就绪');

  // 2. 逐表迁移
  const total = {};
  for (const table of TABLES) {
    const rs = await local.execute(`SELECT * FROM ${table} ORDER BY id`);
    const cols = rs.columns;
    let inserted = 0, skipped = 0;
    for (const row of rs.rows) {
      const id = Number(row.id);
      const exist = await remote.execute({
        sql: `SELECT id FROM ${table} WHERE id = ?`,
        args: [id]
      });
      if (exist.rows.length) { skipped++; continue; }
      const placeholders = cols.map(() => '?').join(',');
      await remote.execute({
        sql: `INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders})`,
        args: cols.map((c) => (typeof row[c] === 'bigint' ? Number(row[c]) : (row[c] === undefined ? null : row[c])))
      });
      inserted++;
    }
    total[table] = { inserted, skipped };
    console.log(`✓ ${table}: 新增 ${inserted}，已存在跳过 ${skipped}`);
  }

  // 3. 对齐自增序号，避免新数据主键冲突
  for (const table of TABLES) {
    const maxRow = await remote.execute(`SELECT MAX(id) AS m FROM ${table}`);
    const maxId = maxRow.rows[0]?.m != null ? Number(maxRow.rows[0].m) : 0;
    const seqRow = await remote.execute({
      sql: "SELECT seq FROM sqlite_sequence WHERE name = ?",
      args: [table]
    });
    if (seqRow.rows.length) {
      const cur = Number(seqRow.rows[0].seq);
      if (maxId > cur) {
        await remote.execute({ sql: 'UPDATE sqlite_sequence SET seq = ? WHERE name = ?', args: [maxId, table] });
      }
    } else if (maxId > 0) {
      await remote.execute({ sql: "INSERT INTO sqlite_sequence (name, seq) VALUES (?,?)", args: [table, maxId] });
    }
  }
  console.log('✓ 自增序号已对齐');
  console.log('\n迁移完成！汇总:', JSON.stringify(total));
  process.exit(0);
})().catch((e) => {
  console.error('迁移失败:', e.stack || e);
  process.exit(1);
});
