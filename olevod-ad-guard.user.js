// ==UserScript==
// @name         欧乐影院 广告抑制
// @namespace    https://github.com/himinv/Olevod-buffer-booster/ad-guard
// @version      1.0.0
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
      const host = new URL(value, base).hostname.toLowerCase();
      return adHosts.some(domain => host === domain || host.endsWith('.' + domain));
    } catch { return false; }
  }
  function protectOpen(win, stats, changed = () => {}) {
    const original = win.open;
    function guardedOpen(...args) {
      if (!allowPopup(args[0], win.location.href)) {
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
  }
  function blockLink(event, base) {
    const anchor = event.target?.closest?.('a[href],area[href]');
    if (!anchor) return false;
    return Boolean(anchor.closest(adSelector)) || isAdUrl(anchor.href, base) ||
      (!event.isTrusted && !allowPopup(anchor.href, base));
  }
  function protectAnchorClicks(win, stats, changed = () => {}) {
    for (const ctor of [win.HTMLAnchorElement, win.HTMLAreaElement]) {
      if (!ctor) continue;
      const original = ctor.prototype.click;
      Object.defineProperty(ctor.prototype, 'click', {
        configurable: true,
        writable: true,
        value: function (...args) {
          if (blockLink({target: this, isTrusted: false}, win.location.href)) {
            stats.blockedLinks += 1;
            changed();
            return;
          }
          return Reflect.apply(original, this, args);
        },
      });
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {allowPopup, isAdUrl, protectOpen, blockLink, protectAnchorClicks};
    return;
  }
  const win = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  if (win.__olevodAdGuard) return;
  const stats = {version: '1.0.0', blockedPopups: 0, blockedLinks: 0, openProtected: false};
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
  for (const type of ['click', 'auxclick']) {
    win.addEventListener(type, event => {
      if (!blockLink(event, win.location.href)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      stats.blockedLinks += 1;
      publish();
    }, true);
  }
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
      win.alert(`欧乐广告抑制 ${stats.version}\n开窗保护：${stats.openProtected ? '已启用' : '未成功'}\n已拦截弹窗：${stats.blockedPopups}\n已拦截广告链接：${stats.blockedLinks}\n停用本脚本并刷新页面即可恢复原行为。`);
    });
  }
  console.info('[Olevod Ad Guard] Installed', stats.version);
})();
