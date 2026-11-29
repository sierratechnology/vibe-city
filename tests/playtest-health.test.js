import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlaytestHealthSampler, MAX_DURATION_MS, MAX_FRAME_TIMESTAMPS, MAX_SNAPSHOT_TIMESTAMPS} from '../client/playtest-health.js';

test('bounded sampler completes and summarizes deterministic frame and snapshot statistics', () => {
  let now = 1_000;
  let timerCallback;
  const sampler = createPlaytestHealthSampler({
    now: () => now,
    setTimer: callback => { timerCallback = callback; return 7; },
    clearTimer: () => {},
    requestFrame: () => 8,
    cancelFrame: () => {},
    context: () => ({browser: 'Chromium 120', viewport: '1440 × 900 CSS px', touchCapability: false, reducedMotion: false, layoutScale: 1}),
  });

  assert.equal(MAX_DURATION_MS, 30_000);
  assert.equal(MAX_FRAME_TIMESTAMPS, 10_000);
  assert.equal(MAX_SNAPSHOT_TIMESTAMPS, 2_000);
  assert.equal(sampler.state().phase, 'idle');
  assert.equal(sampler.start().phase, 'sampling');
  for (const timestamp of [1_000, 1_010, 1_030, 1_060]) sampler.frame(timestamp);
  for (const timestamp of [1_005, 1_025, 1_055]) sampler.acceptSnapshot(timestamp);
  now = 1_100;
  const early = sampler.stop();
  assert.deepEqual(early.statistics, {durationMs: 100, frameIntervals: {count: 3, medianMs: 20, p95Ms: 30, maxMs: 30}, acceptedSnapshots: 3, longestAcceptedSnapshotSilenceMs: 30, transportInterruptions: 0, reconnectRecoveries: 0});
  assert.equal(early.phase, 'complete');

  now = 2_000;
  sampler.start();
  now = 32_000;
  timerCallback();
  assert.equal(sampler.state().statistics.durationMs, 30_000);
});

test('invalid samples fail closed and cleanup is idempotent', () => {
  let clearedTimers = 0;
  let cancelledFrames = 0;
  const sampler = createPlaytestHealthSampler({
    now: () => 100,
    setTimer: () => 1,
    clearTimer: () => { clearedTimers += 1; },
    requestFrame: () => 2,
    cancelFrame: () => { cancelledFrames += 1; },
  });
  sampler.start();
  assert.equal(sampler.start().message, 'Local sample unavailable; no report was saved or sent.');
  assert.equal(sampler.state().phase, 'unavailable');
  sampler.clear();
  sampler.clear();
  assert.equal(clearedTimers, 1);
  assert.equal(cancelledFrames, 1);

  sampler.start();
  sampler.frame(10);
  sampler.frame(10);
  assert.equal(sampler.state().phase, 'unavailable');
  sampler.start();
  sampler.acceptSnapshot(Number.NaN);
  assert.equal(sampler.state().phase, 'unavailable');
});

test('sample caps and report formatter preserve the exact privacy allowlist', () => {
  let now = 0;
  const sampler = createPlaytestHealthSampler({
    now: () => now,
    setTimer: () => 1,
    clearTimer: () => {},
    requestFrame: () => 2,
    cancelFrame: () => {},
    context: () => ({browser: 'Firefox 145', viewport: '390 × 844 CSS px', touchCapability: true, reducedMotion: true, layoutScale: 2, rawUserAgent: 'secret', accountId: 'private'}),
  });
  sampler.start();
  for (let index = 0; index <= MAX_FRAME_TIMESTAMPS; index += 1) sampler.frame(index + 1);
  assert.equal(sampler.state().phase, 'unavailable');

  sampler.start();
  for (let index = 0; index <= MAX_SNAPSHOT_TIMESTAMPS; index += 1) sampler.acceptSnapshot(index + 1);
  assert.equal(sampler.state().phase, 'unavailable');

  sampler.start();
  sampler.frame(1);
  sampler.frame(17);
  sampler.acceptSnapshot(2);
  now = 100;
  const result = sampler.stop();
  assert.deepEqual(Object.keys(result.context), ['browser', 'viewport', 'touchCapability', 'reducedMotion', 'layoutScale']);
  assert.match(result.report, /Browser: Firefox 145/);
  assert.match(result.report, /Touch capability \(not physical-device proof\): yes/);
  assert.match(result.report, /Accepted-snapshot silence: unavailable/);
  assert.doesNotMatch(result.report, /secret|private|user agent|account/i);
});

test('joined interruption and accepted reconnect transitions count once', () => {
  let now = 0;
  const sampler = createPlaytestHealthSampler({now: () => now, setTimer: () => 1, clearTimer: () => {}, requestFrame: () => 2, cancelFrame: () => {}});
  sampler.start();
  sampler.transportDisconnected(false);
  sampler.transportDisconnected(true);
  sampler.transportDisconnected(true);
  sampler.reconnectAccepted();
  sampler.reconnectAccepted();
  now = 10;
  const result = sampler.stop();
  assert.equal(result.statistics.transportInterruptions, 1);
  assert.equal(result.statistics.reconnectRecoveries, 1);
});
