// Production UI regressions: saved timelines survive empty auto-edit; replacement is explicit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';
const studio = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(join(tmpdir(), 'editor-ui-'));
const loader = await createServer({ root: studio, configFile: false, server: { middlewareMode: true, ws: false }, appType: 'custom', logLevel: 'error' });
const executablePath = process.env.STUDIO_CHROME ?? [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome',
  ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap((p) => [join(p, 'Google/Chrome/Application/chrome.exe'), join(p, 'Microsoft/Edge/Application/msedge.exe')]),
].find(existsSync);
assert.ok(executablePath, 'Install Chrome/Chromium or set STUDIO_CHROME for the UI test');
let backend, browser;
try {
  const { startDesktopServer } = await loader.ssrLoadModule('/server/desktopServer.ts');
  const dataRoot = join(temp, 'library');
  const rides = join(dataRoot, 'public/data/rides'), cache = join(dataRoot, '.cache');
  for (const p of [rides, cache]) mkdirSync(p, { recursive: true });
  const startUtc = '2026-01-01T12:00:00Z';
  const t = Array.from({ length: 121 }, (_, i) => i);
  const fixture = { schema: 1, id: 'synthetic-ui', startUtc, tzOffsetSec: 0, t,
    channels: { lat: t.map(() => 0), lon: t.map((i) => i * .0001), speed: t.map((i) => 5 + Math.sin(i / 10)), distance: t.map((i) => i * 10) },
    meta: { hrZones: null, laps: [], climbs: [], summary: {}, sensors: [], warnings: ['Synthetic UI fixture'] } };
  writeFileSync(join(rides, 'synthetic-ui.json'), JSON.stringify(fixture));
  writeFileSync(join(rides, 'empty-ui.json'), JSON.stringify({ ...fixture, id: 'empty-ui', channels: {} }));
  const token = randomBytes(32).toString('hex');
  backend = await startDesktopServer({ studio, dataRoot, clientDir: join(studio, 'desktop-dist/client'), hudDir: join(studio, 'desktop-dist/hud'), token });
  browser = await puppeteer.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  page.on('pageerror', error => console.error('UI error:', error));
  await page.setViewport({ width: 1440, height: 960 });
  await page.setExtraHTTPHeaders({ Authorization: `Bearer ${token}` });
  await page.evaluateOnNewDocument(() => Object.defineProperty(navigator, 'usb', { configurable: true, value: { requestDevice: () => { throw new Error('No device access expected'); } } }));
  const open = async (id = 'synthetic-ui') => {
    await page.goto(backend.origin + '/?ride=' + id);
    await page.waitForSelector('.moments-panel');
  };
  await page.goto(backend.origin + '/?activities');
  await page.waitForFunction(() => document.body.textContent.includes('USB access is unavailable'));
  assert.equal(await page.$eval('button[title^="Desktop USB"]', (b) => b.disabled), true);
  await page.setRequestInterception(true);
  const browserCapability = (req) => req.url().endsWith('/api/capabilities')
    ? req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ desktop: false, webUsb: true }) }) : req.continue();
  page.on('request', browserCapability);
  await page.reload();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Connect Garmin (USB)' && !b.disabled));
  page.off('request', browserCapability);
  await page.setRequestInterception(false);
  await page.evaluate(() => { localStorage.setItem('studio.page', '"editor"'); localStorage.setItem('studio.privacyZoneM', '0'); });
  await open();
  await page.waitForSelector('.moment .add');
  await page.click('.moment .add');
  const stored = () => page.evaluate(() => localStorage.getItem('studio.timeline.synthetic-ui'));
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('studio.timeline.synthetic-ui') ?? '[]').length === 1);
  const original = await stored();
  const build = () => page.click('.moments-panel .auto button');
  await build();
  await page.waitForFunction(() => document.querySelector('.moments-panel [role=status]')?.textContent.includes('complete footage coverage'));
  assert.equal(await stored(), original, 'no footage must preserve saved clips');
  await page.reload();
  await page.waitForSelector('.moments-panel');
  assert.equal(await stored(), original, 'timeline persists after restart');
  await page.evaluate(() => localStorage.setItem('studio.privacyZoneM', '10000'));
  await page.reload();
  await page.waitForSelector('.moments-panel');
  await build();
  await page.waitForFunction(() => document.querySelector('.moments-panel [role=status]')?.textContent.includes('hidden start/finish zone'));
  assert.equal(await stored(), original, 'private moments must preserve saved clips');
  await open('empty-ui');
  await build();
  await page.waitForFunction(() => document.querySelector('.moments-panel [role=status]')?.textContent.includes('No moments detected'));
  // Model different camera windows using the same synthetic source.
  const video = join(temp, 'synthetic.mp4');
  execFileSync(process.env.STUDIO_FFMPEG ?? 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=160x90:rate=30', '-t', '120', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
  const footage = { camera: 'front', name: 'SYNTHETIC.MP4', createdUtc: startUtc, duration: 120, clockOffsetSec: 0, brand: 'phone', rideId: 'synthetic-ui', width: 160, height: 90, displayWidth: 160, codec: 'h264', audio: null, preview: null, bottomStrip: 0, sourcePath: video };
  const register = (...files) => writeFileSync(join(cache, 'phone-footage.json'), JSON.stringify(files));
  const windowRide = 'synthetic-window';
  writeFileSync(join(rides, windowRide + '.json'), JSON.stringify({ ...fixture, id: windowRide,
    channels: { ...fixture.channels, distance: t.map((i) => 1000 + i * 10) } }));
  const windowFile = { ...footage, rideId: windowRide, clockOffsetSec: 11, duration: 9 };
  const buildWindow = async (seconds, trim, ...files) => {
    register(...files);
    await page.evaluate((m) => {
      localStorage.setItem('studio.privacyZoneM', String(m));
      localStorage.removeItem('studio.timeline.synthetic-window');
    }, trim);
    await open(windowRide);
    await page.waitForSelector('.moment .cam.ok');
    await page.select('.auto label:nth-child(2) select', String(seconds));
    await build();
    await page.waitForSelector('.auto [role=status]');
    return page.evaluate(() => JSON.parse(localStorage.getItem('studio.timeline.synthetic-window')));
  };
  // Speed peaks at 16s. The suggested 8s window fits [11,20], the requested 10s starts at 10.
  assert.deepEqual(await buildWindow(10, 0, windowFile), [], 'check the requested length before picking');
  assert.deepEqual(await buildWindow(6, 150, windowFile), [], 'the clip starts inside the hidden first 150m despite a public peak');
  const short = await buildWindow(3, 0, { ...windowFile, clockOffsetSec: 14, duration: 4, camera: 'rear' });
  assert.deepEqual(short.map(c => [c.rideStart, c.duration, c.camera]), [[14.2, 3, 'rear']], 'shorter edits can use a shorter recording');
  const late = { ...windowFile, clockOffsetSec: 12.42 };
  assert.deepEqual(await buildWindow(6, 0, late), [], '20ms of missing footage must block an auto-edit');
  const rear = { ...windowFile, camera: 'rear', name: 'REAR.MP4' };
  const fallback = await buildWindow(6, 0, late, rear);
  assert.deepEqual(fallback.map(c => c.camera), ['rear'], 'choose the camera covering the entire requested window');

  // The timeline must flag small gaps and clear a pinned source when switching main cameras.
  await page.click('.tclip .cam'); // rear -> front
  assert.ok(await page.$('.tclip.cam-front.gap'), '20ms gap must be visible on a six-second clip');
  const fractional = { ...windowFile, clockOffsetSec: 11.01, duration: 8.99 };
  register(fractional, rear);
  await page.evaluate(() => localStorage.removeItem('studio.timeline.synthetic-window'));
  await open(windowRide);
  await page.waitForSelector('.moment .cam.ok');
  await page.click('.moment .add');
  const selectedClip = () => page.evaluate(() => JSON.parse(localStorage.getItem('studio.timeline.synthetic-window'))[0]);
  const source = await selectedClip();
  assert.equal(source.sourceFile, fractional.name);
  assert.equal(source.rideStart, 11.01, 'preserve the exact source start');
  assert.equal(source.duration, 269 / 30, 'only include whole output frames within the file');
  await page.click('.tclip .cam'); // front -> PiP
  assert.equal((await selectedClip()).sourceFile, fractional.name);
  assert.equal(await page.$('.tclip.gap'), null);
  await page.click('.tclip .cam'); // PiP -> rear
  assert.equal((await selectedClip()).sourceFile, undefined);
  assert.equal(await page.$('.tclip.gap'), null, 'rear camera should resolve its own footage');
  register(fractional);
  await page.reload();
  await page.waitForSelector('.moment .cam.ok');
  await page.click('.tclip .cam'); // rear -> front
  await page.click('.tclip .cam'); // front -> PiP
  assert.ok(await page.$('.tclip.cam-pip.gap'), 'missing rear inset must be visible on the timeline');

  // Supply full synthetic footage, then exercise cancellation and accepted replacement.
  register(footage);
  await page.evaluate(() => localStorage.setItem('studio.privacyZoneM', '0'));
  await open();
  await page.waitForSelector('.moment .cam.ok');
  const cancel = new Promise((accept) => page.once('dialog', async (dialog) => { assert.match(dialog.message(), /Replace the existing 1-clip timeline/); await dialog.dismiss(); accept(); }));
  await build(); await cancel;
  assert.equal(await stored(), original, 'cancel keeps existing edits');
  const confirm = new Promise((accept) => page.once('dialog', async (dialog) => { await dialog.accept(); accept(); }));
  await build(); await confirm;
  await page.waitForFunction(() => document.querySelector('.moments-panel [role=status]')?.textContent.includes('Built a timeline'));
  assert.notEqual(await stored(), original);
  const built = await stored();
  assert.ok(JSON.parse(built).length > 0);
  await page.reload();
  await page.waitForSelector('.moments-panel');
  assert.equal(await stored(), built, 'successful replacement persists after restart');
  await page.evaluate(() => localStorage.removeItem('studio.timeline.synthetic-ui'));
  await page.reload();
  await page.waitForSelector('.moment .cam.ok');
  await build();
  await page.waitForFunction(() => document.querySelector('.moments-panel [role=status]')?.textContent.includes('Built a timeline'));
  // An open export dialog must isolate the selected clip and keep a single request in flight.
  await page.click('.tclip .inner');
  const beforeDialog = await stored();
  await page.click('.topbar .primary');
  await page.waitForSelector('.modal');
  await page.keyboard.press('Delete');
  assert.equal(await page.$$eval('.tclip', (clips) => clips.length), JSON.parse(beforeDialog).length, 'Delete must not edit the timeline behind a modal');
  let starts = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    if (req.url().endsWith('/api/export')) {
      starts++;
      if (starts === 1) {
        await pending;
        return req.abort();
      }
      return req.respond({ status: 202, contentType: 'application/json', body: JSON.stringify({ id: 'synthetic-job' }) });
    }
    if (req.url().endsWith('/api/export/synthetic-job')) return req.respond({ status: 503, body: 'Unavailable' });
    return req.continue();
  });
  const startButton = '.modal footer button';
  await page.click(startButton);
  assert.ok(await page.$('.modal footer button:disabled'), 'lock the export button immediately');
  await page.click(startButton);
  release();
  await page.waitForSelector('.modal .error');
  assert.equal(starts, 1);
  await page.click(startButton);
  await page.waitForSelector('.job .bar .error');
  assert.equal(await page.$eval(startButton, (b) => b.disabled), false, 'failed status polling must release the dialog');
  await page.click('.modal header button');
  assert.equal(await stored(), beforeDialog);
  console.log('Editor UI passed: desktop/browser USB capability, no-picks explanations, clip length, privacy, camera coverage, source timing, persistent timeline replacement and export error recovery.');
} finally {
  await browser?.close();
  await backend?.close();
  await loader.close();
  rmSync(temp, { recursive: true, force: true });
}
