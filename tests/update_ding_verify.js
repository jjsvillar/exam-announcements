// @ts-nocheck Browser instrumentation adds temporary globals to the isolated page.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = 'http://127.0.0.1:5192';
const dataFile = join(root, 'data/exam_state.json');
const hash = async () => createHash('sha256').update(await readFile(dataFile)).digest('hex');
const before = await hash();
const sampleHash = createHash('sha256').update(await readFile(join(root, 'static/sounds/TD_Default.wav'))).digest('hex');
assert.equal(sampleHash, 'f722b2cbe432c246fedc972877a96bb89042e0a5e34d6ea96536c54ba76c5a4c');
const isolated = await mkdtemp(join(dirname(root), 'exam-ding-isolated-'));
let server;
let browser;
let serverLog = '';

async function update(patch) {
    const response = await fetch(`${base}/api/state`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
    });
    assert.equal(response.status, 200);
}

try {
    for (const name of ['src', 'static', 'data', 'node_modules', 'package.json', 'svelte.config.js', 'tsconfig.json', 'vite.config.ts']) {
        await cp(join(root, name), join(isolated, name), { recursive: true });
    }
    server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5192', '--strictPort'], {
        cwd: isolated, stdio: ['ignore', 'pipe', 'pipe']
    });
    for (const stream of [server.stdout, server.stderr]) stream?.on('data', data => { serverLog += data; });
    let ready = false;
    for (let i = 0; i < 100; i++) {
        if (server.exitCode !== null) throw new Error(serverLog);
        if (serverLog.includes('127.0.0.1:5192')) {
            try { ready = (await fetch(base)).ok; } catch { /* still starting */ }
        }
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, `Server did not start: ${serverLog}`);
    const sampleResponse = await fetch(`${base}/sounds/TD_Default.wav`);
    assert.equal(sampleResponse.status, 200, 'same-origin sample is served');
    assert.equal(createHash('sha256').update(Buffer.from(await sampleResponse.arrayBuffer())).digest('hex'), sampleHash);
    await update({ examStartTime: Date.now() - 60_000, examEndTime: Date.now() + 3_600_000,
        generalInstructions: 'Initial', clarifications: 'Initial clarification', audioUrl: '' });

    browser = await chromium.launch({ headless: true,
        executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.addInitScript(() => {
        window.dingCalls = [];
        window.sseCount = 0;
        const NativeEventSource = window.EventSource;
        window.EventSource = class extends NativeEventSource {
            constructor(url, options) {
                super(url, options);
                this.addEventListener('message', () => { window.sseCount += 1; });
            }
        };
        const nativeResume = AudioContext.prototype.resume;
        AudioContext.prototype.resume = function () {
            window.dingCalls.push({ action: 'resume' });
            return nativeResume.call(this);
        };
        const nativeDecode = OfflineAudioContext.prototype.decodeAudioData;
        OfflineAudioContext.prototype.decodeAudioData = async function (bytes) {
            const sample = await nativeDecode.call(this, bytes);
            window.dingCalls.push({ action: 'decode', duration: sample.duration, channels: sample.numberOfChannels, sampleRate: sample.sampleRate });
            return sample;
        };
        const nativeSource = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            const id = window.dingCalls.filter(call => call.action === 'source').length;
            window.dingCalls.push({ action: 'source', id });
            const source = nativeSource.call(this);
            const nativeStart = source.start;
            source.start = function (time) {
                window.dingCalls.push({ action: 'start', id, time, duration: this.buffer?.duration, channels: this.buffer?.numberOfChannels, sampleRate: this.buffer?.sampleRate });
                return nativeStart.call(this, time);
            };
            const nativeStop = source.stop;
            source.stop = function (time) {
                window.dingCalls.push({ action: 'stop', id, time, audioNow: this.context.currentTime, wallNow: performance.now() });
                return nativeStop.call(this, time);
            };
            return source;
        };
    });
    const calls = () => page.evaluate(() => window.dingCalls);
    const starts = async () => (await calls()).filter(call => call.action === 'start').length;
    let received = 1;
    const send = async (patch) => {
        await update(patch);
        received += 1;
        await page.waitForFunction(count => window.sseCount >= count, received);
    };
    const button = page.getByRole('button', { name: 'Enable exam and update dings' });
    await page.goto(base);
    await page.getByText('Initial clarification').waitFor();
    await page.waitForFunction(() => window.dingCalls.some(call => call.action === 'decode'));
    const decoded = (await calls()).filter(call => call.action === 'decode');
    assert.equal(decoded.length, 1, 'one shared decoded asset');
    assert.ok(Math.abs(decoded[0].duration - 1.3667) < 0.01, 'full TD_Default sample decoded');
    assert.equal(decoded[0].channels, 2);
    assert.equal(decoded[0].sampleRate, 44100);
    assert.ok(await page.locator('.ding-toggle').isVisible(), 'control visible without a music URL');
    assert.equal(await starts(), 0, 'initial SSE snapshot is silent');
    assert.equal(await button.getAttribute('aria-pressed'), 'false');
    await button.click();
    await page.getByRole('button', { name: 'Mute exam and update dings' }).waitFor();
    assert.equal((await calls()).filter(call => call.action === 'resume').length, 1, 'resume from button gesture');
    assert.equal(await starts(), 0, 'enabling does not replay initial snapshot');

    const expectStarts = async (count, message) => {
        await page.waitForTimeout(120);
        assert.equal(await starts(), count, message);
    };
    await send({ theme: 'light', preExamInstructions: 'Not announced', audioUrl: '/music.mp3', examStartTime: Date.now() + 3_600_000 });
    assert.ok(await page.locator('.ding-toggle').isVisible(), 'ding control remains visible before exam');
    await expectStarts(0, 'unrelated fields are silent');
    await send({ generalInstructions: 'Changed instruction', clarifications: 'Changed clarification', examEndTime: Date.now() + 4_000_000 });
    await expectStarts(1, 'one snapshot changing three fields makes one ding');
    const sounds = await calls();
    const start = sounds.find(call => call.action === 'start');
    assert.ok(start && Math.abs(start.duration - decoded[0].duration) < 0.001 && start.channels === 2, 'one full decoded sample per update');
    await send({ examStartTime: Date.now() - 60_000 });
    await page.locator('.exam-view').waitFor();
    await page.getByText('Changed clarification').waitFor();
    await expectStarts(1, 'transition into exam is silent');
    await send({ generalInstructions: 'Changed instruction', clarifications: 'Changed clarification' });
    await expectStarts(1, 'duplicate snapshot is silent');
    await send({ generalInstructions: '', clarifications: '', examEndTime: null });
    await page.getByText('Changed clarification').waitFor({ state: 'hidden' });
    await expectStarts(2, 'clearing content and end time dings once');
    await page.getByRole('button', { name: 'Mute exam and update dings' }).click();
    assert.equal(await button.getAttribute('aria-pressed'), 'false');
    await send({ generalInstructions: 'Muted change' });
    await page.getByText('Muted change').waitFor();
    await expectStarts(2, 'muted changes do not schedule sound');
    await button.click();
    await expectStarts(2, 'reenabling does not replay missed update');
    await send({ clarifications: 'After reenable' });
    await page.getByText('After reenable').waitFor();
    await expectStarts(3, 'subsequent update dings');
    assert.deepEqual(errors, [], 'no browser exceptions');

    const blocked = await browser.newPage();
    blocked.on('pageerror', error => errors.push(String(error)));
    await blocked.addInitScript(() => {
        const original = AudioContext.prototype.resume;
        AudioContext.prototype.resume = function () { return Promise.reject(new Error('Blocked')); };
    });
    await blocked.goto(base);
    await blocked.getByText('After reenable').waitFor();
    await blocked.getByRole('button', { name: 'Enable exam and update dings' }).click();
    assert.equal(await blocked.getByRole('button', { name: 'Enable exam and update dings' }).getAttribute('aria-pressed'), 'false');
    await update({ clarifications: 'Blocked change' });
    await blocked.getByText('Blocked change').waitFor();
    await page.getByText('Blocked change').waitFor();
    await expectStarts(4, 'blocked-page update still gives the enabled page one ding');
    assert.deepEqual(errors, [], 'blocked audio does not break SSE');
    await blocked.close();

    const missing = await browser.newPage();
    missing.on('pageerror', error => errors.push(String(error)));
    await missing.route('**/sounds/TD_Default.wav', route => route.abort());
    await missing.addInitScript(() => {
        window.sampleStarts = 0;
        window.sampleDecoded = false;
        const decode = OfflineAudioContext.prototype.decodeAudioData;
        OfflineAudioContext.prototype.decodeAudioData = async function (bytes) {
            const sample = await decode.call(this, bytes);
            window.sampleDecoded = true;
            return sample;
        };
        const native = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () { window.sampleStarts++; return native.call(this); };
    });
    await missing.goto(base);
    await missing.getByText('Blocked change').waitFor();
    await missing.getByRole('button', { name: 'Enable exam and update dings' }).click();
    await update({ generalInstructions: 'Missing asset update' });
    await missing.getByText('Missing asset update').waitFor();
    await page.getByText('Missing asset update').waitFor();
    received += 2; // Account for the two direct updates outside send().
    assert.equal(await missing.evaluate(() => window.sampleStarts), 0, 'missing asset skips sound without delaying the update');
    assert.deepEqual(errors, [], 'missing asset does not interrupt viewer');
    await missing.waitForFunction(() => performance.getEntriesByType('resource').filter(entry => entry.name.endsWith('/sounds/TD_Default.wav')).length >= 2);
    await missing.unroute('**/sounds/TD_Default.wav');
    await update({ generalInstructions: 'Cue retried update' });
    await missing.getByText('Cue retried update').waitFor();
    await missing.waitForFunction(() => window.sampleDecoded);
    assert.equal(await missing.evaluate(() => window.sampleStarts), 0, 'cue that retried sample does not play late');
    await update({ generalInstructions: 'Cue recovered update' });
    await missing.getByText('Cue recovered update').waitFor();
    await missing.waitForFunction(() => window.sampleStarts === 1);
    await page.getByText('Cue recovered update').waitFor();
    received += 2;
    await missing.close();

    const recovered = await browser.newPage();
    recovered.on('pageerror', error => errors.push(String(error)));
    let sampleRequests = 0;
    await recovered.route('**/sounds/TD_Default.wav', route => {
        sampleRequests++;
        return sampleRequests === 1 ? route.abort() : route.continue();
    });
    await recovered.addInitScript(() => {
        window.recoveredStarts = [];
        window.sampleDecoded = false;
        const nativeDecode = OfflineAudioContext.prototype.decodeAudioData;
        OfflineAudioContext.prototype.decodeAudioData = async function (bytes) {
            const sample = await nativeDecode.call(this, bytes);
            window.sampleDecoded = true;
            return sample;
        };
        const nativeSource = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            const source = nativeSource.call(this);
            const nativeStart = source.start;
            source.start = function (when) {
                window.recoveredStarts.push({ when, duration: this.buffer?.duration });
                return nativeStart.call(this, when);
            };
            return source;
        };
    });
    await recovered.goto(base);
    await recovered.getByText('Cue recovered update').waitFor();
    await recovered.waitForFunction(() => performance.getEntriesByType('resource').some(entry => entry.name.endsWith('/sounds/TD_Default.wav')));
    assert.equal(sampleRequests, 1, 'first preload failed');
    await recovered.getByRole('button', { name: 'Enable exam and update dings' }).click();
    await recovered.waitForFunction(() => window.sampleDecoded);
    assert.equal(sampleRequests, 2, 'gesture retries failed preload once');
    assert.deepEqual(await recovered.evaluate(() => window.recoveredStarts), [], 'readiness does not replay previous updates');
    await update({ generalInstructions: 'Recovered update' });
    await recovered.getByText('Recovered update').waitFor();
    await recovered.waitForFunction(() => window.recoveredStarts.length === 1);
    assert.ok(Math.abs((await recovered.evaluate(() => window.recoveredStarts[0].duration)) - decoded[0].duration) < 0.001, 'fresh update plays full recovered sample');
    await page.getByText('Recovered update').waitFor();
    received++;
    assert.deepEqual(errors, [], 'transient load failure does not interrupt viewer');
    await recovered.close();

    await send({ examEndTime: Date.now() + 4_500 });
    await expectStarts(9, 'changing end time schedules one update ding, not the expiry alarm');
    const mutedExpiry = await page.evaluate(async () => {
        await new Promise(resolve => {
            const watch = () => {
                if (window.dingCalls.filter(call => call.action === 'start').length === 12) resolve();
                else requestAnimationFrame(watch);
            };
            watch();
        });
        const before = window.dingCalls.slice();
        document.querySelector('.ding-toggle').click();
        return { before, after: window.dingCalls.slice() };
    });
    const expiryStarts = mutedExpiry.before.filter(call => call.action === 'start').slice(9);
    assert.equal(expiryStarts.length, 3, 'expiry schedules exactly three samples');
    assert.ok(expiryStarts.every(start => Math.abs(start.duration - decoded[0].duration) < 0.001));
    assert.ok(Math.abs(expiryStarts[1].time - expiryStarts[0].time - decoded[0].duration - 0.08) < 0.02, 'first gap follows full sample');
    assert.ok(Math.abs(expiryStarts[2].time - expiryStarts[1].time - decoded[0].duration - 0.08) < 0.02, 'second gap follows full sample');
    const cancellation = mutedExpiry.after.slice(mutedExpiry.before.length).filter(call => call.action === 'stop');
    const pending = expiryStarts.slice(1);
    assert.ok(pending.every(start => start.time > cancellation[0]?.audioNow + 0.1), 'mute occurs before the pending dings start');
    assert.deepEqual(cancellation.map(call => call.id).sort(), expiryStarts.map(call => call.id).sort(), 'mute stops every active/scheduled expiry source');
    assert.ok(cancellation.every(call => Math.abs(call.time - call.audioNow) < 0.05), 'pending stops are rescheduled immediately at mute');
    assert.ok(Math.max(...cancellation.map(call => call.wallNow)) - Math.min(...cancellation.map(call => call.wallNow)) < 50, 'all stops happen in the same mute action');
    assert.equal(await button.getAttribute('aria-pressed'), 'false');
    await page.waitForTimeout(1_200);
    assert.equal(await starts(), 12, 'zero remains silent and mute does not schedule replacements');

    await button.click();
    await expectStarts(12, 'reenabling does not replay cancelled dings');

    await send({ examEndTime: Date.now() + 3_500 });
    await expectStarts(13, 'rearming produces only the usual single update ding');
    await page.waitForFunction(() => window.dingCalls.filter(call => call.action === 'start').length === 16, null, { timeout: 6_000 });
    assert.equal(await starts(), 16, 'second genuine expiry schedules three more dings');

    await page.getByRole('button', { name: 'Mute exam and update dings' }).click();
    await send({ examEndTime: Date.now() + 3_500 });
    await page.waitForFunction(() => document.querySelector('.header-time-remaining > span:last-child')?.textContent === '00:00:00', null, { timeout: 6_000 });
    await page.waitForTimeout(1_100);
    assert.equal(await starts(), 16, 'muted update and expiry stay silent');

    await update({ examEndTime: Date.now() - 5_000 });
    const alreadyExpired = await browser.newPage();
    await alreadyExpired.addInitScript(() => {
        window.expiryStarts = 0;
        const original = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            window.expiryStarts++;
            return original.call(this);
        };
    });
    alreadyExpired.on('pageerror', error => errors.push(String(error)));
    await alreadyExpired.goto(base);
    await alreadyExpired.locator('.header-time-remaining').waitFor();
    await alreadyExpired.getByRole('button', { name: 'Enable exam and update dings' }).click();
    await alreadyExpired.waitForTimeout(1_300);
    assert.equal(await alreadyExpired.evaluate(() => window.expiryStarts), 0, 'startup already-expired exam stays silent');
    await update({ examStartTime: Date.now() + 60_000, examEndTime: Date.now() + 2_500 });
    await alreadyExpired.locator('.timer-display').waitFor();
    await alreadyExpired.waitForTimeout(3_500);
    assert.equal(await alreadyExpired.evaluate(() => window.expiryStarts), 1, 'pre-exam end-time change dings once but expiry does not alarm');
    await alreadyExpired.close();

    await update({ examStartTime: Date.now() - 60_000, examEndTime: null });
    const lateSample = await browser.newPage();
    lateSample.on('pageerror', error => errors.push(String(error)));
    await lateSample.route('**/sounds/TD_Default.wav', route => route.abort());
    await lateSample.addInitScript(() => {
        window.lateStarts = 0;
        window.sampleDecoded = false;
        const decode = OfflineAudioContext.prototype.decodeAudioData;
        OfflineAudioContext.prototype.decodeAudioData = async function (bytes) {
            const sample = await decode.call(this, bytes);
            window.sampleDecoded = true;
            return sample;
        };
        const source = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            window.lateStarts++;
            return source.call(this);
        };
    });
    await lateSample.goto(base);
    await lateSample.getByRole('button', { name: 'Enable exam and update dings' }).click();
    await update({ examEndTime: Date.now() + 2_500 });
    await lateSample.waitForFunction(() => document.querySelector('.header-time-remaining > span:last-child')?.textContent === '00:00:00', null, { timeout: 6_000 });
    assert.equal(await lateSample.evaluate(() => window.lateStarts), 0, 'missing sample at expiry schedules no partial sequence');
    await lateSample.unroute('**/sounds/TD_Default.wav');
    await update({ examEndTime: Date.now() + 3_500 });
    await lateSample.waitForFunction(() => window.sampleDecoded);
    assert.equal(await lateSample.evaluate(() => window.lateStarts), 0, 'recovering asset does not replay old expiry or update');
    await lateSample.waitForFunction(() => window.lateStarts === 3, null, { timeout: 6_000 });
    await lateSample.close();

    const decodeRetry = await browser.newPage();
    decodeRetry.on('pageerror', error => errors.push(String(error)));
    await decodeRetry.addInitScript(() => {
        window.decodeAttempts = 0;
        window.decodeSucceeded = false;
        window.decodeStarts = 0;
        const decode = OfflineAudioContext.prototype.decodeAudioData;
        OfflineAudioContext.prototype.decodeAudioData = async function (bytes) {
            window.decodeAttempts++;
            if (window.decodeAttempts === 1) throw new Error('Transient decode failure');
            const sample = await decode.call(this, bytes);
            window.decodeSucceeded = true;
            return sample;
        };
        const source = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            window.decodeStarts++;
            return source.call(this);
        };
    });
    await decodeRetry.goto(base);
    await decodeRetry.waitForFunction(() => window.decodeAttempts === 1);
    await decodeRetry.getByRole('button', { name: 'Enable exam and update dings' }).click();
    await decodeRetry.waitForFunction(() => window.decodeSucceeded);
    assert.equal(await decodeRetry.evaluate(() => window.decodeAttempts), 2, 'one retry after decode failure');
    assert.equal(await decodeRetry.evaluate(() => window.decodeStarts), 0, 'decode recovery does not replay snapshot');
    await update({ generalInstructions: 'Decoded after failure' });
    await decodeRetry.getByText('Decoded after failure').waitFor();
    await decodeRetry.waitForFunction(() => window.decodeStarts === 1);
    await decodeRetry.close();
    assert.deepEqual(errors, [], 'no browser exceptions');
    console.log('PASS: TD_Default fetch/decode recovery via gesture/cue, no replay or partial expiry; full nonoverlapping samples, mute cancellation, rearm, startup-expired, pre-exam.');
} finally {
    await browser?.close();
    if (server) {
        server.kill('SIGTERM');
        await new Promise(resolve => { if (server.exitCode !== null) resolve(undefined); else server.once('exit', resolve); });
    }
    await rm(isolated, { recursive: true, force: true });
    assert.equal(await hash(), before, 'source data unchanged');
}
