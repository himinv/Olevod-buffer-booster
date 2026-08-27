// ==UserScript==
// @name         欧乐影院 HLS 缓冲增强
// @namespace    https://github.com/himinv/Olevod-buffer-booster
// @version      2.5.0
// @description  自适应预载 HLS 分片，并显示逐分片速度与播放器等待原因。
// @match        https://www.olevod.com/player/*
// @homepageURL  https://github.com/himinv/Olevod-buffer-booster
// @supportURL   https://github.com/himinv/Olevod-buffer-booster/issues
// @downloadURL  https://raw.githubusercontent.com/himinv/Olevod-buffer-booster/main/olevod-buffer-booster.user.js
// @updateURL    https://raw.githubusercontent.com/himinv/Olevod-buffer-booster/main/olevod-buffer-booster.user.js
// @run-at       document-start
// @grant        unsafeWindow
// ==/UserScript==

const OlevodBufferCore = (() => {
  'use strict';

  function segmentLabel(rawUrl) {
    try {
      const name = new URL(rawUrl).pathname.split('/').pop() || rawUrl;
      const match = name.match(/seg-(\d+)/i);
      return match ? match[1] : name;
    } catch (error) {
      return rawUrl;
    }
  }

  function createTransferMetric({
    url,
    source,
    startedAt,
    endedAt,
    bytes = 0,
    outcome,
    detail = '',
  }) {
    const durationMs = Math.max(0, Math.round(endedAt - startedAt));
    const mbps = durationMs > 0 && bytes > 0
      ? Math.round((bytes * 8 / durationMs / 1000) * 10) / 10
      : 0;
    return {
      segment: segmentLabel(url),
      source,
      durationMs,
      bytes,
      mbps,
      outcome,
      detail,
    };
  }

  function deriveWaitReason({
    hasVideo,
    paused,
    seeking,
    readyState,
    forwardBufferSeconds,
    currentSegment,
    playerRequests = [],
    prefetchRequests = [],
    recentFailures = [],
    hasPlaylist,
  }) {
    if (!hasVideo) return { code: 'no-video' };
    if (seeking) return { code: 'seeking' };
    if (paused) return { code: 'paused' };
    if (!hasPlaylist) return { code: 'playlist-wait' };
    if (forwardBufferSeconds >= 90 && readyState >= 3) return { code: 'buffer-healthy' };

    const playerRequest = playerRequests[0];
    if (playerRequest && forwardBufferSeconds < 1) {
      return {
        code: playerRequest.source === 'prefetch-wait' ? 'prefetch-wait' : 'player-network',
        url: playerRequest.url,
        segment: playerRequest.segment,
        elapsedMs: playerRequest.elapsedMs,
      };
    }

    const prefetchRequest = prefetchRequests[0];
    if (prefetchRequest && forwardBufferSeconds < 1) {
      return {
        code: 'prefetch-slow',
        url: prefetchRequest.url,
        segment: prefetchRequest.segment,
        elapsedMs: prefetchRequest.elapsedMs,
      };
    }

    const failure = recentFailures[recentFailures.length - 1];
    if (failure && forwardBufferSeconds < 1) {
      return { code: 'recent-failure', segment: failure.segment, detail: failure.detail };
    }

    return {
      code: forwardBufferSeconds < 30 ? 'buffer-low' : 'buffer-filling',
      segment: currentSegment,
    };
  }

  function choosePrefetchPolicy({
    forwardBufferSeconds,
    waitReason,
    recentFailureCount,
    recentMedianMbps = 0,
  }) {
    if (waitReason && (waitReason.code === 'prefetch-wait' || waitReason.code === 'player-network')) {
      return {
        concurrency: 1,
        cancelFarAhead: true,
        priorityUrl: waitReason.url || null,
        prioritySegment: waitReason.segment || null,
        mode: 'protect-playback',
      };
    }

    if (forwardBufferSeconds >= 90) {
      return {
        concurrency: 1,
        cancelFarAhead: false,
        prioritySegment: null,
        mode: 'buffer-healthy',
      };
    }

    if (recentFailureCount >= 2) {
      return {
        concurrency: 2,
        cancelFarAhead: false,
        prioritySegment: null,
        mode: 'failure-backoff',
      };
    }

    if (forwardBufferSeconds < 30 && recentMedianMbps > 0 && recentMedianMbps < 5) {
      return {
        concurrency: 2,
        cancelFarAhead: false,
        prioritySegment: null,
        mode: 'slow-link',
      };
    }

    if (forwardBufferSeconds < 30) {
      return {
        concurrency: 4,
        cancelFarAhead: false,
        prioritySegment: null,
        mode: 'fill-buffer',
      };
    }

    return {
      concurrency: 3,
      cancelFarAhead: false,
      prioritySegment: null,
      mode: 'balanced',
    };
  }

  function formatWaitReason(reason) {
    if (!reason) return '等待播放器状态';
    const elapsed = Number.isFinite(reason.elapsedMs)
      ? `${(reason.elapsedMs / 1000).toFixed(1)}s`
      : '';
    switch (reason.code) {
      case 'player-network':
        return `播放器等待 ${reason.segment || '-'}，源站下载 ${elapsed || '进行中'}`;
      case 'prefetch-wait':
        return `播放器等待 ${reason.segment || '-'}，预取下载 ${elapsed || '进行中'}`;
      case 'prefetch-slow':
        return `缓冲耗尽，最近预取 ${reason.segment || '-'} 已用 ${elapsed || '较久'}`;
      case 'recent-failure':
        return `最近分片 ${reason.segment || '-'} 下载失败${reason.detail ? `：${reason.detail}` : ''}`;
      case 'playlist-wait':
        return '等待 M3U8 播放清单';
      case 'seeking':
        return '拖动进度后重新定位分片';
      case 'paused':
        return '播放器已暂停';
      case 'no-video':
        return '等待播放器初始化';
      case 'buffer-healthy':
        return '前向缓冲充足';
      case 'buffer-low':
        return '前向缓冲偏低，正在加速填充';
      default:
        return '正在填充前向缓冲';
    }
  }

  function formatTransferMetric(metric) {
    const sourceLabels = {
      prefetch: '预取',
      'player-network': '播放器',
      'prefetch-wait': '等待预取',
      'memory-cache': '内存',
    };
    const outcomeLabels = {
      success: '成功',
      error: '失败',
      timeout: '超时',
      aborted: '取消',
    };
    const sizeMb = Number.isFinite(metric.bytes)
      ? (metric.bytes / 1048576).toFixed(1)
      : '0.0';
    const durationSeconds = Number.isFinite(metric.durationMs)
      ? (metric.durationMs / 1000).toFixed(1)
      : '0.0';
    const speed = Number.isFinite(metric.mbps) ? metric.mbps.toFixed(1) : '0.0';
    const detail = metric.detail ? ` ${metric.detail}` : '';
    return `${metric.segment || '-'} ${sourceLabels[metric.source] || metric.source} ${sizeMb}MB ${durationSeconds}s ${speed}Mbps ${outcomeLabels[metric.outcome] || metric.outcome}${detail}`;
  }

  function selectPrefetchesToCancel(requests, policy) {
    if (!policy || !policy.cancelFarAhead) return [];
    return requests
      .filter((request) => policy.priorityUrl
        ? request.url !== policy.priorityUrl
        : request.segment !== policy.prioritySegment)
      .map((request) => request.url);
  }

  function selectRecentFailures(history, windowSize = 10) {
    return history
      .slice(-Math.max(0, windowSize))
      .filter((metric) => metric.outcome === 'error' || metric.outcome === 'timeout');
  }

  return {
    createTransferMetric,
    deriveWaitReason,
    formatWaitReason,
    formatTransferMetric,
    selectPrefetchesToCancel,
    selectRecentFailures,
    choosePrefetchPolicy,
    segmentLabel,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = OlevodBufferCore;
}

(() => {
  'use strict';

  const targetBufferSeconds = 180;
  const targetBufferBytes = 300000000;
  const defaultPrefetchConcurrency = 3;
  const prefetchLookahead = 18;
  const pageWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  const status = {
    version: '2.5.0',
    defaultsPatched: false,
    instancePatched: false,
    forwardBufferSeconds: 0,
    targetBufferSeconds,
    prefetchActive: 0,
    prefetchCompleted: 0,
    prefetchFailed: 0,
    prefetchMessage: 'Waiting for a segment URL',
    manifestSegments: 0,
    pageChanges: 0,
    stalePrefetchCanceled: 0,
    currentSegment: '-',
    activeSegments: [],
    cachedSegments: [],
    cacheHits: 0,
    cacheBytes: 0,
    loaderPatched: false,
    playerRequests: [],
    transferHistory: [],
    prefetchRequests: [],
    waitReason: { code: 'playlist-wait' },
    waitReasonText: '等待 M3U8 播放清单',
    currentConcurrency: defaultPrefetchConcurrency,
    prefetchMode: 'balanced',
    recentMedianMbps: 0,
    adaptivePrefetchCanceled: 0,
  };

  const prefetchState = {
    latestSegment: null,
    latestObservedUrl: null,
    playlistSegments: [],
    playlistTimeline: [],
    manifestUrls: new Set(),
    knownUrls: new Set(),
    ownUrls: new Set(),
    completedUrls: new Set(),
    activeRequests: new Map(),
    playerRequests: new Map(),
    mediaCache: new Map(),
    cacheBytes: 0,
    videoReadyAfter: 0,
    generation: 0,
    pageUrl: pageWindow.location.href,
    resourceCutoff: 0,
  };

  pageWindow.__olevodBufferBooster = status;

  const transferHistoryLimit = 30;

  function recordTransfer(input) {
    const metric = OlevodBufferCore.createTransferMetric(input);
    status.transferHistory.push(metric);
    if (status.transferHistory.length > transferHistoryLimit) {
      status.transferHistory.splice(0, status.transferHistory.length - transferHistoryLimit);
    }
    const recentSpeeds = status.transferHistory
      .filter((item) => item.outcome === 'success' && item.mbps > 0)
      .slice(-10)
      .map((item) => item.mbps)
      .sort((left, right) => left - right);
    if (recentSpeeds.length) {
      const middle = Math.floor(recentSpeeds.length / 2);
      status.recentMedianMbps = recentSpeeds.length % 2
        ? recentSpeeds[middle]
        : Math.round(((recentSpeeds[middle - 1] + recentSpeeds[middle]) / 2) * 10) / 10;
    }
    return metric;
  }

  function syncPlayerRequestsStatus() {
    const now = pageWindow.performance.now();
    status.playerRequests = Array.from(prefetchState.playerRequests.values(), (request) => ({
      url: request.url,
      segment: OlevodBufferCore.segmentLabel(request.url),
      source: request.source,
      elapsedMs: Math.max(0, Math.round(now - request.startedAt)),
    })).sort((left, right) => Number(left.segment) - Number(right.segment));
  }

  function beginPlayerRequest(url, source, owner) {
    const request = {
      url,
      source,
      owner,
      startedAt: pageWindow.performance.now(),
      finished: false,
    };
    prefetchState.playerRequests.set(url, request);
    syncPlayerRequestsStatus();
    return request;
  }

  function finishPlayerRequest(request, outcome, bytes = 0, detail = '') {
    if (!request || request.finished) return;
    request.finished = true;
    if (prefetchState.playerRequests.get(request.url) === request) {
      prefetchState.playerRequests.delete(request.url);
    }
    recordTransfer({
      url: request.url,
      source: request.source,
      startedAt: request.startedAt,
      endedAt: pageWindow.performance.now(),
      bytes,
      outcome,
      detail,
    });
    syncPlayerRequestsStatus();
  }

  function patchConfig(config) {
    if (!config || typeof config !== 'object') return false;
    if (
      typeof config.maxBufferLength !== 'number' ||
      typeof config.maxMaxBufferLength !== 'number' ||
      typeof config.maxBufferSize !== 'number'
    ) {
      return false;
    }

    config.maxBufferLength = targetBufferSeconds;
    config.maxMaxBufferLength = Math.max(600, targetBufferSeconds);
    config.maxBufferSize = targetBufferBytes;

    for (const loaderKey of ['loader', 'fLoader']) {
      const OriginalLoader = config[loaderKey];
      if (
        typeof OriginalLoader === 'function' &&
        !OriginalLoader.__olevodPrefetchAware
      ) {
        config[loaderKey] = createPrefetchAwareLoader(OriginalLoader);
        status.loaderPatched = true;
      }
    }
    return true;
  }

  function createLoadStats() {
    return {
      aborted: false,
      loaded: 0,
      retry: 0,
      total: 0,
      chunkCount: 0,
      bwEstimate: 0,
      loading: { start: 0, first: 0, end: 0 },
      parsing: { start: 0, end: 0 },
      buffering: { start: 0, first: 0, end: 0 },
    };
  }

  function takeCachedSegment(rawUrl, context) {
    const url = canonicalUrl(rawUrl);
    const cached = prefetchState.mediaCache.get(url);
    if (!cached) return null;

    prefetchState.mediaCache.delete(url);
    prefetchState.completedUrls.delete(url);
    prefetchState.cacheBytes = Math.max(0, prefetchState.cacheBytes - cached.data.byteLength);
    status.cacheBytes = prefetchState.cacheBytes;
    syncCacheStatus();

    let data = cached.data;
    if (context && context.rangeEnd) {
      data = data.slice(context.rangeStart || 0, context.rangeEnd);
    }
    return { data, loadingMs: cached.loadingMs };
  }

  function createPrefetchAwareLoader(OriginalLoader) {
    class PrefetchAwareLoader {
      constructor(loaderConfig) {
        this.loaderConfig = loaderConfig;
        this.delegate = null;
        this.context = null;
        this.callbacks = null;
        this.stats = createLoadStats();
        this.aborted = false;
        this.normalRequest = null;
        this.waitRequest = null;
      }

      load(context, config, callbacks) {
        this.context = context;
        this.callbacks = callbacks;
        this.stats.loading.start = pageWindow.performance.now();

        const url = canonicalUrl(context.url);
        const cached = takeCachedSegment(url, context);
        if (cached) {
          const now = pageWindow.performance.now();
          recordTransfer({
            url,
            source: 'memory-cache',
            startedAt: now,
            endedAt: now,
            bytes: cached.data.byteLength,
            outcome: 'success',
            detail: 'cache hit',
          });
          this.deliver(cached);
          return;
        }

        const pending = prefetchState.activeRequests.get(url);
        if (pending) {
          this.waitRequest = beginPlayerRequest(url, 'prefetch-wait', this);
          pending.promise.then(() => {
            if (this.aborted) return;
            const completed = takeCachedSegment(url, context);
            if (completed) {
              finishPlayerRequest(this.waitRequest, 'success', 0, 'prefetch completed');
              this.deliver(completed);
            } else {
              finishPlayerRequest(this.waitRequest, 'error', 0, 'prefetch unavailable; using player network');
              this.loadNormally(context, config, callbacks);
            }
          });
          return;
        }

        this.loadNormally(context, config, callbacks);
      }

      loadNormally(context, config, callbacks) {
        if (this.aborted) return;
        const url = canonicalUrl(context.url);
        const isMediaRequest = context.type === 'media-fragment' ||
          (!context.type && isMediaSegmentUrl(url));
        this.normalRequest = isMediaRequest
          ? beginPlayerRequest(url, 'player-network', this)
          : null;
        this.delegate = new OriginalLoader(this.loaderConfig);
        const wrappedCallbacks = {
          ...callbacks,
          onSuccess: (response, stats, callbackContext, networkDetails) => {
            const bytes = response && response.data && Number.isFinite(response.data.byteLength)
              ? response.data.byteLength
              : stats && Number.isFinite(stats.loaded)
                ? stats.loaded
                : 0;
            finishPlayerRequest(this.normalRequest, 'success', bytes);
            if (callbacks.onSuccess) {
              callbacks.onSuccess(response, stats, callbackContext, networkDetails);
            }
          },
          onError: (error, callbackContext, networkDetails, stats) => {
            const detail = error && (error.text || error.code || error.message)
              ? String(error.text || error.code || error.message)
              : 'network error';
            finishPlayerRequest(this.normalRequest, 'error', stats && stats.loaded ? stats.loaded : 0, detail);
            if (callbacks.onError) {
              callbacks.onError(error, callbackContext, networkDetails, stats);
            }
          },
          onTimeout: (stats, callbackContext, networkDetails) => {
            finishPlayerRequest(this.normalRequest, 'timeout', stats && stats.loaded ? stats.loaded : 0, 'timeout');
            if (callbacks.onTimeout) {
              callbacks.onTimeout(stats, callbackContext, networkDetails);
            }
          },
          onAbort: (stats, callbackContext, networkDetails) => {
            finishPlayerRequest(this.normalRequest, 'aborted', stats && stats.loaded ? stats.loaded : 0, 'aborted');
            if (callbacks.onAbort) {
              callbacks.onAbort(stats, callbackContext, networkDetails);
            }
          },
        };
        this.delegate.load(context, config, wrappedCallbacks);
        this.stats = this.delegate.stats;
      }

      deliver(cached) {
        if (this.aborted || !this.callbacks) return;

        const now = pageWindow.performance.now();
        const loadingMs = Math.max(1, cached.loadingMs || 1);
        const data = cached.data;
        this.stats.loading.start = now - loadingMs;
        this.stats.loading.first = this.stats.loading.start;
        this.stats.loading.end = now;
        this.stats.loaded = data.byteLength;
        this.stats.total = data.byteLength;
        this.stats.chunkCount = 1;
        this.stats.bwEstimate = 8000 * data.byteLength / loadingMs;
        status.cacheHits += 1;

        const response = {
          url: this.context.url,
          data,
          code: 200,
        };
        if (this.callbacks.onProgress) {
          this.callbacks.onProgress(this.stats, this.context, data, null);
        }
        if (this.callbacks) {
          this.callbacks.onSuccess(response, this.stats, this.context, null);
        }
      }

      abort() {
        this.aborted = true;
        finishPlayerRequest(this.waitRequest, 'aborted', 0, 'aborted');
        if (this.delegate) {
          finishPlayerRequest(this.normalRequest, 'aborted', this.stats.loaded || 0, 'aborted');
          this.delegate.abort();
        } else {
          this.stats.aborted = true;
          if (this.callbacks && this.callbacks.onAbort) {
            this.callbacks.onAbort(this.stats, this.context, null);
          }
        }
      }

      destroy() {
        this.aborted = true;
        finishPlayerRequest(this.waitRequest, 'aborted', 0, 'destroyed');
        finishPlayerRequest(this.normalRequest, 'aborted', this.stats.loaded || 0, 'destroyed');
        if (this.delegate) this.delegate.destroy();
        this.delegate = null;
        this.context = null;
        this.callbacks = null;
      }

      getCacheAge() {
        return this.delegate && this.delegate.getCacheAge
          ? this.delegate.getCacheAge()
          : null;
      }

      getResponseHeader(name) {
        return this.delegate && this.delegate.getResponseHeader
          ? this.delegate.getResponseHeader(name)
          : null;
      }
    }

    PrefetchAwareLoader.__olevodPrefetchAware = true;
    return PrefetchAwareLoader;
  }

  function patchHlsClass(Hls) {
    try {
      if (Hls && Hls.DefaultConfig && patchConfig(Hls.DefaultConfig)) {
        Hls.DefaultConfig = Hls.DefaultConfig;
        const firstPatch = !status.defaultsPatched;
        status.defaultsPatched = true;
        if (firstPatch) {
          console.info('[Olevod Buffer] Hls.DefaultConfig patched.');
        }
        return true;
      }
    } catch (error) {
      console.warn('[Olevod Buffer] Failed to patch Hls.DefaultConfig:', error);
    }
    return false;
  }

  function installHlsHook() {
    if (patchHlsClass(pageWindow.Hls)) return;

    const descriptor = Object.getOwnPropertyDescriptor(pageWindow, 'Hls');
    if (descriptor && descriptor.configurable === false) return;

    let hlsValue;
    Object.defineProperty(pageWindow, 'Hls', {
      configurable: true,
      enumerable: true,
      get() {
        return hlsValue;
      },
      set(value) {
        hlsValue = value;
        patchHlsClass(value);
        Object.defineProperty(pageWindow, 'Hls', {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      },
    });
  }

  installHlsHook();

  const fallbackTimer = pageWindow.setInterval(() => {
    if (patchHlsClass(pageWindow.Hls)) {
      status.defaultsPatched = true;
      pageWindow.clearInterval(fallbackTimer);
    }
  }, 100);

  function looksLikeHlsInstance(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.config &&
      typeof value.loadSource === 'function' &&
      typeof value.startLoad === 'function' &&
      typeof value.attachMedia === 'function'
    );
  }

  function collectVueRoots() {
    const roots = [];
    const elements = [document.querySelector('#app'), document.querySelector('video')].filter(Boolean);
    const video = document.querySelector('video');

    for (let element = video ? video.parentElement : null; element; element = element.parentElement) {
      elements.push(element);
    }

    for (const element of elements) {
      for (const key of Reflect.ownKeys(element)) {
        if (String(key).startsWith('__vue')) {
          try {
            roots.push(element[key]);
          } catch (error) {}
        }
      }
    }

    const appElement = document.querySelector('#app');
    const appInstance = appElement && appElement.__vue_app__
      ? appElement.__vue_app__._instance
      : null;
    if (appInstance) roots.push(appInstance);
    return roots.filter(Boolean);
  }

  function findAndPatchHlsInstance() {
    const queue = collectVueRoots().map((value) => ({ value, depth: 0 }));
    const seen = new WeakSet();
    let inspected = 0;

    while (queue.length && inspected < 20000) {
      const { value, depth } = queue.shift();
      if (!value || (typeof value !== 'object' && typeof value !== 'function')) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      inspected += 1;

      if (looksLikeHlsInstance(value) && patchConfig(value.config)) {
        status.instancePatched = true;
        return true;
      }

      if (depth >= 8 || value instanceof pageWindow.Node) continue;

      let keys;
      try {
        keys = Reflect.ownKeys(value).slice(0, 300);
      } catch (error) {
        continue;
      }

      for (const key of keys) {
        let child;
        try {
          child = value[key];
        } catch (error) {
          continue;
        }
        if (child && (typeof child === 'object' || typeof child === 'function')) {
          queue.push({ value: child, depth: depth + 1 });
        }
      }
    }

    return false;
  }

  function parseSegmentUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, pageWindow.location.href);
      const match = url.pathname.match(/^(.*\/seg-)(\d+)(-[^/]+\.ts)$/i);
      if (!match) return null;

      return {
        number: Number(match[2]),
        sourceKey: `${url.origin}${match[1]}|${match[3]}|${url.search}`,
        build(segmentNumber) {
          const nextUrl = new URL(url.href);
          nextUrl.pathname = `${match[1]}${segmentNumber}${match[3]}`;
          return nextUrl.href;
        },
      };
    } catch (error) {
      return null;
    }
  }

  function canonicalUrl(rawUrl) {
    try {
      return new URL(rawUrl, pageWindow.location.href).href;
    } catch (error) {
      return rawUrl;
    }
  }

  function isManifestUrl(rawUrl) {
    try {
      return /\.m3u8$/i.test(new URL(rawUrl, pageWindow.location.href).pathname);
    } catch (error) {
      return false;
    }
  }

  function isMediaSegmentUrl(rawUrl) {
    try {
      return /\.(?:ts|m4s|aac)$/i.test(new URL(rawUrl, pageWindow.location.href).pathname);
    } catch (error) {
      return false;
    }
  }

  async function loadMediaPlaylist(rawUrl) {
    const generation = prefetchState.generation;
    const manifestUrl = canonicalUrl(rawUrl);
    if (prefetchState.manifestUrls.has(manifestUrl)) return;
    prefetchState.manifestUrls.add(manifestUrl);

    try {
      const response = await pageWindow.fetch(manifestUrl, {
        cache: 'no-store',
        credentials: 'include',
      });
      if (generation !== prefetchState.generation) return;
      if (!response.ok) return;

      const text = await response.text();
      if (generation !== prefetchState.generation) return;
      const timeline = [];
      let pendingDuration = 0;
      let startTime = 0;

      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;

        if (line.startsWith('#EXTINF:')) {
          pendingDuration = Number.parseFloat(line.slice(8)) || 0;
          continue;
        }

        if (line.startsWith('#')) continue;
        const url = canonicalUrl(new URL(line, manifestUrl).href);
        if (!isMediaSegmentUrl(url)) continue;

        timeline.push({
          url,
          start: startTime,
          duration: pendingDuration,
        });
        startTime += pendingDuration;
        pendingDuration = 0;
      }

      const segments = timeline.map((item) => item.url);

      if (segments.length) {
        prefetchState.playlistSegments = segments;
        prefetchState.playlistTimeline = timeline;
        status.manifestSegments = segments.length;
        status.prefetchMessage = `Loaded M3U8 playlist: ${segments.length} segments`;
      }
    } catch (error) {
      status.prefetchMessage = `Playlist failed; using filename fallback: ${error && error.message ? error.message : 'unknown error'}`;
    }
  }

  function recordResource(entry) {
    if (
      Number.isFinite(entry.startTime) &&
      entry.startTime < prefetchState.resourceCutoff
    ) {
      return;
    }

    const entryUrl = canonicalUrl(entry.name);
    if (isManifestUrl(entryUrl)) {
      void loadMediaPlaylist(entryUrl);
      return;
    }

    if (!isMediaSegmentUrl(entryUrl)) return;
    const segment = parseSegmentUrl(entryUrl);

    prefetchState.knownUrls.add(entryUrl);
    if (prefetchState.ownUrls.has(entryUrl) && entry.initiatorType === 'fetch') return;

    prefetchState.latestObservedUrl = entryUrl;
    if (segment) prefetchState.latestSegment = segment;
    status.prefetchMessage = 'Segment URL detected';
  }

  function observeSegmentRequests() {
    for (const entry of pageWindow.performance.getEntriesByType('resource')) {
      recordResource(entry);
    }

    if (!pageWindow.PerformanceObserver) return;
    const observer = new pageWindow.PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        recordResource(entry);
      }
    });
    observer.observe({ type: 'resource', buffered: true });
  }

  async function prefetchSegment(url) {
    const generation = prefetchState.generation;
    const controller = new pageWindow.AbortController();
    const startedAt = pageWindow.performance.now();
    let resolveRequest;
    const request = {
      controller,
      startedAt,
      promise: new Promise((resolve) => {
        resolveRequest = resolve;
      }),
      resolve: null,
    };
    request.resolve = resolveRequest;
    prefetchState.activeRequests.set(url, request);
    prefetchState.ownUrls.add(url);
    syncActiveStatus();

    try {
      const loadingStart = pageWindow.performance.now();
      const response = await pageWindow.fetch(url, {
        cache: 'no-store',
        credentials: 'include',
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.arrayBuffer();
      if (generation !== prefetchState.generation) return;
      const loadingMs = Math.max(1, pageWindow.performance.now() - loadingStart);

      const previous = prefetchState.mediaCache.get(url);
      if (previous) {
        prefetchState.cacheBytes -= previous.data.byteLength;
      }
      prefetchState.mediaCache.set(url, { data, loadingMs });
      prefetchState.cacheBytes += data.byteLength;
      status.cacheBytes = prefetchState.cacheBytes;
      syncCacheStatus();
      prefetchState.completedUrls.add(url);
      status.prefetchCompleted = prefetchState.completedUrls.size;
      status.prefetchMessage = 'Adaptive memory prefetch active';
      recordTransfer({
        url,
        source: 'prefetch',
        startedAt,
        endedAt: pageWindow.performance.now(),
        bytes: data.byteLength,
        outcome: 'success',
      });
      request.resolve(data);
    } catch (error) {
      request.resolve(null);
      if (generation === prefetchState.generation) {
        recordTransfer({
          url,
          source: 'prefetch',
          startedAt,
          endedAt: pageWindow.performance.now(),
          bytes: 0,
          outcome: error && error.name === 'AbortError' ? 'aborted' : 'error',
          detail: error && error.message ? error.message : 'unknown error',
        });
      }
      if (generation === prefetchState.generation && (!error || error.name !== 'AbortError')) {
        status.prefetchFailed += 1;
        status.prefetchMessage = `Prefetch failed: ${error && error.message ? error.message : 'unknown error'}`;
      }
    } finally {
      if (
        generation === prefetchState.generation &&
        prefetchState.activeRequests.get(url) === request
      ) {
        prefetchState.activeRequests.delete(url);
        syncActiveStatus();
      }
    }
  }

  function segmentLabel(rawUrl) {
    try {
      const name = new URL(rawUrl).pathname.split('/').pop() || rawUrl;
      const match = name.match(/seg-(\d+)/i);
      return match ? match[1] : name;
    } catch (error) {
      return rawUrl;
    }
  }

  function syncActiveStatus() {
    status.prefetchActive = prefetchState.activeRequests.size;
    status.activeSegments = Array.from(prefetchState.activeRequests.keys(), segmentLabel);
    const now = pageWindow.performance.now();
    status.prefetchRequests = Array.from(prefetchState.activeRequests, ([url, request]) => ({
      url,
      segment: segmentLabel(url),
      elapsedMs: Math.max(0, Math.round(now - request.startedAt)),
    })).sort((left, right) => Number(left.segment) - Number(right.segment));
  }

  function syncCacheStatus() {
    status.cachedSegments = Array.from(prefetchState.mediaCache.keys(), segmentLabel);
    status.cacheBytes = prefetchState.cacheBytes;
  }

  function clearMemoryCache() {
    prefetchState.mediaCache.clear();
    prefetchState.completedUrls.clear();
    prefetchState.cacheBytes = 0;
    syncCacheStatus();
  }

  function cancelActivePrefetches(message) {
    for (const request of prefetchState.activeRequests.values()) {
      request.controller.abort();
      request.resolve(null);
    }
    prefetchState.activeRequests.clear();
    syncActiveStatus();
    status.prefetchMessage = message;
  }

  function applyPrefetchPolicy(policy) {
    const active = Array.from(prefetchState.activeRequests.keys(), (url) => ({
      url,
      segment: segmentLabel(url),
    }));
    const urlsToCancel = OlevodBufferCore.selectPrefetchesToCancel(active, policy);
    for (const url of urlsToCancel) {
      const request = prefetchState.activeRequests.get(url);
      if (!request) continue;
      request.controller.abort();
      request.resolve(null);
      prefetchState.activeRequests.delete(url);
      status.adaptivePrefetchCanceled += 1;
    }
    syncActiveStatus();
  }

  function resetPrefetchState(message) {
    prefetchState.generation += 1;
    cancelActivePrefetches(message);
    prefetchState.latestSegment = null;
    prefetchState.latestObservedUrl = null;
    prefetchState.playlistSegments = [];
    prefetchState.playlistTimeline = [];
    prefetchState.manifestUrls.clear();
    prefetchState.knownUrls.clear();
    prefetchState.ownUrls.clear();
    prefetchState.playerRequests.clear();
    clearMemoryCache();
    prefetchState.resourceCutoff = pageWindow.performance.now() - 500;
    prefetchState.videoReadyAfter = pageWindow.performance.now() + 1500;
    status.prefetchCompleted = 0;
    status.prefetchFailed = 0;
    status.manifestSegments = 0;
    status.stalePrefetchCanceled = 0;
    status.currentSegment = '-';
    status.cacheHits = 0;
    status.playerRequests = [];
    status.transferHistory = [];
    status.recentMedianMbps = 0;
    pageWindow.setTimeout(() => {
      for (const entry of pageWindow.performance.getEntriesByType('resource')) {
        recordResource(entry);
      }
    }, 250);
  }

  function checkPlaybackContext() {
    const currentPageUrl = pageWindow.location.href;
    if (currentPageUrl !== prefetchState.pageUrl) {
      prefetchState.pageUrl = currentPageUrl;
      status.pageChanges += 1;
      resetPrefetchState('Video changed; previous prefetch stopped and cleared');
    }
  }

  function findTimelineIndex(currentTime) {
    const timeline = prefetchState.playlistTimeline;
    if (!timeline.length || !Number.isFinite(currentTime)) return -1;

    return timeline.findIndex((item, index) => {
      const end = item.duration > 0
        ? item.start + item.duration
        : timeline[index + 1]
          ? timeline[index + 1].start
          : Number.POSITIVE_INFINITY;
      return currentTime >= item.start && currentTime < end;
    });
  }

  function findPlaylistUrlIndex(rawUrl) {
    const playlist = prefetchState.playlistSegments;
    let index = playlist.indexOf(rawUrl);
    if (index >= 0) return index;

    try {
      const path = new URL(rawUrl).pathname;
      index = playlist.findIndex((url) => new URL(url).pathname === path);
    } catch (error) {}
    return index;
  }

  function cancelStalePrefetches(currentIndex) {
    if (currentIndex < 0) return;

    for (const [url, request] of prefetchState.activeRequests) {
      const requestIndex = findPlaylistUrlIndex(url);
      if (requestIndex >= 0 && requestIndex <= currentIndex) {
        request.controller.abort();
        request.resolve(null);
        prefetchState.activeRequests.delete(url);
        status.stalePrefetchCanceled += 1;
      }
    }

    for (const [url, cached] of prefetchState.mediaCache) {
      const cachedIndex = findPlaylistUrlIndex(url);
      if (cachedIndex >= 0 && cachedIndex <= currentIndex) {
        prefetchState.mediaCache.delete(url);
        prefetchState.completedUrls.delete(url);
        prefetchState.cacheBytes = Math.max(0, prefetchState.cacheBytes - cached.data.byteLength);
      }
    }
    syncActiveStatus();
    syncCacheStatus();
  }

  function pumpPrefetch(video, policy) {
    if (!video) return;
    if (pageWindow.performance.now() < prefetchState.videoReadyAfter) return;
    if (status.forwardBufferSeconds >= targetBufferSeconds) return;
    if (policy && policy.mode === 'protect-playback') return;

    const base = prefetchState.latestSegment;
    const currentUrl = prefetchState.latestObservedUrl;
    const playlist = prefetchState.playlistSegments;
    const candidateUrls = [];
    const timelineIndex = findTimelineIndex(video.currentTime);

    if (timelineIndex >= 0) {
      status.currentSegment = segmentLabel(playlist[timelineIndex]);
      cancelStalePrefetches(timelineIndex);
      candidateUrls.push(...playlist.slice(timelineIndex + 1, timelineIndex + 1 + prefetchLookahead));
    } else if (currentUrl && playlist.length) {
      const currentIndex = findPlaylistUrlIndex(currentUrl);

      if (currentIndex >= 0) {
        status.currentSegment = segmentLabel(playlist[currentIndex]);
        cancelStalePrefetches(currentIndex);
        candidateUrls.push(...playlist.slice(currentIndex + 1, currentIndex + 1 + prefetchLookahead));
      }
    }

    if (!candidateUrls.length && base) {
      for (let offset = 1; offset <= prefetchLookahead; offset += 1) {
        candidateUrls.push(base.build(base.number + offset));
      }
    }

    if (!candidateUrls.length) {
      status.prefetchMessage = 'Waiting for a playlist or recognizable segment order';
      return;
    }

    for (const rawUrl of candidateUrls) {
      if (prefetchState.activeRequests.size >= status.currentConcurrency) break;
      const url = canonicalUrl(rawUrl);
      if (
        prefetchState.knownUrls.has(url) ||
        prefetchState.completedUrls.has(url) ||
        prefetchState.activeRequests.has(url) ||
        prefetchState.playerRequests.has(url)
      ) {
        continue;
      }

      void prefetchSegment(url);
    }
  }

  function ensureVideoListeners(video) {
    if (!video || video.dataset.olevodBufferBoosterBound === '1') return;
    video.dataset.olevodBufferBoosterBound = '1';
    prefetchState.videoReadyAfter = pageWindow.performance.now() + 3000;

    video.addEventListener('seeking', () => {
      cancelActivePrefetches('Seek detected; old-position prefetch canceled');
      clearMemoryCache();
      prefetchState.knownUrls.clear();
      prefetchState.ownUrls.clear();
      prefetchState.resourceCutoff = pageWindow.performance.now();
      prefetchState.latestSegment = null;
      prefetchState.latestObservedUrl = null;
      prefetchState.videoReadyAfter = pageWindow.performance.now() + 500;
    });

    video.addEventListener('loadedmetadata', () => {
      prefetchState.videoReadyAfter = pageWindow.performance.now() + 1500;
    });
  }

  function getForwardBufferSeconds(video) {
    if (!video || !video.buffered || !video.buffered.length) return 0;
    const currentTime = video.currentTime;

    for (let index = 0; index < video.buffered.length; index += 1) {
      const start = video.buffered.start(index);
      const end = video.buffered.end(index);
      if (currentTime >= start - 0.25 && currentTime <= end + 0.25) {
        return Math.max(0, end - currentTime);
      }
    }

    return 0;
  }

  function ensureBadge() {
    let badge = document.getElementById('olevod-buffer-booster-status');
    if (badge) return badge;

    badge = document.createElement('div');
    badge.id = 'olevod-buffer-booster-status';
    Object.assign(badge.style, {
      position: 'fixed',
      right: '12px',
      bottom: '12px',
      zIndex: '2147483647',
      padding: '7px 10px',
      borderRadius: '6px',
      background: 'rgba(0, 0, 0, 0.78)',
      color: '#ffd166',
      font: '12px/1.4 sans-serif',
      pointerEvents: 'auto',
      whiteSpace: 'nowrap',
      maxWidth: 'calc(100vw - 24px)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    });
    document.documentElement.appendChild(badge);
    return badge;
  }

  function updateStatus() {
    const video = document.querySelector('video');
    checkPlaybackContext();
    status.forwardBufferSeconds = getForwardBufferSeconds(video);

    ensureVideoListeners(video);
    syncPlayerRequestsStatus();
    syncActiveStatus();

    const recentFailures = OlevodBufferCore.selectRecentFailures(status.transferHistory, 10);
    status.waitReason = OlevodBufferCore.deriveWaitReason({
      hasVideo: Boolean(video),
      paused: Boolean(video && video.paused),
      seeking: Boolean(video && video.seeking),
      readyState: video ? video.readyState : 0,
      forwardBufferSeconds: status.forwardBufferSeconds,
      currentSegment: status.currentSegment,
      playerRequests: status.playerRequests,
      prefetchRequests: status.prefetchRequests,
      recentFailures,
      hasPlaylist: prefetchState.playlistSegments.length > 0,
    });
    status.waitReasonText = OlevodBufferCore.formatWaitReason(status.waitReason);
    const policy = OlevodBufferCore.choosePrefetchPolicy({
      forwardBufferSeconds: status.forwardBufferSeconds,
      waitReason: status.waitReason,
      recentFailureCount: recentFailures.length,
      recentMedianMbps: status.recentMedianMbps,
    });
    status.currentConcurrency = policy.concurrency;
    status.prefetchMode = policy.mode;
    applyPrefetchPolicy(policy);
    pumpPrefetch(video, policy);

    if (!status.defaultsPatched && !status.instancePatched) {
      findAndPatchHlsInstance();
    }

    const configured = status.defaultsPatched || status.instancePatched;
    const badge = ensureBadge();
    badge.style.color = configured ? '#7CFC98' : '#ffd166';
    const cachedPreview = status.cachedSegments.length
      ? `${status.cachedSegments.slice(0, 6).join(',')}${status.cachedSegments.length > 6 ? ',...' : ''}`
      : '-';
    const failureText = status.prefetchFailed
      ? ` | failed ${status.prefetchFailed}`
      : '';
    const prefetchText = ` | current ${status.currentSegment} | prefetch ${status.prefetchActive}/${status.currentConcurrency} [${status.activeSegments.join(',') || '-'}] | memory ${status.cachedSegments.length} [${cachedPreview}] | hits ${status.cacheHits}${failureText}`;
    badge.textContent = configured
      ? `Olevod buffer: active | ahead ${status.forwardBufferSeconds.toFixed(0)}s / ${targetBufferSeconds}s${prefetchText} | wait ${status.waitReasonText}`
      : `Olevod buffer: waiting | ahead ${status.forwardBufferSeconds.toFixed(0)}s`;
    const recentTransfers = status.transferHistory
      .slice(-8)
      .reverse()
      .map(OlevodBufferCore.formatTransferMetric)
      .join('\n');
    badge.title = [
      `等待原因：${status.waitReasonText}`,
      `策略：${status.prefetchMode}，并发 ${status.currentConcurrency}，近期中位速度 ${status.recentMedianMbps.toFixed(1)} Mbps`,
      `${status.prefetchMessage}; loader patched ${status.loaderPatched}; memory ${(status.cacheBytes / 1048576).toFixed(1)} MB`,
      `取消请求：旧位置 ${status.stalePrefetchCanceled}，自适应 ${status.adaptivePrefetchCanceled}`,
      recentTransfers ? `最近分片：\n${recentTransfers}` : '最近分片：暂无完整记录',
    ].join('\n');
  }

  observeSegmentRequests();
  pageWindow.setInterval(updateStatus, 500);
  pageWindow.setTimeout(() => pageWindow.clearInterval(fallbackTimer), 30000);
})();
