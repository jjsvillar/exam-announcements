import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { once } from 'node:events';
import { createMacAudio } from '../host-dings/audio.mjs';
import { createHostDings } from '../host-dings/worker.mjs';

const eventually = async (predicate) => {
    for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('condition not reached');
};

test('native adapter restores prior mute on success, failure and service abort; leaves unmuted alone', async () => {
    for (const initial of [true, false]) {
        for (const outcome of ['success', 'failure', 'stop']) {
            let muted = initial;
            const calls = [];
            const controller = new AbortController();
            const command = async (exe, args, options) => {
                calls.push([exe, args, options.timeout]);
                if (exe === '/usr/bin/osascript') {
                    if (args[1].startsWith('output muted')) return { stdout: String(muted) + '\n' };
                    muted = args[1].endsWith('true');
                    return { stdout: '' };
                }
                assert.equal(exe, '/usr/bin/afplay');
                assert.deepEqual(args, [`${homedir()}/Library/Sounds/TD_Default.wav`]);
                if (outcome === 'failure') throw new Error('play failed');
                if (outcome === 'stop') { controller.abort(); throw controller.signal.reason; }
                return { stdout: '' };
            };
            const play = createMacAudio(command).play(controller.signal);
            if (outcome === 'success') await play;
            else await assert.rejects(play);
            assert.equal(muted, initial, `restored ${initial} after ${outcome}`);
            assert.equal(calls.filter(([exe]) => exe === '/usr/bin/afplay').length, 1);
            assert.equal(calls.filter(([, args]) => args[1]?.startsWith('set volume')).length, initial ? 2 : 0);
            assert.ok(calls.every(([, , timeout]) => timeout === 5000));
        }
    }
    let muted = true;
    await assert.rejects(createMacAudio(async (exe, args) => {
        if (args[1]?.startsWith('output muted')) return { stdout: 'true' };
        if (args[1]?.endsWith('false')) { muted = false; throw new Error('unmute failed late'); }
        muted = true;
        return { stdout: '' };
    }).play(new AbortController().signal));
    assert.equal(muted, true, 'failed unmute is restored');
    let restores = 0;
    await createMacAudio(async (exe, args) => {
        if (args[1]?.startsWith('output muted')) return { stdout: 'true' };
        if (args[1]?.endsWith('false')) return { stdout: '' };
        if (args[1]?.endsWith('true')) {
            if (++restores === 1) throw new Error('transient restore failure');
            return { stdout: '' };
        }
        return { stdout: '' };
    }).play(new AbortController().signal);
    assert.equal(restores, 2, 'restoration retries a transient failure');
});

test('native fetch refuses an SSE redirect to another local origin', async () => {
    let followed = 0;
    const destination = createServer((request, response) => {
        followed++;
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: {}\n\n');
    });
    destination.listen(0, '127.0.0.1');
    await once(destination, 'listening');
    const source = createServer((request, response) => {
        if (request.url === '/api/time') {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ timestamp: 1000, timeZone: 'UTC' }));
            return;
        }
        assert.equal(request.url, '/api/events');
        response.writeHead(302, { Location: `http://127.0.0.1:${destination.address().port}/api/events` });
        response.end();
    });
    source.listen(0, '127.0.0.1');
    await once(source, 'listening');
    const errors = [];
    const worker = createHostDings({ url: `http://127.0.0.1:${source.address().port}/api/events`,
        audio: { play: () => assert.fail('redirect must not produce a ding') },
        log: (...args) => errors.push(args) });
    try {
        const running = worker.start();
        await eventually(() => errors.length > 0);
        assert.equal(followed, 0, 'redirect target is never requested');
        await worker.stop();
        await running;
    } finally {
        await worker.stop();
        await Promise.all([new Promise(resolve => source.close(resolve)), new Promise(resolve => destination.close(resolve))]);
    }
});

test('disposable SSE: silent seed/reconnect, canonical updates, expiry, re-arm and stop', async () => {
    const clients = new Set();
    const server = createServer((request, response) => {
        if (request.url === '/api/time') {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ timestamp: time, timeZone: 'UTC' }));
            return;
        }
        assert.equal(request.url, '/api/events');
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        connections++;
        clients.add(response);
        response.on('close', () => clients.delete(response));
        response.write(`data: ${JSON.stringify(state)}\n\n`);
    });
    let time = 1000;
    let connections = 0;
    let state = { examStartTime: 0, examEndTime: 2000, generalInstructions: 'a', clarifications: 'a' };
    const played = [];
    const errors = [];
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/events`;
    const worker = createHostDings({ url, now: () => time, tickMs: 10,
        sleep: async (_, signal) => { if (signal.aborted) throw signal.reason; },
        audio: { play: async (signal) => { assert.equal(signal.aborted, false); played.push(time); } },
        log: (...args) => errors.push(args) });
    const broadcast = (patch) => { state = { ...state, ...patch }; for (const client of clients) client.write(`data: ${JSON.stringify(state)}\n\n`); };
    try {
        const running = worker.start();
        await eventually(() => clients.size === 1);
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(played.length, 0);
        broadcast({ theme: 'light' });
        broadcast({ generalInstructions: 'b', clarifications: 'b', examEndTime: 2100 });
        await eventually(() => played.length === 1);
        broadcast({ theme: 'dark' });
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(played.length, 1, 'unrelated update silent');
        time = 2101;
        await eventually(() => played.length === 4);
        time = 3000;
        broadcast({ examEndTime: 4000 });
        await eventually(() => played.length === 5);
        time = 4001;
        await eventually(() => played.length === 8);
        for (const client of clients) client.end();
        await eventually(() => connections === 2 && clients.size === 1);
        assert.equal(played.length, 8, 'reconnect snapshot silent');
        time = 5000;
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(played.length, 8, 'expired reconnect has no replay');
        broadcast({ examEndTime: 6000 });
        await eventually(() => played.length === 9);
        time = 6001;
        await eventually(() => played.length === 12);
        time = 7000;
        broadcast({ examEndTime: 8000 });
        await eventually(() => played.length === 13);
        broadcast({ examEndTime: 6900 });
        await eventually(() => played.length === 17);
        await worker.stop();
        await running;
        assert.equal(played.length, 17, 'state edit across zero plays one update and three expiry dings');
        assert.deepEqual(errors, []);
    } finally {
        await worker.stop();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('host uses server clock for one break ding per occurrence; edit/reconnect never replay', async () => {
    const clients = new Set();
    let connections = 0;
    const start = Date.parse('2026-01-01T09:04:58Z');
    let elapsed = 0;
    let state = { examStartTime: start - 1000, examEndTime: start + 120000,
        breaks: [{ time: '09:05', message: 'First' }, { time: '09:06', message: 'Second' }] };
    const played = [];
    let muted = true;
    const server = createServer((request, response) => {
        if (request.url === '/api/time') {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ timestamp: start + elapsed, timeZone: 'UTC' }));
            return;
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        connections++;
        clients.add(response);
        response.on('close', () => clients.delete(response));
        response.write(`data: ${JSON.stringify(state)}\n\n`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const worker = createHostDings({ url: `http://127.0.0.1:${server.address().port}/api/events`,
        now: () => 1_000_000 + elapsed, tickMs: 5,
        audio: createMacAudio(async (exe, args) => {
            if (exe === '/usr/bin/afplay') {
                assert.equal(muted, false, 'adapter unmutes only during scheduled sound');
                played.push(elapsed);
                return { stdout: '' };
            }
            if (args[1].startsWith('output muted')) return { stdout: String(muted) };
            muted = args[1].endsWith('true');
            return { stdout: '' };
        }) });
    const broadcast = (patch) => {
        state = { ...state, ...patch };
        for (const client of clients) client.write(`data: ${JSON.stringify(state)}\n\n`);
    };
    try {
        const running = worker.start();
        await eventually(() => clients.size === 1);
        elapsed = 3000;
        await eventually(() => played.length === 1);
        await eventually(() => muted === true);
        broadcast({ breaks: [{ ...state.breaks[0], message: 'Edited' }, state.breaks[1]] });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(played.length, 1);
        for (const client of clients) client.end();
        await eventually(() => connections === 2 && clients.size === 1);
        await new Promise(resolve => setTimeout(resolve, 30)); // Allow reconnect seed frame to be consumed.
        assert.equal(played.length, 1);
        elapsed = 63000;
        await eventually(() => played.length === 2);
        await eventually(() => muted === true);
        elapsed = 74000;
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(played.length, 2, 'missed window never queues a ding');
        await worker.stop();
        await running;
    } finally {
        await worker.stop();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
