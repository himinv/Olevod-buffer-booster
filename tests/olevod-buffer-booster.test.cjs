const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadHarness() {
  const scriptPath = path.join(__dirname, '..', 'olevod-buffer-booster.user.js');
  const source = fs.readFileSync(scriptPath, 'utf8');
  let now = 0;
  const pageWindow = {
    location: { href: 'https://www.olevod.com/player/vod/test.html' },
    performance: { getEntriesByType: () => [], now: () => now },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    Node: class Node {},
  };
  const document = {
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ style: {}, dataset: {}, addEventListener: () => {} }),
    documentElement: { appendChild: () => {} },
  };
  const sandbox = {
    module: { exports: {} },
    exports: {},
    unsafeWindow: pageWindow,
    window: pageWindow,
    document,
    console,
    URL,
  };

  vm.runInNewContext(source, sandbox, { filename: scriptPath });
  return {
    core: sandbox.module.exports,
    pageWindow,
    setNow(value) {
      now = value;
    },
  };
}

function loadCore() {
  return loadHarness().core;
}

function toPlain(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

test('calculates a completed segment transfer from bytes and elapsed time', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.createTransferMetric({
      url: 'https://cdn.example/seg-64-v1-a1.ts',
      source: 'prefetch',
      startedAt: 1000,
      endedAt: 3000,
      bytes: 4 * 1024 * 1024,
      outcome: 'success',
    })),
    {
      segment: '64',
      source: 'prefetch',
      durationMs: 2000,
      bytes: 4194304,
      mbps: 16.8,
      outcome: 'success',
      detail: '',
    },
  );
});

test('identifies a player network request as the reason for an empty forward buffer', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.deriveWaitReason({
      hasVideo: true,
      paused: false,
      seeking: false,
      readyState: 1,
      forwardBufferSeconds: 0,
      currentSegment: '63',
      playerRequests: [{
        url: 'https://cdn.example/video/seg-64-v1-a1.ts',
        segment: '64',
        source: 'player-network',
        elapsedMs: 5200,
      }],
      prefetchRequests: [],
      recentFailures: [],
      hasPlaylist: true,
    })),
    {
      code: 'player-network',
      url: 'https://cdn.example/video/seg-64-v1-a1.ts',
      segment: '64',
      elapsedMs: 5200,
    },
  );
});

test('does not call a mid-range buffer healthy before the 90-second throttle threshold', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.deriveWaitReason({
      hasVideo: true,
      paused: false,
      seeking: false,
      readyState: 4,
      forwardBufferSeconds: 45,
      currentSegment: '63',
      playerRequests: [],
      prefetchRequests: [],
      recentFailures: [],
      hasPlaylist: true,
    })),
    { code: 'buffer-filling', segment: '63' },
  );
});

test('reports the latest relevant failure rather than the oldest retained failure', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.deriveWaitReason({
      hasVideo: true,
      paused: false,
      seeking: false,
      readyState: 1,
      forwardBufferSeconds: 0,
      currentSegment: '63',
      playerRequests: [],
      prefetchRequests: [],
      recentFailures: [
        { segment: '64', detail: 'HTTP 500' },
        { segment: '65', detail: 'timeout' },
      ],
      hasPlaylist: true,
    })),
    { code: 'recent-failure', segment: '65', detail: 'timeout' },
  );
});

test('formats the player wait reason with segment number and elapsed seconds', () => {
  const core = loadCore();

  assert.equal(
    core.formatWaitReason({
      code: 'player-network',
      segment: '64',
      elapsedMs: 5200,
    }),
    '播放器等待 64，源站下载 5.2s',
  );
});

test('formats a segment transfer for the hover diagnostics', () => {
  const core = loadCore();

  assert.equal(
    core.formatTransferMetric({
      segment: '64',
      source: 'prefetch',
      durationMs: 2000,
      bytes: 4194304,
      mbps: 16.8,
      outcome: 'success',
      detail: '',
    }),
    '64 预取 4.0MB 2.0s 16.8Mbps 成功',
  );
});

test('counts failures only inside the latest ten transfer attempts', () => {
  const core = loadCore();
  const history = [
    { segment: '1', outcome: 'error' },
    { segment: '2', outcome: 'timeout' },
    ...Array.from({ length: 10 }, (_, index) => ({
      segment: String(index + 3),
      outcome: 'success',
    })),
  ];

  assert.deepEqual(toPlain(core.selectRecentFailures(history, 10)), []);

  history.push({ segment: '13', outcome: 'error' });
  assert.deepEqual(toPlain(core.selectRecentFailures(history, 10)), [
    { segment: '13', outcome: 'error' },
  ]);
});

test('prioritizes the awaited segment and cancels far-ahead prefetch during a stall', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.choosePrefetchPolicy({
      forwardBufferSeconds: 0,
      waitReason: {
        code: 'prefetch-wait',
        url: 'https://cdn.example/video/seg-64-v1-a1.ts',
        segment: '64',
        elapsedMs: 3000,
      },
      recentFailureCount: 0,
      recentMedianMbps: 12,
    })),
    {
      concurrency: 1,
      cancelFarAhead: true,
      priorityUrl: 'https://cdn.example/video/seg-64-v1-a1.ts',
      prioritySegment: '64',
      mode: 'protect-playback',
    },
  );
});

test('keeps only the awaited segment when playback protection cancels far-ahead work', () => {
  const core = loadCore();
  const requests = [
    { url: 'https://cdn.example/video/seg-64-v1-a1.ts', segment: '64' },
    { url: 'https://cdn.example/audio/seg-64-v1-a1.ts', segment: '64' },
    { url: 'https://cdn.example/video/seg-65-v1-a1.ts', segment: '65' },
    { url: 'https://cdn.example/video/seg-66-v1-a1.ts', segment: '66' },
  ];

  assert.deepEqual(
    toPlain(core.selectPrefetchesToCancel(requests, {
      cancelFarAhead: true,
      priorityUrl: 'https://cdn.example/video/seg-64-v1-a1.ts',
      prioritySegment: '64',
    })),
    [
      'https://cdn.example/audio/seg-64-v1-a1.ts',
      'https://cdn.example/video/seg-65-v1-a1.ts',
      'https://cdn.example/video/seg-66-v1-a1.ts',
    ],
  );
});

test('uses four prefetch slots only when the buffer is low and playback is not competing', () => {
  const core = loadCore();

  assert.equal(
    core.choosePrefetchPolicy({
      forwardBufferSeconds: 12,
      waitReason: { code: 'buffer-low' },
      recentFailureCount: 0,
      recentMedianMbps: 12,
    }).concurrency,
    4,
  );

  assert.equal(
    core.choosePrefetchPolicy({
      forwardBufferSeconds: 120,
      waitReason: { code: 'buffer-healthy' },
      recentFailureCount: 0,
      recentMedianMbps: 12,
    }).concurrency,
    1,
  );
});

test('backs off to two slots when recent completed segments show a slow link', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.choosePrefetchPolicy({
      forwardBufferSeconds: 12,
      waitReason: { code: 'buffer-low' },
      recentFailureCount: 0,
      recentMedianMbps: 3.2,
    })),
    {
      concurrency: 2,
      cancelFarAhead: false,
      prioritySegment: null,
      mode: 'slow-link',
    },
  );
});

test('healthy-buffer throttling takes precedence over old failures', () => {
  const core = loadCore();

  assert.deepEqual(
    toPlain(core.choosePrefetchPolicy({
      forwardBufferSeconds: 120,
      waitReason: { code: 'buffer-healthy' },
      recentFailureCount: 2,
      recentMedianMbps: 3.2,
    })),
    {
      concurrency: 1,
      cancelFarAhead: false,
      prioritySegment: null,
      mode: 'buffer-healthy',
    },
  );
});

test('records player segment duration and speed and clears the active request on success', () => {
  const { pageWindow, setNow } = loadHarness();

  class FakeLoader {
    constructor() {
      this.stats = {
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
      FakeLoader.last = this;
    }

    load(context, config, callbacks) {
      this.context = context;
      this.config = config;
      this.callbacks = callbacks;
    }

    abort() {}
    destroy() {}
  }

  pageWindow.Hls = {
    DefaultConfig: {
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 60000000,
      loader: FakeLoader,
      fLoader: FakeLoader,
    },
  };

  const PatchedLoader = pageWindow.Hls.DefaultConfig.loader;
  const loader = new PatchedLoader({});
  setNow(1000);
  loader.load(
    { url: 'https://cdn.example/seg-64-v1-a1.ts' },
    {},
    { onSuccess: () => {} },
  );

  assert.deepEqual(toPlain(pageWindow.__olevodBufferBooster.playerRequests), [
    {
      url: 'https://cdn.example/seg-64-v1-a1.ts',
      segment: '64',
      source: 'player-network',
      elapsedMs: 0,
    },
  ]);

  setNow(3500);
  FakeLoader.last.stats.loaded = 2 * 1024 * 1024;
  FakeLoader.last.callbacks.onSuccess(
    {
      url: 'https://cdn.example/seg-64-v1-a1.ts',
      data: new ArrayBuffer(2 * 1024 * 1024),
      code: 200,
    },
    FakeLoader.last.stats,
    FakeLoader.last.context,
    null,
  );

  assert.deepEqual(toPlain(pageWindow.__olevodBufferBooster.playerRequests), []);
  assert.deepEqual(toPlain(pageWindow.__olevodBufferBooster.transferHistory), [
    {
      segment: '64',
      source: 'player-network',
      durationMs: 2500,
      bytes: 2097152,
      mbps: 6.7,
      outcome: 'success',
      detail: '',
    },
  ]);
});

test('does not treat manifest loader traffic as a media-segment transfer', () => {
  const { pageWindow, setNow } = loadHarness();

  class ManifestLoader {
    constructor() {
      this.stats = { loaded: 0 };
      ManifestLoader.last = this;
    }

    load(context, config, callbacks) {
      this.context = context;
      this.callbacks = callbacks;
    }

    abort() {}
    destroy() {}
  }

  pageWindow.Hls = {
    DefaultConfig: {
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 60000000,
      loader: ManifestLoader,
      fLoader: ManifestLoader,
    },
  };

  const loader = new pageWindow.Hls.DefaultConfig.loader({});
  setNow(1000);
  loader.load(
    {
      type: 'manifest',
      url: 'https://cdn.example/master.m3u8',
      responseType: 'text',
    },
    {},
    { onSuccess: () => {} },
  );

  assert.deepEqual(toPlain(pageWindow.__olevodBufferBooster.playerRequests), []);

  setNow(1500);
  ManifestLoader.last.callbacks.onSuccess(
    { url: 'https://cdn.example/master.m3u8', data: '#EXTM3U', code: 200 },
    ManifestLoader.last.stats,
    ManifestLoader.last.context,
    null,
  );

  assert.deepEqual(toPlain(pageWindow.__olevodBufferBooster.transferHistory), []);
});
