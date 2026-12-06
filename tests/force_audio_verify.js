// @ts-nocheck Isolated browser test; instrumentation forwards to native audio APIs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = 'http://127.0.0.1:5193';
const sourceData = join(root, 'data/exam_state.json');
const hash = async () => createHash('sha256').update(await readFile(sourceData)).digest('hex');
const originalHash = await hash();
const isolated = await mkdtemp(join(dirname(root), 'exam-force-audio-'));
let browser;
try {
    for (const name of ['src', 'static', 'data', 'node_modules', 'package.json', 'svelte.config.js', 'tsconfig.json', 'vite.config.ts'])
        await cp(join(root, name), join(isolated, name), { recursive: true });
    await mkdir(join(isolated, 'static', 'sounds'), { recursive: true });
    const samples = 44100;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(samples, 24); wav.writeUInt32LE(samples * 2, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
    wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(1000 * Math.sin(2 * Math.PI * 440 * i / samples)), 44 + i * 2);
    await writeFile(join(isolated, 'static/sounds/synthetic.wav'), wav);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--no-sandbox'] });
    for (const [forced, hostDings] of [[false, false], [true, false], [true, true]]) {
        let log = '';
        const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5193', '--strictPort'], {
            cwd: isolated, env: { ...process.env, EXAM_FORCE_AUDIO: forced ? '1' : '0', EXAM_HOST_DINGS: hostDings ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe']
        });
        for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log += chunk; });
        try {
            let ready = false;
            for (let i = 0; i < 100; i++) {
                if (server.exitCode !== null) throw new Error(log);
                try { ready = (await fetch(base)).ok; } catch { /* starting */ }
                if (ready) break;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            assert.ok(ready, `Server did not start: ${log}`);
            const update = async patch => {
                const response = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
                assert.equal(response.status, 200);
            };
            await update({ examStartTime: Date.now() + 60000, examEndTime: Date.now() + 90000,
                audioUrl: '/sounds/synthetic.wav', backgroundType: 'video', backgroundUrl: '/sounds/synthetic.wav',
                generalInstructions: 'Baseline', clarifications: 'Baseline' });
            const page = await browser.newPage();
            const errors = [];
            page.on('pageerror', error => errors.push(String(error)));
            const sampleRequests = [];
            page.on('request', request => { if (request.url().endsWith('/sounds/TD_Default.wav')) sampleRequests.push(request.url()); });
            await page.addInitScript(forceBlocked => {
                window.audioCalls = { sample: [], play: [], resume: [] };
                window.soundGesture = false;
                document.addEventListener('click', () => { window.soundGesture = true; }, true);
                window.sseCount = 0;
                const EventSourceNative = window.EventSource;
                window.EventSource = class extends EventSourceNative {
                    constructor(...args) { super(...args); this.addEventListener('message', () => window.sseCount++); }
                };
                const originalResume = AudioContext.prototype.resume;
                AudioContext.prototype.resume = function () {
                    window.dingContext = this;
                    window.audioCalls.resume.push({ at: performance.now(), gesture: navigator.userActivation.isActive });
                    if (forceBlocked && !window.soundGesture)
                        return Promise.reject(new DOMException('Synthetic autoplay refusal', 'NotAllowedError'));
                    return originalResume.call(this);
                };
                const originalSource = AudioContext.prototype.createBufferSource;
                AudioContext.prototype.createBufferSource = function () {
                    const source = originalSource.call(this);
                    const originalStart = source.start;
                    source.start = function (time) { window.audioCalls.sample.push({ time, duration: this.buffer?.duration }); return originalStart.call(this, time); };
                    return source;
                };
                const originalPlay = HTMLMediaElement.prototype.play;
                HTMLMediaElement.prototype.play = function () {
                    window.audioCalls.play.push({ tag: this.tagName, muted: this.muted, gesture: navigator.userActivation.isActive });
                    if (forceBlocked && this.tagName === 'AUDIO' && !window.soundGesture)
                        return Promise.reject(new DOMException('Synthetic autoplay refusal', 'NotAllowedError'));
                    return originalPlay.call(this);
                };
            }, forced);
            await page.goto(base);
            await page.locator('.timer-display').waitFor();
            const audio = page.locator('audio');
            const video = page.locator('video.bg-media');
            await audio.waitFor({ state: 'attached' }); await video.waitFor();
            assert.equal(await video.evaluate(el => el.muted), true, 'background video always silent');
            assert.equal(await page.evaluate(() => window.audioCalls.sample.length), 0, 'initial state is silent');
            if (forced) {
                assert.equal(await page.locator('.mute-toggle').count(), 0, 'no music mute toggle');
                assert.equal(await page.getByRole('button', { name: 'Mute exam and update dings' }).count(), 0, 'no ding mute toggle');
                await page.waitForFunction(() => window.audioCalls.play.some(call => call.tag === 'AUDIO' && !call.muted));
                if (hostDings) {
                    assert.equal(await page.evaluate(() => window.audioCalls.resume.length), 0, 'host mode does not start browser ding audio');
                    const enableHostMusic = page.getByRole('button', { name: 'Enable sound' });
                    await enableHostMusic.waitFor();
                    await enableHostMusic.click();
                    await page.waitForFunction(() => document.querySelector('audio')?.paused === false);
                    await enableHostMusic.waitFor({ state: 'hidden' });
                    await update({ generalInstructions: 'Host-only change', clarifications: 'Host-only change' });
                    await page.waitForFunction(() => window.sseCount >= 2);
                    await update({ examStartTime: Date.now() - 60000, examEndTime: Date.now() + 1800 });
                    await page.locator('.exam-view').waitFor();
                    await page.waitForTimeout(2300);
                    assert.equal(await page.evaluate(() => window.audioCalls.sample.length), 0, 'both browser ding paths suppressed');
                    let hostClock = Date.parse('2026-01-01T09:04:58Z');
                    await page.route('**/api/time', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ timestamp: hostClock, timeZone: 'UTC' }) }));
                    await update({ examStartTime: Date.parse('2026-01-01T09:00:00Z'), examEndTime: Date.parse('2026-01-01T09:10:00Z'),
                        breaks: [{ time: '09:05', message: 'Host owns this ding' }] });
                    await page.waitForFunction(() => document.querySelector('.exam-view'));
                    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
                    hostClock = Date.parse('2026-01-01T09:05:01Z');
                    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
                    await page.getByText('Host owns this ding').waitFor();
                    await page.waitForTimeout(1100);
                    assert.equal(await page.evaluate(() => window.audioCalls.sample.length), 0, 'host-owned break has no browser duplicate');
                    assert.equal(await page.evaluate(() => window.audioCalls.resume.length), 0, 'host-owned break never unlocks browser ding audio');
                    assert.equal(sampleRequests.length, 0, 'host mode does not fetch browser sample');
                } else {
                assert.ok((await page.evaluate(() => window.audioCalls.resume.length)) > 0, 'startup tries native AudioContext');
                const enable = page.getByRole('button', { name: 'Enable sound' });
                await enable.waitFor({ timeout: 5000 });
                assert.equal(await audio.evaluate(el => el.paused), true, 'synthetic autoplay refusal leaves audio paused');
                await enable.click();
                await enable.waitFor({ state: 'hidden' });
                await page.waitForFunction(() => document.querySelector('audio')?.paused === false);
                assert.equal(await audio.evaluate(el => el.muted), false, 'configured audio plays unmuted');
                await page.evaluate(async () => { await window.dingContext.suspend(); });
                assert.equal(await page.evaluate(() => window.dingContext.state), 'suspended');
                await enable.waitFor({ state: 'visible' });
                await audio.evaluate(el => el.pause());
                const beforeRecovery = await page.evaluate(() => ({ resume: window.audioCalls.resume.length, play: window.audioCalls.play.length }));
                await enable.click();
                await enable.waitFor({ state: 'hidden' });
                assert.equal(await page.evaluate(() => window.dingContext.state), 'running', 'gesture resumes suspended ding context');
                await page.waitForFunction(() => document.querySelector('audio')?.paused === false);
                const recovery = await page.evaluate(({ resume, play }) => ({
                    resume: window.audioCalls.resume.slice(resume),
                    play: window.audioCalls.play.slice(play).filter(call => call.tag === 'AUDIO')
                }), beforeRecovery);
                assert.ok(recovery.resume.some(call => call.gesture), 'native context resume requested in gesture');
                assert.ok(recovery.play.some(call => call.gesture && !call.muted), 'native unmuted media play requested in same gesture');
                await update({ generalInstructions: 'Changed', clarifications: 'Changed' });
                await page.waitForFunction(() => window.sseCount >= 2);
                await page.waitForFunction(() => window.audioCalls.sample.length === 1);
                assert.equal(await page.evaluate(() => window.audioCalls.sample.length), 1, 'one update ding');
                await update({ examStartTime: Date.now() - 60000, examEndTime: Date.now() + 3500 });
                await page.locator('.exam-view').waitFor();
                await page.waitForFunction(() => window.audioCalls.sample.length === 5, null, { timeout: 7000 });
                const starts = await page.evaluate(() => window.audioCalls.sample);
                assert.ok(starts.every(start => Math.abs(start.duration - 1.3667) < 0.01), 'every ding plays full sample');
                assert.ok(Math.abs(starts[3].time - starts[2].time - starts[2].duration - 0.08) < 0.02 && Math.abs(starts[4].time - starts[3].time - starts[3].duration - 0.08) < 0.02, 'three expiry samples do not overlap');
                assert.equal(await audio.evaluate(el => el.paused), true, 'countdown audio stops at exam');
                await update({ examEndTime: Date.now() - 5000 });
                const expired = await browser.newPage();
                await expired.addInitScript(() => {
                    window.starts = 0;
                    const original = AudioContext.prototype.createBufferSource;
                    AudioContext.prototype.createBufferSource = function () { window.starts++; return original.call(this); };
                });
                await expired.goto(base);
                await expired.locator('.exam-view').waitFor();
                await expired.waitForTimeout(1100);
                assert.equal(await expired.locator('audio').evaluate(el => el.paused), true, 'already-started exam never autoplays countdown audio');
                assert.equal(await expired.evaluate(() => window.starts), 0, 'startup-expired state has no ding');
                await expired.close();
                }
            } else {
                assert.equal(await audio.evaluate(el => el.muted), true, 'default remains muted');
                assert.equal(await page.locator('.mute-toggle').count(), 1);
                assert.equal(await page.getByRole('button', { name: 'Enable exam and update dings' }).count(), 1);
                assert.equal(await page.getByRole('button', { name: 'Enable sound' }).count(), 0);
                assert.equal(await page.evaluate(() => window.audioCalls.resume.length), 0, 'no automatic ding unlock');
                await page.getByRole('button', { name: 'Unmute countdown audio' }).click();
                await page.waitForFunction(() => {
                    const audio = document.querySelector('audio');
                    return audio && !audio.paused && !audio.muted;
                });
                await update({ examStartTime: Date.now() - 60000 });
                await page.locator('.exam-view').waitFor();
                assert.equal(await page.locator('.mute-toggle').count(), 0, 'countdown audio control is absent during the exam');
                await page.waitForFunction(() => document.querySelector('audio')?.paused);
                assert.equal(await page.getByRole('button', { name: 'Enable exam and update dings' }).count(), 1, 'ding control remains available');
            }
            assert.deepEqual(errors, []);
            await page.close();
            console.log(`PASS: force audio ${forced ? 'ON' : 'OFF'}, host dings ${hostDings ? 'ON' : 'OFF'}; native media and ding contracts`);
        } finally {
            server.kill('SIGTERM');
            await new Promise(resolve => server.exitCode !== null || server.signalCode !== null ? resolve() : server.once('exit', resolve));
        }
    }
} finally {
    await browser?.close();
    await rm(isolated, { recursive: true, force: true });
    assert.equal(await hash(), originalHash, 'source exam state unchanged');
}
