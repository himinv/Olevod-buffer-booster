// ==UserScript==
// @name         欧乐影院 广告抑制
// @namespace    https://github.com/himinv/Olevod-buffer-booster/ad-guard
// @version      1.0.2
// @description  拦截欧乐点击广告开窗并隐藏暂停遮罩；可与缓冲增强脚本同时使用。
// @match        https://www.olevod.com/*
// @match        https://olevod.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  const adHosts = ['54ads.com', 'ladyoffices.com', 'bionomysolera.com', 'm8hy.com'];
  // Exact containers observed on Olevod on 2026-11-04. Never hide generic
  // overlays, video elements, player controls or every external iframe.
  const adSelector = '#adsMaskBox, .ads-mask, .ads-all, .pc-home-ads, .pc-ads';
  function allowPopup(value, base) {
    if (value == null || String(value).trim() === '') return false;
    try {
      const url = new URL(String(value), base);
      return /^https?:$/.test(url.protocol) && url.origin === new URL(base).origin;
    } catch { return false; }
  }
  function isAdUrl(value, base) {
    try {
      const url = new URL(value, base);
      const host = url.hostname.toLowerCase();
      if (adHosts.some(domain => host === domain || host.endsWith('.' + domain))) return true;
      // Olevod campaigns rotate affiliate identifiers. Match the campaign
      // shape rather than a particular ID; ordinary Trip links remain usable.
      const params = new URLSearchParams([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]));
      return (host === 'trip.com' || host.endsWith('.trip.com')) &&
        Boolean(params.get('allianceid')?.trim() && params.get('sid')?.trim());
    } catch { return false; }
  }
  const guardedOpenFunctions = new WeakSet();
  function protectOpen(win, stats, changed = () => {}, getBase = () => win.location.href) {
    const original = win.open;
    if (guardedOpenFunctions.has(original)) return;
    function guardedOpen(...args) {
      if (!allowPopup(args[0], getBase())) {
        stats.blockedPopups += 1;
        changed();
        return null;
      }
      return Reflect.apply(original, win, args);
    }
    Object.defineProperty(win, 'open', {
      configurable: false,
      enumerable: true,
      get: () => guardedOpen,
      set: () => {},
    });
    guardedOpenFunctions.add(guardedOpen);
  }
  function blockLink(event, base) {
    const anchor = event.target?.closest?.('a[href],area[href]');
    if (!anchor) return false;
    return Boolean(anchor.closest(adSelector)) || isAdUrl(anchor.href, base) ||
      (!event.isTrusted && !allowPopup(anchor.href, base));
  }
  function protectAnchorClicks(win, stats, changed = () => {}, getBase = () => win.location.href) {
    for (const ctor of [win.HTMLAnchorElement, win.HTMLAreaElement]) {
      if (!ctor) continue;
      const original = ctor.prototype.click;
      Object.defineProperty(ctor.prototype, 'click', {
        configurable: true,
        writable: true,
        value: function (...args) {
          if (blockLink({target: this, isTrusted: false}, getBase())) {
            stats.blockedLinks += 1;
            changed();
            return;
          }
          return Reflect.apply(original, this, args);
        },
      });
    }
  }

  function protectLinkEvents(win, stats, changed, getBase) {
    for (const type of ['click', 'auxclick']) {
      win.addEventListener(type, event => {
        if (!blockLink(event, getBase())) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        stats.blockedLinks += 1;
        changed();
      }, true);
    }
  }

  const guardedFrameGetters = new WeakSet();
  function protectFrameAccess(context, onAccess) {
    let failures = 0;
    for (const ctor of [context.HTMLIFrameElement, context.HTMLFrameElement]) {
      if (!ctor) continue;
      const proto = ctor.prototype;
      const windowGetter = Object.getOwnPropertyDescriptor(proto, 'contentWindow')?.get;
      for (const key of ['contentWindow', 'contentDocument']) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, key);
        if (!descriptor?.get || guardedFrameGetters.has(descriptor.get)) continue;
        if (!descriptor.configurable) { failures += 1; continue; }
        const original = descriptor.get;
        function guardedGetter() {
          const value = Reflect.apply(original, this, []);
          const child = key === 'contentWindow' ? value :
            (windowGetter ? Reflect.apply(windowGetter, this, []) : null);
          if (child) onAccess(child);
          return value;
        }
        try {
          Object.defineProperty(proto, key, {...descriptor, get: guardedGetter});
          guardedFrameGetters.add(guardedGetter);
        } catch { failures += 1; }
      }
    }
    return failures;
  }

  // Iframes have separate window.open and anchor prototypes. @noframes only
  // prevents duplicate userscript startup; accessible child documents still
  // need protection. Cross-origin frames are deliberately not accessed further.
  function protectFrames(root, stats, changed) {
    const documents = new WeakSet();
    const frames = new WeakSet();
    function watchFrame(frame) {
      if (frames.has(frame)) return;
      frames.add(frame);
      const install = () => {
        try {
          const child = frame.contentWindow;
          if (child && child.document) watchDocument(child, true);
        } catch {
          stats.frameAccessFailures += 1;
          changed();
        }
      };
      frame.addEventListener('load', install);
      install();
    }
    function scan(node) {
      if (node.nodeType === 1 && /^(IFRAME|FRAME)$/.test(node.tagName)) watchFrame(node);
      node.querySelectorAll?.('iframe,frame').forEach(watchFrame);
    }
    function watchDocument(context, isChild) {
      const doc = context.document;
      if (documents.has(doc)) return;
      documents.add(doc);
      // MutationObservers run after synchronous script. Guard when the page
      // reads a fresh frame's window/document, before it can capture open().
      stats.frameHookErrors += protectFrameAccess(context, child => {
        try { if (child.document) watchDocument(child, true); }
        catch {
          stats.frameAccessFailures += 1;
          changed();
        }
      });
      if (isChild) {
        // about:blank/srcdoc inherit the embedding origin, not a URL usable as
        // the base for relative episode links. Keep the page's HTTP(S) base.
        const getBase = () => /^https?:/.test(context.document.baseURI) ? context.document.baseURI : root.location.href;
        let failed = false;
        for (const install of [protectOpen, protectAnchorClicks, protectLinkEvents]) {
          try { install(context, stats, changed, getBase); }
          catch { failed = true; }
        }
        if (failed) stats.frameHookErrors += 1;
        else stats.protectedFrameDocuments += 1;
        changed();
      }
      new context.MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) scan(node);
      }).observe(doc, {childList: true, subtree: true});
      scan(doc);
    }
    watchDocument(root, false);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {allowPopup, isAdUrl, protectOpen, blockLink, protectAnchorClicks};
    return;
  }
  const win = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  if (win.__olevodAdGuard) return;
  const stats = {version: '1.0.2', blockedPopups: 0, blockedLinks: 0, openProtected: false,
    protectedFrameDocuments: 0, frameAccessFailures: 0, frameHookErrors: 0};
  win.__olevodAdGuard = stats;
  const publish = () => {
    if (!document.documentElement) return;
    document.documentElement.dataset.olevodAdGuard = JSON.stringify(stats);
  };
  try {
    protectOpen(win, stats, publish);
    stats.openProtected = true;
  } catch (error) {
    console.warn('[Olevod Ad Guard] Popup hook unavailable:', error);
  }
  try {
    protectAnchorClicks(win, stats, publish);
  } catch (error) {
    console.warn('[Olevod Ad Guard] Synthetic link hook unavailable:', error);
  }
  // Leave normal player clicks and ordinary navigation untouched.
  protectLinkEvents(win, stats, publish, () => win.location.href);
  protectFrames(win, stats, publish);
  const styleId = 'olevod-ad-guard-style';
  function ensureStyle() {
    if (!document.documentElement || document.getElementById(styleId)) return;
    const style = document.createElement('style');
    style.id = styleId;
    style.textContent = `${adSelector} { display: none !important; visibility: hidden !important; pointer-events: none !important; }`;
    document.documentElement.appendChild(style);
    publish();
  }
  ensureStyle();
  // Reinsert only if removed; stylesheet rules also cover dynamically added ads.
  new MutationObserver(ensureStyle).observe(document, {childList: true, subtree: true});
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('查看广告拦截统计', () => {
      win.alert(`欧乐广告抑制 ${stats.version}\n开窗保护：${stats.openProtected ? '已启用' : '未成功'}\n已拦截弹窗：${stats.blockedPopups}\n已拦截广告链接：${stats.blockedLinks}\n已保护框架文档：${stats.protectedFrameDocuments}\n框架访问失败次数：${stats.frameAccessFailures}\n框架保护失败次数：${stats.frameHookErrors}\n停用本脚本并刷新页面即可恢复原行为。`);
    });
  }
  console.info('[Olevod Ad Guard] Installed', stats.version);
})();
