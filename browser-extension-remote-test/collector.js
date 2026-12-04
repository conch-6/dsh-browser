/*
 * collector.js —— 网页文本化核心逻辑（纯 DOM 操作，不依赖任何 chrome API）
 *
 * 【关键约束】这里的两个函数必须是"自包含"的：
 *   它们会被 chrome.scripting.executeScript({func}) 和 Runtime.evaluate 以源码
 *   序列化的方式注入到页面里执行，闭包外的变量不会被带过去。因此每个函数
 *   内部用到的所有辅助函数都定义在函数体内。
 *
 * 同一个文件被两处加载：
 *   - service worker：importScripts('collector.js')
 *   - popup 页面：<script src="collector.js"></script>
 */

function collectPageText() {
  const SELECTOR =
    'input, textarea, select, button, a[href], [role="button"], [role="searchbox"], [contenteditable="true"]';
  const out = [];
  let counter = 0;
  const seen = new Set();

  function norm(v) {
    return ((v || '').toString()).replace(/\s+/g, ' ').trim();
  }

  // 角色推断：优先 computedRole，否则按标签/type 兜底（手机端尤其重要）
  function roleOf(el) {
    if (el.computedRole) return el.computedRole;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'a' && el.getAttribute('href')) return 'link';
    if (tag === 'button' || el.getAttribute('role') === 'button') return 'button';
    if (tag === 'textarea' || el.getAttribute('contenteditable') === 'true') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      if (['submit', 'button', 'reset', 'image'].indexOf(t) !== -1) return 'button';
      if (t === 'hidden') return 'hidden';
      return 'textbox';
    }
    return el.getAttribute('role') || tag;
  }

  // 名字推断：computedName → aria-labelledby → aria-label/alt/title/placeholder
  //           → innerText/value → <label for=...>
  function nameOf(el, root) {
    if (el.computedName) return el.computedName;

    const getById = function (id) {
      try {
        return root.getElementById ? root.getElementById(id) : document.getElementById(id);
      } catch (e) {
        return document.getElementById(id);
      }
    };

    // 严格按提示词顺序：aria-label → aria-labelledby → alt → title → placeholder
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && norm(ariaLabel)) return norm(ariaLabel);

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const t = labelledBy.split(/\s+/).map(function (id) {
        const n = getById(id);
        if (!n) return '';
        return norm(n.innerText || n.value || n.getAttribute('aria-label'));
      }).filter(Boolean).join(' ');
      if (t) return t;
    }

    const attrs = ['alt', 'title', 'placeholder'];
    for (const key of attrs) {
      const v = el.getAttribute(key);
      if (v && norm(v)) return norm(v);
    }

    const text = norm(el.innerText || el.value || '');
    if (text) return text.slice(0, 120);

    if (el.id && root.querySelectorAll) {
      const labels = root.querySelectorAll('label');
      for (const l of labels) {
        if (l.getAttribute('for') === el.id && norm(l.innerText)) return norm(l.innerText);
      }
    }

    return '';
  }

  // 选择器推断：#id → 带 class 的 tag 路径 → tag:nth-child 路径，向上回溯直到唯一
  function selectorOf(el) {
    if (el.id) return '#' + el.id;

    function part(e) {
      const tag = (e.tagName || '').toLowerCase();
      let cls = '';
      try {
        cls = Array.from(e.classList || []).filter(function (c) {
          return !/^\d/.test(c) && /^[\w-]+$/.test(c);
        }).slice(0, 2).map(function (c) { return '.' + c; }).join('');
      } catch (e) {}
      return tag + cls;
    }

    let cur = el;
    let path = '';
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const segBase = part(cur);
      const parent = cur.parentElement;
      if (!parent) {
        path = segBase + (path ? ' > ' + path : '');
        break;
      }
      let idx = 1;
      try { idx = Array.from(parent.children).indexOf(cur) + 1; } catch (e) {}
      const seg = segBase + ':nth-child(' + idx + ')';
      path = path ? seg + ' > ' + path : seg;

      try {
        const root = cur.getRootNode ? cur.getRootNode() : document;
        if (root.querySelectorAll && root.querySelectorAll(path).length === 1) break;
      } catch (e) {}

      cur = parent;
      depth++;
    }
    return path || part(el);
  }

  // 绝对坐标：把 iframe 内元素的相对坐标累加为相对于顶层视标的坐标
  function absPoint(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let w = (el.ownerDocument && el.ownerDocument.defaultView) || null;
    while (w && w !== w.top) {
      const f = w.frameElement;
      if (!f) break;
      const fr = f.getBoundingClientRect();
      x += fr.left;
      y += fr.top;
      w = w.parent;
    }
    return {
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height),
      cx: x + r.width / 2, cy: y + r.height / 2
    };
  }

  function statesOf(el) {
    const s = [];
    if ('disabled' in el && el.disabled) s.push('disabled'); else s.push('enabled');
    if ('checked' in el) s.push(el.checked ? 'checked' : 'unchecked');
    if (el.required) s.push('required');
    if (el.readOnly) s.push('readonly');
    if (el.multiple && (el.tagName || '').toLowerCase() === 'select') s.push('multiple');

    const expanded = el.getAttribute('aria-expanded');
    if (expanded !== null) s.push(expanded === 'true' ? 'expanded' : 'collapsed');
    const selected = el.getAttribute('aria-selected');
    if (selected !== null && selected === 'true') s.push('selected');
    const pressed = el.getAttribute('aria-pressed');
    if (pressed !== null && pressed === 'true') s.push('pressed');
    return s;
  }

  // 递归遍历：主 document → 所有 shadowRoot → 所有同源 iframe
  function walkRoot(root, origin) {
    let elts;
    try { elts = root.querySelectorAll(SELECTOR); } catch (e) { return; }

    for (const el of elts) {
      if (seen.has(el)) continue;
      seen.add(el);

      let rect, style;
      try {
        rect = el.getBoundingClientRect();
        style = root.defaultView
          ? root.defaultView.getComputedStyle(el)
          : window.getComputedStyle(el);
      } catch (e) {
        continue;
      }
      if (!style || style.display === 'none' || style.visibility === 'hidden' ||
          rect.width === 0 || rect.height === 0) continue;

      const p = absPoint(el);
      out.push({
        n: ++counter,
        role: roleOf(el),
        name: nameOf(el, root),
        selector: selectorOf(el),
        states: statesOf(el),
        origin: origin,
        x: p.x, y: p.y, w: p.w, h: p.h,
        cx: p.cx, cy: p.cy,
        tag: (el.tagName || '').toLowerCase(),
        type: (el.type || '').toLowerCase()
      });
    }

    // 穿透 shadow DOM
    try {
      for (const host of root.querySelectorAll('*')) {
        if (host.shadowRoot) walkRoot(host.shadowRoot, origin + '/shadow');
      }
    } catch (e) {}

    // 穿透同源 iframe（跨域 contentDocument 读取会抛错，直接跳过）
    try {
      for (const f of root.querySelectorAll('iframe')) {
        const d = f.contentDocument;
        if (d) walkRoot(d, origin + '/iframe');
      }
    } catch (e) {}
  }

  walkRoot(document, 'page');

  const lines = out.map(function (o) {
    const origin = o.origin === 'page' ? '' : ' [' + o.origin + ']';
    return '[' + o.n + '] ' + o.role + ': ' + (o.name || '(无名)') +
      ' {' + o.selector + '} ' + o.states.join(' ') + origin + ' (' + o.x + ',' + o.y + ')';
  });

  let bodyText = '';
  try { bodyText = (document.body && document.body.innerText || '').slice(0, 8000); } catch (e) {}

  return {
    url: location.href,
    title: document.title,
    count: out.length,
    items: out,
    elements: lines,
    bodyText: bodyText,
    ts: Date.now()
  };
}

/*
 * operateInPage —— 交互验证（自包含，同样会被序列化注入）
 *
 * selector 支持三种写法：
 *   - "#id" / "button.primary"  普通 CSS 选择器
 *   - "text:登录"               按可见文本包含匹配（取第一个）
 *
 * action:
 *   - "locate"  滚动到元素并返回用于 Input.dispatchMouseEvent 的绝对坐标
 *   - "focus"   聚焦元素并返回标签/type（供 popup 判断能否 insertText）
 *   - "click"   直接 element.click()（降级路径用）
 *   - "fill"    直接赋值并派发 input/change（降级路径 / checkbox 用）
 */
function operateInPage(selector, action, value) {
  value = value == null ? '' : String(value);
  selector = selector || '';

  function findEl(sel) {
    const byText = sel.indexOf('text:') === 0;
    const text = byText ? sel.slice(5) : '';

    function query(root) {
      if (byText) {
        let all;
        try { all = root.querySelectorAll('*'); } catch (e) { return null; }
        let best = null;
        let bestScore = Infinity;
        for (const el of all) {
          let t = '';
          try {
            t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
          } catch (e) {}
          if (!t || t.indexOf(text) === -1) continue;
          // 优先叶子节点、文本更短的元素，避免误选 body 这类大容器
          const leafPenalty = el.children.length === 0 ? 0 : 100000;
          const score = leafPenalty + t.length;
          if (score < bestScore) { bestScore = score; best = el; }
        }
        return best;
      }
      try { return root.querySelector(sel); } catch (e) { return null; }
    }

    function visit(root) {
      const el = query(root);
      if (el) return el;

      let all;
      try { all = root.querySelectorAll('*'); } catch (e) { return null; }

      for (const host of all) {
        if (host.shadowRoot) {
          const r = visit(host.shadowRoot);
          if (r) return r;
        }
      }
      for (const f of all) {
        if (f.tagName && f.tagName.toLowerCase() === 'iframe') {
          try {
            const d = f.contentDocument;
            if (d) {
              const r = visit(d);
              if (r) return r;
            }
          } catch (e) {}
        }
      }
      return null;
    }

    return visit(document);
  }

  const el = findEl(selector);
  if (!el) return { ok: false, error: '未找到元素：' + selector };

  try {
    if (action === 'locate' || action === 'focus') {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      try { if (typeof el.focus === 'function') el.focus(); } catch (e) {}

      const r = el.getBoundingClientRect();
      let x = r.left;
      let y = r.top;
      let w = (el.ownerDocument && el.ownerDocument.defaultView) || null;
      while (w && w !== w.top) {
        const f = w.frameElement;
        if (!f) break;
        const fr = f.getBoundingClientRect();
        x += fr.left;
        y += fr.top;
        w = w.parent;
      }

      return {
        ok: true,
        action: action,
        selector: selector,
        tag: (el.tagName || '').toLowerCase(),
        type: (el.type || '').toLowerCase(),
        rect: {
          x: r.left, y: r.top, w: r.width, h: r.height,
          cx: x + r.width / 2, cy: y + r.height / 2
        }
      };
    }

    if (action === 'click') {
      try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
      el.click();
      return { ok: true, action: 'click', selector: selector, note: '已调用 element.click()' };
    }

    if (action === 'fill') {
      try { if (typeof el.focus === 'function') el.focus(); } catch (e) {}
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox' || t === 'radio') el.checked = !!value;
      else el.value = value;
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {}
      return {
        ok: true, action: 'fill', selector: selector, value: value,
        note: '已赋值并派发 input/change 事件'
      };
    }

    return { ok: false, error: '未知操作：' + action };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
