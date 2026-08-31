/* ===== 界面层 ===== */
(function (global) {
  'use strict';
  const WA = global.WA;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  // 安全的 HTML 转义（供各处文本插入使用）
  WA.MD = WA.MD || {};
  if (!WA.MD.esc) {
    WA.MD.esc = function (s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };
  }
  const esc = WA.MD.esc;

  /* ---------------- 配置 ---------------- */
  const DEFAULTS = {
    baseUrl: 'https://api.ltzy.top/v1',
    apiKey: 'sk-crazythursdayvme50quickly',
    model: 'deepseek-v4-flash',
    temperature: 0.6,
    maxTokens: 8192,   // 推理模型会把预算花在思考链上，给足一点
    maxIterations: 12,
    timeoutMs: 180000,
    corsProxy: '',
    autoScroll: true,
    extraPrompt: ''
  };
  const LS_KEY = 'webagent.config.v1';

  const Config = {
    data: Object.assign({}, DEFAULTS),
    load() {
      try {
        const s = localStorage.getItem(LS_KEY);
        if (s) this.data = Object.assign({}, DEFAULTS, JSON.parse(s));
      } catch (_) {}
      return this.data;
    },
    save() {
      try { localStorage.setItem(LS_KEY, JSON.stringify(this.data)); } catch (_) {}
    },
    get() { return this.data; },
    set(k, v) { this.data[k] = v; this.save(); },
    reset() { this.data = Object.assign({}, DEFAULTS); this.save(); }
  };
  WA.Config = Config;

  /* ---------------- 会话状态 ---------------- */
  let messages = [];          // {role, content, tool_calls, tool_call_id}
  let attachedImages = [];    // 视觉输入 {dataUrl, name}
  let busy = false;
  let abortCtrl = null;

  /* ---------------- 工具函数 ---------------- */
  function toast(msg, kind) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(t._t);
    t._t = setTimeout(() => { t.className = 'toast'; }, 2600);
  }

  function scrollBottom(force) {
    const el = $('#chat-scroll');
    if (force || Config.get().autoScroll) el.scrollTop = el.scrollHeight;
  }

  function nowTime() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* ---------------- Markdown 渲染 ---------------- */
  function renderMarkdown(src) {
    let html;
    try {
      if (global.marked) {
        global.marked.setOptions({ gfm: true, breaks: true, headerIds: false, mangle: false });
        html = global.marked.parse(String(src));
      } else {
        html = '<pre>' + WA.MD.esc(src) + '</pre>';
      }
    } catch (e) {
      html = '<pre>' + String(src).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])) + '</pre>';
    }
    if (global.DOMPurify) html = global.DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'rel', 'data-lang', 'class'] });
    return html;
  }

  function applyHighlight(root) {
    if (!global.hljs) return;
    $$('pre code', root).forEach(b => {
      try { global.hljs.highlightElement(b); } catch (_) {}
    });
  }

  function bindCopyCode(root) {
    $$('pre', root).forEach(pre => {
      if ($('.copy-code', pre)) return;
      const btn = document.createElement('button');
      btn.className = 'copy-code';
      btn.type = 'button';
      btn.textContent = '复制';
      btn.onclick = () => {
        const code = $('code', pre);
        navigator.clipboard.writeText(code ? code.textContent : pre.textContent)
          .then(() => { btn.textContent = '已复制'; setTimeout(() => (btn.textContent = '复制'), 1400); })
          .catch(() => toast('复制失败'));
      };
      pre.appendChild(btn);
    });
  }

  /* ---------------- 消息渲染 ---------------- */
  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  function addUserBubble(text, imgs) {
    const wrap = el('div', 'msg user');
    wrap.appendChild(el('div', 'avatar', '🧑'));
    const body = el('div', 'body');
    body.appendChild(el('div', 'who', '你 · ' + nowTime()));
    const b = el('div', 'bubble-user');
    b.textContent = text;
    body.appendChild(b);
    if (imgs && imgs.length) {
      const box = el('div', 'attach-bar');
      imgs.forEach(i => box.appendChild(el('span', 'attach-pill', '🖼 ' + WA.MD.esc(i.name))));
      body.appendChild(box);
    }
    wrap.appendChild(body);
    $('#chat-inner').appendChild(wrap);
    scrollBottom(true);
  }

  function addAssistantBlock() {
    const wrap = el('div', 'msg assistant');
    wrap.appendChild(el('div', 'avatar', '⚡'));
    const body = el('div', 'body');
    body.appendChild(el('div', 'who', 'WebAgent · ' + nowTime()));
    wrap.appendChild(body);
    $('#chat-inner').appendChild(wrap);
    scrollBottom(true);
    return { wrap, body };
  }

  /** 在 assistant body 里追加一个流式文本容器 */
  function streamingBox(body) {
    let box = $('.md.streaming', body);
    if (!box) { box = el('div', 'md streaming'); body.appendChild(box); }
    return box;
  }

  /* ---------------- 工具卡片 ---------------- */
  const TOOL_ICON = {
    list_files: '📂', read_file: '📄', search_files: '🔍', run_javascript: '⚙️',
    write_file: '✍️', download_file: '⬇️', render_chart: '📊', delete_file: '🗑',
    fetch_url: '🌐', get_current_time: '🕐'
  };

  function addToolCard(body, name, args) {
    const card = el('div', 'tool-card');
    const head = el('div', 'tool-head');
    const icon = el('span', 'tg run', TOOL_ICON[name] || '🔧');
    const nm = el('span', 'tn', WA.MD.esc(name));
    const arg = el('span', 'targ', WA.MD.esc(shortArgs(name, args)));
    const caret = el('span', 'caret', '▶');
    head.append(icon, nm, arg, caret);
    const b = el('div', 'tool-body');
    b.appendChild(el('div', 'lbl', '参数'));
    b.appendChild(el('pre', '', WA.MD.esc(safeJson(args))));
    b.appendChild(el('div', 'lbl', '结果'));
    const res = el('pre', '', '执行中…');
    b.appendChild(res);
    card.append(head, b);
    head.onclick = () => card.classList.toggle('open');
    body.appendChild(card);
    scrollBottom();
    return { card, icon, res };
  }

  function shortArgs(name, a) {
    if (!a) return '';
    const k = Object.keys(a)[0];
    if (!k) return '';
    let v = String(a[k]);
    if (v.length > 60) v = v.slice(0, 60) + '…';
    return v.replace(/\s+/g, ' ');
  }
  function safeJson(o) {
    try { return JSON.stringify(o, null, 2); } catch (_) { return String(o); }
  }

  function finishToolCard(t, ok, result) {
    t.icon.className = 'tg ' + (ok ? 'ok' : 'err');
    t.icon.textContent = ok ? '✓' : '✗';
    t.res.textContent = result || '(空)';
    if (!ok) t.card.classList.add('open');
    scrollBottom();
  }

  /* ---------------- 图表 ---------------- */
  function addChart(body, cfgObj) {
    const box = el('div', 'chart-box');
    box.style.cssText = 'width:100%;height:340px;margin:12px 0;background:var(--bg-2);border:1px solid var(--border);border-radius:10px;';
    body.appendChild(box);
    scrollBottom();
    if (!global.echarts) { box.textContent = '图表库未加载'; return; }
    let chart;
    try { chart = global.echarts.init(box, 'dark'); } catch (e) { box.textContent = '图表初始化失败'; return; }

    const type = (cfgObj.chart_type || 'bar').toLowerCase();
    const cats = cfgObj.categories || [];
    const series = (cfgObj.series || []).map(s => ({
      name: s.name || '', type: s.type || (type === 'pie' ? 'pie' : type),
      data: s.data, smooth: true, radius: '62%',
      itemStyle: type === 'pie' ? undefined : { borderRadius: [4, 4, 0, 0] }
    }));

    let option = {
      backgroundColor: 'transparent',
      title: { text: cfgObj.title || '', left: 'center', textStyle: { fontSize: 14, color: '#e6edf3' } },
      tooltip: { trigger: type === 'pie' ? 'item' : 'axis' },
      legend: { bottom: 0, textStyle: { color: '#9198a1', fontSize: 11 } },
      grid: { left: 55, right: 30, top: 50, bottom: 55 },
      series
    };
    if (type === 'pie') {
      option.series = series.map(s => Object.assign({}, s, { type: 'pie', radius: '62%', center: ['50%', '52%'] }));
      delete option.xAxis; delete option.yAxis; delete option.grid;
    } else {
      option.xAxis = { type: 'category', data: cats, name: cfgObj.x_label || '', axisLabel: { color: '#9198a1' }, nameTextStyle: { color: '#9198a1' } };
      option.yAxis = { type: 'value', name: cfgObj.y_label || '', axisLabel: { color: '#9198a1' }, nameTextStyle: { color: '#9198a1' }, splitLine: { lineStyle: { color: '#30363d' } } };
    }
    chart.setOption(option);
    window.addEventListener('resize', () => { try { chart.resize(); } catch (_) {} });
  }

  /* ---------------- 文件面板 ---------------- */
  const KIND_ICON = { text: '📄', spreadsheet: '📊', image: '🖼', binary: '📦' };

  function renderFiles() {
    const box = $('#file-list');
    box.innerHTML = '';
    const all = WA.Workbench.list();
    if (!all.length) {
      box.appendChild(el('div', 'empty-hint',
        '还没有文件<br>拖拽文件到此处，或点下方按钮<br><br>Agent 可读取、搜索、分析、改写这些文件'));
      return;
    }
    const user = all.filter(f => !f.agentMade);
    const agent = all.filter(f => f.agentMade);
    const mk = (f) => {
      const it = el('div', 'file-item' + (f.agentMade ? ' agent-made' : ''));
      it.title = f.path + '  ·  ' + WA.Workbench.fmtSize(f.size);
      it.appendChild(el('span', 'ico', KIND_ICON[f.kind] || '📄'));
      it.appendChild(el('span', 'nm', WA.MD.esc(f.name)));
      it.appendChild(el('span', 'sz', WA.Workbench.fmtSize(f.size)));
      const del = el('span', 'del', '×');
      del.title = '移除';
      del.onclick = (e) => { e.stopPropagation(); WA.Workbench.remove(f.path); renderFiles(); };
      it.appendChild(del);
      it.onclick = () => {
        const r = WA.Tools.execute('read_file', { path: f.path, max_rows: 30 });
        Promise.resolve(r).then(txt => {
          const { body } = addAssistantBlock();
          const card = addToolCard(body, 'read_file', { path: f.path });
          finishToolCard(card, true, txt);
        });
      };
      return it;
    };
    if (user.length) {
      box.appendChild(el('div', 'file-group-title', '我的文件 · ' + user.length));
      user.forEach(f => box.appendChild(mk(f)));
    }
    if (agent.length) {
      box.appendChild(el('div', 'file-group-title', 'AI 生成 · ' + agent.length));
      agent.forEach(f => box.appendChild(mk(f)));
    }
  }

  async function handleFiles(fileList) {
    const arr = Array.from(fileList || []);
    if (!arr.length) return;
    let n = 0;
    for (const f of arr) {
      try {
        await WA.Workbench.addFile(f);
        n++;
      } catch (e) { console.warn(e); }
    }
    renderFiles();
    if (n) toast('已加载 ' + n + ' 个文件', 'ok');
    // 刷新系统提示里的文件清单
    messages = messages.filter(m => m.role !== 'system');
  }

  /* ---------------- 发送 ---------------- */
  function buildUserContent(text, imgs) {
    if (!imgs || !imgs.length) return text;
    const parts = [];
    if (text) parts.push({ type: 'text', text });
    imgs.forEach(i => parts.push({ type: 'image_url', image_url: { url: i.dataUrl } }));
    return parts;
  }

  async function send() {
    if (busy) return;
    const input = $('#input');
    const text = input.value.trim();
    if (!text) return;

    input.value = '';
    input.style.height = 'auto';
    $('#send').disabled = true;

    const imgs = attachedImages.slice();
    addUserBubble(text, imgs);
    messages.push({ role: 'user', content: buildUserContent(text, imgs) });

    // 自动附带图片到工作台
    attachedImages = [];
    renderAttachBar();

    await runAgent();
  }

  async function runAgent() {
    busy = true;
    abortCtrl = new AbortController();
    const { body } = addAssistantBlock();

    let box = null, curCard = null;
    const think = el('div', 'thinking', '<span>思考中</span><span class="dots"><i></i><i></i><i></i></span>');
    body.appendChild(think);

    const onEvent = (ev) => {
      if (ev.type === 'reasoning') {
        // 推理模型的思考链：折叠展示，避免主答案被淹没
        if (think.parentNode) think.remove();
        let tb = $('.think-box', body);
        if (!tb) {
          tb = document.createElement('details');
          tb.className = 'think-box';
          const sum = document.createElement('summary');
          sum.textContent = '💭 思考过程';
          const pre = document.createElement('div');
          pre.className = 'think-pre';
          tb.append(sum, pre);
          body.appendChild(tb);
        }
        $('.think-pre', tb).textContent += ev.text;
        scrollBottom();
      } else if (ev.type === 'delta') {
        if (think.parentNode) think.remove();
        box = streamingBox(body);
        // 用 textContent 累积，避免 HTML 注入；但流式需要渲染 markdown
        box._raw = (box._raw || '') + ev.text;
        box.innerHTML = renderMarkdown(box._raw);
        box.classList.add('streaming');
        scrollBottom();
      } else if (ev.type === 'tool_start') {
        if (think.parentNode) think.remove();
        if (box) { box.classList.remove('streaming'); box = null; }
        curCard = addToolCard(body, ev.name, ev.args);
      } else if (ev.type === 'tool_end') {
        if (curCard) finishToolCard(curCard, !/^❌/.test(ev.result), ev.result);
        curCard = null;
      } else if (ev.type === 'chart') {
        addChart(body, ev.config);
      } else if (ev.type === 'download') {
        doDownload(ev.file);
        toast('已下载 ' + ev.file.name, 'ok');
      } else if (ev.type === 'files_changed') {
        renderFiles();
      } else if (ev.type === 'notice') {
        if (think.parentNode) think.remove();
        body.appendChild(el('div', 'step-badge', 'ℹ️ ' + WA.MD.esc(ev.text)));
      } else if (ev.type === 'error') {
        if (think.parentNode) think.remove();
        const e = el('div', 'err-box', WA.MD.esc(ev.message));
        const rb = el('button', 'btn retry', '重试');
        rb.onclick = () => { e.remove(); messages.pop(); runAgent(); };
        e.appendChild(rb);
        body.appendChild(e);
      } else if (ev.type === 'aborted') {
        if (think.parentNode) think.remove();
        if (box && box._raw) box.classList.remove('streaming');
        body.appendChild(el('div', 'step-badge', '⏹ 已停止'));
      } else if (ev.type === 'max_iter') {
        body.appendChild(el('div', 'step-badge', '⚠️ 达到最大推理轮数'));
      }
    };

    try {
      const res = await WA.Agent.run({ messages, onEvent, signal: abortCtrl.signal });
      if (think.parentNode) think.remove();
      if (box) {
        box.classList.remove('streaming');
        if (res.text) { box.innerHTML = renderMarkdown(res.text); applyHighlight(box); bindCopyCode(box); }
      }
      // 同步历史（Agent.run 内部复制了数组）
      if (res.messages) messages = res.messages;
    } catch (e) {
      if (think.parentNode) think.remove();
      body.appendChild(el('div', 'err-box', '运行异常: ' + WA.MD.esc(e.message || e)));
    } finally {
      busy = false; abortCtrl = null;
      $('#send').disabled = false;
      $('#send').classList.remove('stop');
      scrollBottom(true);
    }
  }

  function stopRun() {
    if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
  }

  function doDownload(f) {
    const blob = new Blob([f.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = f.name;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function renderAttachBar() {
    const bar = $('#attach-bar');
    bar.innerHTML = '';
    attachedImages.forEach((img, i) => {
      const p = el('span', 'attach-pill', '🖼 ' + WA.MD.esc(img.name));
      const x = el('span', 'x', '×');
      x.onclick = () => { attachedImages.splice(i, 1); renderAttachBar(); };
      p.appendChild(x);
      bar.appendChild(p);
    });
  }

  /* ---------------- 设置 ---------------- */
  function fillSettings() {
    const c = Config.get();
    $('#set-base').value = c.baseUrl;
    $('#set-key').value = c.apiKey;
    $('#set-model').value = c.model;
    $('#set-temp').value = c.temperature;
    $('#set-tokens').value = c.maxTokens;
    $('#set-iter').value = c.maxIterations;
    $('#set-proxy').value = c.corsProxy;
    $('#set-auto').checked = !!c.autoScroll;
    $('#set-extra').value = c.extraPrompt || '';
    $('#temp-val').textContent = c.temperature;
  }

  function bindSettings() {
    const map = {
      '#set-base': 'baseUrl', '#set-key': 'apiKey', '#set-model': 'model',
      '#set-temp': 'temperature', '#set-tokens': 'maxTokens', '#set-iter': 'maxIterations',
      '#set-proxy': 'corsProxy', '#set-extra': 'extraPrompt'
    };
    Object.keys(map).forEach(sel => {
      const e = $(sel);
      if (!e) return;
      e.addEventListener('change', () => {
        let v = e.value;
        if (['temperature'].includes(map[sel])) v = parseFloat(v);
        if (['maxTokens', 'maxIterations'].includes(map[sel])) v = parseInt(v, 10);
        Config.set(map[sel], v);
        if (map[sel] === 'baseUrl' || map[sel] === 'apiKey') { /* 模型列表可能变 */ }
      });
    });
    $('#set-temp').addEventListener('input', () => { $('#temp-val').textContent = $('#set-temp').value; });
    $('#set-auto').addEventListener('change', () => Config.set('autoScroll', $('#set-auto').checked));
    $('#set-proxy').addEventListener('change', () => WA.Tools.setProxy($('#set-proxy').value));

    $('#btn-reset').onclick = () => {
      if (confirm('确定恢复默认设置？')) { Config.reset(); fillSettings(); WA.Tools.setProxy(''); toast('已恢复默认'); }
    };

    $('#btn-refresh-models').onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = '…';
      try {
        const ms = await WA.Agent.fetchModels();
        const sel = $('#model-quick');
        sel.innerHTML = '';
        const g = document.createElement('optgroup'); g.label = '远程模型 (' + ms.length + ')';
        ms.forEach(m => { const o = document.createElement('option'); o.value = m; o.textContent = m; g.appendChild(o); });
        sel.appendChild(g);
        toast('已获取 ' + ms.length + ' 个模型', 'ok');
      } catch (err) {
        toast('获取失败: ' + (err.message || err), 'err');
      } finally { b.disabled = false; b.textContent = '刷新'; }
    };

    $('#btn-fc-test').onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = '检测中…';
      const out = $('#fc-result');
      out.textContent = '';
      try {
        const body = {
          model: Config.get().model,
          messages: [{ role: 'user', content: '请调用 list_files 工具' }],
          tools: WA.Tools.SCHEMA, tool_choice: 'auto', max_tokens: 100, stream: false
        };
        const r = await fetch(Config.get().baseUrl.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + Config.get().apiKey },
          body: JSON.stringify(body)
        });
        const j = await r.json();
        if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
        const tc = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.tool_calls;
        out.innerHTML = tc
          ? '<span style="color:var(--green)">✅ ' + WA.MD.esc(Config.get().model) + ' 支持工具调用</span>'
          : '<span style="color:var(--orange)">⚠️ 该模型本次未触发工具调用，可能不支持或不稳定，建议换模型</span>';
      } catch (err) {
        out.innerHTML = '<span style="color:var(--red)">❌ ' + WA.MD.esc(WA.Agent.friendlyError(err)) + '</span>';
      } finally { b.disabled = false; b.textContent = '检测'; }
    };
  }

  function openDrawer(on) {
    $('#drawer').classList.toggle('show', on);
    $('#mask').classList.toggle('show', on);
  }

  /* ---------------- 会话管理 ---------------- */
  function newChat() {
    if (busy) return stopRun();
    if (messages.length && !confirm('开始新会话？当前对话将清空。')) return;
    messages = [];
    $('#chat-inner').innerHTML = '';
    showWelcome();
    toast('已开始新会话', 'ok');
  }

  function showWelcome() {
    const w = el('div', 'welcome');
    w.innerHTML =
      '<div class="w-logo">⚡</div>' +
      '<h1>WebAgent · 浏览器端 AI Agent</h1>' +
      '<p>上传文件，让它替你读取、搜索、分析、改写、出图。所有文件都留在你的浏览器里，不上传任何服务器。</p>' +
      '<div class="chips"></div>';
    const chips = [
      '📂 先看看工作台里有哪些文件',
      '📊 分析这份表格，总结关键趋势',
      '🔍 在这些文件里搜索「预算」',
      '📝 把分析结果整理成一份 Markdown 报告',
      '🧮 用 JS 算一下这些数据的统计指标'
    ];
    const box = $('.chips', w);
    chips.forEach(t => {
      const c = el('button', 'chip', WA.MD.esc(t));
      c.onclick = () => { $('#input').value = t; $('#input').focus(); };
      box.appendChild(c);
    });
    $('#chat-inner').appendChild(w);
  }

  function exportChat() {
    const data = JSON.stringify({ time: new Date().toISOString(), messages, files: WA.Workbench.list().map(f => ({ path: f.path, size: f.size })) }, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'webagent-session-' + Date.now() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function clearFiles() {
    if (!WA.Workbench.list().length) return;
    if (!confirm('清空工作台中的所有文件？')) return;
    WA.Workbench.clear();
    renderFiles();
    toast('工作台已清空', 'ok');
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    Config.load();
    WA.Tools.setProxy(Config.get().corsProxy);
    fillSettings();
    bindSettings();
    renderFiles();
    showWelcome();

    // 顶部模型选择（若保存的模型不在预设列表里，动态补一个选项）
    const ms = $('#model-quick');
    const cur = Config.get().model;
    if (cur && !Array.from(ms.options).some(o => o.value === cur)) {
      const o = document.createElement('option');
      o.value = cur; o.textContent = cur + '（自定义）';
      ms.insertBefore(o, ms.firstChild);
    }
    ms.value = cur;
    ms.addEventListener('change', () => { Config.set('model', ms.value); $('#set-model').value = ms.value; });

    // 输入区
    const input = $('#input');
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 180) + 'px';
      $('#send').disabled = !input.value.trim();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });

    $('#send').onclick = () => { if (busy) stopRun(); else send(); };
    $('#btn-new').onclick = newChat;
    $('#btn-settings').onclick = () => openDrawer(true);
    $('#drawer-close').onclick = () => openDrawer(false);
    $('#mask').onclick = () => openDrawer(false);
    $('#btn-clear-files').onclick = clearFiles;
    $('#btn-export').onclick = exportChat;
    $('#btn-collapse').onclick = () => $('#sidebar').classList.toggle('collapsed');

    // 文件上传
    const fi = $('#file-input');
    $('#btn-upload').onclick = () => fi.click();
    fi.addEventListener('change', () => { handleFiles(fi.files); fi.value = ''; });

    // 拖拽
    const dz = $('#drop-zone');
    dz.onclick = () => fi.click();
    ['dragenter', 'dragover'].forEach(t => dz.addEventListener(t, e => { e.preventDefault(); dz.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(t => dz.addEventListener(t, e => { e.preventDefault(); dz.classList.remove('over'); }));
    dz.addEventListener('drop', e => { handleFiles(e.dataTransfer.files); });

    // 全窗口拖拽
    const ov = $('#drag-overlay');
    let dragDepth = 0;
    window.addEventListener('dragenter', e => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      dragDepth++; ov.classList.add('show');
    });
    window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; ov.classList.remove('show'); } });
    window.addEventListener('drop', e => {
      e.preventDefault(); dragDepth = 0; ov.classList.remove('show');
      if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    });
    window.addEventListener('dragover', e => e.preventDefault());

    // 文件夹授权（File System Access API）
    $('#btn-dir').onclick = async () => {
      if (!global.showDirectoryPicker) {
        toast('当前浏览器不支持文件夹授权，请用 Chrome/Edge，或直接选择文件', 'err');
        return;
      }
      try {
        const dir = await global.showDirectoryPicker({ mode: 'read' });
        let count = 0;
        const MAX = 60, MAXSIZE = 8 * 1024 * 1024;
        for await (const [name, handle] of dir.entries()) {
          if (count >= MAX) break;
          if (handle.kind !== 'file') continue;
          const f = await handle.getFile();
          if (f.size > MAXSIZE) continue;
          await WA.Workbench.addFile(f, { path: name, handle });
          count++;
        }
        renderFiles();
        messages = messages.filter(m => m.role !== 'system');
        toast('已加载 ' + count + ' 个文件' + (count >= MAX ? '（已达上限 60）' : ''), 'ok');
      } catch (e) {
        if (e.name !== 'AbortError') toast('授权失败: ' + e.message, 'err');
      }
    };

    // 粘贴
    $('#input').addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const imgs = [];
      Array.from(items).forEach(it => {
        if (it.type && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) imgs.push(f);
        }
      });
      if (!imgs.length) return;
      e.preventDefault();
      imgs.forEach(f => {
        const fr = new FileReader();
        fr.onload = () => {
          attachedImages.push({ dataUrl: fr.result, name: f.name || 'pasted.png' });
          renderAttachBar();
        };
        fr.readAsDataURL(f);
      });
      toast('已附加 ' + imgs.length + ' 张图片', 'ok');
    });

    // 全局复制按钮（历史消息）
    $('#chat-inner').addEventListener('click', (e) => {
      if (e.target && e.target.classList.contains('copy-code')) {
        const pre = e.target.closest('pre');
        const code = pre && pre.querySelector('code');
        navigator.clipboard.writeText(code ? code.textContent : '')
          .then(() => { e.target.textContent = '已复制'; setTimeout(() => (e.target.textContent = '复制'), 1400); });
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
  global.WA.UI = { renderFiles, toast, newChat };
})(window);
