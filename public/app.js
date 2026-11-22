/* 个人账本 前端逻辑 */
const API = {
  async req(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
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
  listMode: 'month',
  selectedDay: null,
  calTxMap: {}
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
      onLoggedIn(data.user, '注册成功，已自动登录');
    } else {
      const data = await API.post('/api/login', { phone, password });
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
    html += `<option value="${r.id}">${r.name}</option>`;
    for (const s of state.categories.filter(c => c.parent_id === r.id)) {
      html += `<option value="${s.id}">&nbsp;&nbsp;&nbsp;&nbsp;${s.name}</option>`;
    }
  }
  if (!html) html = `<option value="">（暂无${type === 'expense' ? '支出' : '收入'}分类，请在设置中添加）</option>`;
  sel.innerHTML = html;
}

function renderAccSelect() {
  const sel = $('accSelect');
  let html = '';
  for (const a of state.accounts) {
    html += `<option value="${a.id}">${escapeHtml(a.name)}</option>`;
  }
  if (!html) html = '<option value="">（暂无账户，请在设置中添加）</option>';
  sel.innerHTML = html;
}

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
      await API.put(`/api/transactions/${state.editingTxId}`, {
        amount, type: state.txType, category_id: catId, account_id: accId, date, note
      });
      toast('修改已保存');
    } else {
      await API.post('/api/transactions', {
        amount, type: state.txType, category_id: catId, account_id: accId, date, note
      });
      toast('记账成功 ✓');
    }
    exitEditMode();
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
    try {
      const data = await API.get(`/api/transactions?month=${state.month}`);
      const txs = data.transactions;
      let income = 0, expense = 0;
      txs.forEach(t => { if (t.type === 'income') income += t.amount; else expense += t.amount; });
      $('listSummary').innerHTML = `
        <div class="sum-item"><div class="k">收入</div><div class="v" style="color:var(--income)">+${fmtMoney(income)}</div></div>
        <div class="sum-item"><div class="k">支出</div><div class="v" style="color:var(--expense)">-${fmtMoney(expense)}</div></div>
        <div class="sum-item"><div class="k">结余</div><div class="v">${fmtMoney(income - expense)}</div></div>`;
      if (!txs.length) {
        $('txList').innerHTML = '<div class="empty">本月暂无记录，去「记一笔」吧</div>';
        return;
      }
      $('txList').innerHTML = txs.map(t => `
        <div class="tx-item" data-id="${t.id}">
          <div class="tx-left">
            <div class="tx-cat">${catLabel(t)}</div>
            <div class="tx-meta">${t.date.slice(5)} · ${t.account_name || '未选账户'}${t.note ? ' · ' + escapeHtml(t.note) : ''}</div>
          </div>
          <div class="tx-amount ${t.type}">${t.type === 'income' ? '+' : '-'}${fmtMoney(t.amount)}</div>
        </div>`).join('');
      document.querySelectorAll('.tx-item').forEach(el => {
        el.onclick = () => editTx(Number(el.dataset.id), txs);
      });
    } catch (err) { toast(err.message); }
    return;
  }
  // 季明细 / 年明细：按月累计
  $('listSummary').classList.add('hidden');
  $('txList').classList.add('hidden');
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

// 明细模式切换：月 / 季 / 年（按钮组）
document.querySelectorAll('#listMode .mode-btn').forEach(btn => {
  btn.onclick = () => {
    if (state.listMode === btn.dataset.mode) return;
    state.listMode = btn.dataset.mode;
    document.querySelectorAll('#listMode .mode-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderList();
  };
});
function catLabel(t) {
  if (t.parent_category_name) return `${t.parent_category_name}·${t.category_name}`;
  return t.category_name || '未分类';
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
      let netHtml = '';
      if (info) {
        const net = (info.income || 0) - (info.expense || 0);
        const cls = net >= 0 ? 'pos' : 'neg';
        netHtml = `<div class="cal-net ${cls}">${net >= 0 ? '+' : '-'}${fmtMoney(Math.abs(net))}</div>`;
      }
      html += `<div class="cal-cell ${ds === todayStr ? 'today' : ''} ${state.calTxMap[ds] ? 'has-tx' : ''}"
        data-date="${ds}" title="${state.calTxMap[ds] ? '点击查看当日收支详情' : ''}">
        <div class="cal-day">${d}</div>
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
    ${list || '<div class="empty">当日暂无记录</div>'}`;
  dd.classList.remove('hidden');
  dd.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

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
    <div class="row"><span class="k">手机号</span><span>${u.phone}</span></div>`;
  const btn = $('settingsNickBtn');
  if (btn) btn.onclick = () => $('nickBtn').click();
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
      <button class="btn-danger" data-del-cat="${r.id}">删除</button>
    </div>`);
    if (!collapsed) {
      for (const s of subs) {
        rows.push(`<div class="cat-row sub-row" draggable="true" data-cat-id="${s.id}" data-parent="${r.id}">
          <span class="name sub">${escapeHtml(s.name)}</span>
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

function renderAccManage() {
  $('accManage').innerHTML = state.accounts.map(a => `
    <div class="acc-row"><span class="name">${escapeHtml(a.name)}</span>
    <button class="btn-danger" data-del-acc="${a.id}">删除</button></div>`).join('') || '<div class="empty">暂无账户</div>';
  document.querySelectorAll('[data-del-acc]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await API.del(`/api/accounts/${btn.dataset.delAcc}`);
        await loadBaseData();
        toast('账户已删除');
      } catch (err) { toast(err.message); }
    };
  });
}
$('addAccBtn').onclick = async () => {
  const name = $('newAccName').value.trim();
  if (!name) return toast('请输入账户名称');
  try {
    await API.post('/api/accounts', { name });
    $('newAccName').value = '';
    await loadBaseData();
    toast('账户已添加');
  } catch (err) { toast(err.message); }
};

/* ---------------- 退出 ---------------- */
$('logoutBtn').onclick = async () => {
  try { await API.post('/api/logout'); } catch (e) {}
  state.user = null;
  $('appScreen').classList.add('hidden');
  $('authScreen').classList.remove('hidden');
  $('pwdInput').value = '';
};

/* ---------------- 启动：尝试恢复会话 ---------------- */
(async () => {
  try {
    const data = await API.get('/api/me');
    onLoggedIn(data.user, '欢迎回来');
  } catch (e) {
    $('authScreen').classList.remove('hidden');
    $('dateInput').value = new Date().toISOString().slice(0, 10);
  }
})();
