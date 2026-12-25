(() => {
  'use strict';

  const host = window.chrome?.webview;
  const $ = (id) => document.getElementById(id);

  // ===== State =====
  const state = {
    theme: 'paper',
    font: 'sans',
    fontSize: 17,
    lineHeight: 1.8,
    maxWidth: 880,
    novelIndent: false,
    autoReload: true,
    sidebarOpen: true,
    sidebarWidth: 260,
    sidebarPanel: 'toc',
    mode: 'read', // read | split | edit
    rootFolder: '',
    recent: [],      // [{ path, name, time }]
    bookmarks: [],   // [path]
    scrollMap: {},   // { path: scrollTop }
    openPaths: [],   // persisted open tabs
    activePath: ''
  };

  let tabs = []; // { id, path, name, dir, content, savedContent, encoding, hasBom, eol, size, dirty, scrollTop, externalDirty }
  let activeTabId = null;
  let folderTree = null;
  let reqSeq = 0;
  const pendingReqs = new Map();
  let saveStateTimer = null;
  let renderTimer = null;
  let scrollSaveTimer = null;
  let tocHeadings = [];
  let findMatches = [];
  let findIndex = -1;
  let findCaseSensitive = false;
  let globalCaseSensitive = false;
  let lightboxScale = 1;
  let katexPromise = null;
  let mermaidPromise = null;
  let pendingScrollLine = null;
  let pendingFragment = '';
  let isSyncingScroll = false;
  let turndownSvc = null;
  let lastSavedActiveBlockIdx = -1;

  function getTurndown() {
    if (turndownSvc) return turndownSvc;
    if (!window.TurndownService) return null;
    const td = new window.TurndownService({
      headingStyle: 'atx',
      hr: '---',
      bulletListMarker: '-',
      codeBlockStyle: 'fenced',
      emDelimiter: '*',
      strongDelimiter: '**'
    });
    if (window.turndownPluginGfm?.gfm) {
      td.use(window.turndownPluginGfm.gfm);
    }
    td.addRule('findHighlight', {
      filter: (node) => node.nodeName === 'MARK' && node.classList.contains('find-hit'),
      replacement: (content) => content
    });
    td.addRule('highlightMark', {
      filter: (node) => node.nodeName === 'MARK' && !node.classList.contains('find-hit'),
      replacement: (content) => content ? `==${content}==` : ''
    });
    td.addRule('wikiLink', {
      filter: (node) => node.nodeName === 'A' && node.classList.contains('wiki-link'),
      replacement: (content, node) => {
        const target = node.getAttribute('data-wiki') || content;
        return content === target ? `[[${target}]]` : `[[${target}|${content}]]`;
      }
    });
    td.addRule('localImage', {
      filter: (node) => node.nodeName === 'IMG' && node.hasAttribute('data-raw-src'),
      replacement: (_content, node) => {
        const alt = node.getAttribute('alt') || '';
        const raw = node.getAttribute('data-raw-src') || '';
        return `![${alt}](${raw})`;
      }
    });
    td.addRule('taskListItem', {
      filter: (node) => node.nodeName === 'LI' && node.querySelector(':scope > input[type="checkbox"]'),
      replacement: (content, node) => {
        const cb = node.querySelector(':scope > input[type="checkbox"]');
        const checked = cb && cb.checked ? 'x' : ' ';
        const cleaned = content.replace(/^\s*\[[ xX]\]\s*/, '').replace(/^\n+/, '').replace(/\n+$/, '\n');
        return `- [${checked}] ${cleaned}\n`;
      }
    });
    td.addRule('calloutBox', {
      filter: (node) => node.nodeType === 1 && node.classList.contains('callout'),
      replacement: (_content, node) => {
        const cls = ['note', 'tip', 'important', 'warning', 'caution'].find(c => node.classList.contains(c)) || 'note';
        const clone = node.cloneNode(true);
        const title = clone.querySelector('.callout-title');
        if (title) title.remove();
        const inner = td.turndown(clone.innerHTML).trim();
        const quoted = inner.split('\n').map(l => (l ? `> ${l}` : '>')).join('\n');
        return `> [!${cls.toUpperCase()}]\n${quoted}`;
      }
    });
    td.addRule('wrappedTable', {
      filter: (node) => node.nodeType === 1 && node.classList.contains('table-wrap'),
      replacement: (content) => content
    });
    td.addRule('codeBlockWrapper', {
      filter: (node) => node.nodeType === 1 && node.classList.contains('code-block'),
      replacement: (_content, node) => {
        const codeEl = node.querySelector('pre > code');
        if (!codeEl) return '';
        const m = (codeEl.className || '').match(/language-([\w+-]+)/);
        const lang = m ? m[1] : '';
        return `\`\`\`${lang}\n${codeEl.textContent || ''}\n\`\`\``;
      }
    });
    turndownSvc = td;
    return td;
  }

  const FONTS = {
    sans: '"PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
    serif: '"Noto Serif SC", "Source Han Serif SC", "SimSun", "STSong", Georgia, serif',
    kaiti: '"LXGW WenKai", "KaiTi", "STKaiti", "FangSong", serif',
    mono: '"Cascadia Code", "JetBrains Mono", Consolas, "Microsoft YaHei", monospace'
  };

  const CALLOUT_META = {
    note: { label: '说明 NOTE', icon: 'ℹ️' },
    tip: { label: '提示 TIP', icon: '💡' },
    important: { label: '重要 IMPORTANT', icon: '📌' },
    warning: { label: '注意 WARNING', icon: '⚠️' },
    caution: { label: '警告 CAUTION', icon: '🛑' }
  };

  // ===== IPC Bridge =====
  function postHost(msg, additionalObjects) {
    if (!host) return;
    if (additionalObjects) {
      host.postMessageWithAdditionalObjects(msg, additionalObjects);
    } else {
      host.postMessage(msg);
    }
  }

  function callHost(action, payload = {}) {
    return new Promise((resolve) => {
      if (!host) {
        resolve({ ok: false, error: 'Host unavailable' });
        return;
      }
      const reqId = `r_${++reqSeq}`;
      pendingReqs.set(reqId, resolve);
      host.postMessage({ action, reqId, ...payload });
      setTimeout(() => {
        if (pendingReqs.has(reqId)) {
          pendingReqs.delete(reqId);
          resolve({ ok: false, error: 'Timeout' });
        }
      }, 20000);
    });
  }

  function scheduleSaveState() {
    clearTimeout(saveStateTimer);
    saveStateTimer = setTimeout(() => {
      state.openPaths = tabs.filter(t => t.path).map(t => t.path);
      const active = getActiveTab();
      state.activePath = active?.path || '';
      postHost({ action: 'saveState', state });
    }, 350);
  }

  function toast(message, kind = '') {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast ${kind}`;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // ===== Utils =====
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function toBase64Url(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function joinLocalPath(baseDir, rel) {
    if (!rel) return '';
    if (/^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith('\\\\')) return rel;
    if (!baseDir) return rel;
    const cleanRel = decodeURIComponent(rel).replace(/\//g, '\\');
    const parts = (baseDir.replace(/[\\/]+$/, '') + '\\' + cleanRel).split('\\');
    const resolved = [];
    for (const part of parts) {
      if (part === '.' || part === '') {
        if (resolved.length === 0 && part === '') resolved.push('');
        continue;
      }
      if (part === '..') {
        if (resolved.length > 1) resolved.pop();
      } else {
        resolved.push(part);
      }
    }
    return resolved.join('\\');
  }

  function formatBytes(b) {
    if (!b && b !== 0) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1024 / 1024).toFixed(2)} MB`;
  }

  function isDarkTheme(theme = state.theme) {
    return theme === 'dark' || theme === 'obsidian';
  }

  function getActiveTab() {
    return tabs.find(t => t.id === activeTabId) || null;
  }

  function watchOpenFiles() {
    const paths = tabs.filter(t => t.path).map(t => t.path);
    postHost({ action: 'watchFiles', paths });
  }

  // ===== Theme & Typography =====
  function applyVisualSettings() {
    document.documentElement.setAttribute('data-theme', state.theme);
    const root = document.documentElement.style;
    root.setProperty('--md-font', FONTS[state.font] || FONTS.sans);
    root.setProperty('--md-size', `${state.fontSize}px`);
    root.setProperty('--md-line', String(state.lineHeight));
    root.setProperty('--md-max-width', state.maxWidth > 0 ? `${state.maxWidth}px` : 'none');

    $('markdown-body').classList.toggle('novel-indent', !!state.novelIndent);
    $('lbl-fontsize').textContent = `${state.fontSize}px`;
    $('rng-fontsize').value = state.fontSize;
    $('lbl-lineheight').textContent = Number(state.lineHeight).toFixed(2);
    $('rng-lineheight').value = state.lineHeight;
    $('chk-indent').checked = !!state.novelIndent;
    $('chk-autoreload').checked = state.autoReload !== false;

    const dark = isDarkTheme();
    $('hljs-theme-light').disabled = dark;
    $('hljs-theme-dark').disabled = !dark;

    document.querySelectorAll('#theme-swatches button').forEach(b => b.classList.toggle('active', b.dataset.theme === state.theme));
    document.querySelectorAll('#font-family-seg button').forEach(b => b.classList.toggle('active', b.dataset.font === state.font));
    document.querySelectorAll('#width-seg button').forEach(b => b.classList.toggle('active', Number(b.dataset.width) === Number(state.maxWidth)));

    const bgHex = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    postHost({ action: 'setWindowTheme', isDark: dark, bg: bgHex });

    // Sidebar state
    $('sidebar').classList.toggle('collapsed', !state.sidebarOpen);
    $('sidebar').style.width = `${state.sidebarWidth}px`;
    switchSidebarPanel(state.sidebarPanel, false);

    // Mode
    applyMode(state.mode, false);
  }

  function applyMode(mode, persist = true) {
    // If leaving wysiwyg, flush any pending inline edit first
    if (state.mode === 'wysiwyg' && mode !== 'wysiwyg') {
      flushWysiwygChanges(getActiveTab());
    }
    if (mode === 'wysiwyg' && !$('find-bar').classList.contains('hidden')) {
      closeFindBar();
    }
    state.mode = mode;
    const panes = $('panes');
    panes.classList.remove('mode-read', 'mode-wysiwyg', 'mode-split', 'mode-edit');
    panes.classList.add(`mode-${mode}`);
    document.querySelectorAll('#mode-switch button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    $('wysiwyg-bar').classList.toggle('hidden', mode !== 'wysiwyg');
    $('st-cursor').classList.toggle('hidden', mode === 'read' || mode === 'wysiwyg');
    const tab = getActiveTab();
    if (tab && (mode === 'edit' || mode === 'split')) {
      syncEditorToTab(tab);
      if (mode === 'edit') $('editor').focus();
    }
    if (tab && (mode === 'read' || mode === 'wysiwyg' || mode === 'split')) {
      renderTab(tab);
    }
    if (persist) scheduleSaveState();
  }

  function switchSidebarPanel(panel, persist = true) {
    state.sidebarPanel = panel;
    document.querySelectorAll('.sb-tab').forEach(b => b.classList.toggle('active', b.dataset.panel === panel));
    document.querySelectorAll('.sidebar-panel').forEach(p => p.classList.toggle('active', p.id === `panel-${panel}`));
    if (panel === 'recent') renderRecentLists();
    if (persist) scheduleSaveState();
  }

  // ===== Lazy Asset Loaders (KaTeX & Mermaid) =====
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function ensureKatex() {
    if (katexPromise) return katexPromise;
    katexPromise = (async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'lib/katex/katex.min.css';
      document.head.appendChild(link);
      await loadScript('lib/katex/katex.min.js');
      await loadScript('lib/katex/auto-render.min.js');
    })();
    return katexPromise;
  }

  function ensureMermaid() {
    if (mermaidPromise) return mermaidPromise;
    mermaidPromise = loadScript('lib/mermaid.min.js').then(() => {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'loose',
        theme: isDarkTheme() ? 'dark' : 'default'
      });
    });
    return mermaidPromise;
  }

  // ===== Markdown Pipeline =====
  function extractFrontmatter(text) {
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!match) return { rawFrontmatter: '', meta: null, body: text };
    const lines = match[1].split(/\r?\n/);
    const entries = [];
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k) entries.push([k, v]);
      }
    }
    if (entries.length === 0) return { rawFrontmatter: '', meta: null, body: text };
    return { rawFrontmatter: match[0], meta: entries, body: text.slice(match[0].length) };
  }

  function preprocessMarkdown(src) {
    // Protect fenced code blocks & inline code from ==highlight== and [[wiki]] transforms
    const placeholders = [];
    const protect = (s) => {
      const id = `\u0000P${placeholders.length}\u0000`;
      placeholders.push(s);
      return id;
    };

    let out = src
      .replace(/```[\s\S]*?```/g, protect)
      .replace(/~~~[\s\S]*?~~~/g, protect)
      .replace(/`[^`\n]+`/g, protect);

    // Protect math blocks from marked mangling underscores
    const hasMath = /\$\$[\s\S]+?\$\$|(?<!\\)\$[^$\n]+?(?<!\\)\$/.test(out);
    const mathPlaceholders = [];
    if (hasMath) {
      out = out.replace(/\$\$[\s\S]+?\$\$/g, (m) => {
        const id = `\u0000M${mathPlaceholders.length}\u0000`;
        mathPlaceholders.push(m);
        return id;
      });
      out = out.replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)(?<!\\)\$/g, (m) => {
        const id = `\u0000M${mathPlaceholders.length}\u0000`;
        mathPlaceholders.push(m);
        return id;
      });
    }

    // ==highlight==
    out = out.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');

    // [[Wiki Links]] or [[target|label]]
    out = out.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target, label) => {
      const text = (label || target).trim();
      const t = target.trim();
      return `<a href="#wiki:${encodeURIComponent(t)}" class="wiki-link" data-wiki="${escapeHtml(t)}">${escapeHtml(text)}</a>`;
    });

    // Footnote definitions & refs (simple lightweight support)
    const footnotes = new Map();
    out = out.replace(/^\[\^([^\]]+)\]:\s*(.+)$/gm, (_, id, content) => {
      footnotes.set(id, content);
      return '';
    });
    if (footnotes.size > 0) {
      out = out.replace(/\[\^([^\]]+)\]/g, (_, id) => {
        if (!footnotes.has(id)) return `[^${id}]`;
        return `<sup class="fn-ref"><a href="#fn-${escapeHtml(id)}" id="fnref-${escapeHtml(id)}">[${escapeHtml(id)}]</a></sup>`;
      });
    }

    // Restore math & code placeholders
    if (mathPlaceholders.length) {
      out = out.replace(/\u0000M(\d+)\u0000/g, (_, i) => mathPlaceholders[Number(i)]);
    }
    out = out.replace(/\u0000P(\d+)\u0000/g, (_, i) => placeholders[Number(i)]);

    return { text: out, hasMath, footnotes };
  }

  function configureMarked() {
    if (!window.marked) return;
    window.marked.setOptions({
      gfm: true,
      breaks: true
    });
  }

  function blockToMarkdown(blockEl, origRaw) {
    const td = getTurndown();
    if (!td) return origRaw;
    const clone = blockEl.cloneNode(true);
    // Clean any transient find highlights
    clone.querySelectorAll('mark.find-hit').forEach(m => {
      m.replaceWith(document.createTextNode(m.textContent || ''));
    });
    const trail = (origRaw.match(/\r?\n+$/) || [''])[0];
    let md = td.turndown(clone.innerHTML);
    // If original had CRLF, preserve CRLF in edited block too
    if (origRaw.includes('\r\n')) {
      md = md.replace(/\r?\n/g, '\r\n');
    }
    return md.replace(/\s+$/, '') + trail;
  }

  function rebuildContentFromBlocks(tab) {
    if (!tab || !tab._blocks) return tab?.content || '';
    return (tab._rawFrontmatter || '') + tab._blocks.map(b => b.raw).join('');
  }

  function flushWysiwygChanges(tab) {
    if (!tab || !tab._blocks) return;
    let changed = false;
    document.querySelectorAll('#markdown-body .md-block[data-dirty="1"]').forEach(el => {
      const idx = Number(el.dataset.bidx);
      const blk = tab._blocks[idx];
      if (!blk) return;
      const newRaw = blockToMarkdown(el, blk.raw);
      if (newRaw !== blk.raw) {
        blk.raw = newRaw;
        blk.dirty = true;
        changed = true;
      }
    });
    if (changed) {
      tab.content = rebuildContentFromBlocks(tab);
      tab.dirty = tab.content !== tab.savedContent;
      renderTabs();
      updateStats(tab);
    }
  }

  function renderTab(tab) {
    if (!tab) return;
    const t0 = performance.now();
    const article = $('markdown-body');

    const { rawFrontmatter, meta, body } = extractFrontmatter(tab.content);
    tab._rawFrontmatter = rawFrontmatter;
    const tokens = window.marked.lexer(body);
    tab._blocks = tokens.map(t => ({ raw: t.raw, type: t.type, dirty: false }));

    let anyMath = false;
    let anyMermaid = /```mermaid\b/i.test(body);
    const allFootnotes = new Map();
    const parts = [];

    if (meta) {
      const rows = meta.map(([k, v]) => `<div class="fm-key">${escapeHtml(k)}</div><div class="fm-val">${escapeHtml(v)}</div>`).join('');
      parts.push(`<div class="md-block" data-editable="0"><details class="frontmatter-card"><summary>文档属性 (${meta.length})</summary><div class="frontmatter-grid">${rows}</div></details></div>`);
    }

    const editableTypes = new Set(['paragraph', 'heading', 'blockquote', 'list', 'table']);
    const isWysiwyg = state.mode === 'wysiwyg';

    tokens.forEach((tok, idx) => {
      if (tok.type === 'space') return;
      const { text, hasMath, footnotes } = preprocessMarkdown(tok.raw);
      if (hasMath) anyMath = true;
      if (footnotes && footnotes.size > 0) {
        footnotes.forEach((v, k) => allFootnotes.set(k, v));
      }
      if (!text.trim()) return;

      let html = window.marked.parse(text);
      if (window.DOMPurify) {
        html = window.DOMPurify.sanitize(html, {
          ADD_ATTR: ['data-wiki', 'target', 'checked', 'disabled', 'id', 'class'],
          ALLOW_DATA_ATTR: true
        });
      }
      // Keep math / code / mermaid / hr / def blocks read-only in wysiwyg so formulas & diagrams are never corrupted
      const canEdit = editableTypes.has(tok.type) && !hasMath && !(tok.type === 'blockquote' && /^>\s*\[!/i.test(tok.raw));
      const ce = (isWysiwyg && canEdit) ? ' contenteditable="true"' : '';
      parts.push(`<div class="md-block" data-bidx="${idx}" data-btype="${tok.type}" data-editable="${canEdit ? '1' : '0'}"${ce}>${html}</div>`);
    });

    if (allFootnotes.size > 0) {
      const items = [...allFootnotes.entries()].map(([id, c]) =>
        `<li id="fn-${escapeHtml(id)}">${escapeHtml(c)} <a href="#fnref-${escapeHtml(id)}">↩</a></li>`
      ).join('');
      parts.push(`<div class="md-block" data-editable="0"><hr /><section class="footnotes"><ol>${items}</ol></section></div>`);
    }

    article.innerHTML = parts.join('');

    // Wire up block-level inline editing (instant feedback, zero corruption of untouched blocks)
    article.querySelectorAll('.md-block[data-editable="1"]').forEach(el => {
      el.addEventListener('focus', () => {
        lastSavedActiveBlockIdx = Number(el.dataset.bidx);
      });
      el.addEventListener('input', () => {
        if (state.mode !== 'wysiwyg') return;
        const idx = Number(el.dataset.bidx);
        const blk = tab._blocks?.[idx];
        if (!blk) return;
        el.dataset.dirty = '1';
        blk.dirty = true;
        // Live update markdown content on debounced pause
        clearTimeout(el._wt);
        el._wt = setTimeout(() => {
          const newRaw = blockToMarkdown(el, blk.raw);
          if (newRaw !== blk.raw) {
            blk.raw = newRaw;
            tab.content = rebuildContentFromBlocks(tab);
            const wasDirty = tab.dirty;
            tab.dirty = tab.content !== tab.savedContent;
            if (wasDirty !== tab.dirty) renderTabs();
            updateStats(tab);
          }
        }, 120);
      });
      el.addEventListener('dblclick', (e) => {
        if (state.mode !== 'read') return;
        if (e.target.closest('a, input, button')) return;
        const idx = Number(el.dataset.bidx);
        applyMode('wysiwyg');
        requestAnimationFrame(() => {
          const target = article.querySelector(`.md-block[data-bidx="${idx}"]`);
          if (target) target.focus();
        });
      });
    });

    // Post-process headings for TOC & stable IDs
    tocHeadings = [];
    const usedIds = new Map();
    article.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((h, idx) => {
      const txt = h.textContent.trim();
      let slug = txt.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-') || `h-${idx}`;
      const c = usedIds.get(slug) || 0;
      usedIds.set(slug, c + 1);
      if (c > 0) slug = `${slug}-${c}`;
      h.id = slug;
      tocHeadings.push({ id: slug, level: Number(h.tagName[1]), text: txt, el: h });
    });

    // Post-process Callouts (> [!NOTE] ...)
    article.querySelectorAll('blockquote').forEach(bq => {
      const firstP = bq.querySelector(':scope > p:first-child');
      if (!firstP) return;
      const m = firstP.innerHTML.match(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\s*)([\s\S]*)$/i);
      if (!m) return;
      const kind = m[1].toLowerCase();
      const info = CALLOUT_META[kind] || CALLOUT_META.note;
      const box = document.createElement('div');
      box.className = `callout ${kind}`;
      const title = document.createElement('div');
      title.className = 'callout-title';
      title.textContent = `${info.icon} ${info.label}`;
      box.appendChild(title);
      if (m[2].trim()) {
        const rest = document.createElement('p');
        rest.innerHTML = m[2];
        box.appendChild(rest);
      }
      while (bq.children.length > 1) box.appendChild(bq.children[1]);
      bq.replaceWith(box);
    });

    // Wrap tables for horizontal scrolling
    article.querySelectorAll('table').forEach(tbl => {
      if (tbl.parentElement?.classList.contains('table-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      tbl.replaceWith(wrap);
      wrap.appendChild(tbl);
    });

    // Interactive task checkboxes
    let taskIdx = 0;
    article.querySelectorAll('li').forEach(li => {
      const cb = li.querySelector(':scope > input[type="checkbox"]');
      if (!cb) return;
      li.classList.add('task-item');
      cb.disabled = false;
      const currentIdx = taskIdx++;
      cb.dataset.taskIndex = String(currentIdx);
      cb.addEventListener('change', () => toggleTaskInSource(tab, currentIdx, cb.checked));
    });

    // Code blocks: Mermaid vs Highlight.js + copy button
    const mermaidNodes = [];
    article.querySelectorAll('pre > code').forEach(codeEl => {
      const pre = codeEl.parentElement;
      const langMatch = (codeEl.className || '').match(/language-([\w+-]+)/);
      const lang = langMatch ? langMatch[1] : '';

      if (lang.toLowerCase() === 'mermaid') {
        const wrap = document.createElement('div');
        wrap.className = 'mermaid-wrap';
        const div = document.createElement('div');
        div.className = 'mermaid';
        div.textContent = codeEl.textContent || '';
        wrap.appendChild(div);
        pre.replaceWith(wrap);
        mermaidNodes.push(div);
        return;
      }

      if (window.hljs) {
        try { window.hljs.highlightElement(codeEl); } catch { }
      }

      const block = document.createElement('div');
      block.className = 'code-block';
      const header = document.createElement('div');
      header.className = 'code-header';
      header.innerHTML = `<span>${escapeHtml(lang || 'code')}</span>`;
      const btn = document.createElement('button');
      btn.className = 'copy-btn';
      btn.textContent = '复制';
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(codeEl.textContent || '');
          btn.textContent = '已复制 ✓';
          setTimeout(() => btn.textContent = '复制', 1500);
        } catch { }
      });
      header.appendChild(btn);
      pre.replaceWith(block);
      block.appendChild(header);
      block.appendChild(pre);
    });

    // Resolve local images via custom virtual host (preserve data-raw-src for safe round-trip saving!)
    article.querySelectorAll('img').forEach(img => {
      const rawSrc = img.getAttribute('src') || '';
      if (!rawSrc) return;
      img.setAttribute('data-raw-src', rawSrc);
      if (!/^https?:\/\/|^data:|^blob:/i.test(rawSrc)) {
        const absPath = joinLocalPath(tab.dir, rawSrc);
        if (absPath) {
          img.src = `https://localfile.fastmd/img?p=${toBase64Url(absPath)}`;
        }
      }
      img.loading = 'lazy';
      img.addEventListener('click', (e) => {
        if (state.mode === 'wysiwyg' && !e.ctrlKey) return;
        openLightbox(img.src);
      });
    });

    // Render TOC & Status metrics immediately
    renderToc();
    updateStats(tab, Math.round(performance.now() - t0));

    // Apply active in-doc find highlights if find bar is open
    if (!$('find-bar').classList.contains('hidden') && $('find-input').value) {
      applyFind(false);
    }

    // Lazy-load KaTeX if math exists
    if (anyMath) {
      ensureKatex().then(() => {
        if (window.renderMathInElement) {
          window.renderMathInElement(article, {
            delimiters: [
              { left: '$$', right: '$$', display: true },
              { left: '$', right: '$', display: false }
            ],
            throwOnError: false
          });
        }
      }).catch(() => {});
    }

    // Lazy-load Mermaid if diagrams exist
    if (mermaidNodes.length > 0 && anyMermaid) {
      ensureMermaid().then(async () => {
        window.mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'loose',
          theme: isDarkTheme() ? 'dark' : 'default'
        });
        try { await window.mermaid.run({ nodes: mermaidNodes }); } catch { }
      }).catch(() => {});
    }

    // Handle fragment jump or saved scroll
    if (pendingFragment) {
      const target = document.getElementById(pendingFragment) ||
        tocHeadings.find(h => h.text === decodeURIComponent(pendingFragment))?.el;
      pendingFragment = '';
      if (target) {
        setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 20);
      }
    } else if (pendingScrollLine) {
      const ln = pendingScrollLine;
      pendingScrollLine = null;
      const lines = tab.content.split('\n');
      const ratio = Math.max(0, Math.min(1, (ln - 1) / Math.max(1, lines.length)));
      const rp = $('reader-pane');
      setTimeout(() => { rp.scrollTop = ratio * rp.scrollHeight; }, 30);
    }
  }

  function toggleTaskInSource(tab, taskIndex, checked) {
    let idx = 0;
    const regex = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+\[)([ xX])(\])/gm;
    const updated = tab.content.replace(regex, (m, pre, stateCh, post) => {
      if (idx++ === taskIndex) {
        return `${pre}${checked ? 'x' : ' '}${post}`;
      }
      return m;
    });
    if (updated !== tab.content) {
      tab.content = updated;
      tab.dirty = tab.content !== tab.savedContent;
      if (state.mode !== 'read') syncEditorToTab(tab);
      renderTabs();
      updateStatusHeader(tab);
      if (tab.path) {
        // Auto-save task toggles immediately for snappy reading experience
        saveTab(tab);
      }
    }
  }

  // ===== TOC & Scroll Spy =====
  function renderToc() {
    const container = $('toc-list');
    const filter = ($('toc-filter').value || '').trim().toLowerCase();
    const list = filter ? tocHeadings.filter(h => h.text.toLowerCase().includes(filter)) : tocHeadings;
    if (list.length === 0) {
      container.innerHTML = `<div class="sb-empty">${tocHeadings.length ? '无匹配标题' : '当前文档没有标题'}</div>`;
      return;
    }
    container.innerHTML = '';
    list.forEach(h => {
      const a = document.createElement('a');
      a.className = `toc-item l${h.level}`;
      a.textContent = h.text;
      a.dataset.hid = h.id;
      a.title = h.text;
      a.addEventListener('click', () => {
        if (state.mode === 'edit') applyMode('read');
        h.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      container.appendChild(a);
    });
    updateScrollSpy();
  }

  function updateScrollSpy() {
    const rp = $('reader-pane');
    const maxScroll = Math.max(1, rp.scrollHeight - rp.clientHeight);
    const pct = Math.min(100, Math.max(0, (rp.scrollTop / maxScroll) * 100));
    $('progress-fill').style.width = `${pct.toFixed(1)}%`;

    if (tocHeadings.length === 0) return;
    const topThreshold = rp.getBoundingClientRect().top + 90;
    let activeId = tocHeadings[0].id;
    for (const h of tocHeadings) {
      if (h.el.getBoundingClientRect().top <= topThreshold) {
        activeId = h.id;
      } else {
        break;
      }
    }
    document.querySelectorAll('.toc-item').forEach(el => {
      el.classList.toggle('active', el.dataset.hid === activeId);
    });
  }

  // ===== Stats =====
  function updateStats(tab, renderMs) {
    const text = tab.content || '';
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const enWords = (text.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
    const totalWords = cjk + enWords;
    const readMin = Math.max(1, Math.ceil((cjk / 420) + (enWords / 220)));

    $('st-words').textContent = `${totalWords.toLocaleString()} 字` + (cjk > 0 ? `（汉字 ${cjk.toLocaleString()}）` : '');
    $('st-readtime').textContent = `约 ${readMin} 分钟`;
    $('st-encoding').textContent = `${tab.encoding || 'UTF-8'}${tab.size ? ' · ' + formatBytes(tab.size) : ''}`;
    if (typeof renderMs === 'number') {
      $('st-perf').textContent = `${renderMs} ms`;
    }
    updateStatusHeader(tab);
  }

  function updateStatusHeader(tab) {
    if (!tab) {
      $('st-path').textContent = '就绪';
      $('st-dirty').classList.add('hidden');
      $('btn-bookmark').classList.remove('active');
      postHost({ action: 'setTitle', title: 'FastMD' });
      return;
    }
    $('st-path').textContent = tab.path || '新建文档（未保存）';
    $('st-dirty').classList.toggle('hidden', !tab.dirty);
    const isBookmarked = tab.path && state.bookmarks.includes(tab.path);
    $('btn-bookmark').classList.toggle('active', !!isBookmarked);
    postHost({ action: 'setTitle', title: `${tab.dirty ? '● ' : ''}${tab.name} — FastMD` });
  }

  // ===== Tabs & File Operations =====
  function renderTabs() {
    const bar = $('tabs-bar');
    bar.innerHTML = '';
    tabs.forEach(t => {
      const el = document.createElement('div');
      el.className = `tab ${t.id === activeTabId ? 'active' : ''}`;
      el.title = t.path || t.name;
      el.innerHTML = `${t.dirty ? '<span class="tab-dot"></span>' : ''}<span class="tab-title">${escapeHtml(t.name)}</span><span class="tab-close" title="关闭">×</span>`;
      el.addEventListener('click', (e) => {
        if (e.target.classList.contains('tab-close')) {
          closeTab(t.id);
        } else {
          activateTab(t.id);
        }
      });
      el.addEventListener('auxclick', (e) => {
        if (e.button === 1) closeTab(t.id);
      });
      bar.appendChild(el);
    });

    const hasTabs = tabs.length > 0;
    $('welcome').classList.toggle('hidden', hasTabs);
    $('panes').classList.toggle('hidden', !hasTabs);
  }

  function activateTab(id) {
    const prev = getActiveTab();
    if (prev && prev.path) {
      state.scrollMap[prev.path] = $('reader-pane').scrollTop;
    }
    activeTabId = id;
    const tab = getActiveTab();
    renderTabs();
    if (!tab) {
      updateStatusHeader(null);
      $('toc-list').innerHTML = '';
      $('progress-fill').style.width = '0%';
      return;
    }

    $('reload-banner').classList.toggle('hidden', !tab.externalDirty);
    syncEditorToTab(tab);
    renderTab(tab);
    updateStatusHeader(tab);

    // Restore scroll position if not jumping to a specific fragment/line
    if (!pendingFragment && !pendingScrollLine) {
      const savedScroll = tab.path ? (state.scrollMap[tab.path] || 0) : 0;
      $('reader-pane').scrollTop = savedScroll;
      updateScrollSpy();
    }

    // Highlight in file tree
    document.querySelectorAll('.tree-file-row').forEach(r => {
      r.classList.toggle('active', r.dataset.path === tab.path);
    });
    scheduleSaveState();
  }

  function closeTab(id) {
    const idx = tabs.findIndex(t => t.id === id);
    if (idx < 0) return;
    const t = tabs[idx];
    if (t.dirty && !confirm(`「${t.name}」有未保存的修改，确定放弃修改并关闭吗？`)) return;
    if (t.path) state.scrollMap[t.path] = $('reader-pane').scrollTop;
    tabs.splice(idx, 1);
    if (activeTabId === id) {
      const next = tabs[Math.min(idx, tabs.length - 1)];
      activeTabId = next ? next.id : null;
    }
    renderTabs();
    if (activeTabId) activateTab(activeTabId);
    else {
      updateStatusHeader(null);
      $('toc-list').innerHTML = '';
      $('progress-fill').style.width = '0%';
    }
    watchOpenFiles();
    scheduleSaveState();
  }

  function pushRecent(path, name) {
    state.recent = state.recent.filter(r => r.path.toLowerCase() !== path.toLowerCase());
    state.recent.unshift({ path, name, time: Date.now() });
    if (state.recent.length > 30) state.recent.length = 30;
    renderRecentLists();
    scheduleSaveState();
  }

  async function openFile(path, opts = {}) {
    const existing = tabs.find(t => t.path && t.path.toLowerCase() === path.toLowerCase());
    if (opts.fragment) pendingFragment = opts.fragment;
    if (opts.line) pendingScrollLine = opts.line;
    if (existing) {
      activateTab(existing.id);
      return;
    }
    const res = await callHost('readFile', { path });
    if (!res.ok) {
      toast(`打开失败：${res.error || path}`, 'error');
      return;
    }
    const tab = {
      id: `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      path: res.path,
      name: res.name,
      dir: res.dir,
      content: res.content,
      savedContent: res.content,
      encoding: res.encoding,
      hasBom: res.hasBom,
      eol: res.eol,
      size: res.size,
      dirty: false,
      externalDirty: false
    };
    tabs.push(tab);
    pushRecent(res.path, res.name);
    if (!state.rootFolder && res.dir) {
      loadFolder(res.dir);
    }
    activateTab(tab.id);
    watchOpenFiles();
  }

  function createBlankTab() {
    const tab = {
      id: `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      path: '',
      name: '未命名.md',
      dir: state.rootFolder || '',
      content: '# 新建文档\n\n',
      savedContent: '',
      encoding: 'UTF-8',
      hasBom: false,
      eol: '\n',
      size: 0,
      dirty: true,
      externalDirty: false
    };
    tabs.push(tab);
    activateTab(tab.id);
    applyMode('split');
    $('editor').focus();
  }

  async function saveTab(tab = getActiveTab()) {
    if (!tab) return;
    if (state.mode === 'wysiwyg') {
      flushWysiwygChanges(tab);
    }
    if (!tab.path) {
      const res = await callHost('saveAsDialog', {
        suggestedName: tab.name || 'untitled.md',
        content: tab.content,
        defaultDir: state.rootFolder || ''
      });
      if (res.ok) {
        tab.path = res.path;
        tab.name = res.name;
        tab.dir = res.dir;
        tab.size = res.size;
        tab.savedContent = tab.content;
        tab.dirty = false;
        pushRecent(res.path, res.name);
        watchOpenFiles();
        if (state.rootFolder) loadFolder(state.rootFolder);
        renderTabs();
        updateStatusHeader(tab);
        toast('已保存', 'success');
      }
      return;
    }
    const res = await callHost('saveFile', {
      path: tab.path,
      content: tab.content,
      eol: tab.eol,
      hasBom: tab.hasBom
    });
    if (res.ok) {
      tab.savedContent = tab.content;
      tab.size = res.size;
      tab.dirty = false;
      tab.externalDirty = false;
      document.querySelectorAll('#markdown-body .md-block[data-dirty="1"]').forEach(el => delete el.dataset.dirty);
      if (tab._blocks) tab._blocks.forEach(b => { b.dirty = false; });
      $('reload-banner').classList.add('hidden');
      renderTabs();
      updateStats(tab);
      toast('已保存', 'success');
    } else {
      toast(`保存失败：${res.error}`, 'error');
    }
  }

  async function saveAsTab(tab = getActiveTab()) {
    if (!tab) return;
    const res = await callHost('saveAsDialog', {
      suggestedName: tab.name || 'untitled.md',
      content: tab.content,
      defaultDir: tab.dir || state.rootFolder || ''
    });
    if (res.ok) {
      tab.path = res.path;
      tab.name = res.name;
      tab.dir = res.dir;
      tab.size = res.size;
      tab.savedContent = tab.content;
      tab.dirty = false;
      pushRecent(res.path, res.name);
      watchOpenFiles();
      renderTabs();
      updateStats(tab);
      toast(`已另存为 ${res.name}`, 'success');
    }
  }

  // ===== Folder Tree =====
  async function loadFolder(path) {
    const res = await callHost('listFolder', { path });
    if (!res.ok) return;
    state.rootFolder = res.rootPath;
    folderTree = res;
    $('folder-root-label').textContent = res.name;
    $('folder-root-label').title = res.rootPath;
    renderFolderTree();
    scheduleSaveState();
  }

  function renderFolderTree() {
    const container = $('file-tree');
    if (!folderTree || !folderTree.items) {
      container.innerHTML = '<div class="sb-empty">尚未打开文件夹<br/>点击左上角文件夹图标打开</div>';
      return;
    }
    const filter = ($('file-filter').value || '').trim().toLowerCase();
    const active = getActiveTab();
    container.innerHTML = '';

    function renderNodes(items, parent, depth) {
      let shown = 0;
      for (const node of items) {
        if (node.type === 'dir') {
          const childWrap = document.createElement('div');
          childWrap.className = 'tree-children';
          const count = renderNodes(node.children || [], childWrap, depth + 1);
          if (filter && count === 0) continue;
          const row = document.createElement('div');
          row.className = 'tree-dir-row';
          row.style.paddingLeft = `${8 + depth * 12}px`;
          row.innerHTML = `<span class="tree-arrow">▾</span><span class="tree-label">📁 ${escapeHtml(node.name)}</span>`;
          row.addEventListener('click', () => {
            const collapsed = childWrap.classList.toggle('collapsed');
            row.querySelector('.tree-arrow').textContent = collapsed ? '▸' : '▾';
          });
          parent.appendChild(row);
          parent.appendChild(childWrap);
          shown += count;
        } else {
          if (filter && !node.name.toLowerCase().includes(filter)) continue;
          const row = document.createElement('div');
          row.className = `tree-file-row ${active?.path === node.path ? 'active' : ''}`;
          row.dataset.path = node.path;
          row.style.paddingLeft = `${10 + depth * 12}px`;
          row.title = node.path;
          const icon = node.ext === '.txt' ? '📄' : '📝';
          row.innerHTML = `<span class="tree-label">${icon} ${escapeHtml(node.name)}</span>`;
          row.addEventListener('click', () => openFile(node.path));
          parent.appendChild(row);
          shown++;
        }
      }
      return shown;
    }

    const total = renderNodes(folderTree.items, container, 0);
    if (total === 0) {
      container.innerHTML = `<div class="sb-empty">${filter ? '无匹配文件' : '此文件夹下暂无 Markdown 文件'}</div>`;
    }
  }

  // ===== Global Folder Search =====
  async function runGlobalSearch() {
    const query = ($('global-search-input').value || '').trim();
    const meta = $('global-search-meta');
    const out = $('global-search-results');
    if (!query) {
      meta.textContent = '';
      out.innerHTML = '<div class="sb-empty">输入关键词按 Enter 搜索当前文件夹</div>';
      return;
    }
    if (!state.rootFolder) {
      meta.textContent = '';
      out.innerHTML = '<div class="sb-empty">请先打开一个文件夹再进行全局搜索</div>';
      return;
    }
    meta.textContent = '搜索中…';
    const res = await callHost('searchFolder', {
      rootPath: state.rootFolder,
      query,
      caseSensitive: globalCaseSensitive
    });
    if (!res.ok) {
      meta.textContent = `出错：${res.error}`;
      return;
    }
    if (!res.results.length) {
      meta.textContent = '0 个文件匹配';
      out.innerHTML = '<div class="sb-empty">未找到匹配内容</div>';
      return;
    }
    meta.textContent = `找到 ${res.results.length} 个相关文件`;
    out.innerHTML = '';
    const rx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), globalCaseSensitive ? 'g' : 'gi');
    res.results.forEach(group => {
      const box = document.createElement('div');
      box.className = 'sr-group';
      const head = document.createElement('div');
      head.className = 'sr-file';
      head.innerHTML = `<span>${escapeHtml(group.name)}</span><span class="sr-rel">${escapeHtml(group.rel)}</span>`;
      head.addEventListener('click', () => openFile(group.path));
      box.appendChild(head);
      group.matches.forEach(m => {
        const hit = document.createElement('div');
        hit.className = 'sr-hit';
        const hi = escapeHtml(m.snippet).replace(rx, '<mark>$&</mark>');
        hit.innerHTML = `<span class="ln">:${m.line}</span>${hi}`;
        hit.addEventListener('click', () => openFile(group.path, { line: m.line }));
        box.appendChild(hit);
      });
      out.appendChild(box);
    });
  }

  // ===== Recent & Bookmarks =====
  function renderRecentLists() {
    const sb = $('recent-list');
    sb.innerHTML = '';

    if (state.bookmarks.length > 0) {
      const t = document.createElement('div');
      t.className = 'recent-section-title';
      t.textContent = '收藏书签';
      sb.appendChild(t);
      state.bookmarks.forEach(p => {
        const name = p.split(/[\\/]/).pop();
        const item = document.createElement('div');
        item.className = 'recent-item';
        item.innerHTML = `<span>⭐</span><div class="recent-info"><div class="recent-name">${escapeHtml(name)}</div><div class="recent-path">${escapeHtml(p)}</div></div>`;
        item.addEventListener('click', () => openFile(p));
        sb.appendChild(item);
      });
    }

    const rt = document.createElement('div');
    rt.className = 'recent-section-title';
    rt.textContent = '最近打开';
    sb.appendChild(rt);
    if (!state.recent.length) {
      const empty = document.createElement('div');
      empty.className = 'sb-empty';
      empty.textContent = '暂无最近打开记录';
      sb.appendChild(empty);
    } else {
      state.recent.forEach(r => {
        const item = document.createElement('div');
        item.className = 'recent-item';
        item.innerHTML = `<span>📝</span><div class="recent-info"><div class="recent-name">${escapeHtml(r.name)}</div><div class="recent-path">${escapeHtml(r.path)}</div></div>`;
        item.addEventListener('click', () => openFile(r.path));
        sb.appendChild(item);
      });
    }

    // Welcome screen recent quick links
    const wr = $('welcome-recent');
    wr.innerHTML = '';
    if (state.recent.length > 0) {
      const title = document.createElement('div');
      title.className = 'recent-section-title';
      title.textContent = '最近打开';
      wr.appendChild(title);
      state.recent.slice(0, 5).forEach(r => {
        const item = document.createElement('div');
        item.className = 'recent-item';
        item.innerHTML = `<span>📝</span><div class="recent-info"><div class="recent-name">${escapeHtml(r.name)}</div><div class="recent-path">${escapeHtml(r.path)}</div></div>`;
        item.addEventListener('click', () => openFile(r.path));
        wr.appendChild(item);
      });
    }
  }

  // ===== Editor Helpers =====
  function syncEditorToTab(tab) {
    const ed = $('editor');
    if (ed.value !== tab.content) {
      ed.value = tab.content;
    }
    updateLineNumbers();
    updateCursorPos();
  }

  function updateLineNumbers() {
    const ed = $('editor');
    const lines = ed.value.split('\n').length;
    const gutter = $('line-numbers');
    if (gutter._lines === lines) return;
    gutter._lines = lines;
    const arr = new Array(lines);
    for (let i = 0; i < lines; i++) arr[i] = i + 1;
    gutter.textContent = arr.join('\n');
  }

  function updateCursorPos() {
    const ed = $('editor');
    const val = ed.value.slice(0, ed.selectionStart);
    const lines = val.split('\n');
    $('st-cursor').textContent = `Ln ${lines.length}, Col ${lines[lines.length - 1].length + 1}`;
  }

  function wrapSelection(before, after = before, placeholder = '') {
    const ed = $('editor');
    const start = ed.selectionStart;
    const end = ed.selectionEnd;
    const sel = ed.value.slice(start, end) || placeholder;
    ed.setRangeText(before + sel + after, start, end, 'select');
    ed.focus();
    ed.dispatchEvent(new Event('input'));
  }

  function insertMdSnippet(kind) {
    const ed = $('editor');
    switch (kind) {
      case 'h1': wrapSelection('# ', '', '标题'); break;
      case 'h2': wrapSelection('## ', '', '二级标题'); break;
      case 'h3': wrapSelection('### ', '', '三级标题'); break;
      case 'bold': wrapSelection('**', '**', '加粗文本'); break;
      case 'italic': wrapSelection('*', '*', '斜体文本'); break;
      case 'strike': wrapSelection('~~', '~~', '删除线'); break;
      case 'mark': wrapSelection('==', '==', '高亮文本'); break;
      case 'code': wrapSelection('`', '`', 'code'); break;
      case 'codeblock': wrapSelection('```\n', '\n```\n', '// code'); break;
      case 'quote': wrapSelection('> ', '', '引用内容'); break;
      case 'callout': wrapSelection('> [!NOTE]\n> ', '', '提示内容'); break;
      case 'task': wrapSelection('- [ ] ', '', '待办事项'); break;
      case 'table': wrapSelection('\n| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n', '', ''); break;
      case 'link': wrapSelection('[', '](https://)', '链接文字'); break;
      case 'hr': wrapSelection('\n---\n', '', ''); break;
    }
    ed.focus();
  }

  // ===== In-Document Find =====
  function clearFindHighlights() {
    document.querySelectorAll('#markdown-body mark.find-hit').forEach(m => {
      const parent = m.parentNode;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parent.normalize();
    });
    findMatches = [];
    findIndex = -1;
    $('find-count').textContent = '0 / 0';
  }

  function applyFind(jump = true) {
    clearFindHighlights();
    const q = $('find-input').value;
    if (!q) return;
    const flags = findCaseSensitive ? 'g' : 'gi';
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    const walker = document.createTreeWalker($('markdown-body'), NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const tag = node.parentElement?.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);

    for (const node of nodes) {
      const text = node.nodeValue;
      rx.lastIndex = 0;
      if (!rx.test(text)) continue;
      rx.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = rx.exec(text)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement('mark');
        mark.className = 'find-hit';
        mark.textContent = m[0];
        frag.appendChild(mark);
        findMatches.push(mark);
        last = m.index + m[0].length;
        if (m[0].length === 0) break;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }

    if (findMatches.length > 0 && jump) {
      findIndex = 0;
      focusFindMatch(0);
    } else {
      $('find-count').textContent = `${findMatches.length ? 1 : 0} / ${findMatches.length}`;
    }
  }

  function focusFindMatch(idx) {
    if (!findMatches.length) return;
    findMatches.forEach(m => m.classList.remove('current'));
    findIndex = ((idx % findMatches.length) + findMatches.length) % findMatches.length;
    const el = findMatches[findIndex];
    el.classList.add('current');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('find-count').textContent = `${findIndex + 1} / ${findMatches.length}`;
  }

  function openFindBar() {
    $('find-bar').classList.remove('hidden');
    $('find-input').focus();
    $('find-input').select();
    if ($('find-input').value) applyFind(true);
  }

  function closeFindBar() {
    $('find-bar').classList.add('hidden');
    clearFindHighlights();
  }

  // ===== Lightbox =====
  function openLightbox(src) {
    lightboxScale = 1;
    $('lightbox-img').src = src;
    $('lightbox-img').style.transform = 'scale(1)';
    $('lightbox').classList.remove('hidden');
  }

  // ===== Export Standalone HTML =====
  async function exportStandaloneHtml() {
    const tab = getActiveTab();
    if (!tab) return;
    const css = [...document.styleSheets]
      .filter(s => s.href && s.href.includes('styles.css'))
      .map(s => { try { return [...s.cssRules].map(r => r.cssText).join('\n'); } catch { return ''; } })
      .join('\n');
    const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${state.theme}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(tab.name)}</title>
<style>${css}\nhtml,body{overflow:auto;height:auto;}.reader-pane{padding:36px 24px;overflow:visible;}</style>
</head>
<body><div class="reader-pane"><article class="markdown-body ${state.novelIndent ? 'novel-indent' : ''}">${$('markdown-body').innerHTML}</article></div></body>
</html>`;
    const base = tab.name.replace(/\.[^.]+$/, '');
    const res = await callHost('exportHtml', { suggestedName: `${base}.html`, html });
    if (res.ok) toast(`已导出 HTML：${res.path}`, 'success');
    else if (!res.canceled) toast(`导出失败：${res.error}`, 'error');
  }

  // ===== Wire Up Events =====
  function bindEvents() {
    // Topbar actions
    $('btn-sidebar').addEventListener('click', () => {
      state.sidebarOpen = !state.sidebarOpen;
      applyVisualSettings();
      scheduleSaveState();
    });
    $('btn-open-file').addEventListener('click', () => postHost({ action: 'openFileDialog' }));
    $('btn-open-folder').addEventListener('click', () => postHost({ action: 'openFolderDialog' }));
    $('w-open-file').addEventListener('click', () => postHost({ action: 'openFileDialog' }));
    $('w-open-folder').addEventListener('click', () => postHost({ action: 'openFolderDialog' }));
    $('w-new-file').addEventListener('click', createBlankTab);

    document.querySelectorAll('#mode-switch button').forEach(b => {
      b.addEventListener('click', () => applyMode(b.dataset.mode));
    });

    $('btn-find').addEventListener('click', openFindBar);
    $('btn-bookmark').addEventListener('click', () => {
      const tab = getActiveTab();
      if (!tab || !tab.path) { toast('请先保存文件后再收藏'); return; }
      const i = state.bookmarks.indexOf(tab.path);
      if (i >= 0) {
        state.bookmarks.splice(i, 1);
        toast('已取消收藏');
      } else {
        state.bookmarks.unshift(tab.path);
        toast('已加入收藏', 'success');
      }
      updateStatusHeader(tab);
      renderRecentLists();
      scheduleSaveState();
    });

    // Popovers
    const togglePop = (id) => {
      const el = $(id);
      const other = id === 'typo-popover' ? $('more-menu') : $('typo-popover');
      other.classList.add('hidden');
      el.classList.toggle('hidden');
    };
    $('btn-typo').addEventListener('click', (e) => { e.stopPropagation(); togglePop('typo-popover'); });
    $('btn-more').addEventListener('click', (e) => { e.stopPropagation(); togglePop('more-menu'); });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.popover') && !e.target.closest('#btn-typo') && !e.target.closest('#btn-more')) {
        $('typo-popover').classList.add('hidden');
        $('more-menu').classList.add('hidden');
      }
    });

    // Typo settings
    document.querySelectorAll('#theme-swatches button').forEach(b => {
      b.addEventListener('click', () => {
        state.theme = b.dataset.theme;
        applyVisualSettings();
        const t = getActiveTab();
        if (t && /```mermaid/i.test(t.content)) renderTab(t);
        scheduleSaveState();
      });
    });
    document.querySelectorAll('#font-family-seg button').forEach(b => {
      b.addEventListener('click', () => { state.font = b.dataset.font; applyVisualSettings(); scheduleSaveState(); });
    });
    document.querySelectorAll('#width-seg button').forEach(b => {
      b.addEventListener('click', () => { state.maxWidth = Number(b.dataset.width); applyVisualSettings(); scheduleSaveState(); });
    });
    $('rng-fontsize').addEventListener('input', (e) => {
      state.fontSize = Number(e.target.value);
      applyVisualSettings();
      scheduleSaveState();
    });
    $('rng-lineheight').addEventListener('input', (e) => {
      state.lineHeight = Number(e.target.value);
      applyVisualSettings();
      scheduleSaveState();
    });
    $('chk-indent').addEventListener('change', (e) => {
      state.novelIndent = e.target.checked;
      applyVisualSettings();
      scheduleSaveState();
    });
    $('chk-autoreload').addEventListener('change', (e) => {
      state.autoReload = e.target.checked;
      scheduleSaveState();
    });

    // More menu commands
    document.querySelectorAll('#more-menu button').forEach(b => {
      b.addEventListener('click', async () => {
        $('more-menu').classList.add('hidden');
        const tab = getActiveTab();
        switch (b.dataset.cmd) {
          case 'new-file': createBlankTab(); break;
          case 'save': saveTab(); break;
          case 'save-as': saveAsTab(); break;
          case 'copy-md':
            if (tab) { await navigator.clipboard.writeText(tab.content); toast('已复制 Markdown 源码', 'success'); }
            break;
          case 'copy-text':
            if (tab) { await navigator.clipboard.writeText($('markdown-body').innerText); toast('已复制纯文本', 'success'); }
            break;
          case 'export-html': exportStandaloneHtml(); break;
          case 'export-pdf':
            if (tab) {
              const r = await callHost('exportPdf', { suggestedName: tab.name.replace(/\.[^.]+$/, '') + '.pdf' });
              if (r.ok) toast(`已导出 PDF：${r.path}`, 'success');
              else if (!r.canceled) toast(`导出失败：${r.error}`, 'error');
            }
            break;
          case 'print': postHost({ action: 'print' }); break;
          case 'reveal':
            if (tab?.path) postHost({ action: 'revealInExplorer', path: tab.path });
            break;
          case 'fullscreen': postHost({ action: 'toggleFullscreen' }); break;
          case 'register-assoc': {
            const r = await callHost('registerAssoc');
            if (r.ok) toast('已将 FastMD 注册为当前用户 .md 默认关联（如未生效可在系统设置中选择）', 'success');
            else toast(`注册失败：${r.error}`, 'error');
            break;
          }
        }
      });
    });

    // Sidebar tabs & filters
    document.querySelectorAll('.sb-tab').forEach(b => {
      b.addEventListener('click', () => switchSidebarPanel(b.dataset.panel));
    });
    $('toc-filter').addEventListener('input', renderToc);
    $('file-filter').addEventListener('input', renderFolderTree);
    $('btn-refresh-folder').addEventListener('click', () => state.rootFolder && loadFolder(state.rootFolder));
    $('btn-new-in-folder').addEventListener('click', async () => {
      if (!state.rootFolder) { toast('请先打开文件夹'); return; }
      const name = prompt('请输入新建文件名（自动补 .md）：', '新笔记.md');
      if (!name) return;
      const res = await callHost('createFile', { dir: state.rootFolder, name });
      if (res.ok) {
        await loadFolder(state.rootFolder);
        await openFile(res.path);
        applyMode('split');
      } else {
        toast(`创建失败：${res.error}`, 'error');
      }
    });
    $('global-search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runGlobalSearch();
    });
    $('btn-global-case').addEventListener('click', () => {
      globalCaseSensitive = !globalCaseSensitive;
      $('btn-global-case').classList.toggle('active', globalCaseSensitive);
      if ($('global-search-input').value.trim()) runGlobalSearch();
    });

    // Status path click -> reveal in Explorer
    $('st-path').addEventListener('click', () => {
      const tab = getActiveTab();
      if (tab?.path) postHost({ action: 'revealInExplorer', path: tab.path });
    });

    // External reload banner
    $('btn-reload-now').addEventListener('click', async () => {
      const tab = getActiveTab();
      if (!tab?.path) return;
      const r = await callHost('readFile', { path: tab.path });
      if (r.ok) {
        tab.content = r.content;
        tab.savedContent = r.content;
        tab.dirty = false;
        tab.externalDirty = false;
        $('reload-banner').classList.add('hidden');
        syncEditorToTab(tab);
        renderTab(tab);
        renderTabs();
        toast('已重新加载最新内容', 'success');
      }
    });
    $('btn-reload-dismiss').addEventListener('click', () => {
      const tab = getActiveTab();
      if (tab) tab.externalDirty = false;
      $('reload-banner').classList.add('hidden');
    });

    // Find bar
    $('find-input').addEventListener('input', () => applyFind(true));
    $('find-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        focusFindMatch(findIndex + (e.shiftKey ? -1 : 1));
      } else if (e.key === 'Escape') {
        closeFindBar();
      }
    });
    $('btn-find-case').addEventListener('click', () => {
      findCaseSensitive = !findCaseSensitive;
      $('btn-find-case').classList.toggle('active', findCaseSensitive);
      applyFind(true);
    });
    $('btn-find-prev').addEventListener('click', () => focusFindMatch(findIndex - 1));
    $('btn-find-next').addEventListener('click', () => focusFindMatch(findIndex + 1));
    $('btn-find-close').addEventListener('click', closeFindBar);

    // Editor toolbar & input
    document.querySelectorAll('#editor-toolbar button[data-md]').forEach(b => {
      b.addEventListener('click', () => insertMdSnippet(b.dataset.md));
    });
    $('btn-save').addEventListener('click', () => saveTab());

    // Inline WYSIWYG toolbar
    document.querySelectorAll('#wysiwyg-bar button[data-wcmd]').forEach(b => {
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep selection!
      b.addEventListener('click', () => {
        const cmd = b.dataset.wcmd;
        if (cmd === 'mark' || cmd === 'code') {
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed) return;
          const tag = cmd === 'mark' ? 'mark' : 'code';
          const range = sel.getRangeAt(0);
          const el = document.createElement(tag);
          try {
            range.surroundContents(el);
            const blk = el.closest('.md-block[data-editable="1"]');
            blk?.dispatchEvent(new Event('input', { bubbles: true }));
          } catch {
            document.execCommand('insertHTML', false, `<${tag}>${escapeHtml(sel.toString())}</${tag}>`);
          }
        } else {
          document.execCommand(cmd, false, null);
        }
      });
    });
    $('btn-w-save').addEventListener('click', () => saveTab());

    const ed = $('editor');
    ed.addEventListener('input', () => {
      const tab = getActiveTab();
      if (!tab) return;
      tab.content = ed.value;
      const wasDirty = tab.dirty;
      tab.dirty = tab.content !== tab.savedContent;
      if (wasDirty !== tab.dirty) {
        renderTabs();
        updateStatusHeader(tab);
      }
      updateLineNumbers();
      updateCursorPos();
      clearTimeout(renderTimer);
      renderTimer = setTimeout(() => {
        if (state.mode === 'split') renderTab(tab);
        else updateStats(tab);
      }, 90);
    });
    ed.addEventListener('click', updateCursorPos);
    ed.addEventListener('keyup', updateCursorPos);
    ed.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = ed.selectionStart;
        const end = ed.selectionEnd;
        ed.setRangeText('  ', start, end, 'end');
        ed.dispatchEvent(new Event('input'));
      }
    });
    ed.addEventListener('scroll', () => {
      $('line-numbers').scrollTop = ed.scrollTop;
      if (state.mode !== 'split' || isSyncingScroll) return;
      const rp = $('reader-pane');
      const ratio = ed.scrollTop / Math.max(1, ed.scrollHeight - ed.clientHeight);
      isSyncingScroll = true;
      rp.scrollTop = ratio * Math.max(1, rp.scrollHeight - rp.clientHeight);
      requestAnimationFrame(() => { isSyncingScroll = false; });
    });

    // Reader scroll -> spy + save + sync
    const rp = $('reader-pane');
    rp.addEventListener('scroll', () => {
      updateScrollSpy();
      const tab = getActiveTab();
      if (tab?.path) {
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(() => {
          state.scrollMap[tab.path] = rp.scrollTop;
          scheduleSaveState();
        }, 200);
      }
      if (state.mode === 'split' && !isSyncingScroll) {
        const ratio = rp.scrollTop / Math.max(1, rp.scrollHeight - rp.clientHeight);
        isSyncingScroll = true;
        ed.scrollTop = ratio * Math.max(1, ed.scrollHeight - ed.clientHeight);
        $('line-numbers').scrollTop = ed.scrollTop;
        requestAnimationFrame(() => { isSyncingScroll = false; });
      }
    });

    // Intercept link clicks inside markdown-body (wiki links, relative .md links, anchors, external URLs)
    $('markdown-body').addEventListener('click', async (e) => {
      const a = e.target.closest('a');
      if (!a) return;
      if (state.mode === 'wysiwyg' && !e.ctrlKey) {
        e.preventDefault(); // allow editing link text directly; Ctrl+Click opens link
        return;
      }
      const wiki = a.dataset.wiki;
      const href = a.getAttribute('href') || '';
      const tab = getActiveTab();

      if (wiki) {
        e.preventDefault();
        const res = await callHost('resolveLink', {
          basePath: tab?.path || '',
          rootPath: state.rootFolder || '',
          target: wiki
        });
        if (res.ok) openFile(res.path, { fragment: res.fragment });
        else toast(res.error || `找不到：${wiki}`, 'error');
        return;
      }

      if (href.startsWith('#')) {
        const id = href.slice(1);
        const el = document.getElementById(id) || document.getElementById(decodeURIComponent(id));
        if (el) {
          e.preventDefault();
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return;
      }

      if (/^https?:\/\/|^mailto:/i.test(href)) {
        e.preventDefault();
        postHost({ action: 'openExternal', url: href });
        return;
      }

      // Relative local markdown file link
      e.preventDefault();
      const res = await callHost('resolveLink', {
        basePath: tab?.path || '',
        rootPath: state.rootFolder || '',
        target: href
      });
      if (res.ok) openFile(res.path, { fragment: res.fragment });
      else toast(res.error || `无法打开链接：${href}`, 'error');
    });

    // Lightbox
    $('lightbox').addEventListener('click', () => $('lightbox').classList.add('hidden'));
    $('lightbox').addEventListener('wheel', (e) => {
      e.preventDefault();
      lightboxScale = Math.max(0.3, Math.min(5, lightboxScale + (e.deltaY < 0 ? 0.15 : -0.15)));
      $('lightbox-img').style.transform = `scale(${lightboxScale.toFixed(2)})`;
    }, { passive: false });

    // Resizers
    setupResizer($('sidebar-resizer'), (dx, startW) => {
      state.sidebarWidth = Math.max(180, Math.min(520, startW + dx));
      $('sidebar').style.width = `${state.sidebarWidth}px`;
    }, () => $('sidebar').getBoundingClientRect().width, () => scheduleSaveState());

    setupResizer($('pane-resizer'), (dx, startW) => {
      const total = $('panes').getBoundingClientRect().width;
      const w = Math.max(240, Math.min(total - 240, startW + dx));
      $('editor-pane').style.width = `${w}px`;
    }, () => $('editor-pane').getBoundingClientRect().width);

    // Drag & Drop via WebView2 native CoreWebView2File objects
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      $('drop-overlay').classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('drop-overlay').classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      $('drop-overlay').classList.add('hidden');
      if (e.dataTransfer?.files?.length) {
        postHost({ action: 'dropFiles' }, e.dataTransfer.files);
      }
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') {
        if (!$('lightbox').classList.contains('hidden')) { $('lightbox').classList.add('hidden'); return; }
        if (!$('find-bar').classList.contains('hidden')) { closeFindBar(); return; }
        $('typo-popover').classList.add('hidden');
        $('more-menu').classList.add('hidden');
      } else if (e.key === 'F11') {
        e.preventDefault();
        postHost({ action: 'toggleFullscreen' });
      } else if (ctrl && e.key.toLowerCase() === 'o' && !e.shiftKey) {
        e.preventDefault();
        postHost({ action: 'openFileDialog' });
      } else if (ctrl && e.key.toLowerCase() === 'o' && e.shiftKey) {
        e.preventDefault();
        postHost({ action: 'openFolderDialog' });
      } else if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveTab();
      } else if (ctrl && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        createBlankTab();
      } else if (ctrl && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (activeTabId) closeTab(activeTabId);
      } else if (ctrl && e.key.toLowerCase() === 'b') {
        if (document.activeElement === $('editor')) {
          e.preventDefault();
          insertMdSnippet('bold');
        } else if (state.mode === 'wysiwyg' && document.activeElement?.closest('.md-block[data-editable="1"]')) {
          e.preventDefault();
          document.execCommand('bold', false, null);
        } else {
          e.preventDefault();
          state.sidebarOpen = !state.sidebarOpen;
          applyVisualSettings();
          scheduleSaveState();
        }
      } else if (ctrl && e.key.toLowerCase() === 'i' && state.mode === 'wysiwyg' && document.activeElement?.closest('.md-block[data-editable="1"]')) {
        e.preventDefault();
        document.execCommand('italic', false, null);
      } else if (ctrl && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        const order = ['read', 'wysiwyg', 'split', 'edit'];
        const next = order[(order.indexOf(state.mode) + 1) % order.length];
        applyMode(next);
      } else if (ctrl && e.key === '1') {
        e.preventDefault(); applyMode('read');
      } else if (ctrl && e.key === '2') {
        e.preventDefault(); applyMode('wysiwyg');
      } else if (ctrl && e.key === '3') {
        e.preventDefault(); applyMode('split');
      } else if (ctrl && e.key === '4') {
        e.preventDefault(); applyMode('edit');
      } else if (ctrl && e.key.toLowerCase() === 'f' && e.shiftKey) {
        e.preventDefault();
        state.sidebarOpen = true;
        applyVisualSettings();
        switchSidebarPanel('search');
        $('global-search-input').focus();
        $('global-search-input').select();
      } else if (ctrl && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (state.mode === 'edit') applyMode('split');
        openFindBar();
      } else if (ctrl && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        state.fontSize = Math.min(28, state.fontSize + 1);
        applyVisualSettings();
        scheduleSaveState();
      } else if (ctrl && e.key === '-') {
        e.preventDefault();
        state.fontSize = Math.max(13, state.fontSize - 1);
        applyVisualSettings();
        scheduleSaveState();
      } else if (ctrl && e.key === '0') {
        e.preventDefault();
        state.fontSize = 17;
        applyVisualSettings();
        scheduleSaveState();
      }
    });
  }

  function setupResizer(el, onDrag, getStart, onDone) {
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = getStart();
      const move = (ev) => onDrag(ev.clientX - startX, startW);
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        onDone?.();
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  }

  // ===== Host Message Listener =====
  async function handlePaths(paths) {
    for (const p of paths) {
      if (/\.(md|markdown|mdown|mkd|mdx|txt|log|json|yaml|yml|toml)$/i.test(p)) {
        await openFile(p);
      } else {
        // Might be a folder (or another file)
        const dirTry = await callHost('listFolder', { path: p });
        if (dirTry.ok) {
          state.rootFolder = dirTry.rootPath;
          folderTree = dirTry;
          $('folder-root-label').textContent = dirTry.name;
          $('folder-root-label').title = dirTry.rootPath;
          state.sidebarOpen = true;
          applyVisualSettings();
          switchSidebarPanel('files');
          renderFolderTree();
          scheduleSaveState();
        } else {
          await openFile(p);
        }
      }
    }
  }

  if (host) {
    host.addEventListener('message', async (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'response' && msg.reqId && pendingReqs.has(msg.reqId)) {
        const resolve = pendingReqs.get(msg.reqId);
        pendingReqs.delete(msg.reqId);
        resolve(msg);
        return;
      }

      if (msg.type === 'init') {
        if (msg.state) Object.assign(state, msg.state);
        applyVisualSettings();
        renderRecentLists();
        if (state.rootFolder) loadFolder(state.rootFolder);

        if (Array.isArray(msg.paths) && msg.paths.length > 0) {
          await handlePaths(msg.paths);
        } else if (Array.isArray(state.openPaths) && state.openPaths.length > 0) {
          for (const p of state.openPaths.slice(0, 12)) {
            await openFile(p);
          }
          if (state.activePath) {
            const target = tabs.find(t => t.path === state.activePath);
            if (target) activateTab(target.id);
          }
        }
        return;
      }

      if (msg.type === 'openPaths' && Array.isArray(msg.paths)) {
        await handlePaths(msg.paths);
        return;
      }

      if (msg.type === 'fileChanged' && msg.path) {
        const tab = tabs.find(t => t.path && t.path.toLowerCase() === msg.path.toLowerCase());
        if (!tab) return;
        if (!tab.dirty && state.autoReload !== false) {
          const curScroll = tab.id === activeTabId ? $('reader-pane').scrollTop : (state.scrollMap[tab.path] || 0);
          const r = await callHost('readFile', { path: tab.path });
          if (r.ok) {
            tab.content = r.content;
            tab.savedContent = r.content;
            tab.size = r.size;
            if (tab.id === activeTabId) {
              syncEditorToTab(tab);
              renderTab(tab);
              $('reader-pane').scrollTop = curScroll;
              toast('检测到外部修改，已自动刷新');
            }
          }
        } else {
          tab.externalDirty = true;
          if (tab.id === activeTabId) $('reload-banner').classList.remove('hidden');
        }
        return;
      }

      if (msg.type === 'toast') {
        toast(msg.message, msg.kind || '');
      }
    });
  }

  // ===== Boot =====
  configureMarked();
  bindEvents();
  applyVisualSettings();
  postHost({ action: 'ready' });
})();
