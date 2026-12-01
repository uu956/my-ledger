/**
 * 个人账本 —— 多用户理财记账 SaaS 原型
 * 后端：Express + libSQL（Turso 云数据库，服务端持久化）
 * 隔离规则：所有数据表都带 user_id，所有查询/写入按当前登录用户过滤
 * 数据库连接见 db.js：由 TURSO_DATABASE_URL / TURSO_AUTH_TOKEN 环境变量驱动
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const multer = require('multer');
const Tesseract = require('tesseract.js');

const app = express();

/* ---------------- 截图文件目录（仅本人可访问自己上传的图片） ---------------- */
const uploadsDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

// 启动清理：截图跟随记录——只保留已绑定到记账记录的截图文件，孤儿（未保存成记录的）直接删除
async function cleanOrphanUploads() {
  const bound = new Set(
    (await db.prepare("SELECT image_url FROM transactions WHERE image_url != ''").all())
      .map((r) => String(r.image_url).split('/').pop())
  );
  try {
    for (const f of fs.readdirSync(uploadsDir)) {
      if (!/^u\d+-\d+-[a-f0-9]+\.(png|jpe?g|webp)$/i.test(f)) continue;
      if (bound.has(f)) continue; // 已绑定到记录，保留
      // 孤儿文件：删除文件与留档
      fs.unlinkSync(path.join(uploadsDir, f));
      await db.prepare('DELETE FROM upload_files WHERE filename = ?').run(f);
    }
    // 清理留档表中已无文件对应的记录
    const files = [...new Set(fs.readdirSync(uploadsDir))];
    if (files.length) {
      await db.prepare('DELETE FROM upload_files WHERE filename NOT IN (' + files.map(() => '?').join(',') + ')')
        .run(...files);
    } else {
      await db.prepare('DELETE FROM upload_files').run();
    }
  } catch (e) {
    console.error('截图启动清理失败:', e.message);
  }
}

// 数据库初始化：建表 + 兼容迁移（ Turso 上已有数据时幂等跳过）
async function initDb() {
await db.exec(`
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
  const cols = (await db.prepare('PRAGMA table_info(categories)').all()).map((c) => c.name);
  if (!cols.includes('sort_order')) {
    await db.exec('ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
    await db.exec('UPDATE categories SET sort_order = id WHERE sort_order = 0');
  }
}

// 兼容迁移：为账户表增加 parent_id（一二级账户）与 sort_order（排序）字段，保留已有数据
{
  const cols = (await db.prepare('PRAGMA table_info(accounts)').all()).map((c) => c.name);
  if (!cols.includes('parent_id')) {
    await db.exec('ALTER TABLE accounts ADD COLUMN parent_id INTEGER');
  }
  if (!cols.includes('sort_order')) {
    await db.exec('ALTER TABLE accounts ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
    await db.exec('UPDATE accounts SET sort_order = id WHERE sort_order = 0');
  }
}

// 兼容迁移：为用户表增加 nickname 昵称字段（老用户按手机号尾号生成）
{
  const cols = (await db.prepare('PRAGMA table_info(users)').all()).map((c) => c.name);
  if (!cols.includes('nickname')) {
    await db.exec("ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
    await db.exec("UPDATE users SET nickname = '用户' || substr(phone, -4) WHERE nickname = ''");
  }
}

// 兼容迁移：为交易表增加 image_url 字段（保存识别时上传的原始截图）
{
  const cols = (await db.prepare('PRAGMA table_info(transactions)').all()).map((c) => c.name);
  if (!cols.includes('image_url')) {
    await db.exec("ALTER TABLE transactions ADD COLUMN image_url TEXT NOT NULL DEFAULT ''");
  }
}

/* ---------------- 截图文件目录 ---------------- */
// 上传留档表：每次识别上传的截图都永久登记（无论最终是否保存成记账记录），
// 这样「当天截图」相册能展示当天上传过的所有截图，不会因记录被删而"丢失"
await db.exec(`
CREATE TABLE IF NOT EXISTS upload_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_upload_user ON upload_files(user_id, created_at);
`);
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
async function auth(req, res, next) {
  // 优先取请求头里的 token（前端存于 localStorage，避免跨站 cookie 被拦截导致掉线），
  // 取不到再回退到 cookie（兼容旧版前端）
  const headerToken = req.headers['x-session-token'];
  const token = (typeof headerToken === 'string' && headerToken) ? headerToken : parseCookies(req).sid;
  if (!token) return res.status(401).json({ error: '未登录' });
  const row = await db.prepare(`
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
// 首页动态注入资源版本号：每次「请求首页」都生成新的时间戳（而非仅服务启动时一次），
// 替换 index.html 里 app.js/style.css 的 ?v=。这样即使 WorkBuddy 预览面板/iframe 缓存了页面，
// 只要重新请求首页就能拿到全新版本号，强制重新加载最新 JS/CSS，彻底避免「修复不生效」。
// 同时把绝对时间戳换成基于各文件 mtime 的版本号：文件不变则版本稳定（便于复用），
// 文件一改则版本立刻变化（强制刷新），两全其美。
function assetVersion() {
  try {
    const fsLocal = require('fs');
    const pathLocal = require('path');
    const dir = pathLocal.join(__dirname, 'public');
    const files = ['app.js', 'style.css'];
    const stamp = files.map(f => {
      try { return fsLocal.statSync(pathLocal.join(dir, f)).mtimeMs; } catch (e) { return 0; }
    }).join('-');
    return String(stamp).replace(/\./g, '');
  } catch (e) { return String(Date.now()); }
}
app.get('/', (req, res, next) => {
  try {
    const fsLocal = require('fs');
    let html = fsLocal.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const ASSET_VER = assetVersion();
    html = html.replace(/([?&]v=)\d+/g, (m, p1) => p1 + ASSET_VER);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.type('html').send(html);
  } catch (e) { return next(); }
});
// 静态资源禁用一切缓存：WorkBuddy 预览面板等 iframe 环境对 no-cache（协商缓存）可能不发起校验，
// 导致用户一直加载旧的 app.js，修复永远不生效。改为 no-store 强制每次拉取最新，配合版本号双保险。
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));

/* ---------------- 截图文件（仅本人可访问自己上传的图片） ---------------- */
app.use('/uploads', async (req, res, next) => {
  // 图片请求无法带自定义 header，允许 URL 参数 t 携带 token（前端从 localStorage 取）
  const token = (typeof req.query.t === 'string' && req.query.t) ? req.query.t : parseCookies(req).sid;
  if (!token) return res.status(401).end('未登录');
  const row = await db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token);
  if (!row) return res.status(401).end('登录已失效');
  // 文件名以 u<userId>- 开头，只允许访问自己上传的截图
  const name = String(req.path).replace(/^\//, '');
  if (!/^u\d+-\d+-[a-f0-9]+\.(png|jpe?g|webp)$/i.test(name) || !name.startsWith(`u${row.user_id}-`)) {
    return res.status(403).end('无权访问');
  }
  next();
}, express.static(uploadsDir, { maxAge: '30d' }));

/* ---------------- 截图识别（本地 OCR：tesseract.js） ---------------- */
const { PNG } = require('pngjs');
// OCR 前的图像兜底处理：PNG 若带透明通道（RGBA），透明背景会让 Tesseract 识别为空白。
// 铺白底转成不透明 RGB 后再交给 OCR。
function flattenPngAlpha(buffer) {
  try {
    const png = PNG.sync.read(buffer);
    // colorType: 6=RGBA、4=灰度+alpha，含透明通道才需要处理
    if (png.colorType !== 6 && png.colorType !== 4) return buffer;
    for (let i = 0; i < png.data.length; i += 4) {
      const a = png.data[i + 3];
      if (a === 255) continue;
      const t = a / 255;
      // 按 alpha 与白色合成
      png.data[i] = Math.round(png.data[i] * t + 255 * (1 - t));
      png.data[i + 1] = Math.round(png.data[i + 1] * t + 255 * (1 - t));
      png.data[i + 2] = Math.round(png.data[i + 2] * t + 255 * (1 - t));
      png.data[i + 3] = 255;
    }
    return PNG.sync.write(png, { colorType: 2 }); // colorType 2 = RGB 无 alpha
  } catch (e) {
    return buffer; // 非法 PNG 等情况原样返回，交给 OCR 兜底流程
  }
}

// multer 内存存储：图片不落盘，直接进内存交给 OCR
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }, // 最大 8MB
  fileFilter: (req, file, cb) => {
    if (/^image\//.test(file.mimetype)) cb(null, true);
    else cb(new Error('只能上传图片文件'));
  }
});

// OCR worker 懒加载（首次识别需下载中文语言包，之后复用）
let ocrWorker = null;
async function getOcrWorker() {
  if (!ocrWorker) {
    // 注意：'chi_sim+eng' 组合语言在当前环境会加载失败（语言名被损坏识别为乱码），
    // 单独 chi_sim 即可覆盖中文+数字+英文字母的账单识别
    ocrWorker = await Tesseract.createWorker('chi_sim');
  }
  return ocrWorker;
}

// 英文语言包 worker：对数字/小数点的识别明显更稳（中文包会把大字金额 -11.73 漏成 -1.73），
// 专门用于金额复核；同样懒加载单例
let ocrEngWorker = null;
async function getOcrEngWorker() {
  if (!ocrEngWorker) {
    ocrEngWorker = await Tesseract.createWorker('eng');
  }
  return ocrEngWorker;
}

// OCR 串行队列：worker 单例不支持并发识别，排队逐个执行，避免多请求同时操作导致卡死
let ocrChain = Promise.resolve();
function withOcrLock(task) {
  const run = ocrChain.then(task, task);
  ocrChain = run.catch(() => {});
  return run;
}
// 单次识别超时保护（90 秒），避免 worker 异常时请求永久挂起
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(label || '处理超时')), ms))
  ]);
}

// 从 OCR 文本中解析微信/支付宝截图的金额、日期、支付方式、分类
function parseReceiptText(rawText) {
  const t = String(rawText || '').replace(/\s+/g, ' ');
  // OCR 常在汉字之间插入空格（如「零 钱」「霸 王 茶 姬」），去空格副本用于关键词匹配
  const flat = String(rawText || '').replace(/\s+/g, '');
  // 金额：优先取带 ¥/￥ 前缀的数值中的最大者（¥ 符号常被误识为 半/关/￥ 变体）；
  // 支持千分位逗号（OCR 常把逗号识成 ; 或 ，），退而求其次取任意两位小数金额
  let amount = null;
  const withSign = [...t.matchAll(/[¥￥半关羊]\s*([\d,，;；]+(?:\.\d{1,2})?)/g)]
    .map((m) => parseFloat(m[1].replace(/[,，;；]/g, '')))
    .filter((v) => isFinite(v) && v > 0 && v < 9999999);
  if (withSign.length) amount = Math.max(...withSign);
  else {
    // 先剔除日期/时间片段（如 2026-11.26、12:30:05、11月26日），避免被误当成金额
    const tNoDate = t
      .replace(/20\d{2}\s*[年\-\/.]\s*\d{1,2}\s*[月\-\/.]\s*\d{1,2}/g, ' ')
      .replace(/\d{1,2}\s*月\s*\d{1,2}\s*日?/g, ' ')
      .replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ')
      // 千分位逗号还原（如 3,500.00 → 3500.00）
      .replace(/(\d),(\d{3})/g, '$1$2');
    const bare = [...tNoDate.matchAll(/(\d{1,6}\.\d{2})(?!\d)/g)].map((m) => parseFloat(m[1]));
    if (bare.length) amount = Math.max(...bare);
  }
  // 日期：优先完整年月日，其次「11月25日」（月份/日期各归其位，年份取当前年）
  let date = null;
  const full = t.match(/(20\d{2})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})/);
  if (full) {
    date = `${full[1]}-${pad2(+full[2])}-${pad2(+full[3])}`;
  } else {
    const md = t.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日?/);
    if (md) date = `${currentMonth().slice(0, 4)}-${pad2(+md[1])}-${pad2(+md[2])}`;
  }
  // 收支类型：仅凭强特征判定收入（「收款」单独出现常是页面按钮文字，如「发起群收款」，不能作依据）
  let type = 'expense';
  if (/退款|退款成功|收入|已收款项|收款成功|收到转账|奖励|红包/.test(flat)) type = 'income';
  // 支付方式 → 账户（含 OCR 形近字容错：零钱常被误识为「需钱」等）
  let account = '现金';
  if (/支付宝/.test(flat)) account = '支付宝';
  else if (/零钱|需钱|雪钱|零钱通|微信|威信/.test(flat)) account = '微信';
  else if (/银行卡|储蓄卡|信用卡/.test(flat)) account = '银行卡';
  // 商户/标题名提取（先于分类，供分类使用）：
  // 1) 「全部账单/账单详情」标题后的第一行（微信账单详情页顶部结构，即最上方商户名）
  // 2) 常见商户词表兜底（拼多多等商城页没有「账单详情」标题，商户名在页面顶部）
  // 3) 「商品/商户」字段的值（剥离标签残留与尾部订单号）
  let merchant = null;
  const lines = String(rawText || '').split('\n').map((s) => s.replace(/\s+/g, '')).filter(Boolean);
  const uiBlacklist = /^(微信支付|支付宝|支付成功|付款成功|退款成功|已收款项|收钱吧|二维码)$/;
  const labelRe = /(?:时间|方式|单号|说明|金额|状态|机构|电话|公众号|成功)$/;
  // 标题行前常带杂字符（如「X 久 全 部 账单」），用包含匹配；候选行排除标签行/纯金额行。
  // 注意不含「交易详情」——它是页面中部的按钮文字，其后是金额/商品副标题而非商户名
  // 单字/图标行（如账单顶部图标被 OCR 识别成「人」）不能作为商户名
  const isJunkLine = (s) => /^[+-]?\d+(\.\d+)?$/.test(s) || labelRe.test(s) || uiBlacklist.test(s)
    || Array.from(s.replace(/\s/g, '')).length < 2;
  for (let i = 0; i < lines.length - 1; i++) {
    if (/全部账单|账单详情|账单明细/.test(lines[i])) {
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        if (!isJunkLine(lines[j])) { merchant = lines[j].slice(0, 20); break; }
      }
      if (merchant) break;
    }
  }
  // 常见商户词表：在去空格全文中查找真实商户名（词表按具体到笼统排序）
  const MERCHANT_WORDS = [
    '拼多多', '淘宝', '天猫', '京东', '美团', '饿了么', '抖音商城', '抖音',
    '肯德基', '麦当劳', '星巴克', '瑞幸', '喜茶', '奈雪', '蜜雪冰城',
    '山姆', '盒马', '麦德龙', '华润万家', '永辉', '大润发',
    '滴滴出行', '哈啰', '中国移动', '中国联通', '中国电信',
    '腾讯云', '阿里云', '华为云'
  ];
  if (!merchant) {
    for (const w of MERCHANT_WORDS) {
      if (flat.includes(w)) { merchant = w; break; }
    }
  }
  if (!merchant) {
    for (const line of lines) {
      const m = line.match(/^(?:商品|商户全称|商户名称|商家|订单说明|项目)[:：]?(.*)$/);
      if (m) {
        let v = m[1]
          .replace(/^(?:商户全称|商户名称|商品|商家|订单说明|项目)[:：]*/, '')
          .replace(/[-\s]*\d+$/, '')
          .replace(/["“”]/g, '')
          .trim();
        if (v && v.length >= 2 && !isJunkLine(v)) { merchant = v.slice(0, 20); break; }
      }
    }
  }
  // 商品/订单说明字段值（真实业务描述，如「腾讯云购买云服务-3301…」）——备注严格取这一行
  // 微信/支付宝账单里商品行的标签写法不固定，OCR 还会把「商品」识别成相近字，故多重兜底
  let goods = null;
  const cleanGoodsVal = (v) => String(v || '')
    .replace(/^(?:商品|订单说明|商品名|商品名称|项目名称|项目|货物)[:：]*/, '')
    .replace(/[-\s]*\d+$/, '')          // 去尾部订单号
    .replace(/["“”]/g, '')
    .trim();
  const goodsLabel = /商品|订单说明|商品名|项目名称|货物/;
  for (const line of lines) {
    // 行首带标签：商品 XXX / 订单说明：XXX
    let m = line.match(/^(?:商品|订单说明|商品名|商品名称|项目名称|项目|货物)[:：]?(.+)$/);
    if (m) {
      const v = cleanGoodsVal(m[1]);
      if (v && Array.from(v).length >= 2 && !isJunkLine(v)) { goods = v.slice(0, 30); break; }
    }
    // 标签不在行首（OCR 把图标/杂字拼在前面，如「人商品 XXX」）
    if (!goods && goodsLabel.test(line)) {
      const idx = line.search(goodsLabel);
      const after = line.slice(idx).replace(/^[^:：]{0,4}[:：]?/, ''); // 去标签本身
      const v = cleanGoodsVal(after);
      if (v && Array.from(v).length >= 2 && !isJunkLine(v)) { goods = v.slice(0, 30); break; }
    }
  }
  // 最后兜底：金额行（-30.00）紧邻的下一行若是纯文字（非标签/非金额），当作商品信息
  if (!goods) {
    for (let i = 0; i < lines.length; i++) {
      if (/^[+-]?\d+(\.\d+)?$/.test(lines[i])) {
        for (let j = i + 1; j < Math.min(i + 3, lines.length); j++) {
          const v = lines[j];
          if (v && !isJunkLine(v) && !labelRe.test(v) && !goodsLabel.test(v) && Array.from(v).length >= 2) {
            goods = v.slice(0, 30); break;
          }
        }
      }
      if (goods) break;
    }
  }
  // 分类：优先按「商户 + 商品」等真实业务文本匹配，避免把页面 UI 文字拼接出的假词
  // （如「服务公交易详情」拼出「公交」）误判成分类；无业务文本时才退回全文匹配
  const catRules = [
    ['工具', /微信认证|企业微信|小程序认证|认证服务|腾讯计算机|腾讯科技|会员认证|认证费/],
    ['交通', /滴滴|打车|出租车|公交|地铁|加油|停车|高铁|火车|机票|出行|哈啰/],
    ['餐饮', /餐饮|外卖|美团|饿了么|火锅|烧烤|奶茶|咖啡|饮品|餐|饭店|肯德基|麦当劳|星巴克|小吃|茶|饮|食/],
    ['购物', /淘宝|京东|拼多多|商城|超市|便利店|百货|购物|抖音商城|会员商店|山姆|盒马|麦德龙|水果|百果园|生鲜|零食/],
    ['娱乐', /电影|游戏|充值|视频会员|影视会员|音乐会员|大会员|娱乐|KTV|票务/],
    ['医疗', /医院|药房|药店|医疗|诊所/],
    ['生活', /水电|燃气|房租|话费|宽带|物业|加油卡/],
    ['其他', /腾讯云|阿里云|华为云|云服务|云计算|服务器|域名|软件|服务费|科技|云购买/]
  ];
  let category = null;
  const bizText = [merchant, goods].filter(Boolean).join(' ');
  for (const [name, re] of catRules) {
    if (bizText && re.test(bizText)) { category = name; break; }
  }
  if (!category) {
    for (const [name, re] of catRules) {
      if (re.test(flat)) { category = name; break; }
    }
  }
  // 提取更具体的支付方式原文（如「浦发银行信用卡(2707)」），仅银行卡类才填入备注辅助核对
  // 「支付」常被误识为「文付」，一并容错
  let accountDetail = null;
  const pm = flat.match(/(?:[文支]{0,2}付方式|付款方式|收款方式|退回方式)[:："“”]?\s*(.{2,40}?)(?=交易单号|商户单号|交易时间|付款时间|收款时间|退款时间|收单机构|商品|当前状态|订单|账单|$)/);
  if (pm) {
    const raw = pm[1].replace(/["“”]+/g, '').trim();
    if (/卡/.test(raw) && !raw.includes(account)) accountDetail = raw;
  }
  return { amount, date, category, account, type, merchant, goods, accountDetail };
}

app.post('/api/analyze', auth, receiptUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请选择一张截图' });
  // 上传的截图落盘保存（随机文件名，与用户绑定，后续随记账记录一起存档）
  let imageUrl = null;
  try {
    const fname = `u${req.user.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`;
    // 截图跟随记录：只保留已绑定到记账记录的截图。
    // 上传新截图时，先清理该用户之前"识别后未保存成记录"的孤儿截图（文件+留档）
    const boundRows = await db.prepare("SELECT image_url FROM transactions WHERE user_id = ? AND image_url != ''").all(req.user.id);
    const boundFiles = new Set(boundRows.map((r) => String(r.image_url).split('/').pop()));
    const orphans = (await db.prepare('SELECT filename FROM upload_files WHERE user_id = ?').all(req.user.id))
      .map((r) => r.filename)
      .filter((f) => !boundFiles.has(f));
    for (const f of orphans) {
      try { fs.unlinkSync(path.join(uploadsDir, f)); } catch (e) { /* 已不存在则跳过 */ }
      await db.prepare('DELETE FROM upload_files WHERE user_id = ? AND filename = ?').run(req.user.id, f);
    }
    fs.writeFileSync(path.join(uploadsDir, fname), req.file.buffer);
    imageUrl = `/uploads/${fname}`;
    // 登记到上传留档表（东八区时间）；识别后若未保存成记录，将在下次上传时被清理
    await db.prepare('INSERT INTO upload_files (user_id, filename, created_at) VALUES (?,?,?)')
      .run(req.user.id, fname, new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' '));
  } catch (e) {
    console.error('截图保存失败:', e.message);
  }
  try {
    const result = await withTimeout(withOcrLock(async () => {
      const worker = await getOcrWorker();
      // 透明通道兜底：RGBA 截图铺白底后再识别
      const ocrBuffer = flattenPngAlpha(req.file.buffer);
      // 默认分段模式（PSM 3）识别
      await worker.setParameters({ tessedit_pageseg_mode: '3' });
      const { data } = await worker.recognize(ocrBuffer);
      let parsed = parseReceiptText(data.text);
      // 金额复核：中文语言包对细字体大字金额可能丢字（-11.73 → -1.73），
      // 用英文语言包（对数字更稳）单独复核，拿到金额后以英文结果为准；
      // 复核失败不影响主流程
      try {
        const engWorker = await getOcrEngWorker();
        await engWorker.setParameters({ tessedit_pageseg_mode: '3' });
        const eng = await engWorker.recognize(ocrBuffer);
        const engAmt = parseReceiptText(eng.data.text).amount;
        if (engAmt) parsed.amount = engAmt;
      } catch (e) { /* 忽略复核失败 */ }
      // 金额缺失时依次用 PSM 6（整页统一文本块）、PSM 11（稀疏大字，专治账单大金额）重识别兜底；
      // 合并时只补缺失/默认字段，不覆盖已正确识别的结果
      for (const psm of ['6', '11']) {
        if (parsed.amount) break;
        await worker.setParameters({ tessedit_pageseg_mode: psm });
        const retry = await worker.recognize(ocrBuffer);
        const rp = parseReceiptText(retry.data.text);
        parsed = {
          amount: parsed.amount || rp.amount,
          date: parsed.date || rp.date,
          category: parsed.category || rp.category,
          account: parsed.account === '现金' && rp.account !== '现金' ? rp.account : parsed.account,
          merchant: parsed.merchant || rp.merchant,
          goods: parsed.goods || rp.goods,
          accountDetail: parsed.accountDetail || rp.accountDetail,
          type: parsed.type === 'expense' && rp.type === 'income' ? 'income' : parsed.type
        };
      }
      await worker.setParameters({ tessedit_pageseg_mode: '3' });
      return { parsed, text: String(data.text || '') };
    }), 90000, '识别超时，请重试');
    const parsed = result.parsed;
    // 账户精准匹配：识别出的支付方式原文（如「浦发银行信用卡(2707)」）若对应用户自建账户
    // （如「浦发信用卡」），则直接使用该自建账户，而不是笼统的「银行卡」；
    // OCR 常有形近字（「浦发」→「浦友」），对短核心词用编辑距离 ≤1 容错
    if (parsed.accountDetail) {
      const lev1 = (a, b) => {
        if (a === b) return true;
        if (Math.abs(a.length - b.length) > 1) return false;
        let i = 0, j = 0, diff = 0;
        while (i < a.length && j < b.length) {
          if (a[i] === b[j]) { i++; j++; continue; }
          if (++diff > 1) return false;
          if (a.length > b.length) i++; else if (a.length < b.length) j++; else { i++; j++; }
        }
        diff += (a.length - i) + (b.length - j);
        return diff <= 1;
      };
      const stripCard = (s) => String(s).replace(/[（(]\d+\s*[）)]/g, '').replace(/信用卡|储蓄卡|借记卡|银行/g, '');
      const detailCore = stripCard(parsed.accountDetail);
      const hit = (await db.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY id').all(req.user.id))
        .find((a) => {
          const c = stripCard(a.name);
          if (!c || c.length < 2) return false;
          return detailCore.includes(c) || (c.length <= 4 && lev1(detailCore.slice(0, c.length), c));
        });
      if (hit) parsed.account = hit.name;
    }
    res.json({ ok: true, imageUrl, result: { ...parsed, text: result.text.slice(0, 400) } });
  } catch (err) {
    console.error('OCR 识别失败:', err.message);
    res.status(500).json({ error: '识别失败，请换一张清晰的截图', imageUrl });
  }
});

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

async function seedUserData(userId) {
  const insCat = await db.prepare('INSERT INTO categories (user_id, name, parent_id, type, sort_order) VALUES (?,?,?,?,?)');
  const insAcc = await db.prepare('INSERT INTO accounts (user_id, name, parent_id, sort_order) VALUES (?,?,?,?)');
  let order = 0;
  for (const c of DEFAULT_CATEGORIES) {
    const pid = (await insCat.run(userId, c.name, null, c.type, order++)).lastInsertRowid;
    for (const sub of c.children) await insCat.run(userId, sub, pid, c.type, order++);
  }
  let accOrder = 0;
  for (const a of DEFAULT_ACCOUNTS) await insAcc.run(userId, a, null, accOrder++);
}

app.post('/api/register', async (req, res) => {
  const { phone, password } = req.body || {};
  if (!/^1\d{10}$/.test(String(phone || ''))) return res.status(400).json({ error: '请输入 11 位手机号' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  const exists = await db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
  if (exists) return res.status(409).json({ error: '该手机号已注册' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(String(password), salt);
  const nickname = cleanNickname((req.body || {}).nickname) || `用户${String(phone).slice(-4)}`;
  const info = await db.prepare(
    'INSERT INTO users (phone, password_hash, salt, nickname) VALUES (?,?,?,?)'
  ).run(phone, hash, salt, nickname);
  await seedUserData(info.lastInsertRowid);
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  const token = crypto.randomBytes(32).toString('hex');
  await db.prepare('INSERT INTO sessions (token, user_id) VALUES (?,?)').run(token, user.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=None; Secure`);
  res.json({ user: publicUser(user), token });
});

app.post('/api/login', async (req, res) => {
  const { phone, password } = req.body || {};
  const user = await db.prepare('SELECT * FROM users WHERE phone = ?').get(String(phone || ''));
  if (!user) return res.status(401).json({ error: '手机号或密码错误' });
  const hash = hashPassword(String(password || ''), user.salt);
  const ok = crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.password_hash));
  if (!ok) return res.status(401).json({ error: '手机号或密码错误' });
  const token = crypto.randomBytes(32).toString('hex');
  await db.prepare('INSERT INTO sessions (token, user_id) VALUES (?,?)').run(token, user.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=None; Secure`);
  res.json({ user: publicUser(user), token });
});

app.post('/api/logout', auth, async (req, res) => {
  await db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0; SameSite=None; Secure');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  res.json({ user: publicUser(req.user), token: req.token });
});

/* ---------------- 修改昵称 ---------------- */
app.put('/api/profile', auth, async (req, res) => {
  const nickname = cleanNickname((req.body || {}).nickname);
  if (!nickname) return res.status(400).json({ error: '昵称不能为空' });
  await db.prepare('UPDATE users SET nickname = ? WHERE id = ?').run(nickname, req.user.id);
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user), message: '昵称已更新' });
});

/* ---------------- 修改密码（无需输入原密码） ---------------- */
app.put('/api/password', auth, async (req, res) => {
  const password = (req.body || {}).password;
  if (!password || String(password).length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  // 换一个新的 salt 重新哈希，与注册/登录算法保持一致
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(String(password), salt);
  await db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, req.user.id);
  res.json({ ok: true, message: '密码已更新' });
});

/* ---------------- 会员模拟开通（仅开发测试） ---------------- */
app.post('/api/membership/activate', auth, async (req, res) => {
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  await db.prepare("UPDATE users SET plan = 'pro', plan_expires_at = ? WHERE id = ?")
    .run(expires, req.user.id);
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user), message: '已开通 Pro 会员（模拟，365 天）' });
});

/* ---------------- 分类（二级，按用户隔离） ---------------- */
app.get('/api/categories', auth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY sort_order, id').all(req.user.id);
  res.json({ categories: rows });
});

// 拖拽排序：按传入的分类 id 顺序更新 sort_order（同一层级内，一级/二级均可）
app.post('/api/categories/reorder', auth, async (req, res) => {
  const ids = (req.body || {}).ids;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: '参数 ids 应为分类 id 数组' });
  const rows = [];
  for (const id of ids) {
    const r = await db.prepare('SELECT id, parent_id FROM categories WHERE id = ? AND user_id = ?')
      .get(Number(id), req.user.id);
    if (r) rows.push(r);
  }
  if (!rows.length) return res.json({ ok: true });
  const levels = new Set(rows.map((r) => (r.parent_id === null ? 'root' : `p${r.parent_id}`)));
  if (levels.size > 1) return res.status(400).json({ error: '只能对同一层级的分类进行排序' });
  const update = await db.prepare('UPDATE categories SET sort_order = ? WHERE id = ? AND user_id = ?');
  for (let i = 0; i < rows.length; i++) {
    await update.run(i, rows[i].id, req.user.id);
  }
  res.json({ ok: true });
});

app.post('/api/categories', auth, async (req, res) => {
  const { name, parent_id, type } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: '请输入分类名称' });
  let pid = null;
  let t = type === 'income' ? 'income' : 'expense';
  if (parent_id) {
    const parent = await db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?')
      .get(parent_id, req.user.id);
    if (!parent) return res.status(404).json({ error: '父分类不存在' });
    if (parent.parent_id) return res.status(400).json({ error: '最多支持两级分类' });
    pid = parent.id;
    t = parent.type;
  }
  const dup = await db.prepare('SELECT id FROM categories WHERE user_id = ? AND name = ? AND IFNULL(parent_id,0) = IFNULL(?,0)')
    .get(req.user.id, String(name).trim(), pid);
  if (dup) return res.status(409).json({ error: '同级下已存在同名分类' });
  const nextOrder = (await db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) + 1 AS o FROM categories WHERE user_id = ? AND parent_id IS ?'
  ).get(req.user.id, pid)).o;
  const info = await db.prepare('INSERT INTO categories (user_id, name, parent_id, type, sort_order) VALUES (?,?,?,?,?)')
    .run(req.user.id, String(name).trim(), pid, t, nextOrder);
  res.json({ category: await db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid) });
});

app.put('/api/categories/:id', auth, async (req, res) => {
  const cat = await db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!cat) return res.status(404).json({ error: '分类不存在' });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请输入分类名称' });
  const dup = await db.prepare(
    'SELECT id FROM categories WHERE user_id = ? AND name = ? AND IFNULL(parent_id,0) = IFNULL(?,0) AND id != ?'
  ).get(req.user.id, name, cat.parent_id, cat.id);
  if (dup) return res.status(409).json({ error: '同级下已存在同名分类' });
  await db.prepare('UPDATE categories SET name = ? WHERE id = ? AND user_id = ?').run(name, cat.id, req.user.id);
  res.json({ category: await db.prepare('SELECT * FROM categories WHERE id = ?').get(cat.id) });
});

app.put('/api/accounts/:id', auth, async (req, res) => {
  const acc = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!acc) return res.status(404).json({ error: '账户不存在' });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请输入账户名称' });
  const dup = await db.prepare('SELECT id FROM accounts WHERE user_id = ? AND name = ? AND IFNULL(parent_id,0) = IFNULL(?,0) AND id != ?')
    .get(req.user.id, name, acc.parent_id, acc.id);
  if (dup) return res.status(409).json({ error: '同级下已存在同名账户' });
  await db.prepare('UPDATE accounts SET name = ? WHERE id = ? AND user_id = ?').run(name, acc.id, req.user.id);
  res.json({ account: await db.prepare('SELECT * FROM accounts WHERE id = ?').get(acc.id) });
});

app.delete('/api/categories/:id', auth, async (req, res) => {
  const cat = await db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!cat) return res.status(404).json({ error: '分类不存在' });
  const child = await db.prepare('SELECT id FROM categories WHERE parent_id = ? LIMIT 1').get(cat.id);
  if (child) return res.status(400).json({ error: '该分类下存在子分类，请先删除子分类' });
  await db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').run(cat.id, req.user.id);
  await db.prepare('UPDATE transactions SET category_id = NULL WHERE category_id = ? AND user_id = ?')
    .run(cat.id, req.user.id);
  res.json({ ok: true });
});

/* ---------------- 账户（按用户隔离，支持一二级） ---------------- */
app.get('/api/accounts', auth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY sort_order, id').all(req.user.id);
  res.json({ accounts: rows });
});

// 拖拽排序：按传入的账户 id 顺序更新 sort_order（同一层级内）
app.post('/api/accounts/reorder', auth, async (req, res) => {
  const ids = (req.body || {}).ids;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: '参数 ids 应为账户 id 数组' });
  const rows = [];
  for (const id of ids) {
    const r = await db.prepare('SELECT id, parent_id FROM accounts WHERE id = ? AND user_id = ?')
      .get(Number(id), req.user.id);
    if (r) rows.push(r);
  }
  if (!rows.length) return res.json({ ok: true });
  const levels = new Set(rows.map((r) => (r.parent_id === null ? 'root' : `p${r.parent_id}`)));
  if (levels.size > 1) return res.status(400).json({ error: '只能对同一层级的账户进行排序' });
  const update = await db.prepare('UPDATE accounts SET sort_order = ? WHERE id = ? AND user_id = ?');
  for (let i = 0; i < rows.length; i++) await update.run(i, rows[i].id, req.user.id);
  res.json({ ok: true });
});

app.post('/api/accounts', auth, async (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请输入账户名称' });
  let pid = null;
  if (req.body.parent_id) {
    const parent = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
      .get(req.body.parent_id, req.user.id);
    if (!parent) return res.status(404).json({ error: '父账户不存在' });
    if (parent.parent_id) return res.status(400).json({ error: '最多支持两级账户' });
    pid = parent.id;
  }
  const dup = await db.prepare('SELECT id FROM accounts WHERE user_id = ? AND name = ? AND IFNULL(parent_id,0) = IFNULL(?,0)')
    .get(req.user.id, name, pid);
  if (dup) return res.status(409).json({ error: '同级下已存在同名账户' });
  const nextOrder = (await db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) + 1 AS o FROM accounts WHERE user_id = ? AND parent_id IS ?'
  ).get(req.user.id, pid)).o;
  const info = await db.prepare('INSERT INTO accounts (user_id, name, parent_id, sort_order) VALUES (?,?,?,?)')
    .run(req.user.id, name, pid, nextOrder);
  res.json({ account: await db.prepare('SELECT * FROM accounts WHERE id = ?').get(info.lastInsertRowid) });
});

app.delete('/api/accounts/:id', auth, async (req, res) => {
  const acc = await db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!acc) return res.status(404).json({ error: '账户不存在' });
  const child = await db.prepare('SELECT id FROM accounts WHERE parent_id = ? LIMIT 1').get(acc.id);
  if (child) return res.status(400).json({ error: '该账户下存在子账户，请先删除子账户' });
  await db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(acc.id, req.user.id);
  await db.prepare('UPDATE transactions SET account_id = NULL WHERE account_id = ? AND user_id = ?')
    .run(acc.id, req.user.id);
  res.json({ ok: true });
});

/* ---------------- 交易（全部按 user_id 隔离） ---------------- */
async function validateRefs(req, res) {
  const { category_id, account_id } = req.body || {};
  if (category_id) {
    const c = await db.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?')
      .get(category_id, req.user.id);
    if (!c) { res.status(404).json({ error: '分类不存在' }); return false; }
  }
  if (account_id) {
    const a = await db.prepare('SELECT id FROM accounts WHERE id = ? AND user_id = ?')
      .get(account_id, req.user.id);
    if (!a) { res.status(404).json({ error: '账户不存在' }); return false; }
  }
  return true;
}

// 当月上传过的截图列表（按东八区日期归组；用于日历相册与角标）
// 截图严格跟随记录：只返回当前已绑定到记账记录的截图，识别后未保存的不展示
app.get('/api/uploads', auth, async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: '月份格式不合法' });
  const rows = await db.prepare(`
    SELECT u.filename, u.created_at FROM upload_files u
    JOIN transactions t ON t.user_id = u.user_id AND t.image_url != ''
      AND substr(t.image_url, 10) = u.filename
    WHERE u.user_id = ? AND substr(u.created_at, 1, 7) = ?
    GROUP BY u.filename
    ORDER BY u.created_at
  `).all(req.user.id, month);
  const items = rows.map((r) => ({
    url: `/uploads/${r.filename}`,
    date: r.created_at.slice(0, 10),
    time: r.created_at.slice(11, 16)
  }));
  res.json({ uploads: items });
});

app.get('/api/transactions', auth, async (req, res) => {
  const month = req.query.month;
  let rows;
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    rows = await db.prepare(`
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
    rows = await db.prepare(`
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

// 校验并提取截图地址（必须是当前用户自己上传的文件）
function cleanImageUrl(raw, userId) {
  const s = String(raw || '');
  return s.startsWith(`/uploads/u${userId}-`) && /^\/uploads\/u\d+-\d+-[a-f0-9]+\.(png|jpe?g|webp)$/i.test(s)
    ? s : '';
}

app.post('/api/transactions', auth, async (req, res) => {
  const { amount, type, category_id, account_id, date, note, image_url } = req.body || {};
  const amt = Number(amount);
  if (!isFinite(amt) || amt <= 0) return res.status(400).json({ error: '请输入有效金额' });
  if (type !== 'income' && type !== 'expense') return res.status(400).json({ error: '类型应为收入或支出' });
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '请选择日期' });
  if (!(await validateRefs(req, res))) return;
  const img = cleanImageUrl(image_url, req.user.id);

  // 查重：同一天 + 相同金额 + 相同类型的已有记录
  const dups = await db.prepare(`
    SELECT id, amount, date, type, image_url FROM transactions
    WHERE user_id = ? AND amount = ? AND date = ? AND type = ?
    ORDER BY id
  `).all(req.user.id, amt, date, type);

  if (dups.length) {
    // 智能补图：同日同金额同类型的记录已存在，但它还没有截图，且本次上传了新截图 →
    // 不新增账目，只把截图补绑到那条记录上（金额/日期/分类/账户等原信息保持不变）
    const noShot = img ? dups.find(d => !d.image_url) : null;
    if (noShot) {
      const usedElsewhere = await db.prepare(
        'SELECT id FROM transactions WHERE user_id = ? AND image_url = ? AND id != ? LIMIT 1'
      ).get(req.user.id, img, noShot.id);
      if (usedElsewhere) {
        return res.status(409).json({ error: '这张截图已属于其他记录，请勿重复保存' });
      }
      await db.prepare('UPDATE transactions SET image_url = ? WHERE id = ? AND user_id = ?')
        .run(img, noShot.id, req.user.id);
      return res.json({
        mode: 'attach',
        transaction: await db.prepare('SELECT * FROM transactions WHERE id = ?').get(noShot.id)
      });
    }
    // 已有同笔记录且它已有截图（或本次没传截图）→ 维持原拒绝，不重复录入
    const dup = dups[0];
    return res.status(409).json({ error: `已存在相同记录（${dup.date} ${dup.type === 'income' ? '收入' : '支出'} ${dup.amount} 元），请勿重复录入` });
  }

  if (img) {
    const imgDup = await db.prepare(
      'SELECT id FROM transactions WHERE user_id = ? AND image_url = ? LIMIT 1'
    ).get(req.user.id, img);
    if (imgDup) {
      return res.status(409).json({ error: '这张截图已录入过记录，请勿重复保存' });
    }
  }
  const info = await db.prepare(`
    INSERT INTO transactions (user_id, amount, type, category_id, account_id, date, note, image_url)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(req.user.id, amt, type, category_id || null, account_id || null, date,
    String(note || ''), img);
  res.json({ transaction: await db.prepare('SELECT * FROM transactions WHERE id = ?').get(info.lastInsertRowid) });
});

app.put('/api/transactions/:id', auth, async (req, res) => {
  const tx = await db.prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!tx) return res.status(404).json({ error: '记录不存在' });
  const b = req.body || {};
  const amount = b.amount !== undefined ? Number(b.amount) : tx.amount;
  const type = b.type !== undefined ? b.type : tx.type;
  const date = b.date !== undefined ? b.date : tx.date;
  const note = b.note !== undefined ? String(b.note) : tx.note;
  const category_id = b.category_id !== undefined ? (b.category_id || null) : tx.category_id;
  const account_id = b.account_id !== undefined ? (b.account_id || null) : tx.account_id;
  const image_url = b.image_url !== undefined ? cleanImageUrl(b.image_url, req.user.id) : tx.image_url;
  if (!isFinite(amount) || amount <= 0) return res.status(400).json({ error: '请输入有效金额' });
  if (type !== 'income' && type !== 'expense') return res.status(400).json({ error: '类型不合法' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '日期不合法' });
  if (!(await validateRefs(req, res))) return;
  await db.prepare(`
    UPDATE transactions SET amount=?, type=?, category_id=?, account_id=?, date=?, note=?, image_url=?
    WHERE id = ? AND user_id = ?
  `).run(amount, type, category_id, account_id, date, note, image_url, tx.id, req.user.id);
  // 换绑新截图时，同步清理旧截图文件与留档（避免相册出现已脱离记录的旧图）
  if (tx.image_url && image_url && tx.image_url !== image_url) {
    const oldName = String(tx.image_url).split('/').pop();
    const stillUsed = await db.prepare(
      "SELECT id FROM transactions WHERE user_id = ? AND image_url = ? AND id != ? LIMIT 1"
    ).get(req.user.id, tx.image_url, tx.id);
    if (!stillUsed) {
      try { fs.unlinkSync(path.join(uploadsDir, oldName)); } catch (e) { /* 可能已不存在 */ }
      await db.prepare('DELETE FROM upload_files WHERE user_id = ? AND filename = ?').run(req.user.id, oldName);
    }
  }
  res.json({ ok: true });
});

app.delete('/api/transactions/:id', auth, async (req, res) => {
  // 先查出记录（用于同步清理截图文件）
  const tx = await db.prepare('SELECT id, image_url FROM transactions WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!tx) return res.status(404).json({ error: '记录不存在' });
  const info = await db.prepare('DELETE FROM transactions WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (info.changes === 0) return res.status(404).json({ error: '记录不存在' });
  // 截图随记录一起删除：仅当没有其他记录引用同一张图时才删文件与留档
  if (tx.image_url) {
    const fname = String(tx.image_url).split('/').pop();
    const stillUsed = await db.prepare(
      "SELECT id FROM transactions WHERE user_id = ? AND image_url = ? AND id != ? LIMIT 1"
    ).get(req.user.id, tx.image_url, tx.id);
    if (!stillUsed) {
      try { fs.unlinkSync(path.join(uploadsDir, fname)); } catch (e) { /* 文件可能已不存在 */ }
      await db.prepare('DELETE FROM upload_files WHERE user_id = ? AND filename = ?').run(req.user.id, fname);
    }
  }
  res.json({ ok: true });
});

/* ---------------- 日历（按日小计，历史月份需会员） ---------------- */
app.get('/api/summary/calendar', auth, async (req, res) => {
  const month = checkMonthAccess(req, res);
  if (!month) return;
  const rows = await db.prepare(`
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
app.get('/api/detail/monthly', auth, async (req, res) => {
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
  const rows = await db.prepare(`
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

/* ---------------- 导出当月明细（CSV，Excel/WPS 可直接打开） ---------------- */
app.get('/api/export/month', auth, async (req, res) => {
  const month = checkMonthAccess(req, res);
  if (!month) return;
  const rows = await db.prepare(`
    SELECT t.*, c.name AS category_name, p.name AS parent_category_name, a.name AS account_name
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN categories p ON p.id = c.parent_id
    LEFT JOIN accounts a ON a.id = t.account_id
    WHERE t.user_id = ? AND t.date LIKE ?
    ORDER BY t.date, t.id
  `).all(req.user.id, `${month}-%`);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = [['日期', '类型', '分类', '账户', '金额', '备注'].map(esc).join(',')];
  let tin = 0, tout = 0;
  for (const t of rows) {
    const type = t.type === 'income' ? '收入' : '支出';
    const cat = t.parent_category_name
      ? `${t.parent_category_name}/${t.category_name || ''}`
      : (t.category_name || '未分类');
    if (t.type === 'income') tin += t.amount; else tout += t.amount;
    lines.push([t.date, type, cat, t.account_name || '未选账户', t.amount.toFixed(2), t.note || ''].map(esc).join(','));
  }
  lines.push([`合计（${rows.length} 笔）`, '', `收入 ${tin.toFixed(2)}`, `支出 ${tout.toFixed(2)}`, `结余 ${(tin - tout).toFixed(2)}`, ''].map(esc).join(','));
  // 加 BOM，Excel 打开不乱码
  const csv = '\uFEFF' + lines.join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ledger-${month}.csv"`);
  res.send(csv);
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: '接口不存在' });
  next();
});

// multer 等中间件抛出的错误统一转为 JSON
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (req.path.startsWith('/api/')) {
    return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
      .json({ error: err.message || '上传失败' });
  }
  next(err);
});

const PORT = process.env.PORT || 7860;

// 先完成建表/迁移/孤儿截图清理，再对外提供服务
initDb().then(() => cleanOrphanUploads()).then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`个人账本已启动: http://0.0.0.0:${PORT}`);
  });
}).catch((e) => {
  console.error('数据库初始化失败:', e.stack || e);
  process.exit(1);
});
