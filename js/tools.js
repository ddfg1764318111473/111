/* ===== 工具层：文件工作台 + 工具定义 + 执行器 ===== */
(function (global) {
  'use strict';

  const MAX_RESULT = 14000;      // 单条工具结果最大字符数
  const MAX_LINES = 400;         // read_file 默认最大行数
  const WORKER_TIMEOUT = 10000;  // JS 沙箱超时(ms)

  /* ---------------- 文件工作台 ---------------- */
  const files = new Map();   // path -> {path,name,size,kind,type,content,sheets,dataUrl,handle,agentMade}

  function fmtSize(b) {
    if (b == null) return '';
    if (b < 1024) return b + 'B';
    if (b < 1048576) return (b / 1024).toFixed(1) + 'KB';
    return (b / 1048576).toFixed(1) + 'MB';
  }

  function extOf(name) {
    const i = String(name).lastIndexOf('.');
    return i < 0 ? '' : String(name).slice(i + 1).toLowerCase();
  }

  const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'log', 'ini', 'cfg',
    'conf', 'yaml', 'yml', 'toml', 'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'jsx', 'ts', 'tsx',
    'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh',
    'sql', 'r', 'm', 'swift', 'vue', 'svelte', 'gradle', 'properties', 'env', 'gitignore', 'dockerfile',
    'makefile', 'lua', 'pl', 'scala', 'dart', 'tex', 'bat', 'ps1', 'ipynb']);

  const SHEET_EXT = new Set(['xlsx', 'xls', 'xlsm', 'xlsb', 'ods']);
  const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico']);

  function classify(name, type) {
    const e = extOf(name);
    if (SHEET_EXT.has(e)) return 'spreadsheet';
    if (IMG_EXT.has(e)) return 'image';
    if (type && type.startsWith('image/')) return 'image';
    if (type && type.startsWith('text/')) return 'text';
    if (TEXT_EXT.has(e)) return 'text';
    return 'binary';
  }

  /** 读取文件内容为文本 */
  function readAsText(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error || new Error('读取失败'));
      fr.readAsText(blob, 'utf-8');
    });
  }
  function readAsDataURL(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error || new Error('读取失败'));
      fr.readAsDataURL(blob);
    });
  }

  /** 解析表格文件为 sheets: {sheetName: [[row...]]} */
  function parseSheet(buf, name) {
    if (!global.XLSX) throw new Error('表格解析库未加载');
    const wb = global.XLSX.read(buf, { type: 'array' });
    const out = {};
    wb.SheetNames.forEach(sn => {
      const rows = global.XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, blankrows: false, defval: '' });
      out[sn] = rows.map(r => (Array.isArray(r) ? r : [r]));
    });
    return out;
  }

  /** CSV/TSV 转二维数组 */
  function delimToRows(text, delim) {
    const rows = [];
    let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === delim) { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (c !== '\r') cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  /** 统一入口：添加文件到工作台 */
  async function addFile(file, opts) {
    opts = opts || {};
    const path = (opts.path || file.name || ('file-' + Date.now())).replace(/\\/g, '/');
    const kind = classify(path, file.type);
    const rec = {
      path, name: path.split('/').pop(), size: file.size,
      type: file.type || '', kind, content: null, sheets: null, dataUrl: null,
      handle: opts.handle || null, agentMade: !!opts.agentMade, addedAt: Date.now()
    };
    try {
      if (kind === 'spreadsheet') {
        const buf = new Uint8Array(await file.arrayBuffer());
        rec.sheets = parseSheet(buf, path);
        const sn = Object.keys(rec.sheets)[0] || '';
        rec.content = (rec.sheets[sn] || []).map(r => r.join(',')).join('\n');
        rec.sheetNames = Object.keys(rec.sheets);
      } else if (kind === 'image') {
        rec.dataUrl = await readAsDataURL(file);
        rec.content = null;
      } else if (kind === 'text') {
        rec.content = await readAsText(file);
        if (/(csv|tsv)$/.test(extOf(path))) {
          rec.sheets = { Sheet1: delimToRows(rec.content, extOf(path) === 'tsv' ? '\t' : ',') };
          rec.sheetNames = ['Sheet1'];
        }
      } else {
        rec.content = '[二进制文件，无法以文本读取] ' + fmtSize(file.size);
      }
    } catch (e) {
      rec.content = '[解析失败] ' + (e && e.message ? e.message : String(e));
      rec.kind = 'text';
    }
    files.set(path, rec);
    return rec;
  }

  function addTextFile(path, content, agentMade) {
    const rec = {
      path, name: path.split('/').pop(), size: content.length, type: 'text/plain',
      kind: 'text', content, sheets: null, dataUrl: null, handle: null,
      agentMade: !!agentMade, addedAt: Date.now()
    };
    if (/(csv|tsv)$/.test(extOf(path))) {
      rec.sheets = { Sheet1: delimToRows(content, extOf(path) === 'tsv' ? '\t' : ',') };
      rec.sheetNames = ['Sheet1'];
    }
    files.set(path, rec);
    return rec;
  }

  function list() { return Array.from(files.values()); }
  function get(p) { return files.get(String(p).replace(/\\/g, '/')); }
  function remove(p) { return files.delete(String(p).replace(/\\/g, '/')); }
  function clear() { files.clear(); }

  function resolvePath(p) {
    p = String(p).replace(/\\/g, '/').replace(/^\.?\//, '');
    if (files.has(p)) return p;
    // 容错：忽略前缀目录 / 大小写
    const keys = Array.from(files.keys());
    const lc = p.toLowerCase();
    let hit = keys.find(k => k.toLowerCase() === lc);
    if (hit) return hit;
    hit = keys.find(k => k.toLowerCase().endsWith('/' + lc) || k.toLowerCase().endsWith(lc));
    return hit || null;
  }

  /* ---------------- JS 沙箱 ---------------- */
  const WORKER_SRC = `
    // 屏蔽网络能力：Worker 默认有 fetch，会让"沙箱无网络"的约定失真，
    // 也可能让模型写出依赖网络却静默失败的代码。这里显式禁用，行为与文档一致。
    try {
      self.fetch = undefined;
      self.XMLHttpRequest = undefined;
      self.WebSocket = undefined;
      self.EventSource = undefined;
      self.importScripts = undefined;
    } catch (_) {}

    self.onmessage = function (e) {
      var d = e.data, logs = [];
      function fmt(v){
        if (typeof v === 'string') return v;
        if (v instanceof Error) return v.name + ': ' + v.message;
        try { return JSON.stringify(v, null, 2); } catch (_) { return String(v); }
      }
      var console = {
        log:  function(){ logs.push(Array.prototype.map.call(arguments, fmt).join(' ')); },
        info: function(){ logs.push(Array.prototype.map.call(arguments, fmt).join(' ')); },
        warn: function(){ logs.push('[warn] ' + Array.prototype.map.call(arguments, fmt).join(' ')); },
        error:function(){ logs.push('[error] ' + Array.prototype.map.call(arguments, fmt).join(' ')); }
      };
      var FS = {
        list:  function(){ return d.files.map(function(f){ return f.path; }); },
        has:   function(p){ return !!d.map[p]; },
        read:  function(p){ var f=d.map[p]; if(!f) throw new Error('文件不存在: '+p);
                            if (f.content!=null) return f.content;
                            if (f.sheets) return JSON.stringify(f.sheets);
                            return null; },
        rows:  function(p, sheet){ var f=d.map[p]; if(!f||!f.sheets) return null;
                            var s = sheet || Object.keys(f.sheets)[0]; return f.sheets[s]||null; },
        sheets:function(p){ var f=d.map[p]; return f&&f.sheets ? Object.keys(f.sheets) : []; },
        info:  function(){ return d.files.map(function(f){ return {path:f.path,size:f.size,kind:f.kind}; }); },
        write: function(p,c){ self.postMessage({type:'write', path:p, content:String(c)}); }
      };
      var out;
      try {
        var fn = new Function('FS','console','files','XLSX','lodash', d.code);
        out = fn(FS, console, d.files, self.XLSX || null, null);
      } catch (err) {
        self.postMessage({type:'done', ok:false, logs:logs, error:(err&&err.message)||String(err)});
        return;
      }
      self.postMessage({type:'done', ok:true, logs:logs, result: out===undefined ? '' : fmt(out)});
    };
  `;

  function runJS(code, hooks) {
    return new Promise((resolve) => {
      let blobURL, w, done = false;
      const finish = (payload) => {
        if (done) return; done = true;
        clearTimeout(timer);
        try { w && w.terminate(); } catch (_) {}
        try { blobURL && URL.revokeObjectURL(blobURL); } catch (_) {}
        resolve(payload);
      };
      const timer = setTimeout(() => finish({ ok: false, error: '执行超时（>' + (WORKER_TIMEOUT / 1000) + 's），已终止。请优化代码或分批处理。', logs: [] }), WORKER_TIMEOUT);
      try {
        blobURL = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'application/javascript' }));
        w = new Worker(blobURL);
        w.onerror = (e) => finish({ ok: false, error: 'Worker 错误: ' + (e.message || 'unknown'), logs: [] });
        w.onmessage = (e) => {
          const d = e.data;
          if (d.type === 'write') {
            addTextFile(d.path, d.content, true);
            hooks && hooks.onFileChange && hooks.onFileChange();
            return;
          }
          if (d.type === 'done') finish({ ok: d.ok, logs: d.logs || [], result: d.result, error: d.error });
        };
        const plain = list().map(f => ({ path: f.path, size: f.size, kind: f.kind, content: f.content, sheets: f.sheets }));
        const map = {};
        plain.forEach(f => { map[f.path] = f; });
        w.postMessage({ code, files: plain, map });
      } catch (e) {
        finish({ ok: false, error: '无法创建沙箱: ' + (e.message || e), logs: [] });
      }
    });
  }

  /* ---------------- 工具 Schema ---------------- */
  const SCHEMA = [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: '列出当前文件工作台中的所有文件（含路径、大小、类型）。需要了解有哪些文件可用时调用。',
        parameters: { type: 'object', properties: {}, required: [] }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取文件内容。文本文件按行返回；Excel/CSV 返回指定工作表的行数据（默认前 200 行）。文件较大时可用 start_line/end_line 分段读取。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径，可用 list_files 查看' },
            start_line: { type: 'integer', description: '起始行号（从 1 开始），可选' },
            end_line: { type: 'integer', description: '结束行号，可选' },
            sheet: { type: 'string', description: 'Excel 工作表名，可选，默认第一个' },
            max_rows: { type: 'integer', description: '表格最多返回行数，默认 200' }
          },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: '在所有文本文件（或指定文件）中搜索关键词或正则表达式，返回匹配行及行号。用于在大量文件中定位信息。',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: '搜索关键词或正则表达式' },
            path: { type: 'string', description: '限定在某个文件内搜索，可选' },
            max_results: { type: 'integer', description: '最多返回多少条匹配，默认 40' }
          },
          required: ['pattern']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'run_javascript',
        description: '在浏览器沙箱（Web Worker）中执行 JavaScript 代码，用于处理和分析数据、计算、文本转换、统计等。可访问 FS 对象读取文件：FS.list() 列文件、FS.read(path) 读全文、FS.rows(path,sheet) 取表格二维数组、FS.sheets(path) 取工作表名、FS.write(path,content) 写文件。用 console.log 输出中间结果，用 return 或最后一个表达式返回值。注意：沙箱内无 DOM、无网络请求。',
        parameters: {
          type: 'object',
          properties: { code: { type: 'string', description: '要执行的 JavaScript 代码' } },
          required: ['code']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: '在工作台中创建或覆盖一个文件（纯文本）。用于保存分析结果、生成报告、导出数据。之后可用 download_file 让用户下载。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件名或路径，如 report.md' },
            content: { type: 'string', description: '文件内容' }
          },
          required: ['path', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'download_file',
        description: '触发浏览器下载工作台中的某个文件到用户电脑。生成成果后调用它交付给用户。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '要下载的文件路径' } },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'render_chart',
        description: '用 ECharts 渲染一张图表展示给用户（折线/柱状/饼图/散点）。分析出数据结论后用此工具可视化，用户能直接在对话里看到图。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '图表标题' },
            chart_type: { type: 'string', enum: ['line', 'bar', 'pie', 'scatter'], description: '图表类型' },
            categories: { type: 'array', items: { type: 'string' }, description: 'X 轴分类标签（pie 时为各扇区名称）' },
            series: {
              type: 'array',
              description: '数据系列。pie 类型只取第一项。',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '系列名称' },
                  data: { type: 'array', description: '数值数组' },
                  type: { type: 'string', description: '可选，覆盖 chart_type' }
                },
                required: ['name', 'data']
              }
            },
            x_label: { type: 'string', description: 'X 轴名称，可选' },
            y_label: { type: 'string', description: 'Y 轴名称，可选' }
          },
          required: ['title', 'chart_type', 'categories', 'series']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'delete_file',
        description: '从工作台删除一个文件。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '文件路径' } },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'fetch_url',
        description: '抓取一个网页的正文内容。注意：受浏览器跨域(CORS)限制，很多网站会失败；失败时请改用其他方式或告知用户。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整 URL，含 http(s)://' },
            max_chars: { type: 'integer', description: '最多返回字符数，默认 6000' }
          },
          required: ['url']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_current_time',
        description: '获取当前日期和时间，以及时区信息。',
        parameters: { type: 'object', properties: {}, required: [] }
      }
    }
  ];

  /* ---------------- 执行器 ---------------- */
  function truncate(s, max) {
    s = String(s == null ? '' : s);
    if (s.length <= (max || MAX_RESULT)) return s;
    return s.slice(0, max || MAX_RESULT) + '\n\n……（结果过长已截断，共 ' + s.length + ' 字符）';
  }

  const Executor = {
    list_files: function () {
      const all = list();
      if (!all.length) return '工作台为空。请让用户通过左侧面板上传文件，或点击"授权文件夹"授予目录访问权。';
      const lines = all.map(f =>
        `- ${f.path}  [${f.kind}] ${fmtSize(f.size)}${f.sheets ? ' 工作表: ' + Object.keys(f.sheets).join(' | ') : ''}${f.agentMade ? ' (AI生成)' : ''}`
      );
      return '共 ' + all.length + ' 个文件：\n' + truncate(lines.join('\n'));
    },

    read_file: function (a) {
      const rp = resolvePath(a.path);
      if (!rp) return '找不到文件: ' + a.path + '\n可用文件: ' + (list().map(f => f.path).join(', ') || '（空）');
      const f = get(rp);

      if (f.kind === 'image') return '[图片文件] ' + f.path + '（' + fmtSize(f.size) + '）。当前模型若为多模态视觉模型，用户可直接把图片作为附件发送以获得识别；纯文本模型无法解析图片内容。';

      if (f.kind === 'spreadsheet' || f.sheets) {
        const names = Object.keys(f.sheets || {});
        if (!names.length) return '表格无工作表。';
        let sn = a.sheet || names[0];
        if (names.indexOf(sn) < 0) sn = names[0];
        const rows = f.sheets[sn] || [];
        const maxR = Math.min(a.max_rows || 200, rows.length);
        const head = ['工作表: ' + sn + '（共 ' + names.length + ' 个: ' + names.join(' | ') + '）',
                      '总行数: ' + rows.length + '，下面显示前 ' + maxR + ' 行：'];
        const body = rows.slice(0, maxR).map((r, i) => (i + 1) + ': ' + r.join(' | '));
        return truncate(head.concat(body).join('\n'));
      }

      if (f.kind !== 'text' || f.content == null) return '该文件不是文本类型，无法读取内容：' + f.path + '（' + f.kind + '）';

      const all = f.content.split('\n');
      let s = Math.max(1, a.start_line || 1);
      let e = Math.min(all.length, a.end_line || (a.start_line ? s + MAX_LINES - 1 : MAX_LINES));
      const slice = all.slice(s - 1, e);
      const head = '文件: ' + f.path + '（共 ' + all.length + ' 行，' + fmtSize(f.size) + '）';
      const range = (s > 1 || e < all.length) ? '显示第 ' + s + '-' + e + ' 行：' : '';
      const body = slice.map((l, i) => String(s + i).padStart(5, ' ') + ' | ' + l);
      return truncate([head, range].filter(Boolean).concat(body).join('\n'));
    },

    search_files: function (a) {
      let re;
      try { re = new RegExp(a.pattern, 'gi'); }
      catch (e) { return '正则表达式无效: ' + e.message; }
      const maxN = a.max_results || 40;
      let targets = list().filter(f => f.kind === 'text' && f.content != null);
      if (a.path) {
        const rp = resolvePath(a.path);
        if (!rp) return '找不到文件: ' + a.path;
        targets = [get(rp)];
      }
      if (!targets.length) return '没有可搜索的文本文件。';
      const hits = [];
      for (const f of targets) {
        const lines = (f.content || '').split('\n');
        for (let i = 0; i < lines.length && hits.length < maxN; i++) {
          re.lastIndex = 0;
          if (re.test(lines[i])) hits.push(f.path + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 300));
        }
        if (hits.length >= maxN) break;
      }
      if (!hits.length) return '未找到匹配 "' + a.pattern + '" 的内容。';
      return '找到 ' + hits.length + (hits.length >= maxN ? '+(已截断)' : '') + ' 处匹配：\n' + truncate(hits.join('\n'));
    },

    run_javascript: async function (a, hooks) {
      const r = await runJS(a.code, hooks);
      const parts = [];
      if (r.logs && r.logs.length) parts.push('[console 输出]\n' + r.logs.join('\n'));
      if (r.ok) {
        if (r.result !== '' && r.result != null) parts.push('[返回值]\n' + r.result);
        if (!parts.length) parts.push('[执行完成，无输出]');
        return truncate(parts.join('\n\n'));
      }
      return '❌ 执行失败: ' + r.error + (parts.length ? '\n\n' + parts.join('\n\n') : '');
    },

    write_file: function (a, hooks) {
      const p = String(a.path).replace(/\\/g, '/').replace(/^\.?\//, '');
      const rec = addTextFile(p, String(a.content), true);
      hooks && hooks.onFileChange && hooks.onFileChange();
      return '✅ 已写入文件: ' + p + '（' + fmtSize(rec.size) + '）。用户可在左侧文件面板查看，或调用 download_file 下载。';
    },

    download_file: function (a, hooks) {
      const rp = resolvePath(a.path);
      if (!rp) return '找不到文件: ' + a.path;
      const f = get(rp);
      if (!f || f.content == null) return '该文件无文本内容，无法下载: ' + a.path;
      if (hooks && hooks.onDownload) hooks.onDownload(f);
      else {
        const blob = new Blob([f.content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const el = document.createElement('a');
        el.href = url; el.download = f.name; document.body.appendChild(el); el.click();
        document.body.removeChild(el); setTimeout(() => URL.revokeObjectURL(url), 1500);
      }
      return '✅ 已触发下载: ' + f.name;
    },

    render_chart: function (a, hooks) {
      if (!global.echarts) return '图表库未加载，无法渲染。';
      if (hooks && hooks.onChart) {
        hooks.onChart(a);
        return '✅ 图表「' + a.title + '」已在对话中渲染给用户。';
      }
      return '图表渲染回调不可用。';
    },

    delete_file: function (a, hooks) {
      const rp = resolvePath(a.path);
      if (!rp) return '找不到文件: ' + a.path;
      remove(rp);
      hooks && hooks.onFileChange && hooks.onFileChange();
      return '✅ 已删除: ' + rp;
    },

    fetch_url: async function (a) {
      const max = a.max_chars || 6000;
      const url = String(a.url);
      if (!/^https?:\/\//i.test(url)) return 'URL 必须以 http:// 或 https:// 开头。';
      // 未配置代理则直连（多数站点会被浏览器 CORS 拦截）
      const target = corsProxy
        ? corsProxy.replace(/\/$/, '') + (corsProxy.indexOf('?') >= 0 ? '&' : '?') + 'url=' + encodeURIComponent(url)
        : url;
      try {
        const resp = await fetch(target, { headers: { 'Accept': 'text/html,application/json,*/*' } });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        let text = await resp.text();
        // 粗暴去标签
        text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
                   .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
                   .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ')
                   .replace(/\n\s*\n\s*\n/g, '\n\n').trim();
        return truncate(text.slice(0, max), max);
      } catch (e) {
        return '❌ 抓取失败: ' + (e.message || e) + '\n这是浏览器跨域(CORS)限制导致的，纯前端无法绕过。解决方案：① 在设置里填写自建的 CORS 代理地址（推荐 Cloudflare Worker）；② 让用户把网页内容复制/另存为文件后上传。';
      }
    },

    get_current_time: function () {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
        p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
        '  星期' + '日一二三四五六'[d.getDay()] + '  时区 UTC' + (-d.getTimezoneOffset() / 60 >= 0 ? '+' : '') + (-d.getTimezoneOffset() / 60);
    }
  };

  /** CORS 代理前缀，形如 https://my-proxy.workers.dev/?url= ；留空则直连 */
  let corsProxy = '';

  /** 设置 CORS 代理（供 fetch_url 使用） */
  function setProxy(p) { corsProxy = String(p || '').trim(); }
  function getProxy() { return corsProxy; }

  async function execute(name, args, hooks) {
    const fn = Executor[name];
    if (!fn) return '❌ 未知工具: ' + name;
    try {
      const r = await fn(args || {}, hooks || {});
      return truncate(r);
    } catch (e) {
      return '❌ 工具 ' + name + ' 执行异常: ' + (e && e.message ? e.message : String(e));
    }
  }

  global.WA = global.WA || {};
  global.WA.Workbench = {
    files, list, get, remove, clear, addFile, addTextFile, resolvePath, fmtSize, extOf,
    TEXT_EXT, SHEET_EXT, IMG_EXT, classify
  };
  global.WA.Tools = { SCHEMA, execute, setProxy, getProxy, MAX_RESULT };
})(window);
