/* 个人账本 前端逻辑 */
// 从当前地址栏读取 sharecode，自动附加到所有接口/图片请求，避免被平台网关拦截（403/请求失败）
// 加固：首次拿到后持久化到 localStorage/sessionStorage，即使页面内跳转丢失 sharecode 也能补上，避免掉线
(function () {
  var fromUrl = new URLSearchParams(location.search).get('sharecode') || '';
  var saved = '';
  try { saved = localStorage.getItem('ledger_sharecode') || sessionStorage.getItem('ledger_sharecode') || ''; } catch (e) {}
  var code = fromUrl || saved;
  if (code) {
    try { localStorage.setItem('ledger_sharecode', code); sessionStorage.setItem('ledger_sharecode', code); } catch (e) {}
  }
  window.__SHARECODE__ = code;
})();
const SHARECODE = window.__SHARECODE__ || '';
function withCode(url) {
  if (!SHARECODE || typeof url !== 'string') return url;
  return url + (url.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(SHARECODE);
}
// 登录凭证多重存储：内存变量 > 网址参数 st > localStorage > cookie。
// WorkBuddy 预览窗口等严格 iframe 沙箱里 localStorage/cookie 都可能被禁用或隔离，
// 因此把 token 同时放进网址参数——刷新后地址栏仍在，能100%恢复登录态，彻底避免"登录就掉线"。
const TOKEN_KEY = 'ledger_session_token';
let _memoryToken = '';
try { _memoryToken = new URLSearchParams(location.search).get('st') || ''; } catch (e) {}
function getToken() {
  if (_memoryToken) return _memoryToken;
  try {
    const u = new URLSearchParams(location.search).get('st');
    if (u) return u;
  } catch (e) {}
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
}
// 暴露给 index.html 的图片补丁实时读取 token（严格沙箱下图片鉴权用）
window.__getToken = getToken;
function setToken(t) {
  _memoryToken = t || '';
  try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch (e) {}
  try {
    const u = new URL(location.href);
    if (t) { if (u.searchParams.get('st') !== t) u.searchParams.set('st', t); }
    else u.searchParams.delete('st');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  } catch (e) {}
}

const API = {
  async req(url, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const tk = getToken();
    if (tk) headers['X-Session-Token'] = tk;
    const res = await fetch(withCode(url), {
      headers,
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // 会话失效时不再强制 location.reload()：预览面板/内嵌环境里反复重载会造成"一直跳动/反复掉线"。
      // 改为温和地切回登录界面，让用户能重新登录即可。
      if (res.status === 401 && url !== '/api/login' && url !== '/api/register' && url !== '/api/me') {
        try { setToken(''); } catch (e) {}
        if (typeof showLoginScreen === 'function') showLoginScreen('登录已失效，请重新登录');
      }
      const err = new Error(data.error || '请求失败');
      err.code = data.code;
      err.status = res.status;
      throw err;
    }
    return data;
  },
  get(url) { return this.req(url); },
  post(url, body) { return this.req(url, { method: 'POST', body: JSON.stringify(body || {}) }); },
  put(url, body) { return this.req(url, { method: 'PUT', body: JSON.stringify(body || {}) }); },
  del(url) { return this.req(url, { method: 'DELETE' }); }
};

const $ = (id) => document.getElementById(id);
const state = {
  user: null,
  month: null,          // 当前查看月份 YYYY-MM
  categories: [],
  accounts: [],
  editingTxId: null,
  txType: 'expense',
  ocrImageUrl: null,    // 本次识别上传的截图（保存时随记录存档）
  pendingDeletes: [],   // 月明细中标记待删除的记录 id（点击「保存」后才真正删除）
  listMode: 'month',
  listFilter: 'all',    // 月明细筛选：income 收入 / expense 支出 / all 结余（收入+支出全部）
  selectedDay: null,
  calTxMap: {},
  calendarUploadDate: null   // 从日历「上传截图」进入时锁定的目标日期
};

/* ---------------- 工具 ---------------- */
function pad2(n) { return String(n).padStart(2, '0'); }
function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}
function monthShift(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}
function fmtMoney(v) {
  return Number(v || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtDateCN(dateStr) { return dateStr.slice(5).replace('-', '/'); }
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 2200);
}
function isPro() { return state.user && state.user.memberActive; }

/* ---------------- 登录 / 注册 ---------------- */
let authMode = 'login';
$('tabLogin').onclick = () => switchAuth('login');
$('tabRegister').onclick = () => switchAuth('register');
function switchAuth(mode) {
  authMode = mode;
  $('tabLogin').classList.toggle('active', mode === 'login');
  $('tabRegister').classList.toggle('active', mode === 'register');
  $('pwd2Input').classList.toggle('hidden', mode === 'login');
  $('nickInput').classList.toggle('hidden', mode === 'login');
  $('authError').classList.add('hidden');
  $('authSubmit').textContent = mode === 'login' ? '登 录' : '注 册';
}
$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  const phone = $('phoneInput').value.trim();
  const password = $('pwdInput').value;
  const errEl = $('authError');
  errEl.classList.add('hidden');
  try {
    if (authMode === 'register') {
      if ($('pwdInput').value !== $('pwd2Input').value) throw new Error('两次输入的密码不一致');
      const data = await API.post('/api/register', {
        phone, password, nickname: $('nickInput').value.trim()
      });
      setToken(data.token);
      onLoggedIn(data.user, '注册成功，已自动登录');
    } else {
      const data = await API.post('/api/login', { phone, password });
      setToken(data.token);
      onLoggedIn(data.user, '登录成功');
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
};

async function onLoggedIn(user, msg) {
  state.user = user;
  state.month = currentMonth();
  $('authScreen').classList.add('hidden');
  $('appScreen').classList.remove('hidden');
  renderUserBadge();
  await loadBaseData();
  switchView('record');
  toast(msg);
}

function renderUserBadge() {
  const badge = $('planBadge');
  badge.textContent = isPro() ? 'PRO 会员' : '免费版';
  badge.classList.toggle('pro', isPro());
  $('userPhone').textContent = state.user.phone;
  $('nickText').textContent = state.user.nickname || ('用户' + String(state.user.phone).slice(-4));
}

/* ---------------- 修改昵称 ---------------- */
$('nickBtn').onclick = () => {
  $('nickModalInput').value = state.user.nickname || '';
  $('nickModal').classList.remove('hidden');
  setTimeout(() => $('nickModalInput').focus(), 50);
};
$('nickCancel').onclick = () => $('nickModal').classList.add('hidden');
$('nickSave').onclick = async () => {
  const nickname = $('nickModalInput').value.trim();
  if (!nickname) { toast('昵称不能为空'); return; }
  try {
    const data = await API.put('/api/profile', { nickname });
    state.user = data.user;
    renderUserBadge();
    $('nickModal').classList.add('hidden');
    toast('昵称已更新');
    if (typeof renderSettings === 'function' && !$('view-settings').classList.contains('hidden')) renderSettings();
  } catch (err) { toast(err.message); }
};

/* ---------------- 修改密码（无需原密码） ---------------- */
function openPwdModal() {
  $('pwdNewInput').value = '';
  $('pwdConfirmInput').value = '';
  $('pwdModal').classList.remove('hidden');
  setTimeout(() => $('pwdNewInput').focus(), 50);
}
$('pwdCancel').onclick = () => $('pwdModal').classList.add('hidden');
$('pwdSave').onclick = async () => {
  const password = $('pwdNewInput').value;
  const confirm = $('pwdConfirmInput').value;
  if (password.length < 6) { toast('新密码至少 6 位'); return; }
  if (password !== confirm) { toast('两次输入的密码不一致'); return; }
  try {
    await API.put('/api/password', { password });
    $('pwdModal').classList.add('hidden');
    toast('密码已更新，请用新密码登录');
  } catch (err) { toast(err.message); }
};

/* ---------------- 数据加载 ---------------- */
async function loadBaseData() {
  const [c, a] = await Promise.all([API.get('/api/categories'), API.get('/api/accounts')]);
  state.categories = c.categories;
  state.accounts = a.accounts;
  renderCatSelect();
  renderAccSelect();
  renderCatManage();
  renderAccManage();
}

/* ---------------- 视图切换 ---------------- */
document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => switchView(btn.dataset.view);
});
function switchView(view) {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  // 离开「记一笔」时退出编辑态并清空表单，防止回来后误把新记录保存成对旧记录的修改
  if (view !== 'record' && state.editingTxId) {
    exitEditMode();
    showOcrPreview(null);
    $('amtInput').value = ''; $('noteInput').value = '';
  }
  if (view !== 'record') state.calendarUploadDate = null;  // 离开记一笔即解除日历上传的日期锁定
  $('view-' + view).classList.remove('hidden');
  if (view === 'record') { renderCatSelect(); $('dateInput').value = defaultDate(); }
  if (view === 'list') renderList();
  if (view === 'calendar') renderCalendar();
  if (view === 'settings') renderSettings();
}
function defaultDate() {
  const d = new Date();
  const mm = state.month || currentMonth();
  if (mm === currentMonth()) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return `${mm}-01`;
}

/* ---------------- 记一笔 ---------------- */
$('typeExpense').onclick = () => setType('expense');
$('typeIncome').onclick = () => setType('income');
function setType(t) {
  state.txType = t;
  $('typeExpense').classList.toggle('active', t === 'expense');
  $('typeIncome').classList.toggle('active', t === 'income');
  $('typeIncome').classList.toggle('income-active', t === 'income');
  renderCatSelect();
}
function renderCatSelect() {
  const sel = $('catSelect');
  const type = state.txType;
  const roots = state.categories.filter(c => !c.parent_id && c.type === type);
  let html = '';
  for (const r of roots) {
    html += `<option value="${r.id}">${escapeHtml(r.name)}</option>`;
    for (const s of state.categories.filter(c => c.parent_id === r.id)) {
      html += `<option value="${s.id}">&nbsp;&nbsp;&nbsp;&nbsp;${escapeHtml(s.name)}</option>`;
    }
  }
  if (!html) html = `<option value="">（暂无${type === 'expense' ? '支出' : '收入'}分类，请在设置中添加）</option>`;
  sel.innerHTML = html;
}

function renderAccSelect() {
  const sel = $('accSelect');
  const roots = state.accounts.filter(a => !a.parent_id);
  let html = '';
  for (const r of roots) {
    html += `<option value="${r.id}">${escapeHtml(r.name)}</option>`;
    for (const s of state.accounts.filter(a => a.parent_id === r.id)) {
      html += `<option value="${s.id}">&nbsp;&nbsp;&nbsp;&nbsp;${escapeHtml(s.name)}</option>`;
    }
  }
  if (!html) html = '<option value="">（暂无账户，请在设置中添加）</option>';
  sel.innerHTML = html;
}

/* ---------------- 截图自动识别（调用后端本地 OCR） ---------------- */
// 预处理：放大 2 倍 + 灰度化 + 对比度增强，显著提升小字/浅色文字的识别率
async function preprocessImage(file) {
  const img = await createImageBitmap(file);
  const scale = Math.min(2, 1600 / img.width);
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  // 先铺白底再绘制：截图常带透明通道（RGBA），透明背景会让 OCR 识别为空白
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const id = ctx.getImageData(0, 0, c.width, c.height);
  const px = id.data;
  const contrast = 1.5;
  for (let i = 0; i < px.length; i += 4) {
    for (let j = 0; j < 3; j++) {
      let v = (px[i + j] - 128) * contrast + 128;
      px[i + j] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    // 灰度
    const g = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) | 0;
    px[i] = px[i + 1] = px[i + 2] = g;
  }
  ctx.putImageData(id, 0, 0);
  return new Promise((res) => c.toBlob((b) => res(b), 'image/png'));
}

async function analyzeReceipt(imageFile) {
  const processed = await preprocessImage(imageFile);
  const fd = new FormData();
  fd.append('image', processed, 'receipt.png');
  // 必须带登录凭证：预览窗口里 cookie 常被禁用，仅靠 cookie 会报"未登录"
  const _headers = {};
  const _tk = getToken();
  if (_tk) _headers['X-Session-Token'] = _tk;
  const res = await fetch(withCode('/api/analyze'), { method: 'POST', body: fd, headers: _headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '识别失败');
  return { result: data.result, imageUrl: data.imageUrl || null, errorImageUrl: null };
}

// 显示 / 隐藏截图预览
function showOcrPreview(url) {
  state.ocrImageUrl = url || null;
  const box = $('ocrPreview');
  if (url) {
    $('ocrPreviewImg').src = url;
    box.classList.remove('hidden');
  } else {
    $('ocrPreviewImg').src = '';
    box.classList.add('hidden');
  }
}

/* ---------------- 截图放大查看（灯箱） ---------------- */
function openImageModal(src) {
  if (!src) return;
  $('imgModalImg').src = src;
  $('imgModal').classList.remove('hidden');
}
$('imgModal').onclick = () => {
  $('imgModalImg').src = '';
  $('imgModal').classList.add('hidden');
};
$('ocrPreviewImg').onclick = () => openImageModal($('ocrPreviewImg').src);

$('ocrBtn').onclick = () => $('ocrInput').click();
$('ocrInput').onchange = async () => {
  const file = $('ocrInput').files[0];
  if (!file) return;
  const status = $('ocrStatus');
  $('ocrBtn').disabled = true;
  status.textContent = '🔍 识别中...（首次识别约需 10~30 秒，请稍候）';
  status.classList.remove('hidden');
  try {
    const { result: data, imageUrl } = await analyzeReceipt(file);
    showOcrPreview(imageUrl);
    // 自动填入表单：类型、金额、日期、分类、账户（按名称匹配下拉选项）
    if (data.type) setType(data.type);
    if (data.amount) $('amtInput').value = data.amount;
    // 从日历「上传截图」进入时，日期锁定为所点那天，不用识别日期覆盖，确保补图绑到正确日期
    if (data.date && !state.calendarUploadDate) $('dateInput').value = data.date;
    if (data.category) {
      // 按名称匹配分类，容错：精确 → 包含 → 别名兜底。
      // 用户账本里可能没有「其他/云服务」等通用分类，匹配不到时归到「工具」，避免停在默认「餐饮」
      const catAlias = { '微信认证': '工具', '认证': '工具', '生活服务': '工具', '云服务': '工具', '其他': '工具', '科技': '工具' };
      const wantCat = catAlias[data.category] || data.category;
      const opts = [...$('catSelect').options];
      const match = opts.find(o => o.textContent.trim() === wantCat)
        || opts.find(o => o.textContent.trim().includes(wantCat) || wantCat.includes(o.textContent.trim()))
        || (data.category !== '工具' && opts.find(o => o.textContent.trim() === '工具'));
      if (match) $('catSelect').value = match.value;
    }
    if (data.account) {
      // 账户名统一：OCR 输出通用名（微信/银行卡），用户实际账户可能是「微信零钱」等，做别名+包含匹配
      const accAlias = { '微信': '微信', '银行卡': '银行卡', '支付宝': '支付宝' };
      const wantAcc = accAlias[data.account] || data.account;
      const opts = [...$('accSelect').options];
      const acc = opts.find(o => o.textContent.trim() === wantAcc)
        || opts.find(o => o.textContent.trim().includes(wantAcc) || wantAcc.includes(o.textContent.trim()));
      if (acc) $('accSelect').value = acc.value;
    }
    // 备注自动填入：优先用截图上的「商品/订单说明」（真实商品信息）；
    // 没有商品信息时才退回「商户名 + 支付方式」，方便核对。
    // 备注严格对应截图上的「商品信息」那一行，绝不用商户名兜底——
    // 账单顶部图标常被 OCR 识别成单字「人」，一旦用商户名兜底就会把「人」写进备注。
    const usable = (s) => s && Array.from(String(s).replace(/\s/g, '')).length >= 2;
    // 商品信息抓不到时备注留空让用户手填，也绝不退回 merchant/accountDetail。
    $('noteInput').value = usable(data.goods) ? String(data.goods).slice(0, 50) : '';
    if (!data.amount) {
      status.textContent = '⚠️ 未识别到金额，请手动补金额（截图已保存）';
    } else {
      status.textContent = '✅ 识别完成，已填入表单，请核对后保存';
    }
    toast('识别完成，请核对后保存');
  } catch (err) {
    status.textContent = '❌ ' + (err.message || '识别失败');
  } finally {
    $('ocrBtn').disabled = false;
    $('ocrInput').value = ''; // 允许重复选择同一张图
    setTimeout(() => status.classList.add('hidden'), 6000);
  }
};

$('saveBtn').onclick = async () => {
  const amount = $('amtInput').value;
  const date = $('dateInput').value;
  const catId = $('catSelect').value || null;
  const accId = $('accSelect').value || null;
  const note = $('noteInput').value.trim();
  if (!amount || Number(amount) <= 0) return toast('请输入有效金额');
  if (!date) return toast('请选择日期');
  try {
    if (state.editingTxId) {
      try {
        await API.put(`/api/transactions/${state.editingTxId}`, {
          amount, type: state.txType, category_id: catId, account_id: accId, date, note,
          image_url: state.ocrImageUrl || ''
        });
        toast('修改已保存');
      } catch (e) {
        if (e.status !== 404) throw e;
        // 原记录已不存在（如已在别处删除）：自动转为新记录保存，避免本次录入丢失
        await API.post('/api/transactions', {
          amount, type: state.txType, category_id: catId, account_id: accId, date, note,
          image_url: state.ocrImageUrl || ''
        });
        toast('原记录已不存在，已按新记录保存 ✓');
      }
    } else {
      const ret = await API.post('/api/transactions', {
        amount, type: state.txType, category_id: catId, account_id: accId, date, note,
        image_url: state.ocrImageUrl || ''
      });
      // 智能补图：同日同金额记录已存在且原本无截图 → 只补了截图，没重复记账，给出明确提示
      if (ret && ret.mode === 'attach') {
        toast('已存在同笔记录，截图已补存到对应日期 ✓');
      } else {
        toast(state.ocrImageUrl ? '记账成功 ✓（截图已存档）' : '记账成功 ✓');
      }
    }
    exitEditMode();
    state.calendarUploadDate = null;  // 清除日历上传的日期锁定，避免影响下次正常记账
    showOcrPreview(null);
    $('amtInput').value = ''; $('noteInput').value = '';
  } catch (err) { toast(err.message); }
};
function exitEditMode() {
  state.editingTxId = null;
  $('formTitle').textContent = '记一笔';
  $('saveBtn').textContent = '保存';
  $('cancelEditBtn').classList.add('hidden');
}
$('cancelEditBtn').onclick = exitEditMode;

/* ---------------- 明细 ---------------- */
function bindMonthNav(prefix, onNav) {
  $(prefix + 'Prev').onclick = () => onNav(-1);
  $(prefix + 'Next').onclick = () => onNav(1);
}
bindMonthNav('list', async (d) => {
  const step = state.listMode === 'quarter' ? 3 : state.listMode === 'year' ? 12 : 1;
  await navMonth(d * step);
  state.pendingDeletes = [];   // 切换月份时清空未保存的删除标记
  renderList();
});
bindMonthNav('cal', async (d) => { await navMonth(d); renderCalendar(); });

// 月份自由切换（历史月份已开放给所有用户）
async function navMonth(delta) {
  state.month = monthShift(state.month, delta);
}

async function renderList() {
  const mode = state.listMode || 'month';
  const year = Number(state.month.slice(0, 4));
  const q = Math.ceil(Number(state.month.slice(5, 7)) / 3);
  if (mode === 'month') {
    $('listMonthLabel').textContent = state.month;
    $('monthlyTable').innerHTML = '';
    $('listSummary').classList.remove('hidden');
    $('txList').classList.remove('hidden');
    $('listSaveRow').classList.remove('hidden');
    $('listSaveBtn').textContent = state.pendingDeletes.length
      ? `💾 保存（删除 ${state.pendingDeletes.length} 条）`
      : '💾 保存';
    try {
      const data = await API.get(`/api/transactions?month=${state.month}`);
      const txs = data.transactions;
      let income = 0, expense = 0;
      txs.forEach(t => { if (t.type === 'income') income += t.amount; else expense += t.amount; });
      // 顶部三个卡片即筛选器：点收入只看收入、点支出只看支出、点结余看全部（收入+支出）
      const filter = state.listFilter || 'all';
      const cards = [
        { key: 'income', k: '收入', v: `+${fmtMoney(income)}`, color: 'var(--income)' },
        { key: 'expense', k: '支出', v: `-${fmtMoney(expense)}`, color: 'var(--expense)' },
        { key: 'all', k: '结余', v: `${fmtMoney(income - expense)}`, color: '' }
      ];
      $('listSummary').innerHTML = cards.map(c => `
        <div class="sum-item ${filter === c.key ? 'active' : ''}" data-filter="${c.key}">
          <div class="k">${c.k}</div>
          <div class="v" style="${c.color ? 'color:' + c.color : ''}">${c.v}</div>
        </div>`).join('');
      // 顶部卡片点击切换筛选（下方不再显示汇总，顶部已经汇总过了）
      function setListFilter(key) {
        if (state.listFilter === key) return;
        state.listFilter = key;
        renderList();
      }
      document.querySelectorAll('#listSummary .sum-item').forEach(el => {
        el.onclick = () => setListFilter(el.dataset.filter);
      });
      $('txSummary').classList.add('hidden');
      $('txSummary').innerHTML = '';
      const shown = filter === 'all' ? txs : txs.filter(t => t.type === filter);
      if (!shown.length) {
        $('txList').innerHTML = `<div class="empty">${filter === 'all' ? '本月暂无记录，去「记一笔」吧' : '本月暂无' + (filter === 'income' ? '收入' : '支出') + '记录'}</div>`;
        return;
      }
      $('txList').innerHTML = shown.map(t => {
        const pending = state.pendingDeletes.includes(t.id);
        return `
        <div class="tx-item ${pending ? 'pending-del' : ''}" data-id="${t.id}">
          <div class="tx-left">
            <div class="tx-cat">${catLabel(t)}${t.image_url ? ' <button class="tx-img-btn" data-img="' + t.image_url + '" title="查看原始截图">📷</button>' : ''}</div>
            <div class="tx-meta">${t.date.slice(5)} · ${t.account_name || '未选账户'}${t.note ? ' · ' + escapeHtml(t.note) : ''}${pending ? ' · <b>待删除</b>' : ''}</div>
          </div>
          <div class="tx-right">
            <div class="tx-amount ${t.type}">${t.type === 'income' ? '+' : '-'}${fmtMoney(t.amount)}</div>
            <button class="tx-del-btn" data-del="${t.id}" title="${pending ? '撤销删除标记' : '标记删除（点击下方保存后生效）'}">${pending ? '↩️' : '🗑️'}</button>
          </div>
        </div>`;
      }).join('');
      document.querySelectorAll('.tx-item').forEach(el => {
        el.onclick = () => editTx(Number(el.dataset.id), shown);
      });
      // 放大查看原始截图（阻止冒泡，避免误入编辑模式）
      document.querySelectorAll('.tx-img-btn').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          openImageModal(btn.dataset.img);
        };
      });
      // 标记 / 撤销删除（点「保存」后才真正删除）
      document.querySelectorAll('.tx-del-btn').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const id = Number(btn.dataset.del);
          const i = state.pendingDeletes.indexOf(id);
          if (i > -1) {
            state.pendingDeletes.splice(i, 1);
            toast('已撤销删除标记');
          } else {
            state.pendingDeletes.push(id);
            toast('已标记删除，点击下方「保存」后生效');
          }
          renderList();
        };
      });
    } catch (err) { toast(err.message); }
    return;
  }
  // 季明细 / 年明细：按月累计
  $('listSummary').classList.add('hidden');
  $('txList').classList.add('hidden');
  $('txSummary').classList.add('hidden');
  $('listSaveRow').classList.add('hidden');
  $('listMonthLabel').textContent = mode === 'quarter' ? `${year} 年第 ${q} 季度` : `${year} 年`;
  try {
    const url = mode === 'quarter'
      ? `/api/detail/monthly?year=${year}&quarter=${q}`
      : `/api/detail/monthly?year=${year}`;
    const data = await API.get(url);
    const rows = data.months.map(m => `
      <tr>
        <td>${m.month.slice(5)} 月${m.count ? `<span class="m-count">（${m.count} 笔）</span>` : ''}</td>
        <td class="v-income">+${fmtMoney(m.income)}</td>
        <td class="v-expense">-${fmtMoney(m.expense)}</td>
        <td>${fmtMoney(m.income - m.expense)}</td>
      </tr>`).join('');
    const t = data.totals;
    $('monthlyTable').innerHTML = `
      <table class="mtable">
        <thead><tr><th>月份</th><th>收入</th><th>支出</th><th>结余</th></tr></thead>
        <tbody>${rows}
          <tr class="total-row"><td>合计（${data.months.length} 个月）</td>
            <td class="v-income">+${fmtMoney(t.income)}</td>
            <td class="v-expense">-${fmtMoney(t.expense)}</td>
            <td>${fmtMoney(t.net)}</td></tr>
        </tbody>
      </table>`;
  } catch (err) {
    $('monthlyTable').innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

// 保存：逐条删除已标记的记录；单条失败（如记录已不存在）不影响其余，已失效的标记自动移除
$('listSaveBtn').onclick = async () => {
  if (!state.pendingDeletes.length) { toast('没有待删除的记录'); return; }
  const ids = [...state.pendingDeletes];
  let ok = 0, gone = 0, failed = 0;
  for (const id of ids) {
    try {
      await API.del('/api/transactions/' + id);
      ok++;
    } catch (err) {
      if (err.status === 404) gone++;   // 记录已不存在，视为已删除
      else failed++;
    }
    state.pendingDeletes = state.pendingDeletes.filter(x => x !== id);
  }
  $('listSaveBtn').textContent = '💾 保存';
  if (ok + gone > 0) toast(`已删除 ${ok + gone} 条记录 ✓`);
  if (failed) toast(`${failed} 条删除失败，请稍后重试`);
  renderList();
}

// 导出当月明细：下载 CSV（Excel/WPS 可直接打开）
$('listExportBtn').onclick = async () => {
  try {
    const _headers = {};
    const _tk = getToken();
    if (_tk) _headers['X-Session-Token'] = _tk;
    const res = await fetch(withCode(`/api/export/month?month=${state.month}`), { headers: _headers });
    if (!res.ok) throw new Error('导出失败');
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `个人账本-${state.month}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
    toast('已保存到下载目录');
  } catch (err) { toast(err.message); }
};

// 明细模式切换：月 / 季 / 年（按钮组）
document.querySelectorAll('#listMode .mode-btn').forEach(btn => {
  btn.onclick = () => {
    if (state.listMode === btn.dataset.mode) return;
    state.listMode = btn.dataset.mode;
    state.pendingDeletes = [];   // 切换模式时清空未保存的删除标记
    document.querySelectorAll('#listMode .mode-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderList();
  };
});
function catLabel(t) {
  if (t.parent_category_name) return `${escapeHtml(t.parent_category_name)}·${escapeHtml(t.category_name || '')}`;
  return escapeHtml(t.category_name || '未分类');
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}
function editTx(id, txs) {
  const t = txs.find(x => x.id === id);
  if (!t) return;
  state.editingTxId = id;
  state.txType = t.type;
  setType(t.type);
  switchView('record');
  $('formTitle').textContent = '编辑记录 #' + id;
  $('saveBtn').textContent = '保存修改';
  $('cancelEditBtn').classList.remove('hidden');
  $('amtInput').value = t.amount;
  $('dateInput').value = t.date;
  $('noteInput').value = t.note || '';
  showOcrPreview(t.image_url || null);
  setTimeout(() => {
    if (t.category_id) $('catSelect').value = String(t.category_id);
    if (t.account_id) $('accSelect').value = String(t.account_id);
  }, 0);
}

/* ---------------- 日历 ---------------- */
async function renderCalendar() {
  $('calMonthLabel').textContent = state.month;
  const [y, m] = state.month.split('-').map(Number);
  $('calHead').innerHTML = ['一', '二', '三', '四', '五', '六', '日'].map(d => `<div class="cal-head-cell">${d}</div>`).join('');
  try {
    const [calData, txData] = await Promise.all([
      API.get(`/api/summary/calendar?month=${state.month}`),
      API.get(`/api/transactions?month=${state.month}`)
    ]);
    const dayMap = {};
    calData.days.forEach(d => { dayMap[d.date] = d; });
    state.calTxMap = {};
    txData.transactions.forEach(t => {
      (state.calTxMap[t.date] = state.calTxMap[t.date] || []).push(t);
    });
    const first = new Date(y, m - 1, 1);
    const daysInMonth = new Date(y, m, 0).getDate();
    let offset = (first.getDay() + 6) % 7; // 周一起始
    let html = '';
    for (let i = 0; i < offset; i++) html += '<div class="cal-cell dim"></div>';
    const todayStr = new Date().toISOString().slice(0, 10);
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${state.month}-${pad2(d)}`;
      const info = dayMap[ds];
      const hasImg = (state.calTxMap[ds] || []).some(t => t.image_url);
      let netHtml = '';
      if (info) {
        const net = (info.income || 0) - (info.expense || 0);
        const cls = net >= 0 ? 'pos' : 'neg';
        netHtml = `<div class="cal-net ${cls}">${net >= 0 ? '+' : '-'}${fmtMoney(Math.abs(net))}</div>`;
      }
      html += `<div class="cal-cell ${ds === todayStr ? 'today' : ''} ${state.calTxMap[ds] ? 'has-tx' : ''} ${hasImg ? 'has-img' : ''}"
        data-date="${ds}" title="${state.calTxMap[ds] ? '点击查看当日收支详情' : ''}">
        <div class="cal-day">${d}${hasImg ? '<span class="cal-img-tag">📷</span>' : ''}</div>
        ${netHtml}
      </div>`;
    }
    $('calBody').innerHTML = html;
    document.querySelectorAll('.cal-cell[data-date]').forEach(cell => {
      cell.onclick = () => selectDay(cell.dataset.date);
    });
    // 选中态恢复（切换月份后清空）
    if (state.selectedDay && state.selectedDay.startsWith(state.month)) {
      document.querySelectorAll('.cal-cell[data-date]').forEach(c => {
        c.classList.toggle('selected', c.dataset.date === state.selectedDay);
      });
    } else {
      state.selectedDay = null;
      $('dayDetail').classList.add('hidden');
      // 默认自动展开「今天」的收支详情（今天在本月且有记录时）
      const today = new Date().toISOString().slice(0, 10);
      if (today.startsWith(state.month) && (state.calTxMap[today] || []).length) {
        selectDay(today);
      }
    }
    let tin = 0, tout = 0;
    calData.days.forEach(d => { tin += d.income; tout += d.expense; });
    $('calSubtotal').innerHTML = `
      <div class="item"><div class="k">本月收入</div><div class="v" style="color:var(--income)">+${fmtMoney(tin)}</div></div>
      <div class="item"><div class="k">本月支出</div><div class="v" style="color:var(--expense)">-${fmtMoney(tout)}</div></div>
      <div class="item"><div class="k">结余</div><div class="v">${fmtMoney(tin - tout)}</div></div>`;
  } catch (err) {
    $('calBody').innerHTML = `<div class="empty" style="grid-column:1/-1">${escapeHtml(err.message)}</div>`;
  }
}

// 点击某一天：显示当日收支明细（再次点击收起）
function selectDay(ds) {
  const same = state.selectedDay === ds;
  state.selectedDay = same ? null : ds;
  document.querySelectorAll('.cal-cell[data-date]').forEach(c => {
    c.classList.toggle('selected', !same && c.dataset.date === ds);
  });
  const dd = $('dayDetail');
  if (same) { dd.classList.add('hidden'); return; }
  const txs = (state.calTxMap || {})[ds] || [];
  let income = 0, expense = 0;
  txs.forEach(t => { if (t.type === 'income') income += t.amount; else expense += t.amount; });
  // 当天截图数 = 已保存记录绑定的截图（未保存的截图不留存）
  const imgCount = new Set(txs.filter(t => t.image_url).map(t => t.image_url)).size;
  const list = txs.map(t => `
    <div class="tx-item static">
      <div class="tx-left">
        <div class="tx-cat">${catLabel(t)}</div>
        <div class="tx-meta">${t.account_name || '未选账户'}${t.note ? ' · ' + escapeHtml(t.note) : ''}</div>
      </div>
      <div class="tx-amount ${t.type}">${t.type === 'income' ? '+' : '-'}${fmtMoney(t.amount)}</div>
    </div>`).join('');
  dd.innerHTML = `
    <div class="card-title">📅 ${ds} 当日收支
      <span class="dd-sum">
        <span class="v-income">收入 +${fmtMoney(income)}</span> ·
        <span class="v-expense">支出 -${fmtMoney(expense)}</span>
      </span>
    </div>
    ${list || '<div class="empty">当日暂无记录</div>'}
    <button class="day-img-btn" data-date="${ds}">🖼️ 查看当天截图（${imgCount}）</button>
    <button class="day-upload-btn" data-date="${ds}">⬆️ 上传截图</button>`;
  dd.classList.remove('hidden');
  dd.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  // 查看当天上传过的截图（无截图时提示）
  dd.querySelector('.day-img-btn').onclick = () => {
    if (!imgCount) { toast('当天没有带截图的记录'); return; }
    openGallery(ds);
  };
  // 上传截图：切到「记一笔」并把日期锁定为当天。若识别出同日同金额的已有记录且它无截图，
  // 保存时会自动把截图补绑到该记录，不重复记账（复用现有识别→核对→保存流程）
  dd.querySelector('.day-upload-btn').onclick = () => {
    state.calendarUploadDate = ds;
    switchView('record');
    $('dateInput').value = ds;
    $('ocrInput').click();
  };
}

/* ---------------- 当天截图相册（只显示已保存记录绑定的截图；删除截图=同步删除对应记录） ---------------- */
function openGallery(ds) {
  const txs = (state.calTxMap || {})[ds] || [];
  const seen = new Set();
  const imgs = [];
  txs.filter(t => t.image_url).forEach(t => {
    if (!seen.has(t.image_url)) {
      seen.add(t.image_url);
      imgs.push({
        url: t.image_url,
        txId: t.id,
        meta: `${catLabel(t)} ${t.type === 'income' ? '+' : '-'}${fmtMoney(t.amount)}`
      });
    }
  });
  if (!imgs.length) return;
  $('galleryTitle').textContent = `📅 ${ds} 截图（${imgs.length} 张）`;
  $('galleryBody').innerHTML = imgs.map(i => `
    <div class="gal-item">
      <img src="${i.url}" alt="当天截图" data-src="${i.url}">
      <button class="gal-del-btn" data-tx="${i.txId}" title="删除截图（对应记录一并删除）">🗑️</button>
      <div class="gal-meta">${escapeHtml(i.meta)}</div>
    </div>`).join('');
  $('galleryModal').classList.remove('hidden');
  // 点击缩略图放大
  $('galleryBody').querySelectorAll('img').forEach(im => {
    im.onclick = (e) => { e.stopPropagation(); openImageModal(im.dataset.src); };
  });
  // 右下角删除：删除截图并同步删除对应的记账记录（金额、日期等）
  $('galleryBody').querySelectorAll('.gal-del-btn').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm('删除这张截图会同时删除它对应的记账记录（金额、日期等），确定吗？')) return;
      try {
        await API.del('/api/transactions/' + btn.dataset.tx);
        toast('截图与对应记录已删除');
        $('galleryModal').classList.add('hidden');
        state.selectedDay = null;
        await renderCalendar();
      } catch (err) { toast(err.message); }
    };
  });
}
$('galleryClose').onclick = () => $('galleryModal').classList.add('hidden');
$('galleryModal').onclick = (e) => {
  // 点击遮罩空白处关闭（弹窗内部点击不关闭）
  if (e.target === $('galleryModal')) $('galleryModal').classList.add('hidden');
};

/* ---------------- 设置 ---------------- */
async function renderSettings() {
  const me = await API.get('/api/me');
  state.user = me.user;
  renderUserBadge();
  const u = state.user;
  $('settingsUserInfo').innerHTML = `
    <div class="row"><span class="k">昵称</span>
      <span>${escapeHtml(u.nickname || '')}
        <button id="settingsNickBtn" class="btn-ghost btn-mini">修改</button>
      </span>
    </div>
    <div class="row"><span class="k">手机号</span><span>${u.phone}</span></div>
    <div class="row"><span class="k">密码</span>
      <span>••••••
        <button id="settingsPwdBtn" class="btn-ghost btn-mini">修改</button>
      </span>
    </div>`;
  const btn = $('settingsNickBtn');
  if (btn) btn.onclick = () => $('nickBtn').click();
  const pwdBtn = $('settingsPwdBtn');
  if (pwdBtn) pwdBtn.onclick = () => openPwdModal();
}

let collapsedCats = new Set();   // 已折叠的一级分类
let dragInfo = null;             // 正在拖拽的分类 { id, parent }

function renderCatManage() {
  const roots = state.categories.filter(c => !c.parent_id);
  const rows = [];
  for (const r of roots) {
    const idx = roots.indexOf(r) + 1;
    const collapsed = collapsedCats.has(r.id);
    const subs = state.categories.filter(c => c.parent_id === r.id);
    rows.push(`<div class="cat-row root" draggable="true" data-cat-id="${r.id}">
      <button class="cat-toggle" data-toggle="${r.id}" title="${collapsed ? '展开二级分类' : '收起二级分类'}">${collapsed ? '▸' : '▾'}</button>
      <span class="cat-index">${idx}.</span>
      <span class="name">${escapeHtml(r.name)}</span>
      <span class="cat-tag">${r.type === 'income' ? '收入' : '支出'}</span>
      <button class="btn-edit" data-edit-cat="${r.id}">编辑</button>
      <button class="btn-danger" data-del-cat="${r.id}">删除</button>
    </div>`);
    if (!collapsed) {
      for (const s of subs) {
        rows.push(`<div class="cat-row sub-row" draggable="true" data-cat-id="${s.id}" data-parent="${r.id}">
          <span class="name sub">${escapeHtml(s.name)}</span>
          <button class="btn-edit" data-edit-cat="${s.id}">编辑</button>
          <button class="btn-danger" data-del-cat="${s.id}">删除</button>
        </div>`);
      }
    }
  }
  $('catManage').innerHTML = rows.join('') || '<div class="empty">暂无分类</div>';

  // 展开 / 收起二级分类
  document.querySelectorAll('[data-toggle]').forEach(btn => {
    btn.onclick = () => {
      const id = Number(btn.dataset.toggle);
      collapsedCats.has(id) ? collapsedCats.delete(id) : collapsedCats.add(id);
      renderCatManage();
    };
  });

  // 拖拽排序（一级、二级分类各自层级内拖动）
  document.querySelectorAll('.cat-row[data-cat-id]').forEach(row => {
    const isRootRow = row.classList.contains('root');
    row.addEventListener('dragstart', (e) => {
      dragInfo = {
        id: Number(row.dataset.catId),
        parent: isRootRow ? null : Number(row.dataset.parent)
      };
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', String(dragInfo.id)); } catch (err) {}
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      document.querySelectorAll('.cat-row').forEach(r => r.classList.remove('drag-over'));
      dragInfo = null;
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rowParent = isRootRow ? null : Number(row.dataset.parent);
      const sameLevel = dragInfo && dragInfo.parent === rowParent && dragInfo.id !== Number(row.dataset.catId);
      if (sameLevel) row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (!dragInfo) return;
      const targetId = Number(row.dataset.catId);
      const parentId = isRootRow ? null : Number(row.dataset.parent);
      if (dragInfo.parent !== parentId || dragInfo.id === targetId) return;
      // 取该层级的当前顺序并重排
      const sibs = parentId === null
        ? state.categories.filter(c => !c.parent_id)
        : state.categories.filter(c => c.parent_id === parentId);
      const from = sibs.findIndex(c => c.id === dragInfo.id);
      const to = sibs.findIndex(c => c.id === targetId);
      if (from < 0 || to < 0) return;
      const [moved] = sibs.splice(from, 1);
      sibs.splice(to, 0, moved);
      // 按新顺序重建完整列表（一级 + 各自的二级）
      const rebuilt = [];
      for (const r of (parentId === null ? sibs : state.categories.filter(c => !c.parent_id))) {
        rebuilt.push(r);
        const subList = (parentId !== null && r.id === parentId)
          ? sibs
          : state.categories.filter(c => c.parent_id === r.id);
        subList.forEach(s => rebuilt.push(s));
      }
      state.categories = rebuilt;
      renderCatManage();
      renderCatSelect();
      try {
        await API.post('/api/categories/reorder', { ids: sibs.map(c => c.id) });
        toast('排序已保存');
      } catch (err) { toast(err.message); }
    });
  });

  // 删除分类
  document.querySelectorAll('[data-del-cat]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await API.del(`/api/categories/${btn.dataset.delCat}`);
        await loadBaseData();
        toast('分类已删除');
      } catch (err) { toast(err.message); }
    };
  });
  // 编辑分类名（行内改名）
  document.querySelectorAll('[data-edit-cat]').forEach(btn => {
    btn.onclick = () => {
      const cat = state.categories.find(c => c.id === Number(btn.dataset.editCat));
      if (!cat) return;
      const row = btn.closest('.cat-row');
      if (row.dataset.editing) return;
      row.dataset.editing = '1';
      const span = row.querySelector('.name');
      const input = document.createElement('input');
      input.className = 'rename-input';
      input.value = cat.name;
      span.replaceWith(input);
      input.focus(); input.select();
      const save = () => API.put(`/api/categories/${cat.id}`, { name: input.value.trim() });
      bindRename(row, input, btn, save, () => renderCatManage());
    };
  });
  // 一级分类下拉
  const pSel = $('newCatParent');
  pSel.innerHTML = '<option value="">作为一级分类</option>' +
    roots.map(r => `<option value="${r.id}">${escapeHtml(r.name)} 下</option>`).join('');
}

$('addCatBtn').onclick = async () => {
  const name = $('newCatName').value.trim();
  if (!name) return toast('请输入分类名称');
  try {
    await API.post('/api/categories', {
      name,
      parent_id: $('newCatParent').value || null,
      type: $('newCatType').value
    });
    $('newCatName').value = '';
    await loadBaseData();
    toast('分类已添加');
  } catch (err) { toast(err.message); }
};

let collapsedAccs = new Set();       // 已折叠的一级账户
let accDragInfo = null;              // 正在拖拽的账户 { id, parent }

function renderAccManage() {
  const roots = state.accounts.filter(a => !a.parent_id);
  const rows = [];
  for (const r of roots) {
    const idx = roots.indexOf(r) + 1;
    const collapsed = collapsedAccs.has(r.id);
    const subs = state.accounts.filter(a => a.parent_id === r.id);
    rows.push(`<div class="acc-row root" draggable="true" data-acc-id="${r.id}">
      <button class="cat-toggle" data-acc-toggle="${r.id}" title="${collapsed ? '展开二级账户' : '收起二级账户'}">${collapsed ? '▸' : '▾'}</button>
      <span class="cat-index">${idx}.</span>
      <span class="name">${escapeHtml(r.name)}</span>
      <button class="btn-edit" data-edit-acc="${r.id}">编辑</button>
      <button class="btn-danger" data-del-acc="${r.id}">删除</button>
    </div>`);
    if (!collapsed) {
      for (const s of subs) {
        rows.push(`<div class="acc-row sub-row" draggable="true" data-acc-id="${s.id}" data-acc-parent="${r.id}">
          <span class="name sub">${escapeHtml(s.name)}</span>
          <button class="btn-edit" data-edit-acc="${s.id}">编辑</button>
          <button class="btn-danger" data-del-acc="${s.id}">删除</button>
        </div>`);
      }
    }
  }
  $('accManage').innerHTML = rows.join('') || '<div class="empty">暂无账户</div>';

  // 展开 / 收起二级账户
  document.querySelectorAll('[data-acc-toggle]').forEach(btn => {
    btn.onclick = () => {
      const id = Number(btn.dataset.accToggle);
      collapsedAccs.has(id) ? collapsedAccs.delete(id) : collapsedAccs.add(id);
      renderAccManage();
    };
  });

  // 拖拽排序（一级、二级账户各自层级内拖动）
  document.querySelectorAll('.acc-row[data-acc-id]').forEach(row => {
    const isRootRow = row.classList.contains('root');
    row.addEventListener('dragstart', (e) => {
      accDragInfo = { id: Number(row.dataset.accId), parent: isRootRow ? null : Number(row.dataset.accParent) };
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', String(accDragInfo.id)); } catch (err) {}
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      document.querySelectorAll('.acc-row').forEach(r => r.classList.remove('drag-over'));
      accDragInfo = null;
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rowParent = isRootRow ? null : Number(row.dataset.accParent);
      if (accDragInfo && accDragInfo.parent === rowParent && accDragInfo.id !== Number(row.dataset.accId)) {
        row.classList.add('drag-over');
      }
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (!accDragInfo) return;
      const targetId = Number(row.dataset.accId);
      const parentId = isRootRow ? null : Number(row.dataset.accParent);
      if (accDragInfo.parent !== parentId || accDragInfo.id === targetId) return;
      const sibs = parentId === null
        ? state.accounts.filter(a => !a.parent_id)
        : state.accounts.filter(a => a.parent_id === parentId);
      const from = sibs.findIndex(a => a.id === accDragInfo.id);
      const to = sibs.findIndex(a => a.id === targetId);
      if (from < 0 || to < 0) return;
      const [moved] = sibs.splice(from, 1);
      sibs.splice(to, 0, moved);
      const rebuilt = [];
      for (const r of (parentId === null ? sibs : state.accounts.filter(a => !a.parent_id))) {
        rebuilt.push(r);
        const subList = (parentId !== null && r.id === parentId) ? sibs : state.accounts.filter(a => a.parent_id === r.id);
        subList.forEach(s => rebuilt.push(s));
      }
      state.accounts = rebuilt;
      renderAccManage();
      renderAccSelect();
      try {
        await API.post('/api/accounts/reorder', { ids: sibs.map(a => a.id) });
        toast('排序已保存');
      } catch (err) { toast(err.message); }
    });
  });

  // 删除账户
  document.querySelectorAll('[data-del-acc]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await API.del(`/api/accounts/${btn.dataset.delAcc}`);
        await loadBaseData();
        toast('账户已删除');
      } catch (err) { toast(err.message); }
    };
  });
  // 编辑账户名（行内改名）
  document.querySelectorAll('[data-edit-acc]').forEach(btn => {
    btn.onclick = () => {
      const acc = state.accounts.find(a => a.id === Number(btn.dataset.editAcc));
      if (!acc) return;
      const row = btn.closest('.acc-row');
      if (row.dataset.editing) return;
      row.dataset.editing = '1';
      const span = row.querySelector('.name');
      const input = document.createElement('input');
      input.className = 'rename-input';
      input.value = acc.name;
      span.replaceWith(input);
      input.focus(); input.select();
      const save = () => API.put(`/api/accounts/${acc.id}`, { name: input.value.trim() });
      bindRename(row, input, btn, save, () => renderAccManage());
    };
  });
  // 一级账户下拉
  const pSel = $('newAccParent');
  pSel.innerHTML = '<option value="">作为一级账户</option>' +
    roots.map(r => `<option value="${r.id}">${escapeHtml(r.name)} 下</option>`).join('');
}

// 行内改名公共逻辑：编辑按钮变「保存」，左侧出现「取消」；回车保存，Esc 取消
function bindRename(row, input, editBtn, saveFn, rerender) {
  editBtn.textContent = '保存';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-cancel';
  cancelBtn.textContent = '取消';
  editBtn.before(cancelBtn);
  const finish = () => { delete row.dataset.editing; rerender(); };
  cancelBtn.onclick = finish;
  editBtn.onclick = async () => {
    const v = input.value.trim();
    if (!v) { toast('名称不能为空'); return; }
    if (v === input.defaultValue) { finish(); return; }
    try { await saveFn(v); await loadBaseData(); toast('已保存修改'); }
    catch (err) { toast(err.message); }
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') editBtn.click();
    if (e.key === 'Escape') cancelBtn.click();
  };
}
$('addAccBtn').onclick = async () => {
  const name = $('newAccName').value.trim();
  if (!name) return toast('请输入账户名称');
  try {
    await API.post('/api/accounts', { name, parent_id: $('newAccParent').value || null });
    $('newAccName').value = '';
    await loadBaseData();
    toast('账户已添加');
  } catch (err) { toast(err.message); }
};

/* ---------------- 退出 / 切回登录界面 ---------------- */
// 统一入口：会话失效或主动退出时都走这里，避免用 location.reload() 造成反复跳动
function showLoginScreen(msg) {
  setToken('');
  state.user = null;
  $('appScreen').classList.add('hidden');
  $('authScreen').classList.remove('hidden');
  $('pwdInput').value = '';
  if (msg && $('authError')) {
    $('authError').textContent = msg;
    $('authError').classList.remove('hidden');
  }
}
$('logoutBtn').onclick = async () => {
  try { await API.post('/api/logout'); } catch (e) {}
  showLoginScreen();
};

/* ---------------- 启动：尝试恢复会话 ---------------- */
(async () => {
  try {
    const data = await API.get('/api/me');
    if (data.token) setToken(data.token);
    onLoggedIn(data.user, '欢迎回来');
  } catch (e) {
    // 会话确实失效才清除本地凭证（/api/me 未登录返回 401 属正常）
    if (e && e.status === 401) setToken('');
    showLoginScreen();
    $('dateInput').value = new Date().toISOString().slice(0, 10);
  }
})();
