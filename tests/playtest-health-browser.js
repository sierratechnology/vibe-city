import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {apiAccount, startTestServer} from './auth-helper.js';
import {launchBrowser, resolveBrowserEngine} from './browser-engine.js';

const engine = process.argv[2] || 'chromium';
const scenario = process.argv[3] || 'desktop';
resolveBrowserEngine(engine);
assert.ok(['desktop', 'touch', 'zoom200', 'controller', 'automatic'].includes(scenario), 'unsupported playtest health scenario');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-playtest-health-'));
const saveFile = path.join(directory, 'world.json');
let app = startTestServer({port: 0, host: '127.0.0.1', saveFile});
await new Promise(resolve => app.server.once('listening', resolve));
const port = app.server.address().port;
const base = `http://127.0.0.1:${port}`;
const account = await apiAccount(base, 91);
const browser = await launchBrowser(engine);
const touch = scenario === 'touch';
const zoom200 = scenario === 'zoom200';
const automatic = scenario === 'automatic';
const context = await browser.newContext(touch
  ? {viewport: {width: 390, height: 844}, screen: {width: 390, height: 844}, isMobile: true, hasTouch: true, deviceScaleFactor: 2, reducedMotion: 'reduce'}
  : {viewport: zoom200 ? {width: 720, height: 450} : {width: 1440, height: 900}});
const split = account.cookie.indexOf('=');
await context.addCookies([{name: account.cookie.slice(0, split), value: account.cookie.slice(split + 1), url: base}]);
const externalRequests = [];
await context.addInitScript(automatic => {
  const nativeSetTimeout = window.setTimeout;
  window.setTimeout = (callback, delay, ...arguments_) => nativeSetTimeout(callback, automatic && delay === 30_000 ? 100 : delay, ...arguments_);
  window.__healthOutbound = [];
  window.__healthPad = {id: 'Playtest health virtual standard controller', index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({length: 16}, () => ({pressed: false})), samples: 0};
  Object.defineProperty(navigator, 'getGamepads', {value: () => {window.__healthPad.samples++;return [window.__healthPad];}});
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    try { window.__healthOutbound.push(JSON.parse(data).type); } catch {}
    return send.call(this, data);
  };
}, automatic);
const page = await context.newPage();
const press = async index => {
  for (const pressed of [true, false]) {
    const sample = await page.evaluate(({index, pressed}) => {const sample = window.__healthPad.samples;window.__healthPad.buttons[index].pressed = pressed;return sample;}, {index, pressed});
    await page.waitForFunction(sample => window.__healthPad.samples > sample, sample);
  }
};
const pageErrors = [];
page.on('pageerror', error => pageErrors.push(error.message));
page.on('request', request => {
  const url = new URL(request.url());
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) externalRequests.push(url.href);
});

try {
  await page.goto(base);
  await page.locator('#findGame').click();
  await page.waitForFunction(() => document.querySelector('#character')?.options.length > 0);
  await page.locator('#enter').click();
  await page.waitForFunction(() => window.vibeDiagnostics?.connected);
  await page.locator('#menuButton').click();
  await page.locator('#guideTab-settings').click();
  const panel = page.locator('#playtestHealth');
  await assert.doesNotReject(() => panel.getByRole('heading', {name: 'Local playtest health', level: 3}).waitFor());
  assert.match(await panel.locator('p').first().textContent(), /page-local|not saved|not sent/i);
  const status = panel.getByRole('status');
  assert.equal(await status.textContent(), 'Idle');
  const beforeActions = await page.evaluate(() => window.__healthOutbound.filter(type => !['join', 'input'].includes(type)));
  if (scenario === 'controller') {
    await press(13);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'startPlaytestHealth');
    await press(0);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'stopPlaytestHealth', 'Cross on Start must preserve virtual-controller traversal at Stop');
  } else await panel.getByRole('button', {name: 'Start 30-second sample'}).click();
  assert.equal(await status.textContent(), 'Sampling locally — 30 seconds');
  if (automatic) {
    await page.waitForTimeout(250);
    assert.deepEqual(await panel.evaluate(element => ({
      status: element.querySelector('#playtestHealthStatus').textContent,
      reportPresent: element.querySelector('#playtestHealthReport').value.length > 0,
      startDisabled: element.querySelector('#startPlaytestHealth').disabled,
      stopDisabled: element.querySelector('#stopPlaytestHealth').disabled,
      clearDisabled: element.querySelector('#clearPlaytestHealth').disabled,
    })), {status: 'Local sample complete; no report was saved or sent.', reportPresent: true, startDisabled: false, stopDisabled: true, clearDisabled: false});
    const report = panel.getByLabel('Local playtest health report');
    assert.match(await report.inputValue(), /Local playtest health report/);
    assert.equal(await panel.getByRole('button', {name: 'Start 30-second sample'}).isEnabled(), true);
    assert.equal(await panel.getByRole('button', {name: 'Stop and summarize'}).isDisabled(), true);
    assert.equal(await panel.getByRole('button', {name: 'Clear report'}).isEnabled(), true);
    await report.evaluate(element => { element.focus(); element.select(); });
    assert.equal(await report.evaluate(element => element.selectionEnd), (await report.inputValue()).length);
  } else {
  await page.locator('#closeGuide').click();
  if (zoom200) assert.equal(await page.evaluate(() => document.activeElement?.id), 'menuButton', 'pointer close must restore focus at the effective 200 percent viewport');
  await page.locator('#menuButton').click();
  await page.locator('#guideTab-settings').click();
  assert.equal(await status.textContent(), 'Sampling locally — 30 seconds', 'closing the guide must not stop sampling');
  if (zoom200) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'effective 200 percent viewport must not create horizontal page overflow');
    for (const button of await panel.getByRole('button').all()) assert.ok((await button.boundingBox()).height >= 44, 'health control target must be at least 44 CSS px tall');
    await panel.getByRole('button', {name: 'Stop and summarize'}).click();
    await panel.getByRole('button', {name: 'Clear report'}).click();
    await page.setViewportSize({width: 1440, height: 900});
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setPageScaleFactor', {pageScaleFactor: 2});
    await panel.getByRole('button', {name: 'Start 30-second sample'}).focus();
    await page.keyboard.press('Enter');
    await page.locator('#closeGuide').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'menuButton', 'keyboard close must restore focus under page scale 2');
    await page.keyboard.press('Enter');
    await page.locator('#guideTab-settings').focus();
    await page.keyboard.press('Enter');
    assert.equal(await status.textContent(), 'Sampling locally — 30 seconds', 'keyboard close and reopen must preserve sampling under page scale 2');
  }
  await page.waitForTimeout(250);

  await app.close();
  app = null;
  await page.waitForFunction(() => !window.vibeDiagnostics.connected);
  app = startTestServer({port, host: '127.0.0.1', saveFile});
  await new Promise(resolve => app.server.once('listening', resolve));
  await page.waitForFunction(() => window.vibeDiagnostics.connected, null, {timeout: 7_000});
  await page.waitForTimeout(250);
  if (scenario === 'controller') {
    await press(13);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'stopPlaytestHealth');
    await press(0);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'clearPlaytestHealth', 'Cross on Stop must preserve virtual-controller traversal at Clear');
  } else if (zoom200) {
    await panel.getByRole('button', {name: 'Stop and summarize'}).focus();
    await page.keyboard.press('Enter');
  } else await panel.getByRole('button', {name: 'Stop and summarize'}).click();

  const report = panel.getByLabel('Local playtest health report');
  assert.equal(await status.textContent(), 'Local sample complete; no report was saved or sent.');
  assert.equal(await report.getAttribute('readonly'), '');
  const text = await report.inputValue();
  for (const label of ['Duration:', 'Browser:', 'Viewport:', 'Touch capability (not physical-device proof):', 'Reduced motion:', 'Layout scale:', 'Frame intervals:', 'Frame median:', 'Frame p95:', 'Frame max:', 'Accepted snapshots:', 'Accepted-snapshot silence:', 'Joined transport interruptions: 1', 'Automatic reconnect recoveries: 1']) assert.match(text, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  if (engine === 'firefox') assert.match(text, /Browser: Firefox \d+/, 'Firefox report must use a sanitized engine-neutral family/version label');
  if (scenario !== 'controller') {
    await report.evaluate(element => { element.focus(); element.select(); });
    assert.equal(await report.evaluate(element => element.selectionEnd), text.length);
  }
  if (touch) {
    assert.match(text, /Viewport: 390 × 844 CSS px/);
    assert.match(text, /Touch capability \(not physical-device proof\): yes/);
    assert.match(text, /Reduced motion: yes/);
    for (const button of await panel.getByRole('button').all()) assert.ok((await button.boundingBox()).height >= 44, 'health control target must be at least 44 CSS px tall');
    assert.equal(await report.evaluate(element => element.scrollWidth <= element.clientWidth), true, 'report text must reflow without horizontal scrolling');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'page must not overflow horizontally');
  }
  if (zoom200) {
    assert.match(text, /Layout scale: 2/);
    await report.focus();
    await report.evaluate(element => element.scrollIntoView({block: 'nearest'}));
    assert.equal(await report.evaluate(element => {const box = element.getBoundingClientRect();return box.left >= visualViewport.offsetLeft && box.right <= visualViewport.offsetLeft + visualViewport.width;}), true, 'focused report must fit the 200 percent visual viewport');
    assert.equal(await report.evaluate(element => element.scrollWidth <= element.clientWidth), true, 'report text must reflow without horizontal scrolling at the effective 200 percent viewport');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '200 percent zoom must not create horizontal page overflow');
  }
  assert.deepEqual(await page.evaluate(() => window.__healthOutbound.filter(type => !['join', 'input'].includes(type))), beforeActions, 'health controls must not send gameplay or network actions');
  if (scenario === 'controller') await press(0);
  else if (zoom200) {
    await panel.getByRole('button', {name: 'Clear report'}).focus();
    await page.keyboard.press('Enter');
  } else await panel.getByRole('button', {name: 'Clear report'}).click();
  assert.equal(await status.textContent(), 'Idle');
  assert.equal(await report.inputValue(), '');
  }
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({engine, scenario, pageErrors: 0, externalRequests: 0, reportSelectable: true, touchEvidence: touch ? 'emulated' : false, controllerEvidence: scenario === 'controller' ? 'virtual standard' : false, transportInterruptions: automatic ? 0 : 1, reconnectRecoveries: automatic ? 0 : 1}));
} finally {
  await context.close();
  await browser.close();
  if (app) await app.close();
  fs.rmSync(directory, {recursive: true, force: true});
}
