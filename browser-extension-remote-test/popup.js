/*
 * popup.js —— 主控制器
 *
 * 流程：
 *   1) 能力探测：getTargets → attach → Runtime.evaluate('1+1')
 *   2) 采集：探测成功走路径 A（debugger）；失败走路径 B（scripting，经 SW 中转）
 *   3) 展示：URL / 标题 / 编号元素列表 / 正文
 *   4) 交互验证：按序号 / selector / text:文字 点击或填写，并自动重新采集对照
 *
 * 纯本地：这里没有任何网络、WebSocket、native messaging 代码。
 */
(function () {
  'use strict';

  const $ = function (id) { return document.getElementById(id); };
  const state = { tabId: null, path: null, attached: false, snapshot: null };

  function msg(e) { return String((e && e.message) || e); }
  function esc(v) { return v == null ? '' : String(v); }

  function setEnv(text, badgeText, kind) {
    $('envSteps').textContent = text;
    if (badgeText !== undefined) {
      $('envBadge').textContent = badgeText;
      $('envBadge').className = 'badge ' + (kind || '');
    }
  }

  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.display = 'none'; }, 2200);
  }

  // ---------- ① 能力探测 ----------
  async function probeDebugger(tabId) {
    const steps = [];

    if (!window.chrome || !chrome.debugger) {
      return {
        available: false, attached: false,
        steps: ['chrome.debugger 不存在（当前不在扩展环境中）'],
        error: 'chrome.debugger 不存在'
      };
    }

    try {
      const targets = await chrome.debugger.getTargets();
      steps.push('getTargets() ✅ 返回 ' + (targets ? targets.length : 0) + ' 个目标');
    } catch (e) {
      steps.push('getTargets() ❌ ' + msg(e));
      return { available: false, attached: false, steps: steps, error: msg(e) };
    }

    try {
      await chrome.debugger.attach({ tabId: tabId }, '1.3');
      steps.push('attach(tabId=' + tabId + ') ✅');
    } catch (e) {
      steps.push('attach() ❌ ' + msg(e));
      return { available: false, attached: false, steps: steps, error: msg(e) };
    }

    try {
      const r = await chrome.debugger.sendCommand(
        { tabId: tabId }, 'Runtime.evaluate', { expression: '1+1', returnByValue: true }
      );
      const value = r && r.result && r.result.value;
      steps.push('Runtime.evaluate("1+1") → ' + JSON.stringify(value));
      if (value === 2) return { available: true, attached: true, steps: steps };
      throw new Error('返回值不是 2：' + JSON.stringify(r));
    } catch (e) {
      steps.push('Runtime.evaluate ❌ ' + msg(e));
      await detachSafe(tabId);
      return { available: false, attached: false, steps: steps, error: msg(e) };
    }
  }

  async function detachSafe(tabId) {
    state.attached = false;
    try { await chrome.debugger.detach({ tabId: tabId }); } catch (e) {}
  }

  // ---------- 路径 A：chrome.debugger ----------
  async function collectA(tabId) {
    const expression = '(' + collectPageText.toString() + ')()';
    const r = await chrome.debugger.sendCommand(
      { tabId: tabId }, 'Runtime.evaluate',
      { expression: expression, returnByValue: true, awaitPromise: true }
    );
    if (r && r.exceptionDetails) {
      throw new Error('页面脚本异常：' + (r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)));
    }
    if (!r || !r.result || !r.result.value) throw new Error('Runtime.evaluate 未返回数据');
    return r.result.value;
  }

  async function callPageA(tabId, selector, action, value) {
    const args = [selector, action, value == null ? '' : String(value)]
      .map(function (x) { return JSON.stringify(x); }).join(',');
    const expression = '(' + operateInPage.toString() + ')(' + args + ')';
    const r = await chrome.debugger.sendCommand(
      { tabId: tabId }, 'Runtime.evaluate',
      { expression: expression, returnByValue: true, awaitPromise: true }
    );
    if (r && r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面脚本异常');
    return r && r.result ? r.result.value : null;
  }

  async function operateA(tabId, selector, action, value) {
    if (action === 'click') {
      const loc = await callPageA(tabId, selector, 'locate', '');
      if (!loc || !loc.ok) return loc || { ok: false, error: '定位失败' };
      const x = loc.rect.cx;
      const y = loc.rect.cy;
      const base = { x: x, y: y, button: 'left', buttons: 1, clickCount: 1 };
      try {
        await chrome.debugger.sendCommand({ tabId: tabId }, 'Input.dispatchMouseEvent', Object.assign({ type: 'mouseMoved' }, base));
        await chrome.debugger.sendCommand({ tabId: tabId }, 'Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed' }, base));
        await chrome.debugger.sendCommand({ tabId: tabId }, 'Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased' }, base));
        return {
          ok: true,
          note: 'Input.dispatchMouseEvent 点击于 (' + Math.round(x) + ',' + Math.round(y) + ')',
          via: 'Input API'
        };
      } catch (e) {
        const fallback = await callPageA(tabId, selector, 'click', '');
        fallback.note = 'Input API 失败，已回退 element.click()：' + msg(e);
        return fallback;
      }
    }

    if (action === 'fill') {
      const f = await callPageA(tabId, selector, 'focus', '');
      if (!f || !f.ok) return f || { ok: false, error: '定位失败' };
      const t = f.type || '';
      if (t === 'checkbox' || t === 'radio') {
        return await callPageA(tabId, selector, 'fill', value);
      }
      try {
        await chrome.debugger.sendCommand({ tabId: tabId }, 'Input.insertText', { text: String(value) });
        return { ok: true, note: 'Input.insertText 输入：' + value, via: 'Input API' };
      } catch (e) {
        const fallback = await callPageA(tabId, selector, 'fill', value);
        fallback.note = 'Input API 失败，已回退脚本赋值：' + msg(e);
        return fallback;
      }
    }

    return await callPageA(tabId, selector, action, value);
  }

  // ---------- 路径 B：scripting（经 service worker 中转） ----------
  function sendToSW(payload) {
    return new Promise(function (resolve, reject) {
      if (!window.chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
        reject(new Error('chrome.runtime.sendMessage 不可用'));
        return;
      }
      chrome.runtime.sendMessage(payload, function (res) {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(res);
      });
    });
  }

  async function collectB(tabId) {
    const res = await sendToSW({ type: 'collectB', tabId: tabId });
    if (!res || !res.ok) throw new Error((res && res.error) || '采集失败');
    return res.data;
  }

  async function operateB(tabId, selector, action, value) {
    const res = await sendToSW({
      type: 'operateB', tabId: tabId, selector: selector, action: action, value: value
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '操作失败');
    return res.data;
  }

  // ---------- 渲染 ----------
  function renderSnapshot(snap, path) {
    if (!snap) throw new Error('采集结果为空');
    state.snapshot = snap;
    state.path = path;

    $('pathBadge').textContent = '路径 ' + path + (path === 'A' ? '（debugger）' : '（scripting 降级）');
    $('pathBadge').className = 'badge path';
    $('countBadge').textContent = (snap.count != null ? snap.count : (snap.elements ? snap.elements.length : 0)) + ' 个';

    const lines = [
      'URL：' + esc(snap.url),
      '标题：' + esc(snap.title),
      '元素数：' + (snap.count != null ? snap.count : 0)
    ];
    $('meta').textContent = lines.join('\n');
    $('elements').textContent = (snap.elements && snap.elements.length)
      ? snap.elements.join('\n') : '（未发现可交互元素）';
    $('bodyText').textContent = snap.bodyText || '（无正文）';
  }

  function renderError(err) {
    $('meta').textContent = '采集失败：' + msg(err);
    $('elements').textContent = '（无数据）';
    $('bodyText').textContent = '';
  }

  // ---------- 主流程 ----------
  async function run() {
    setEnv('正在检测 chrome.debugger …', '检测中', '');

    if (!window.chrome || !chrome.tabs || !chrome.tabs.query) {
      setEnv('当前不在扩展环境中。\n请用手机 Edge Canary 打开本扩展的 popup 运行。', '非扩展环境', 'bad');
      $('meta').textContent = '—';
      $('elements').textContent = '—';
      $('bodyText').textContent = '—';
      return;
    }

    let tab;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = tabs && tabs[0];
      if (!tab || tab.id == null) throw new Error('找不到活动标签页');
      state.tabId = tab.id;
    } catch (e) {
      setEnv('获取标签页失败：' + msg(e), '失败', 'bad');
      renderError(e);
      return;
    }

    const probe = await probeDebugger(state.tabId);
    setEnv(
      probe.steps.join('\n'),
      probe.available ? 'debugger 可用' : 'debugger 不可用',
      probe.available ? 'ok' : 'bad'
    );
    state.attached = probe.attached;

    try {
      if (probe.available) {
        renderSnapshot(await collectA(state.tabId), 'A');
      } else {
        renderSnapshot(await collectB(state.tabId), 'B');
      }
    } catch (e) {
      renderError(e);
      toast('采集失败，详情见「页面信息」');
    }
  }

  // ---------- 交互验证 ----------
  async function doOperate() {
    const raw = ($('opTarget').value || '').trim();
    const action = $('opAction').value;
    const value = $('opValue').value || '';
    $('opResult').textContent = '执行中…';

    if (!raw) {
      $('opResult').textContent = '请先填写目标（序号 / selector / text:文字）';
      return;
    }

    let selector = raw;
    if (/^\d+$/.test(raw) && state.snapshot && state.snapshot.items) {
      const item = state.snapshot.items.find(function (i) { return i.n === Number(raw); });
      if (!item) {
        $('opResult').textContent = '序号 ' + raw + ' 不存在，请先重新采集';
        return;
      }
      selector = item.selector;
    }

    if (state.tabId == null) {
      $('opResult').textContent = '尚未获取标签页，请先「重新采集」';
      return;
    }

    try {
      const res = state.path === 'A'
        ? await operateA(state.tabId, selector, action, value)
        : await operateB(state.tabId, selector, action, value);

      if (!res || !res.ok) {
        $('opResult').textContent = '❌ 失败：' + ((res && res.error) || '未知错误');
        return;
      }

      const lines = [
        '✅ 成功（路径 ' + state.path + '）',
        '目标：' + selector,
        '操作：' + action,
        res.via ? '方式：' + res.via : '',
        res.note || ''
      ].filter(Boolean);
      $('opResult').textContent = lines.join('\n');

      // 操作后自动重新采集，用文本变化验证操作是否真的生效
      try {
        const snap = state.path === 'A'
          ? await collectA(state.tabId)
          : await collectB(state.tabId);
        renderSnapshot(snap, state.path);
        $('opResult').textContent += '\n\n（已自动重新采集，对照上方文本确认变化）';
      } catch (e) {}
    } catch (e) {
      $('opResult').textContent = '❌ 失败：' + msg(e);
    }
  }

  // ---------- 复制全部（方便手机记录测试结果） ----------
  async function copyAll() {
    const parts = [
      '【环境探测】\n' + $('envSteps').textContent,
      '【采集路径】\n' + $('pathBadge').textContent,
      '【页面信息】\n' + $('meta').textContent,
      '【元素列表】\n' + $('elements').textContent,
      '【正文】\n' + $('bodyText').textContent,
      '【交互结果】\n' + $('opResult').textContent
    ];
    const text = parts.join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制到剪贴板');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('已复制'); }
      catch (e2) { toast('复制失败，请长按文本手动复制'); }
      document.body.removeChild(ta);
    }
  }

  // ---------- 远程连接 ----------
  function sendMsg(payload) {
    return new Promise(function (resolve, reject) {
      chrome.runtime.sendMessage(payload, function (res) {
        if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
        resolve(res);
      });
    });
  }

  async function refreshRemoteStatus() {
    try {
      var res = await sendMsg({ type: 'remoteStatus' });
      var b = $('remoteBadge');
      if (res && res.connected) {
        b.textContent = '已连接 ' + (res.server || '');
        b.className = 'badge ok';
      } else {
        b.textContent = '未连接';
        b.className = 'badge';
      }
      if (res && res.server) $('remoteServer').value = res.server;
      if (res && res.codeSet) $('remoteCode').placeholder = '已保存配对码（留空则用旧值）';
    } catch (e) {}
  }

  async function remoteConnect() {
    var server = ($('remoteServer').value || '').trim();
    var code = ($('remoteCode').value || '').trim();
    if (!server) { toast('请填服务器地址'); return; }
    $('remoteBadge').textContent = '连接中…';
    $('remoteBadge').className = 'badge';
    try {
      // 留空配对码时用已保存的
      var res = await sendMsg({ type: 'remoteConnect', server: server, code: code });
      if (!res || !res.ok) throw new Error((res && res.error) || '连接失败');
      toast('远程连接成功');
      await refreshRemoteStatus();
    } catch (e) {
      $('remoteBadge').textContent = '连接失败';
      $('remoteBadge').className = 'badge bad';
      toast('连接失败：' + msg(e));
    }
  }

  async function remoteDisconnect() {
    try { await sendMsg({ type: 'remoteDisconnect' }); } catch (e) {}
    await refreshRemoteStatus();
  }

  // ---------- 绑定 ----------
  $('btnRefresh').addEventListener('click', run);
  $('btnRemoteConnect').addEventListener('click', remoteConnect);
  $('btnRemoteDisconnect').addEventListener('click', remoteDisconnect);
  refreshRemoteStatus();
  $('btnCopy').addEventListener('click', copyAll);
  $('btnOperate').addEventListener('click', doOperate);

  // popup 关闭时 detach，避免标签页一直显示"正在被调试"
  window.addEventListener('pagehide', function () {
    if (state.attached && state.tabId != null && window.chrome && chrome.debugger) {
      try { chrome.debugger.detach({ tabId: state.tabId }); } catch (e) {}
    }
  });

  run();
})();
