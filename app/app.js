/* ============================================================
   ZMU 课表 · 前端逻辑（白底 ins 风 · 左侧显示上课时间）
   ============================================================ */
(function () {
  'use strict';

  const $ = (s, root) => (root || document).querySelector(s);
  const LS_DATA = 'kebiao.data.v2';
  const LS_ACC = 'kebiao.account.v1';
  const LS_EXAMS = 'kebiao.exams.v2';
  const LS_HIDELAB = 'kebiao.hidelab.v1';
  const N_COLORS = 24;

  // 24 组课程配色（与 style.css 的 .c0 ~ .c23 对应，按课程名分配、不重复）
  const COURSE_FG = ['#832721', '#743E25', '#8F6024', '#837121', '#6F7425', '#6D8F24',
                     '#4B8321', '#337425', '#248F2B', '#218340', '#257452', '#248F7B',
                     '#217C83', '#255B74', '#24528F', '#213383', '#2A2574', '#46248F',
                     '#582183', '#662574', '#8F2488', '#832164', '#742547', '#8F2437'];

  // 兜底作息时间（真实时间来自教务系统返回的 periodTimes）
  const DEFAULT_PERIOD_TIMES = [
    ['08:30', '09:10'], ['09:20', '10:00'], ['10:10', '11:00'], ['11:00', '11:50'],
    ['14:00', '15:10'], ['14:50', '16:00'], ['15:50', '16:50'], ['16:40', '17:40'],
    ['19:00', '19:40'], ['19:50', '20:30'], ['20:50', '21:30'], ['21:40', '22:20'],
  ];

  const state = {
    data: null,
    view: null,
    tab: 'kb',
    week: null,
    curWeek: null,
    loading: false,
    toastTimer: null,
    hideLab: (function () { try { return localStorage.getItem(LS_HIDELAB) === '1'; } catch (e) { return false; } })(),
    colorMap: null,
    exams: null,
    examLoading: false,
    examIdx: null,
    user: null,
    offlineSnapshot: false,
  };

  /* ---------------- 工具 ---------------- */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[m]));

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function todayInfo() {
    const now = new Date();
    const jsDay = now.getDay();            // 0=周日
    const wd = jsDay === 0 ? 7 : jsDay;    // 1=周一..7=周日
    return { now, wd, md: (now.getMonth() + 1) + '月' + now.getDate() + '日', wk: '周' + '一二三四五六日'[wd - 1] };
  }

  function parseDate(s) {
    if (!s) return null;
    const m = String(s).match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3]);
  }

  function diffDays(a, b) { // b - a 的天数（按日期取整）
    const x = new Date(a.getFullYear(), a.getMonth(), a.getDate());
    const y = new Date(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((y - x) / 86400000);
  }

  function computeCurWeek(data) {
    if (data.currentWeek) return data.currentWeek;
    const start = parseDate(data.startDate);
    if (!start) return null;
    const w = Math.floor(diffDays(start, new Date()) / 7) + 1;
    return w;
  }

  function weekCount(data) {
    let mx = 0;
    (data.courses || []).forEach((c) => (c.weeks || []).forEach((w) => { if (w > mx) mx = w; }));
    // 教务系统本学期共 22 周；用 20 兜底，保证旧缓存也不会卡在最后一周翻不动
    return Math.max(data.totalWeeks || 0, mx, data.currentWeek || 0, 20);
  }

  function compressWeeks(arr) {
    if (!arr || !arr.length) return '';
    const a = arr.slice().sort((x, y) => x - y);
    const parts = [];
    let s = a[0], p = a[0];
    for (let i = 1; i < a.length; i++) {
      if (a[i] === p + 1) { p = a[i]; continue; }
      parts.push(s === p ? '' + s : s + '-' + p);
      s = p = a[i];
    }
    parts.push(s === p ? '' + s : s + '-' + p);
    return parts.join('、') + ' 周';
  }

  function hashColor(name) {
    const key = String(name || '');
    if (state.colorMap && state.colorMap[key] != null) return state.colorMap[key];
    let h = 0;
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return h % N_COLORS;
  }

  // 同一门课永远同一个颜色；按课程名顺序用步长 7 取色（与 24 互质），
// 既保证 24 门内互不重复，又让相邻名字的课程颜色相隔很远、同屏不撞色
  function buildColorMap(d) {
    const names = [];
    const seen = {};
    ((d && d.courses) || []).forEach((c) => {
      const n = String((c && c.name) || '');
      if (n && !seen[n]) { seen[n] = 1; names.push(n); }
    });
    names.sort(function (a, b) { return a.localeCompare(b, 'zh-Hans-CN'); });
    const map = {};
    names.forEach(function (n, i) { map[n] = (i * 7) % N_COLORS; });
    state.colorMap = map;
  }

  function isLab(c) { return /实验室开放/.test(String((c && c.name) || '')); }

  /* ---------------- 作息时间 ---------------- */
  function periodTimes(d) {
    const pt = d && d.periodTimes;
    if (Array.isArray(pt) && pt.length) return pt;
    return DEFAULT_PERIOD_TIMES;
  }
  // 第 p 节（从 1 开始）的 [开始, 结束]；没有则返回 null
  function timeOf(d, p) {
    const t = periodTimes(d)[p - 1];
    if (!t) return null;
    if (Array.isArray(t)) return [t[0], t[1]];
    if (typeof t === 'string') return [t, ''];
    if (typeof t === 'object') return [t.start || t[0] || '', t.end || t[1] || ''];
    return null;
  }
  // 某段课的时间文字：08:30–09:15；跨多节：08:30–10:10
  function spanText(d, start, end) {
    const a = timeOf(d, start), b = timeOf(d, end);
    if (!a || !b || !a[0] || !b[1]) return '';
    return a[0] + '–' + b[1];
  }

  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('show'), 1900);
  }

  async function api(path, opts) {
    const r = await fetch(path, Object.assign({ cache: 'no-store' }, opts || {}));
    const text = await r.text();
    try { return JSON.parse(text); } catch (e) { return { ok: false, error: text.slice(0, 200) || ('HTTP ' + r.status) }; }
  }

  /* ---------------- 本地缓存 ---------------- */
  function readCache() {
    try {
      const raw = localStorage.getItem(LS_DATA);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (d && Array.isArray(d.courses)) return d;
    } catch (e) {}
    return null;
  }
  function saveCache(d) {
    try { localStorage.setItem(LS_DATA, JSON.stringify(d)); } catch (e) {}
  }

  /* ---------------- 启动 ---------------- */
  function hideBoot() {
    const b = $('#boot');
    if (!b) return;
    b.classList.add('gone');
    // 过渡结束后彻底移出渲染，避免个别浏览器/后台标签页里过渡卡住遮住页面
    setTimeout(function () { b.style.display = 'none'; }, 320);
  }

  async function boot() {
    // 单文件离线版：数据已内嵌，不联网、不登录，直接用
    if (window.__CAMPUS_OFFLINE__) {
      const off = window.__CAMPUS_OFFLINE__ || {};
      state.offlineSnapshot = true;
      state.data = off.timetable || off.data || null;
      state.exams = off.exams || null;
      state.user = '离线版';
      enterMain();
      hideBoot();
      return;
    }
    const cached = readCache();
    if (cached) {
      state.data = cached;
      enterMain();
    }
    let st = null;
    try { st = await api('/api/status'); } catch (e) {}
    if (!st || !st.ok) {
      if (!cached) { showLogin('连接不上本地服务，请确认电脑上的服务窗口还开着'); }
      hideBoot();
      return;
    }
    if (st.user) { state.user = st.user; renderSettings(); }
    if (cached) {
      hideBoot();
      if (st.hasSession) {
        if (!state.exams) refreshExams(true, true);
        else refreshExams(false, true);
      }
      return;   // 有缓存先看，不自动发网络请求
    }

    if (st.hasTimetable) {
      const r = await api('/api/timetable');
      if (r && r.ok && r.data) { state.data = r.data; saveCache(r.data); enterMain(); hideBoot(); return; }
    }
    if (st.hasSession) {
      const ok = await refresh(true, true);
      if (ok) { hideBoot(); return; }
    }
    showLogin();
    hideBoot();
  }

  /* ---------------- 视图切换 ---------------- */
  function showLogin(msg) {
    state.view = 'login';
    $('#view-main').classList.add('hidden');
    $('#view-exams').classList.add('hidden');
    $('#view-settings').classList.add('hidden');
    $('#view-exam-detail').classList.add('hidden');
    $('#tabbar').classList.add('hidden');
    $('#view-login').classList.remove('hidden');
    const acc = localStorage.getItem(LS_ACC) || '';
    if (acc && !$('#acc').value) $('#acc').value = acc;
    setLoginMsg(msg || '');
    setLoginBusy(false);
  }

  function enterMain() {
    state.view = 'main';
    $('#view-login').classList.add('hidden');
    $('#tabbar').classList.remove('hidden');
    state.week = null;
    loadExamsCache();
    renderAll();
    renderSettings();
    showTab(state.tab || 'kb');
  }

  /* ---------------- 登录 ---------------- */
  function setLoginMsg(text, ok) {
    const el = $('#loginMsg');
    el.textContent = text || '';
    el.style.color = ok ? 'var(--ink-2)' : '#D93A2B';
  }

  function setLoginBusy(busy, text) {
    const btn = $('#loginBtn');
    const label = $('.btn-label', btn);
    btn.disabled = !!busy;
    btn.classList.toggle('loading', !!busy);
    if (busy) { label.dataset.old = label.dataset.old || label.textContent; label.textContent = text || '正在登录…'; }
    else if (label.dataset.old) { label.textContent = label.dataset.old; }
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector('script[data-src="' + src + '"]')) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.dataset.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('脚本加载失败 ' + src));
      document.head.appendChild(s);
    });
  }

  let loginScriptsPromise = null;
  function ensureLoginScripts() {
    if (!loginScriptsPromise) {
      loginScriptsPromise = Promise.all([
        loadScript('/jw/static/js/aes.js'),
        loadScript('/jw/styles/tianai-captcha/load.js'),
      ]).catch((e) => { loginScriptsPromise = null; throw e; });
    }
    return loginScriptsPromise;
  }

  function getClientId() {
    let c = null;
    try { c = sessionStorage.getItem('captcha_clientId'); } catch (e) {}
    if (!c) {
      c = 'client_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
      try { sessionStorage.setItem('captcha_clientId', c); } catch (e) {}
    }
    return c;
  }

  let pendingCaptcha = null;

  async function onLoginSubmit(ev) {
    ev.preventDefault();
    const acc = $('#acc').value.trim();
    const pwd = $('#pwd').value;
    if (!acc) { setLoginMsg('请输入学号'); $('#acc').focus(); return; }
    if (!pwd) { setLoginMsg('请输入密码'); $('#pwd').focus(); return; }
    try { localStorage.setItem(LS_ACC, acc); } catch (e) {}
    setLoginMsg('');
    setLoginBusy(true, '加载验证码…');
    try {
      await ensureLoginScripts();
    } catch (e) {
      setLoginBusy(false);
      setLoginMsg('验证码组件加载失败，请检查网络后重试');
      return;
    }
    setLoginBusy(false);
    openCaptcha();
  }

  function closeCaptcha() {
    $('#captchaMask').classList.add('hidden');
    $('#captchaBox').innerHTML = '';
    pendingCaptcha = null;
  }

  function openCaptcha() {
    $('#captchaMask').classList.remove('hidden');
    $('#captchaBox').innerHTML = '<div class="tac-loading-text">正在向教务系统请求验证码…<br>（校方服务器偶尔较慢，请稍等几秒）</div>';
    pendingCaptcha = null;

    const clientId = getClientId();
    const uri = '/new/login';
    const config = {
      requestCaptchaDataUrl: '/jw/new/captcha/gen?uri=' + encodeURIComponent(uri) + '&clientId=' + encodeURIComponent(clientId),
      validCaptchaUrl: '/jw/new/captcha/check?uri=' + encodeURIComponent(uri) + '&clientId=' + encodeURIComponent(clientId),
      bindEl: '#captchaBox',
      timeToTimestamp: false,
      validSuccess: (res, c, tac) => {
        try { tac.destroyWindow(); } catch (e) {}
        const token = res && res.data;
        $('#captchaMask').classList.add('hidden');
        $('#captchaBox').innerHTML = '';
        doLogin(token);
      },
      validFail: (res, c, tac) => { try { tac.reloadCaptcha(); } catch (e) {} },
      btnRefreshFun: (el, tac) => { try { tac.reloadCaptcha(); } catch (e) {} },
      btnCloseFun: (el, tac) => { try { tac.destroyWindow(); } catch (e) {} closeCaptcha(); },
    };
    const style = {
      btnUrl: '/jw/styles/tianai-captcha/btn1.png',
      moveTrackMaskBgColor: '#111114',
      moveTrackMaskBorderColor: '#111114',
      i18n: {
        tips_success: '验证成功',
        tips_error: '验证失败，请重试',
        tips_4001: '请求异常，请重试',
        image_click_title: '请依次点击提示的图标',
        word_order_image_title: '请按顺序点击下方文字',
        rotate_degree_title: '拖动滑块使图片角度恢复正常',
        slider_title: '拖动滑块完成拼图',
        concat_title: '拖动滑块完成拼图',
        rotate_title: '拖动滑块完成验证',
      },
    };

    window.initTAC('/jw/styles/tianai-captcha', config, style).then((tac) => {
      pendingCaptcha = tac;
      $('#captchaBox').innerHTML = '';
      tac.init();
    }).catch((err) => {
      $('#captchaBox').innerHTML = '<div class="tac-loading-text">验证码加载失败：' + esc(err && err.message ? err.message : err) + '<br>请关闭后重试</div>';
    });
  }

  async function doLogin(token) {
    setLoginBusy(true, '登录中…');
    setLoginMsg('');
    try {
      const acc = $('#acc').value.trim();
      const pwd = $('#pwd').value;
      const C = window.CryptoJS;
      if (!C) throw new Error('加密组件未加载');
      const keyStr = token.length > 16 ? token.slice(-16) : token;
      const key = C.enc.Utf8.parse(keyStr);
      const enc = C.AES.encrypt(C.enc.Utf8.parse(pwd), key, { mode: C.mode.ECB, padding: C.pad.Pkcs7 });
      const cipher = enc.ciphertext.toString();
      const r = await api('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: acc, pwd: cipher, captchaToken: token, clientId: getClientId() }),
      });
      if (!r || r.code !== 0) {
        setLoginBusy(false);
        setLoginMsg((r && r.message) || '登录失败，请重试');
        return;
      }
      setLoginBusy(true, '读取课表…');
      const ok = await refresh(true, true);
      setLoginBusy(false);
      if (ok) {
        enterMain();
        refreshExams(true, true);
      } else {
        setLoginMsg('已登录，但课表读取失败，请再试一次');
      }
    } catch (e) {
      setLoginBusy(false);
      setLoginMsg('登录异常：' + (e && e.message ? e.message : e));
    }
  }

  /* ---------------- 刷新 ---------------- */
  function setRefreshSpin(on) {
    const b = $('#refreshBtn');
    b.classList.toggle('spinning', !!on);
    b.disabled = !!on;
  }

  async function refresh(force, silent) {
    if (state.offlineSnapshot) {
      if (!silent) toast('这是离线版，回电脑刷新后再导出一次');
      return false;
    }
    if (state.loading) return false;
    state.loading = true;
    setRefreshSpin(true);
    try {
      const r = await api('/api/timetable' + (force ? '?force=1' : ''));
      if (r && r.ok && r.data) {
        state.data = r.data;
        saveCache(r.data);
        state.week = state.week == null ? null : clampWeek(state.week);
        renderAll();
        if (!silent) toast('已更新 · ' + (r.data.updatedAt || '刚刚'));
        return true;
      }
      const err = (r && r.error) || '未知错误';
      if (r && r.data) { state.data = r.data; saveCache(r.data); }
      if (/SESSION_EXPIRED|登录已过期|未登录/.test(err)) {
        if (!silent) toast('登录已过期，请重新登录');
        showLogin('登录状态已过期，请重新输入密码登录');
        return false;
      }
      if (!silent) toast('刷新失败：' + err);
      return false;
    } catch (e) {
      if (!silent) toast('刷新失败：' + ((!navigator.onLine) ? '当前离线，显示的是上次缓存' : '连不上电脑上的服务，请确认电脑开着并连同一 Wi-Fi'));
      return false;
    } finally {
      state.loading = false;
      setRefreshSpin(false);
    }
  }

  /* ---------------- 渲染 ---------------- */
  function clampWeek(w) {
    const n = weekCount(state.data || {});
    return Math.max(1, Math.min(n, w || 1));
  }

  function shiftWeek(delta) {
    if (!state.data) return;
    const nw = clampWeek(state.week + delta);
    if (nw === state.week) return;
    state.week = nw;
    renderHeader();
    renderPills();
    renderGrid();
    renderTodayStrip();
  }

  function setWeek(w) {
    state.week = clampWeek(w);
    renderHeader();
    renderPills();
    renderGrid();
    renderTodayStrip();
    $('#scrollArea').scrollTop = 0;
  }

  function renderAll() {
    const d = state.data;
    if (!d) {
      state.colorMap = null;
      $('#grid').innerHTML = '';
      $('#emptyState').classList.remove('hidden');
      $('#emptyState').innerHTML = '<b>还没有课表</b>点右上角的刷新按钮，从教务系统拉取一次。';
      $('#updatedAt').textContent = '';
      $('#weekNum').textContent = '--';
      $('#weekTag').classList.add('hidden');
      updateLabUI();
      renderSettings();
      return;
    }
    buildColorMap(d);
    state.curWeek = computeCurWeek(d);
    if (state.week == null) state.week = clampWeek(state.curWeek || 1);
    else state.week = clampWeek(state.week);
    $('#emptyState').classList.add('hidden');
    renderHeader();
    renderPills();
    renderGrid();
    renderTodayStrip();
    updateLabUI();
    renderSettings();
  }

  function renderHeader() {
    const d = state.data;
    const t = todayInfo();
    $('#weekNum').textContent = pad2(state.week);
    const isCur = state.curWeek && state.week === state.curWeek;
    $('#weekTag').classList.toggle('hidden', !isCur);
    $('#termText').textContent = d.term || '本学期';
    $('#todayText').textContent = t.md + ' ' + t.wk;
  }

  function renderPills() {
    const box = $('#weekPills');
    const n = weekCount(state.data);
    box.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (let w = 1; w <= n; w++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wk-pill' + (w === state.curWeek ? ' cur' : '') + (w === state.week ? ' active' : '');
      b.textContent = '第 ' + w + ' 周';
      b.dataset.w = w;
      b.addEventListener('click', () => setWeek(w));
      frag.appendChild(b);
    }
    box.appendChild(frag);
    const act = box.querySelector('.active');
    if (act) {
      requestAnimationFrame(() => {
        const target = act.offsetLeft - (box.clientWidth - act.offsetWidth) / 2;
        box.scrollLeft = Math.max(0, target);
      });
    }
  }

  function periodCount(d) {
    if (d.periods && d.periods > 0) return d.periods;
    let mx = 12;
    (d.courses || []).forEach((c) => { if (c.end > mx) mx = c.end; });
    return Math.min(mx, 16);
  }

  function dayDate(d, week, day) {
    const s = parseDate(d.startDate);
    if (!s) return null;
    return new Date(s.getFullYear(), s.getMonth(), s.getDate() + (week - 1) * 7 + (day - 1));
  }

  function renderGrid() {
    const d = state.data;
    const grid = $('#grid');
    const N = periodCount(d);
    const t = todayInfo();
    const isCur = state.curWeek && state.week === state.curWeek;
    const frag = document.createDocumentFragment();

    // 表头：星期 + 日期
    const gh = el('div', 'gh');
    gh.style.gridRow = '1';
    gh.style.gridColumn = '1';
    frag.appendChild(gh);
    for (let day = 1; day <= 7; day++) {
      const dh = el('div', 'dh' + (isCur && day === t.wd ? ' today' : ''));
      dh.style.gridRow = '1';
      dh.style.gridColumn = String(day + 1);
      const dt = dayDate(d, state.week, day);
      dh.innerHTML = '<span>周' + '一二三四五六日'[day - 1] + '</span>' + (dt ? '<small>' + (dt.getMonth() + 1) + '/' + dt.getDate() + '</small>' : '');
      frag.appendChild(dh);
    }

    // 左侧时间栏 + 背景格
    for (let p = 1; p <= N; p++) {
      const gt = el('div', 'gt');
      const tt = timeOf(d, p);
      gt.textContent = tt && tt[0] ? tt[0] : String(p);
      gt.style.gridRow = String(p + 1);
      gt.style.gridColumn = '1';
      frag.appendChild(gt);
      for (let day = 1; day <= 7; day++) {
        const c = el('div', 'cell' + (isCur && day === t.wd ? ' today-col' : ''));
        c.style.gridRow = String(p + 1);
        c.style.gridColumn = String(day + 1);
        frag.appendChild(c);
      }
    }

    // 课程
    const list = (d.courses || []).filter((c) => {
      if (!c || !c.day || c.day < 1 || c.day > 7) return false;
      if (state.hideLab && isLab(c)) return false;
      const ws = c.weeks || [];
      return ws.indexOf(state.week) !== -1;
    }).sort((a, b) => a.day - b.day || a.start - b.start);

    const slotUsed = {};
    const placedOf = {};
    list.forEach((c) => {
      const key = c.day + ':' + c.start + '-' + c.end;
      const idx = slotUsed[key] = (slotUsed[key] || 0) + 1;
      // 与同一天已有课程时间重叠时，错开一点叠放，避免完全遮住
      const dayList = placedOf[c.day] || (placedOf[c.day] = []);
      let overlap = 0;
      for (let k = 0; k < dayList.length; k++) {
        if (!(c.end < dayList[k][0] || c.start > dayList[k][1])) overlap++;
      }
      dayList.push([c.start, c.end]);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'course c' + hashColor(c.name);
      const rowStart = Math.max(1, c.start | 0) + 1;
      const span = Math.max(1, (c.end | 0) - (c.start | 0) + 1);
      b.style.gridColumn = String(c.day + 1);
      b.style.gridRow = rowStart + ' / span ' + span;
      const shift = idx > 1 ? (idx - 1) : overlap;
      if (shift > 0) { b.style.zIndex = String(2 + shift); b.style.transform = 'translate(' + shift * 5 + 'px,' + (idx > 1 ? shift * 5 : 0) + 'px)'; }
      b.innerHTML = '<span class="cn">' + esc(c.name) + '</span>' + (c.room ? '<span class="cr">' + esc(shortRoom(c.room)) + '</span>' : '');
      b.addEventListener('click', () => openSheet(c));
      frag.appendChild(b);
    });

    grid.innerHTML = '';
    grid.appendChild(frag);

    const ts = d.updatedAt ? ('更新于 ' + d.updatedAt + (state.offlineSnapshot ? ' · 离线版' : '')) : (state.offlineSnapshot ? '离线版' : '');
    $('#updatedAt').textContent = ts;
  }

  function shortRoom(r) {
    return String(r).replace(/^.*?(楼|区|馆)\s*/, '');
  }

  function el(tag, cls) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  }

  function renderTodayStrip() {
    const strip = $('#todayStrip');
    const d = state.data;
    if (!d || !state.curWeek || state.week !== state.curWeek) { strip.classList.add('hidden'); return; }
    const t = todayInfo();
    const todays = (d.courses || []).filter((c) => c.day === t.wd && (c.weeks || []).indexOf(state.curWeek) !== -1 &&
        !(state.hideLab && isLab(c)))
      .sort((a, b) => a.start - b.start);
    strip.classList.remove('hidden');
    if (!todays.length) {
      strip.innerHTML = '<span class="ts-dot"></span><span>今天没有课，好好休息</span>';
      return;
    }
    const first = todays[0];
    const tm = timeOf(d, first.start);
    strip.innerHTML = '<span class="ts-dot"></span><span>今天 <b>' + todays.length + '</b> 门课 · <b>' +
      esc((tm && tm[0] ? tm[0] + ' ' : '') + first.name) + '</b>' + (first.room ? ' · ' + esc(shortRoom(first.room)) : '') + '</span>';
  }

  /* ---------------- 底部导航 / 实验室开关 / 设置 ---------------- */
  function showTab(tab) {
    if (tab !== 'kb' && tab !== 'exams' && tab !== 'settings') tab = 'kb';
    state.tab = tab;
    state.examIdx = null;
    closeSheet();
    $('#view-main').classList.toggle('hidden', tab !== 'kb');
    $('#view-exams').classList.toggle('hidden', tab !== 'exams');
    $('#view-settings').classList.toggle('hidden', tab !== 'settings');
    $('#view-exam-detail').classList.add('hidden');
    $('#tabbar').classList.remove('hidden');
    const btns = document.querySelectorAll('.tab-btn');
    for (let i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i].dataset.tab === tab);
    if (tab === 'exams') {
      renderExams();
      if (!state.examLoading && !state.offlineSnapshot) refreshExams(false, true);
    } else if (tab === 'settings') {
      renderSettings();
    }
  }

  function labWeekCount(d, week) {
    let n = 0;
    ((d && d.courses) || []).forEach((c) => {
      if (isLab(c) && (c.weeks || []).indexOf(week) !== -1) n++;
    });
    return n;
  }

  function updateLabUI() {
    const d = state.data;
    const chip = $('#labToggle');
    if (!chip) return;
    const n = labWeekCount(d, state.week);
    $('#labCount').textContent = String(n);
    $('#labState').textContent = state.hideLab ? '已隐藏' : '显示中';
    chip.classList.toggle('off', !!state.hideLab);
    chip.setAttribute('aria-pressed', String(!state.hideLab));
  }

  function setLabHidden(v) {
    state.hideLab = !!v;
    try { localStorage.setItem(LS_HIDELAB, state.hideLab ? '1' : '0'); } catch (e) {}
    renderGrid();
    renderTodayStrip();
    updateLabUI();
    renderSettings();
    toast(state.hideLab ? '已隐藏实验室开放课程' : '已显示实验室开放课程');
  }

  function renderSettings() {
    const d = state.data;
    const sw = $('#setLabSwitch');
    if (sw) {
      sw.classList.toggle('on', !state.hideLab);
      sw.setAttribute('aria-pressed', String(!state.hideLab));
    }
    const su = $('#setUpdated');
    if (su) su.textContent = d && d.updatedAt ? ('上次更新：' + d.updatedAt + (d.term ? ' · ' + d.term : '')) : '还没有课表数据';
    const se = $('#setExamUpdated');
    if (se) se.textContent = state.exams && state.exams.updatedAt ? ('上次更新：' + state.exams.updatedAt + ' · 共 ' + ((state.exams.exams || []).length) + ' 场') : '还没有考试数据';
    const user = state.user || (function () { try { return localStorage.getItem(LS_ACC) || ''; } catch (e) { return ''; } })();
    const u = $('#setUser');
    if (u) u.textContent = user || '—';
    // 离线版：隐藏需要联网的操作
    const off = !!state.offlineSnapshot;
    ['setRefreshKb', 'setRefreshExam', 'logoutBtn', 'offlineDl'].forEach(function (id) {
      const elx = document.getElementById(id);
      if (elx) elx.style.display = off ? 'none' : '';
    });
    if (off) {
      const su2 = $('#setUpdated');
      if (su2) su2.textContent = d && d.updatedAt ? ('离线版 · 数据时间 ' + d.updatedAt) : '离线版';
      const se2 = $('#setExamUpdated');
      if (se2) se2.textContent = state.exams && state.exams.updatedAt ? ('离线版 · 数据时间 ' + state.exams.updatedAt) : '离线版';
    }
  }

  async function doLogout() {
    if (state.loggingOut) return;
    state.loggingOut = true;
    try { await api('/api/logout', { method: 'POST' }); } catch (e) {}
    try {
      localStorage.removeItem(LS_DATA);
      localStorage.removeItem(LS_EXAMS);
    } catch (e) {}
    state.data = null;
    state.exams = null;
    state.week = null;
    state.curWeek = null;
    state.colorMap = null;
    state.tab = 'kb';
    state.loggingOut = false;
    const pwd = $('#pwd');
    if (pwd) pwd.value = '';
    showLogin('已退出登录');
  }

  /* ---------------- 考试安排 ---------------- */
  function readExamsCache() {
    try {
      const raw = localStorage.getItem(LS_EXAMS);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (d && Array.isArray(d.exams)) return d;
    } catch (e) {}
    return null;
  }
  function saveExamsCache(d) {
    try { localStorage.setItem(LS_EXAMS, JSON.stringify(d)); } catch (e) {}
  }
  function loadExamsCache() {
    if (!state.exams) {
      const c = readExamsCache();
      if (c) state.exams = c;
    }
    renderExams();
  }

  function examWeekdayText(e, dt) {
    let wd = e.weekday | 0;
    if (!(wd >= 1 && wd <= 7) && dt) { wd = dt.getDay() === 0 ? 7 : dt.getDay(); }
    if (!(wd >= 1 && wd <= 7)) return '';
    return '周' + '一二三四五六日'[wd - 1];
  }

  function renderExams() {
    const list = $('#examList');
    const empty = $('#examEmpty');
    if (!list) return;
    const data = state.exams;
    const exams = (data && data.exams) || [];
    $('#examTerm').textContent = (data && data.term) || '2026-2027 学年 第 1 学期';

    const t = todayInfo();
    const today0 = new Date(t.now.getFullYear(), t.now.getMonth(), t.now.getDate());
    let upcoming = 0;
    exams.forEach((e) => { const d = parseDate(e.date); if (d && diffDays(today0, d) >= 0) upcoming++; });
    $('#examSummary').textContent = exams.length ? (upcoming + ' 场待考 · 共 ' + exams.length + ' 场') : '暂无考试';

    if (!exams.length) {
      list.innerHTML = '';
      empty.classList.remove('hidden');
      empty.innerHTML = state.examLoading
        ? '正在从教务系统读取考试安排…'
        : '还没有考试安排，点右上角刷新按钮拉取一次。';
      return;
    }
    empty.classList.add('hidden');

    const html = exams.map((e, idx) => {
      const dt = parseDate(e.date);
      const days = dt ? diffDays(today0, dt) : null;
      let badge = '', bcls = '', past = false;
      if (days != null) {
        if (days < 0) { badge = '已结束'; bcls = 'past'; past = true; }
        else if (days === 0) { badge = '今天'; bcls = 'today'; }
        else if (days === 1) { badge = '明天'; bcls = 'soon'; }
        else if (days <= 7) { badge = days + '天后'; bcls = 'soon'; }
        else { badge = days + '天后'; }
      }
      const dnum = dt ? String(dt.getDate()) : '--';
      const mlabel = dt ? (dt.getMonth() + 1) + '月' : '';
      const wkText = examWeekdayText(e, dt);
      const line1 = [wkText, e.timeText || ''].filter(Boolean).join(' ');
      const room = e.room || '';
      const campus = e.campus && e.campus !== room ? e.campus : '';
      const tags = [];
      if (e.seat) tags.push('<span class="exam-tag seat">座位 ' + esc(e.seat) + '</span>');
      if (e.mode) tags.push('<span class="exam-tag">' + esc(e.mode) + '</span>');
      if (e.category || e.type) tags.push('<span class="exam-tag">' + esc(e.category || e.type) + '</span>');
      const sideRight = e.type && e.type !== e.category ? '<span class="exam-type">' + esc(e.type) + '</span>' : '';
      return '<div class="exam-card' + (past ? ' past' : '') + '" data-idx="' + idx + '" role="button" tabindex="0" aria-label="' + esc(e.name) + ' 考试详情">' +
        '<div class="exam-date"><span class="d">' + esc(dnum) + '</span><span class="m">' + esc(mlabel) + '</span></div>' +
        '<div class="exam-info">' +
          '<div class="exam-name">' + esc(e.name) + '</div>' +
          '<div class="exam-meta">' + (line1 ? '<b>' + esc(line1) + '</b>' : '') +
            (room ? '<br>' + esc(room) + (campus ? ' · ' + esc(campus) : '') : (campus ? '<br>' + esc(campus) : '')) +
          '</div>' +
          (tags.length ? '<div class="exam-tags">' + tags.join('') + '</div>' : '') +
        '</div>' +
        '<div class="exam-side">' + (badge ? '<span class="exam-badge ' + bcls + '">' + badge + '</span>' : '<span></span>') + sideRight + '</div>' +
      '</div>';
    }).join('');
    list.innerHTML = html;
  }

  async function refreshExams(force, silent) {
    if (state.offlineSnapshot) {
      if (!silent) toast('这是离线版，回电脑刷新后再导出一次');
      return false;
    }
    if (state.examLoading) return;
    state.examLoading = true;
    const btn = $('#examRefresh');
    if (btn) { btn.classList.add('spinning'); btn.disabled = true; }
    if (!state.exams) { renderExams(); }
    try {
      const r = await api('/api/exams' + (force ? '?force=1' : ''));
      if (r && r.ok && r.data) {
        state.exams = r.data;
        saveExamsCache(r.data);
        renderExams();
        renderSettings();
        if (state.examIdx != null && !$('#view-exam-detail').classList.contains('hidden')) renderExamDetail(state.examIdx);
        if (!silent) toast('考试安排已更新 · ' + (r.data.updatedAt || '刚刚'));
        return true;
      }
      const err = (r && r.error) || '未知错误';
      if (r && r.data) { state.exams = r.data; saveExamsCache(r.data); }
      if (/SESSION_EXPIRED|登录已过期|未登录/.test(err)) {
        showLogin('登录状态已过期，请重新输入密码登录');
        return false;
      }
      if (state.exams) renderExams();
      else {
        renderExams();
        const empty = $('#examEmpty');
        if (empty) { empty.classList.remove('hidden'); empty.innerHTML = '考试安排读取失败：' + esc(err) + '<br>点右上角刷新重试'; }
      }
      if (!silent) toast('考试安排刷新失败：' + err);
      return false;
    } catch (e) {
      if (!silent) toast('考试安排刷新失败：' + ((!navigator.onLine) ? '当前离线，显示的是上次缓存' : '连不上电脑上的服务，请确认电脑开着并连同一 Wi-Fi'));
      return false;
    } finally {
      state.examLoading = false;
      if (btn) { btn.classList.remove('spinning'); btn.disabled = false; }
    }
  }

  /* ---------------- 考试详情页 ---------------- */
  function examBadgeInfo(e) {
    const t = todayInfo();
    const today0 = new Date(t.now.getFullYear(), t.now.getMonth(), t.now.getDate());
    const dt = parseDate(e.date);
    const days = dt ? diffDays(today0, dt) : null;
    let badge = '', bcls = '', past = false;
    if (days != null) {
      if (days < 0) { badge = '已结束'; bcls = 'past'; past = true; }
      else if (days === 0) { badge = '今天'; bcls = 'today'; }
      else if (days === 1) { badge = '明天'; bcls = 'soon'; }
      else if (days <= 7) { badge = days + '天后'; bcls = 'soon'; }
      else { badge = days + '天后'; }
    }
    const wd = dt ? (dt.getDay() === 0 ? 7 : dt.getDay()) : 0;
    return { dt: dt, days: days, badge: badge, bcls: bcls, past: past, wd: wd };
  }

  function fmtPeriods(s) {
    const raw = String(s || '').trim();
    if (!raw) return '';
    const parts = raw.split(/[,，、\s]+/).filter(Boolean);
    if (parts.length && parts.every((p) => /^\d+$/.test(p))) {
      return '第 ' + parts.map((p) => String(parseInt(p, 10))).join('、') + ' 节';
    }
    return raw;
  }

  function infoCardHtml(rows) {
    return '<div class="set-card info-card">' + rows.map((r) =>
      '<div class="set-row info-row"><span class="info-k">' + esc(r[0]) + '</span><span class="info-v' + (r[2] ? ' ' + r[2] : '') + '">' + esc(r[1]) + '</span></div>'
    ).join('') + '</div>';
  }

  function renderExamDetail(idx) {
    const data = state.exams;
    const exams = (data && data.exams) || [];
    const e = exams[idx];
    const box = $('#examDetail');
    if (!box) return;
    if (!e) { closeExamDetail(); return; }
    const bi = examBadgeInfo(e);
    const termLabel = (data && data.term) || '';
    const wk = examWeekdayText(e, bi.dt) || '—';
    const dateFull = bi.dt ? (bi.dt.getFullYear() + '年' + (bi.dt.getMonth() + 1) + '月' + bi.dt.getDate() + '日') : (e.date || '—');
    const dateShort = bi.dt ? ((bi.dt.getMonth() + 1) + '月' + bi.dt.getDate() + '日') : (e.date || '');
    const heroTime = [dateShort, wk].filter(Boolean).join(' ') + (e.timeText ? ' · ' + e.timeText : '');
    const heroRoom = e.room || '考场待定';
    const hasSeat = !!(e.seat && String(e.seat).trim());

    const arrange = [
      ['考试日期', dateFull],
      ['考试星期', wk],
      ['考试时间', e.timeText || '—'],
      ['考试周次', e.week ? ('第 ' + e.week + ' 周') : '—'],
      ['占用节次', fmtPeriods(e.periods) || '—'],
      ['考试校区', e.campus || '—'],
      ['考试场地', e.room || '—'],
      ['座位号', hasSeat ? String(e.seat) : '未安排', hasSeat ? 'seat' : ''],
    ];
    const info = [
      ['考试形式', e.mode || '—'],
      ['考核形式', e.assess || '—'],
      ['安排类型', e.type || '—'],
      ['考试类别', e.category || '—'],
      ['缓考', e.defer || '否'],
      ['学时', e.hours ? (e.hours + ' 学时') : '—'],
      ['试卷编号', e.paperNo || '—'],
      ['课程编号', e.courseNo || '—'],
      ['学期', termLabel + (e.termCode ? '（' + e.termCode + '）' : '')],
      ['备注', e.note || '无'],
    ];
    const student = [
      ['姓名', e.studentName || '—'],
      ['学号', e.studentId || '—'],
    ];

    box.innerHTML =
      '<div class="ex-hero">' +
        '<div class="ex-hero-top">' + (bi.badge ? '<span class="exam-badge ' + bi.bcls + '">' + bi.badge + '</span>' : '') +
          '<span class="ex-hero-term">' + esc(termLabel) + '</span></div>' +
        '<h2 class="ex-hero-name">' + esc(e.name) + '</h2>' +
        '<div class="ex-hero-time">' + esc(heroTime) + '</div>' +
        '<div class="ex-hero-room">' + esc(heroRoom) + '</div>' +
        (hasSeat
          ? '<div class="ex-seat"><span class="ex-seat-k">座位号</span><span class="ex-seat-v">' + esc(e.seat) + '</span></div>'
          : '<div class="ex-hero-noseat">座位号：待安排</div>') +
      '</div>' +
      '<div class="set-group-title">考试安排</div>' + infoCardHtml(arrange) +
      '<div class="set-group-title">考试信息</div>' + infoCardHtml(info) +
      '<div class="set-group-title">学生信息</div>' + infoCardHtml(student) +
      '<div class="detail-foot">以上信息来自教务系统考试安排，本学期共 ' + exams.length + ' 场考试</div>';
  }

  function openExamDetail(idx) {
    if (!state.exams || !(state.exams.exams || [])[idx]) return;
    state.examIdx = idx;
    $('#view-main').classList.add('hidden');
    $('#view-exams').classList.add('hidden');
    $('#view-settings').classList.add('hidden');
    $('#view-exam-detail').classList.remove('hidden');
    $('#tabbar').classList.add('hidden');
    renderExamDetail(idx);
    $('#examDetailScroll').scrollTop = 0;
  }

  function closeExamDetail() {
    state.examIdx = null;
    $('#view-exam-detail').classList.add('hidden');
    showTab('exams');
  }

  /* ---------------- 详情面板 ---------------- */
  function openSheet(c) {
    const colorIdx = hashColor(c.name);
    $('#sheetColor').style.background = COURSE_FG[colorIdx];
    $('#sheetName').textContent = c.name || '';
    const rows = [];
    if (c.teacher) rows.push(['教师', c.teacher]);
    if (c.kind) rows.push(['类型', c.kind]);
    if (c.room) rows.push(['教室', c.room]);
    if (c.roomNote) rows.push(['教室安排', c.roomNote]);
    const sp = c.timeText || spanText(state.data, c.start, c.end);
    rows.push(['时间', '周' + '一二三四五六日'[(c.day || 1) - 1] + ' ' + (sp || ('第 ' + c.start + '-' + c.end + ' 节'))]);
    rows.push(['周次', compressWeeks(c.weeks || [])]);
    if (c.raw && c.raw !== c.name) rows.push(['备注', c.raw]);
    $('#sheetRows').innerHTML = rows.map((r) => '<div class="row"><span class="k">' + r[0] + '</span><span class="v">' + esc(r[1]) + '</span></div>').join('');
    $('#sheetMask').classList.add('show');
    $('#sheet').classList.add('open');
    $('#sheet').setAttribute('aria-hidden', 'false');
  }

  function closeSheet() {
    $('#sheetMask').classList.remove('show');
    $('#sheet').classList.remove('open');
    $('#sheet').setAttribute('aria-hidden', 'true');
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    $('#loginForm').addEventListener('submit', onLoginSubmit);
    $('#captchaClose').addEventListener('click', () => { try { pendingCaptcha && pendingCaptcha.destroyWindow && pendingCaptcha.destroyWindow(); } catch (e) {} closeCaptcha(); });
    $('#captchaMask').addEventListener('click', (e) => { if (e.target.id === 'captchaMask') closeCaptcha(); });

    $('#pwToggle').addEventListener('click', () => {
      const inp = $('#pwd');
      const on = inp.type === 'password';
      inp.type = on ? 'text' : 'password';
      $('#pwToggle').classList.toggle('on', on);
    });

    $('#refreshBtn').addEventListener('click', () => { refresh(true); });
    $('#prevWeek').addEventListener('click', () => shiftWeek(-1));
    $('#nextWeek').addEventListener('click', () => shiftWeek(1));

    // 实验室开放开关（课表页小胶囊 + 设置页开关）
    $('#labToggle').addEventListener('click', () => setLabHidden(!state.hideLab));
    $('#setLabSwitch').addEventListener('click', () => setLabHidden(!state.hideLab));

    // 底部导航
    const tabs = document.querySelectorAll('.tab-btn');
    for (let i = 0; i < tabs.length; i++) tabs[i].addEventListener('click', () => showTab(tabs[i].dataset.tab));

    // 考试安排 / 设置
    $('#examRefresh').addEventListener('click', () => refreshExams(true));
    $('#examList').addEventListener('click', (e) => {
      const card = e.target && e.target.closest ? e.target.closest('.exam-card') : null;
      if (!card) return;
      const idx = parseInt(card.dataset.idx, 10);
      if (!isNaN(idx)) openExamDetail(idx);
    });
    $('#examList').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target && e.target.closest ? e.target.closest('.exam-card') : null;
      if (!card) return;
      e.preventDefault();
      const idx = parseInt(card.dataset.idx, 10);
      if (!isNaN(idx)) openExamDetail(idx);
    });
    $('#examBack').addEventListener('click', closeExamDetail);
    $('#setRefreshKb').addEventListener('click', () => { refresh(true, true).then((ok) => { if (ok) toast('课表已更新'); }); });
    $('#setRefreshExam').addEventListener('click', () => { refreshExams(true); });
    $('#logoutBtn').addEventListener('click', () => doLogout());

    $('#sheetMask').addEventListener('click', closeSheet);
    let sy = null;
    $('#sheet').addEventListener('touchstart', (e) => { sy = e.touches[0].clientY; }, { passive: true });
    $('#sheet').addEventListener('touchend', (e) => {
      if (sy != null && e.changedTouches[0].clientY - sy > 40) closeSheet();
      sy = null;
    }, { passive: true });

    // 左右滑动切换周
    let sx = null, syy = null, moved = false;
    const area = $('#scrollArea');
    area.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; syy = e.touches[0].clientY; moved = false; }, { passive: true });
    area.addEventListener('touchmove', (e) => {
      if (sx == null) return;
      const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - syy;
      if (!moved && Math.abs(dx) > 62 && Math.abs(dx) > Math.abs(dy) * 1.8) {
        moved = true;
        shiftWeek(dx < 0 ? 1 : -1);
      }
    }, { passive: true });
    area.addEventListener('touchend', () => { sx = null; }, { passive: true });
  }

  document.addEventListener('DOMContentLoaded', () => {
    bind();
    if (!window.__CAMPUS_OFFLINE__ && 'serviceWorker' in navigator) {
      try { navigator.serviceWorker.register('/sw.js').catch(function () {}); } catch (e) {}
    }
    boot();
  });
})();