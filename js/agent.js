/* ===== Agent 引擎：流式对话 + 工具调用循环 ===== */
(function (global) {
  'use strict';

  const WA = global.WA;

  function cfg() { return WA.Config.get(); }

  function endpoint(path) {
    return cfg().baseUrl.replace(/\/+$/, '') + path;
  }

  /* ---------- 系统提示词 ---------- */
  function buildSystem() {
    const files = WA.Workbench.list();
    let fileInfo = '（工作台暂无文件）';
    if (files.length) {
      fileInfo = files.map(f => {
        let s = '- ' + f.path + ' [' + f.kind + ', ' + WA.Workbench.fmtSize(f.size) + ']';
        if (f.sheets) s += ' 工作表: ' + Object.keys(f.sheets).join(' / ');
        return s;
      }).join('\n');
    }
    const d = new Date();
    return `你是一个运行在浏览器中的 AI Agent（WebAgent），具备自主调用工具完成任务的能力。

## 当前环境
- 当前时间：${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}
- 运行环境：用户浏览器（纯前端，无服务器、无 shell）

## 文件工作台（用户已提供的文件）
${fileInfo}

## 工作方式
1. 收到任务后先判断是否需要工具。**需要查看/处理文件时，必须先调 list_files 或直接 read_file，不要凭空猜测文件内容。**
2. 数据分析优先用 run_javascript：它有 FS.read(path)、FS.rows(path, sheet) 可读取表格二维数组，比逐行阅读高效得多。
3. 可以连续调用多个工具，逐步推进，直到信息足够。
4. 得到足够信息后，用自然语言给出清晰、有洞察的结论，而不是罗列工具输出。
5. 生成报告/数据成果时，用 write_file 保存，并调用 download_file 让用户下载。
6. 涉及趋势、对比、占比的数据，用 render_chart 画图，用户能直接看到。

## 重要约束
- **绝对不要编造文件内容**。没读到就说没读到。
- run_javascript 沙箱内没有 DOM 和网络，只能做纯计算；不要在其中写 fetch、document。
- fetch_url 常因跨域失败，失败不要反复重试，直接告诉用户原因并给出替代方案。
- 文件很大时分段读取（start_line/end_line），不要一次性全读。
- 用中文回复，除非用户使用其他语言。`;
  }

  /* ---------- HTTP 请求（带重试） ---------- */
  async function request(path, body, opts) {
    opts = opts || {};
    const c = cfg();
    const maxRetry = opts.retry == null ? 2 : opts.retry;
    let lastErr = null;

    for (let attempt = 0; attempt <= maxRetry; attempt++) {
      if (opts.signal && opts.signal.aborted) throw new DOMException('aborted', 'AbortError');
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), c.timeoutMs || 180000);
        const onAbort = () => ctrl.abort();
        if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

        const resp = await fetch(endpoint(path), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + (c.apiKey || 'sk-placeholder')
          },
          body: JSON.stringify(body),
          signal: ctrl.signal
        });
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);

        const text = await resp.text();
        let data;
        try { data = JSON.parse(text); }
        catch (_) {
          throw new Error('响应不是合法 JSON（HTTP ' + resp.status + '）: ' + text.slice(0, 220));
        }
        if (!resp.ok) {
          const msg = (data.error && (data.error.message || data.error.code)) || ('HTTP ' + resp.status);
          const err = new Error(msg);
          err.status = resp.status;
          err.payload = data;
          throw err;
        }
        return data;
      } catch (e) {
        if (e.name === 'AbortError') {
          if (opts.signal && opts.signal.aborted) throw new DOMException('aborted', 'AbortError');
          lastErr = new Error('请求超时');
        } else {
          lastErr = e;
        }
        // 429 / 5xx 退避重试
        const st = e.status;
        if ((st === 429 || st >= 500) && attempt < maxRetry) {
          await new Promise(r => setTimeout(r, 1200 * (attempt + 1)));
          continue;
        }
        if (attempt < maxRetry && !st) {  // 网络错误也重试一次
          await new Promise(r => setTimeout(r, 900 * (attempt + 1)));
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr || new Error('请求失败');
  }

  /* ---------- 流式请求：边解析边回调 ---------- */
  async function streamChat(body, onDelta, signal) {
    const c = cfg();
    const url = endpoint('/chat/completions');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), c.timeoutMs || 180000);
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + (c.apiKey || 'sk-placeholder'),
          'Accept': 'text/event-stream'
        },
        body: JSON.stringify(Object.assign({}, body, { stream: true })),
        signal: ctrl.signal
      });
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError' && signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
      throw e;
    }

    if (!resp.ok) {
      clearTimeout(timer);
      const t = await resp.text();
      let msg = 'HTTP ' + resp.status;
      try { const j = JSON.parse(t); msg = (j.error && (j.error.message || j.error.code)) || msg; } catch (_) { msg += ': ' + t.slice(0, 200); }
      const err = new Error(msg); err.status = resp.status; throw err;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';

    // 累积状态
    const state = { content: '', reasoning: '', toolAcc: new Map(), finish: null, usage: null };

    const flush = () => {
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { state.finish = 'stop'; continue; }
        let j;
        try { j = JSON.parse(payload); } catch (_) { continue; }
        if (j.usage) state.usage = j.usage;
        const ch = (j.choices && j.choices[0]) || {};
        const d = ch.delta || {};
        if (ch.message) {  // 部分实现首帧返回完整 message
          if (ch.message.content) { state.content += ch.message.content; onDelta && onDelta({ content: ch.message.content }); }
        }
        if (typeof d.content === 'string' && d.content) {
          state.content += d.content;
          onDelta && onDelta({ content: d.content });
        }
        if (d.reasoning_content) {
          state.reasoning += d.reasoning_content;
          onDelta && onDelta({ reasoning: d.reasoning_content });
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const i = tc.index == null ? 0 : tc.index;
            let acc = state.toolAcc.get(i);
            if (!acc) { acc = { id: '', name: '', args: '' }; state.toolAcc.set(i, acc); }
            if (tc.id) acc.id = tc.id;
            if (tc.function && tc.function.name) acc.name += tc.function.name;
            if (tc.function && tc.function.arguments) acc.args += tc.function.arguments;
          }
        }
        // 旧版 function_call 兼容
        if (d.function_call) {
          let acc = state.toolAcc.get(0);
          if (!acc) { acc = { id: 'fc_0', name: '', args: '' }; state.toolAcc.set(0, acc); }
          if (d.function_call.name) acc.name += d.function_call.name;
          if (d.function_call.arguments) acc.args += d.function_call.arguments;
        }
        if (ch.finish_reason) state.finish = ch.finish_reason;
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        flush();
        if (signal && signal.aborted) { try { reader.cancel(); } catch (_) {} break; }
      }
      if (buf.trim()) { buf += '\n'; flush(); }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { reader.cancel(); } catch (_) {}
    }

    // 整理 tool_calls
    const tool_calls = [];
    Array.from(state.toolAcc.keys()).sort((a, b) => a - b).forEach(i => {
      const acc = state.toolAcc.get(i);
      const name = (acc.name || '').trim();
      if (!name) return;
      let argsObj = {};
      if (acc.args.trim()) {
        try { argsObj = JSON.parse(acc.args); }
        catch (_) {
          // 尝试补全被截断的 JSON
          try { argsObj = JSON.parse(acc.args + '}'); } catch (__) { argsObj = { _raw: acc.args }; }
        }
      }
      tool_calls.push({ id: acc.id || ('call_' + i + '_' + Date.now()), type: 'function', function: { name, arguments: JSON.stringify(argsObj) } });
    });

    return {
      content: state.content,
      reasoning: state.reasoning,
      tool_calls: tool_calls.length ? tool_calls : null,
      finish_reason: state.finish,
      usage: state.usage
    };
  }

  /* ---------- 主循环 ---------- */
  /**
   * @param {Object} o
   *  o.messages   对话历史 [{role, content, ...}]
   *  o.onEvent    事件回调
   *  o.signal     AbortSignal
   *  o.useTools   是否启用工具
   */
  async function run(o) {
    const c = cfg();
    const onEvent = o.onEvent || function () {};
    const signal = o.signal;
    const messages = o.messages.slice();

    // 注入系统提示（含最新文件清单）
    if (!messages.length || messages[0].role !== 'system') {
      messages.unshift({ role: 'system', content: buildSystem() });
    } else {
      messages[0] = { role: 'system', content: buildSystem() };
    }

    const useTools = o.useTools !== false;
    const maxIter = Math.max(1, Math.min(30, c.maxIterations || 12));
    let finalText = '';
    let usedTools = false;
    let toolsDisabled = false;

    for (let iter = 1; iter <= maxIter; iter++) {
      if (signal && signal.aborted) break;

      const body = {
        model: c.model,
        messages,
        temperature: c.temperature,
        max_tokens: c.maxTokens,
        stream: true
      };
      if (useTools && !toolsDisabled) {
        body.tools = WA.Tools.SCHEMA;
        body.tool_choice = 'auto';
      }

      onEvent({ type: 'iteration', n: iter, max: maxIter });

      let res;
      try {
        res = await streamChat(body, (d) => {
          if (d.reasoning) onEvent({ type: 'reasoning', text: d.reasoning });
          else if (d.content) onEvent({ type: 'delta', text: d.content });
        }, signal);
      } catch (e) {
        if (e.name === 'AbortError') { onEvent({ type: 'aborted' }); return { text: finalText, aborted: true }; }

        // 模型不支持 tools → 关闭工具重试一次
        const m = String(e.message || '');
        if (!toolsDisabled && /tool|function_call|functions|unsupported|不支持/i.test(m) && /\b(400|404|422)\b/.test(String(e.status))) {
          toolsDisabled = true;
          onEvent({ type: 'notice', text: '该模型不支持工具调用，已切换为纯对话模式' });
          iter--; continue;
        }
        onEvent({ type: 'error', message: friendlyError(e) });
        return { text: finalText, error: friendlyError(e) };
      }

      if (signal && signal.aborted) { onEvent({ type: 'aborted' }); return { text: finalText, aborted: true }; }

      if (res.tool_calls && res.tool_calls.length) {
        usedTools = true;
        // assistant 消息（带 tool_calls）
        messages.push({
          role: 'assistant',
          content: res.content || '',
          tool_calls: res.tool_calls
        });
        onEvent({ type: 'assistant_toolcall', content: res.content });

        for (const tc of res.tool_calls) {
          if (signal && signal.aborted) break;
          let args = {};
          try { args = JSON.parse(tc.function.arguments || '{}'); } catch (_) { args = {}; }

          onEvent({ type: 'tool_start', id: tc.id, name: tc.function.name, args });

          const result = await WA.Tools.execute(tc.function.name, args, {
            onChart: (cfgObj) => onEvent({ type: 'chart', config: cfgObj }),
            onFileChange: () => onEvent({ type: 'files_changed' }),
            onDownload: (f) => onEvent({ type: 'download', file: f })
          });

          onEvent({ type: 'tool_end', id: tc.id, name: tc.function.name, args, result });
          messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
        }
        continue;
      }

      // 无工具调用 → 最终答案
      finalText = res.content || '';
      if (!finalText && !usedTools) finalText = '（模型返回了空内容，可能触发了内容过滤或输出被截断，请换个说法重试）';
      messages.push({ role: 'assistant', content: finalText });
      onEvent({ type: 'usage', usage: res.usage });
      return { text: finalText, messages, usage: res.usage, usedTools };
    }

    const tip = '（已达到最大推理轮数 ' + maxIter + '，任务可能未完成。可在设置中调高"最大工具轮数"后重试。）';
    finalText = (finalText || '') + tip;
    onEvent({ type: 'max_iter' });
    return { text: finalText, messages, usedTools };
  }

  function friendlyError(e) {
    let m = String((e && e.message) || e || '未知错误');
    const st = e && e.status;
    if (st === 401 || /invalid api key|unauthorized|不正确的密钥/i.test(m))
      return 'API Key 无效或已过期（HTTP 401）。请在设置中检查密钥。';
    if (st === 402 || /quota|insufficient|余额/i.test(m))
      return '账户额度不足（HTTP 402）。请充值或更换 API 服务。';
    if (st === 429)
      return '请求过于频繁或上游限流（HTTP 429）。请稍后重试，或在设置中换一个模型。';
    if (st === 404)
      return '接口或模型不存在（HTTP 404）。请检查 API 地址和模型名。';
    if (st === 400)
      return '请求参数有误（HTTP 400）：' + m;
    if (st >= 500)
      return '服务端错误（HTTP ' + st + '）：' + m;
    if (/Failed to fetch|NetworkError|Load failed/i.test(m))
      return '网络请求失败。请检查：① 网络是否连通 ② API 地址是否正确 ③ 该服务是否允许浏览器跨域访问（CORS）。';
    return m;
  }

  /** 拉取模型列表 */
  async function fetchModels() {
    const c = cfg();
    const resp = await fetch(endpoint('/models'), {
      headers: { 'Authorization': 'Bearer ' + (c.apiKey || 'sk-placeholder') }
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const j = await resp.json();
    const arr = (j.data || j.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean);
    return Array.from(new Set(arr)).sort();
  }

  global.WA.Agent = { run, fetchModels, friendlyError, buildSystem };
})(window);
