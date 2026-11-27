/**
 * 数据库适配层：@libsql/client（Turso / libSQL）
 * 对 server.js 暴露与 better-sqlite3 相同形式的 prepare().get()/all()/run() 接口，
 * 区别是全部为异步（返回 Promise），SQL 语句与参数完全不变。
 *
 * 连接配置（环境变量）：
 *   TURSO_DATABASE_URL  例如 libsql://your-db-your-org.turso.io
 *   TURSO_AUTH_TOKEN    Turso 平台生成的 auth token
 * 未配置时回退为本地文件 ledger.db（libSQL file: 模式），便于本地开发调试。
 */
const { createClient } = require('@libsql/client');

const client = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:./ledger.db',
  authToken: process.env.TURSO_AUTH_TOKEN || undefined
});

// libsql 返回的行对象带数组索引键，且整数值为 BigInt；转成纯列名对象 + Number
function normRow(row, columns) {
  if (row === undefined || row === null) return undefined;
  const o = {};
  for (const name of columns) {
    const v = row[name];
    o[name] = typeof v === 'bigint' ? Number(v) : (v === undefined ? null : v);
  }
  return o;
}

const db = {
  client,
  // 注意：prepare 必须是同步的（返回语句包装器），get/all/run 才是异步方法；
  // 这样 server.js 里 await db.prepare(SQL).get(...) 的求值顺序才正确
  prepare(sql) {
    return {
      async get(...args) {
        const rs = await client.execute({ sql, args });
        return normRow(rs.rows[0], rs.columns);
      },
      async all(...args) {
        const rs = await client.execute({ sql, args });
        return rs.rows.map((r) => normRow(r, rs.columns));
      },
      async run(...args) {
        const rs = await client.execute({ sql, args });
        return {
          changes: rs.rowsAffected,
          lastInsertRowid: rs.lastInsertRowid != null ? Number(rs.lastInsertRowid) : undefined
        };
      }
    };
  },
  // 多语句批量执行（建表、迁移等 DDL）
  async exec(sql) {
    if (typeof sql === 'string' && /;\s*\S/i.test(sql)) {
      // 多条语句拆分逐条执行（libsql execute 一次只支持一条）
      const stmts = sql.split(';').map((s) => s.trim()).filter(Boolean);
      for (const s of stmts) await client.execute(s);
      return;
    }
    return client.execute(sql);
  }
};

module.exports = db;
