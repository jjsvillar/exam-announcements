// @ts-nocheck Isolated browser instrumentation extends window at runtime.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const root = process.cwd();
const isolated = await mkdtemp(join(root, '.breaks-browser-'));
const base = 'http://127.0.0.1:5198';
const server = spawn(process.execPath, [join(root, 'build/index.js')], {
    cwd: isolated, env: { ...process.env, HOST: '127.0.0.1', PORT: '5198', ORIGIN: base },
    stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log += chunk; });
let browser;
try {
    for (let n = 0; n < 100; n++) {
        if (server.exitCode !== null) throw Error(`Server exited: ${log}`);
        try { if ((await fetch(`${base}/api/time`)).ok) break; } catch { /* waiting */ }
        if (n === 99) throw Error(`Server not ready: ${log}`);
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const realTime = await (await fetch(`${base}/api/time`)).json();
    assert.equal(typeof realTime.timestamp, 'number');
    assert.ok(realTime.timeZone);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'America/New_York' });
    let serverClock = Date.parse('2026-01-01T13:30:05Z');
    let serverTimeZone = 'UTC';
    await context.route('**/api/time', route => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify({ timestamp: serverClock, timeZone: serverTimeZone }) }));
    const admin = await context.newPage();
    await admin.addInitScript(() => {
        window.sseCount = 0;
        const NativeEventSource = window.EventSource;
        window.EventSource = class extends NativeEventSource {
            constructor(...args) { super(...args); this.addEventListener('message', () => window.sseCount++); }
        };
    });
    /** @type {string[]} */
    const dialogs = [];
    admin.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept(); });
    await admin.goto(`${base}/admin`);
    await admin.getByText('Schedule times use the exam server clock (UTC)').waitFor();
    await admin.getByRole('button', { name: 'Add break' }).click();
    await admin.locator('#break-time-0').fill('13:30');
    await admin.locator('#break-message-0').fill('**Literal text** <script>alert(1)</script>');
    await admin.getByRole('button', { name: 'Add break' }).click();
    await admin.locator('#break-time-1').fill('15:45');
    await admin.locator('#break-message-1').fill('Second message');
    await admin.locator('#startTime').fill('2020-01-01T00:00');
    await admin.locator('#endTime').fill('2030-01-01T00:00');
    await admin.locator('#generalInstructions').fill('Plain general **Green general**');
    await admin.locator('#clarifications').fill('Plain clarification **Green clarification**');
    await admin.locator('#preExamInstructions').fill('Plain preview **Preview bold**');
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
    await admin.waitForTimeout(150);
    const saved = JSON.parse(await readFile(join(isolated, 'data/exam_state.json'), 'utf8'));
    assert.deepEqual(saved.breaks, [{ time: '13:30', message: '**Literal text** <script>alert(1)</script>' }, { time: '15:45', message: 'Second message' }]);
    await admin.reload();
    await admin.locator('#break-message-1').waitFor();
    assert.equal(await admin.locator('#break-time-0').inputValue(), '13:30');
    assert.equal(await admin.locator('#break-message-1').inputValue(), 'Second message');
    const viewer = await context.newPage();
    await viewer.addInitScript(() => {
        window.dingStarts = [];
        const native = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            const source = native.call(this);
            const start = source.start;
            source.start = function (when) { window.dingStarts.push({ when, duration: this.buffer?.duration }); return start.call(this, when); };
            return source;
        };
    });
    await viewer.goto(base);
    const notice = viewer.locator('.break-notice');
    await notice.waitFor();
    assert.equal(await notice.locator('strong').innerText(), 'Break at 13:30');
    assert.equal(await notice.locator('span').innerText(), saved.breaks[0].message);
    assert.equal(await notice.locator('script').count(), 0);
    const geometry = await notice.evaluate(el => ({ bounds: el.getBoundingClientRect().toJSON(), role: el.getAttribute('role'), position: getComputedStyle(el).position }));
    assert.equal(geometry.role, 'status');
    assert.equal(geometry.position, 'fixed');
    assert.ok(Math.abs(geometry.bounds.x + geometry.bounds.width / 2 - 640) < 2);
    assert.ok(Math.abs(geometry.bounds.y + geometry.bounds.height / 2 - 400) < 2, 'popup vertically centered');
    const matchBodySize = async () => {
        await viewer.waitForFunction(() => {
            const message = document.querySelector('.break-notice span');
            const body = document.querySelector('.general-instructions-content');
            return message && body && getComputedStyle(message).fontSize === getComputedStyle(body).fontSize;
        });
        return viewer.locator('.general-instructions-content').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    };
    const defaultBodySize = await matchBodySize();
    assert.ok(defaultBodySize > 0, 'default font matches actual general instructions body');
    await viewer.reload();
    await notice.waitFor();
    assert.equal(await notice.locator('span').innerText(), saved.breaks[0].message, 'refresh inside the scheduled window retains the notice');
    await admin.locator('#break-message-0').fill('Live replacement text');
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
    await viewer.getByText('Live replacement text').waitFor();
    await admin.waitForFunction(() => window.sseCount >= 2); // Consume save acknowledgement before next draft.
    assert.equal(await notice.locator('span').innerText(), 'Live replacement text');
    await viewer.locator('.general-instructions-content strong').waitFor();
    await viewer.locator('.clarification-slide strong').waitFor();
    for (const selector of ['.general-instructions-content strong', '.clarification-slide strong']) {
        assert.equal(await viewer.locator(selector).evaluate(el => getComputedStyle(el).color), 'rgb(11, 87, 66)');
    }
    assert.notEqual(await viewer.locator('.general-instructions-content p').evaluate(el => getComputedStyle(el).color), 'rgb(11, 87, 66)');
    let adminAcks = 2;
    for (const message of ['x'.repeat(160), ('A long announcement with spaces. ').repeat(5).slice(0, 160)]) {
        await admin.locator('#break-message-0').fill(message);
        await admin.getByRole('button', { name: 'Save', exact: true }).click();
        for (let attempt = 0; attempt < 30; attempt++) {
            if (JSON.parse(await readFile(join(isolated, 'data/exam_state.json'), 'utf8')).breaks[0].message === message) break;
            if (attempt === 29) throw Error(`Break save did not persist: expected ${JSON.stringify(message)}, stored ${JSON.stringify(JSON.parse(await readFile(join(isolated, 'data/exam_state.json'), 'utf8')).breaks[0].message)}, dialogs ${JSON.stringify(dialogs)}`);
            await admin.waitForTimeout(100);
        }
        await admin.waitForFunction(count => window.sseCount >= count, ++adminAcks);
        serverClock = Date.parse('2026-01-01T13:30:02Z');
        await viewer.reload();
        await viewer.setViewportSize({ width: 320, height: 568 });
        await notice.locator('span').waitFor();
        assert.equal(await notice.locator('span').innerText(), message);
        const box = await notice.evaluate(el => ({ panel: el.getBoundingClientRect().toJSON(), text: el.querySelector('span')?.getBoundingClientRect().toJSON(), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
        assert.ok(box.panel.x >= 0 && box.panel.right <= 320 && box.panel.y >= 0 && box.panel.bottom <= 568, JSON.stringify(box));
        assert.ok(Math.abs(box.panel.x + box.panel.width / 2 - 160) < 2 && Math.abs(box.panel.y + box.panel.height / 2 - 284) < 2, 'compact popup centered on both axes');
        assert.ok((await matchBodySize()) > 0, 'compact/fitted break message matches body');
        assert.ok(box.text.right <= box.panel.right && box.text.left >= box.panel.left, JSON.stringify(box));
        assert.ok(box.scrollHeight <= box.clientHeight, `bounded message fits the narrow popup without hidden text: ${JSON.stringify(box)}, font ${await matchBodySize()}`);
    }
    await admin.locator('#break-message-0').fill('x'.repeat(161));
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
    assert.ok(dialogs.some(message => message.includes('at most 160 characters')));
    assert.equal(await admin.locator('#break-message-0').inputValue(), 'x'.repeat(161), 'overlong input remains editable, not truncated');
    await admin.locator('#break-message-0').fill('Live replacement text');
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
    const tooLong = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ breaks: [{ time: '13:30', message: 'x'.repeat(161) }] }) });
    assert.equal(tooLong.status, 400);
    await viewer.setViewportSize({ width: 1280, height: 800 });
    await viewer.waitForTimeout(5500);
    await notice.waitFor({ state: 'detached', timeout: 4000 });
    serverClock = Date.parse('2026-01-01T13:30:30Z');
    await viewer.reload();
    await viewer.locator('.exam-view').waitFor();
    assert.equal(await notice.count(), 0, 'no replay after the window on refresh');
    const invalid = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ breaks: [{ time: '13:30', message: 'A' }, { time: '13:30', message: 'B' }] }) });
    assert.equal(invalid.status, 400);
    assert.deepEqual(JSON.parse(await readFile(join(isolated, 'data/exam_state.json'), 'utf8')).breaks, [{ ...saved.breaks[0], message: 'Live replacement text' }, saved.breaks[1]]);
    await admin.locator('#break-time-1').fill('13:30');
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
    assert.ok(dialogs.some(message => message.includes('unique HH:mm time')));
    assert.equal(JSON.parse(await readFile(join(isolated, 'data/exam_state.json'), 'utf8')).breaks[1].time, '15:45');
    await admin.locator('#break-time-1').fill('15:45');
    await admin.getByRole('button', { name: 'Remove break 1' }).click();
    await admin.getByRole('button', { name: 'Save', exact: true }).click();
    await admin.reload();
    await admin.locator('#break-message-0').waitFor();
    assert.equal(await admin.locator('#break-time-0').inputValue(), '15:45');
    assert.equal(await admin.locator('#break-time-1').count(), 0);
    const preExam = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ examStartTime: Date.parse('2027-01-01T00:00:00Z') }) });
    assert.equal(preExam.status, 200);
    await viewer.locator('.preexam-instructions-content strong').waitFor();
    assert.notEqual(await viewer.locator('.preexam-instructions-content strong').evaluate(el => getComputedStyle(el).color), 'rgb(11, 87, 66)');
    assert.equal(await notice.count(), 0, 'no notice before the exam');
    serverTimeZone = 'America/New_York';
    const foldedState = { breaks: [{ time: '01:30', message: 'Fall break' }], examStartTime: Date.parse('2026-11-01T05:00:00Z'), examEndTime: Date.parse('2026-11-01T08:00:00Z') };
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(foldedState) })).status, 200);
    serverClock = Date.parse('2026-11-01T05:30:05Z');
    await viewer.reload();
    await notice.waitFor();
    assert.equal(await notice.locator('span').innerText(), 'Fall break', 'first fold occurrence appears');
    serverClock = Date.parse('2026-11-01T06:30:05Z');
    await viewer.reload();
    await viewer.locator('.exam-view').waitFor();
    assert.equal(await notice.count(), 0, 'second fold occurrence does not replay after first eligible occurrence');
    foldedState.examStartTime = Date.parse('2026-11-01T05:45:00Z');
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(foldedState) })).status, 200);
    await viewer.reload();
    await notice.waitFor();
    assert.equal(await notice.locator('span').innerText(), 'Fall break', 'second fold occurrence appears when first preceded exam start');

    serverTimeZone = 'UTC';
    serverClock = Date.parse('2026-01-01T09:04:58Z');
    const dingState = { examStartTime: Date.parse('2026-01-01T09:00:00Z'), examEndTime: Date.parse('2026-01-01T09:10:00Z'),
        generalInstructions: 'A long instruction paragraph that must shrink to fit the actual panel.\n\n'.repeat(150),
        breaks: [{ time: '09:05', message: 'First ding' }, { time: '09:06', message: 'Second ding' }] };
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(dingState) })).status, 200);
    await viewer.setViewportSize({ width: 1280, height: 800 });
    await viewer.reload();
    await viewer.getByRole('button', { name: 'Enable break sound' }).waitFor({ state: 'hidden' });
    await viewer.getByRole('button', { name: 'Enable exam and update dings' }).click();
    await viewer.getByRole('button', { name: 'Mute exam and update dings' }).click();
    assert.equal(await viewer.getByRole('button', { name: 'Enable break sound' }).count(), 0, 'regular mute leaves break context ready');
    await viewer.waitForFunction(defaultSize => {
        const body = document.querySelector('.general-instructions-content');
        return body && parseFloat(getComputedStyle(body).fontSize) < defaultSize;
    }, defaultBodySize);
    assert.equal(await viewer.evaluate(() => window.dingStarts.length), 0, 'sound activation does not replay');
    const jumpClock = async timestamp => {
        serverClock = Date.parse(timestamp);
        await viewer.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    };
    await jumpClock('2026-01-01T09:05:01Z');
    await viewer.waitForFunction(() => window.dingStarts.length === 1, null, { timeout: 5000 });
    assert.ok(Math.abs((await viewer.evaluate(() => window.dingStarts[0].duration)) - 1.3667) < 0.01, 'break plays full sample');
    assert.equal(await notice.locator('span').innerText(), 'First ding');
    assert.ok((await matchBodySize()) < defaultBodySize, 'fitted break message follows shrunken body');
    assert.equal(await viewer.locator('.header-time-remaining').isVisible(), true, 'timer remains visible beneath nonmodal notice');
    assert.equal((await notice.evaluate(el => el.getBoundingClientRect().toJSON())).x > 0, true);
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ breaks: [{ time: '09:05', message: 'Edited first' }, dingState.breaks[1]] }) })).status, 200);
    await notice.locator('span').getByText('Edited first').waitFor();
    assert.equal(await viewer.evaluate(() => window.dingStarts.length), 1, 'message edit and duplicate SSE do not replay');
    await viewer.reload();
    await notice.waitFor();
    assert.equal(await viewer.evaluate(() => window.dingStarts.length), 0, 'reload in window starts silently');
    await viewer.getByRole('button', { name: 'Enable break sound' }).waitFor({ state: 'hidden' });
    await jumpClock('2026-01-01T09:06:01Z');
    await viewer.waitForFunction(() => window.dingStarts.length === 1, null, { timeout: 5000 });
    assert.ok(Math.abs((await viewer.evaluate(() => window.dingStarts[0].duration)) - 1.3667) < 0.01, 'second break plays full sample');
    assert.equal(await notice.locator('span').innerText(), 'Second ding', 'distinct break re-arms');
    await jumpClock('2026-01-01T09:06:15Z');
    await notice.waitFor({ state: 'detached' });
    assert.equal(await viewer.evaluate(() => window.dingStarts.length), 1, 'no missed-window ding');

    serverClock = Date.parse('2026-01-01T09:04:58Z');
    const blocked = await context.newPage();
    await blocked.addInitScript(() => {
        window.dingStarts = [];
        let gesture = false;
        document.addEventListener('click', () => { gesture = true; }, true);
        const resume = AudioContext.prototype.resume;
        AudioContext.prototype.resume = function () {
            if (!gesture) { void this.suspend(); return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError')); }
            return resume.call(this);
        };
        const native = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function () {
            const source = native.call(this);
            const start = source.start;
            source.start = function (when) { window.dingStarts.push({ when, duration: this.buffer?.duration }); return start.call(this, when); };
            return source;
        };
    });
    await blocked.goto(base);
    const fallback = blocked.getByRole('button', { name: 'Enable break sound' });
    await fallback.waitFor();
    assert.equal(await blocked.evaluate(() => window.dingStarts.length), 0, 'blocked startup is silent');
    await fallback.click();
    await fallback.waitFor({ state: 'hidden' });
    serverClock = Date.parse('2026-01-01T09:05:01Z');
    await blocked.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await blocked.waitForFunction(() => window.dingStarts.length === 1, null, { timeout: 5000 });
    assert.ok(Math.abs((await blocked.evaluate(() => window.dingStarts[0].duration)) - 1.3667) < 0.01, 'gesture-recovered break plays full sample');
    await blocked.close();
    console.log('Browser: admin save/reopen/remove, API rejection, narrow messages, DST fold, centered fitted notice, and native one-shot break dings passed.');
} finally {
    await browser?.close();
    server.kill('SIGTERM');
    await new Promise(resolve => { if (server.exitCode !== null) resolve(undefined); else server.once('exit', resolve); });
    await rm(isolated, { recursive: true, force: true });
}
