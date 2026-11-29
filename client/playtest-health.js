export const MAX_DURATION_MS = 30_000;
export const MAX_FRAME_TIMESTAMPS = 10_000;
export const MAX_SNAPSHOT_TIMESTAMPS = 2_000;

const percentile = (values, fraction) => values[Math.max(0, Math.ceil(values.length * fraction) - 1)];
const intervals = timestamps => timestamps.slice(1).map((value, index) => value - timestamps[index]);
const unavailableMessage = 'Local sample unavailable; no report was saved or sent.';
const allowedContext = value => ({browser: value.browser, viewport: value.viewport, touchCapability: value.touchCapability, reducedMotion: value.reducedMotion, layoutScale: value.layoutScale});
const milliseconds = value => value === null ? 'unavailable' : `${value.toFixed(1)} ms`;

export function createPlaytestHealthSampler(options = {}) {
  const now = options.now || (() => performance.now());
  const setTimer = options.setTimer || setTimeout;
  const clearTimer = options.clearTimer || clearTimeout;
  const requestFrame = options.requestFrame || requestAnimationFrame;
  const cancelFrame = options.cancelFrame || cancelAnimationFrame;
  const context = options.context || (() => ({}));
  let phase = 'idle';
  let startedAt = null;
  let frameTimestamps = [];
  let snapshotTimestamps = [];
  let timer = null;
  let animationFrame = null;
  let statistics = null;
  let sampleContext = null;
  let transportInterruptions = 0;
  let reconnectRecoveries = 0;
  let interrupted = false;
  let message = 'Idle';
  let report = '';

  function cleanup() {
    try { if (timer !== null) clearTimer(timer); } catch {}
    try { if (animationFrame !== null) cancelFrame(animationFrame); } catch {}
    timer = null;
    animationFrame = null;
  }

  function state() {
    return {phase, statistics, context: sampleContext, message, report};
  }

  function fail() {
    cleanup();
    phase = 'unavailable';
    statistics = null;
    sampleContext = null;
    report = '';
    message = unavailableMessage;
    return state();
  }

  function pushTimestamp(target, timestamp, maximum) {
    if (phase !== 'sampling') return;
    if (!Number.isFinite(timestamp) || target.length >= maximum || target.length && timestamp <= target.at(-1)) { fail(); return; }
    target.push(timestamp);
  }

  function frame(timestamp) {
    pushTimestamp(frameTimestamps, timestamp, MAX_FRAME_TIMESTAMPS);
  }

  function animate(timestamp) {
    if (timestamp !== frameTimestamps.at(-1)) frame(timestamp);
    if (phase === 'sampling') try { animationFrame = requestFrame(animate); } catch { fail(); }
  }

  function stop() {
    if (phase !== 'sampling') return state();
    const endedAt = Math.min(now(), startedAt + MAX_DURATION_MS);
    cleanup();
    const frameValues = intervals(frameTimestamps).sort((a, b) => a - b);
    const snapshotValues = intervals(snapshotTimestamps);
    statistics = {
      durationMs: endedAt - startedAt,
      frameIntervals: frameValues.length ? {count: frameValues.length, medianMs: percentile(frameValues, .5), p95Ms: percentile(frameValues, .95), maxMs: frameValues.at(-1)} : {count: 0, medianMs: null, p95Ms: null, maxMs: null},
      acceptedSnapshots: snapshotTimestamps.length,
      longestAcceptedSnapshotSilenceMs: snapshotValues.length ? Math.max(...snapshotValues) : null,
      transportInterruptions,
      reconnectRecoveries,
    };
    phase = 'complete';
    message = 'Local sample complete; no report was saved or sent.';
    const frames = statistics.frameIntervals;
    report = ['Local playtest health report', `Duration: ${(statistics.durationMs / 1000).toFixed(2)} s`, `Browser: ${sampleContext.browser}`, `Viewport: ${sampleContext.viewport}`, `Touch capability (not physical-device proof): ${sampleContext.touchCapability ? 'yes' : 'no'}`, `Reduced motion: ${sampleContext.reducedMotion ? 'yes' : 'no'}`, `Layout scale: ${sampleContext.layoutScale}`, `Frame intervals: ${frames.count}`, `Frame median: ${milliseconds(frames.medianMs)}`, `Frame p95: ${milliseconds(frames.p95Ms)}`, `Frame max: ${milliseconds(frames.maxMs)}`, `Accepted snapshots: ${statistics.acceptedSnapshots}`, `Accepted-snapshot silence: ${milliseconds(statistics.longestAcceptedSnapshotSilenceMs)}`, `Joined transport interruptions: ${statistics.transportInterruptions}`, `Automatic reconnect recoveries: ${statistics.reconnectRecoveries}`].join('\n');
    return state();
  }

  function start() {
    if (phase === 'sampling') return fail();
    cleanup();
    phase = 'sampling';
    startedAt = now();
    frameTimestamps = [];
    snapshotTimestamps = [];
    statistics = null;
    sampleContext = allowedContext(context() || {});
    transportInterruptions = 0;
    reconnectRecoveries = 0;
    interrupted = false;
    message = 'Sampling locally — 30 seconds';
    report = '';
    try {
      timer = setTimer(() => { stop(); options.onComplete?.(); }, MAX_DURATION_MS);
      animationFrame = requestFrame(animate);
    } catch { return fail(); }
    return state();
  }

  function acceptSnapshot(timestamp = now()) {
    pushTimestamp(snapshotTimestamps, timestamp, MAX_SNAPSHOT_TIMESTAMPS);
  }

  function transportDisconnected(wasJoined) {
    if (phase !== 'sampling' || !wasJoined || interrupted) return;
    const next = transportInterruptions + 1;
    if (!Number.isSafeInteger(next)) { fail(); return; }
    transportInterruptions = next;
    interrupted = true;
  }

  function reconnectAccepted() {
    if (phase !== 'sampling' || !interrupted) return;
    const next = reconnectRecoveries + 1;
    if (!Number.isSafeInteger(next)) { fail(); return; }
    reconnectRecoveries = next;
    interrupted = false;
  }

  function clear() {
    cleanup();
    phase = 'idle';
    statistics = null;
    sampleContext = null;
    message = 'Idle';
    report = '';
    return state();
  }

  return {start, stop, clear, frame, acceptSnapshot, transportDisconnected, reconnectAccepted, state};
}
