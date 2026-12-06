import { createMacAudio } from './audio.mjs';
import { createServerClock } from '../src/lib/server-clock.js';
import { breakOccurrence } from '../src/lib/breaks.js';

const endpoint = 'http://127.0.0.1:3000/api/events';
const fields = ['generalInstructions', 'clarifications', 'examEndTime'];
const delay = (ms, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', cancel, { once: true });
});

export function createHostDings({ fetchStream = fetch, fetchTime = fetch, audio = createMacAudio(), now = () => performance.now(),
    sleep = delay, log = console.error, url = endpoint, tickMs = 250 } = {}) {
    const stopped = new AbortController();
    let connection;
    let timer;
    let resyncTimer;
    let snapshot;
    let remaining = null;
    let queue = Promise.resolve();
    let task;
    const clock = createServerClock(async () => {
        const response = await fetchTime(new URL('/api/time', url), { signal: stopped.signal, redirect: 'error' });
        if (!response.ok) throw new Error(`Host time unavailable (${response.status})`);
        return response.json();
    }, now);
    const soundedBreaks = new Set();
    let breakSeeded = false;
    const queueDings = (count) => {
        queue = queue.then(async () => {
            for (let i = 0; i < count && !stopped.signal.aborted; i++) {
                if (i) await sleep(350, stopped.signal);
                if (stopped.signal.aborted) break;
                try { await audio.play(stopped.signal); }
                catch (error) { if (!stopped.signal.aborted) log('ding playback failed', error); }
            }
        }).catch((error) => { if (!stopped.signal.aborted) log('ding queue failed', error); });
    };
    const measure = (state) => {
        if (!state || !Number.isFinite(state.examStartTime) || !Number.isFinite(state.examEndTime)) return null;
        const time = clock.now();
        if (time === null) return null;
        return time >= state.examStartTime ? state.examEndTime - time : null;
    };
    const checkBreak = (state) => {
        const instant = clock.now();
        const key = breakOccurrence(state?.breaks, instant, clock.timeZone, state?.examStartTime ?? null, state?.examEndTime ?? null);
        if (!breakSeeded) {
            if (key) soundedBreaks.add(key);
            breakSeeded = true;
        } else if (key && !soundedBreaks.has(key)) {
            soundedBreaks.add(key);
            queueDings(1);
        }
    };
    const onSnapshot = (next) => {
        if (!next || typeof next !== 'object' || Array.isArray(next)) return;
        const nextRemaining = measure(next);
        if (snapshot && fields.some((field) => next[field] !== snapshot[field])) queueDings(1);
        if (snapshot && remaining !== null && remaining > 0 && nextRemaining !== null && nextRemaining <= 0) queueDings(3);
        // The first snapshot of every connection is a silent baseline, including its clock.
        snapshot = next;
        remaining = nextRemaining;
        checkBreak(next);
    };
    const tick = () => {
        const next = measure(snapshot);
        if (remaining !== null && remaining > 0 && next !== null && next <= 0) queueDings(3);
        remaining = next;
        if (snapshot) checkBreak(snapshot);
    };
    async function consume(signal) {
        const response = await fetchStream(url, { signal, redirect: 'error', headers: { Accept: 'text/event-stream' } });
        if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
            throw new Error(`Event stream unavailable (${response.status})`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let lines = [];
        let frameSize = 0;
        try {
            while (!signal.aborted) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > 262144) throw new Error('Event stream frame too large');
                let end;
                while ((end = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, end).replace(/\r$/, '');
                    buffer = buffer.slice(end + 1);
                    if (!line) {
                        const payload = lines.join('\n');
                        lines = [];
                        frameSize = 0;
                        if (payload) {
                            try { onSnapshot(JSON.parse(payload)); }
                            catch { log('invalid event snapshot'); }
                        }
                    } else if (line.startsWith('data:')) {
                        frameSize += line.length;
                        if (frameSize > 262144) throw new Error('Event stream frame too large');
                        lines.push(line.slice(5).trimStart());
                    }
                }
            }
        } finally {
            await reader.cancel().catch(() => {});
        }
    }
    async function run() {
        let backoff = 500;
        while (!stopped.signal.aborted) {
            snapshot = undefined;
            remaining = null;
            breakSeeded = false;
            connection = new AbortController();
            const abort = () => connection.abort();
            stopped.signal.addEventListener('abort', abort, { once: true });
            timer = setInterval(tick, tickMs);
            try {
                await clock.sync();
                resyncTimer = setInterval(() => { void clock.sync().catch(error => log('host time resync failed', error)); }, 30_000);
                await consume(connection.signal);
                backoff = 500;
            } catch (error) {
                if (!stopped.signal.aborted) log('event stream disconnected', error);
            } finally {
                clearInterval(timer);
                clearInterval(resyncTimer);
                stopped.signal.removeEventListener('abort', abort);
                connection.abort();
                snapshot = undefined;
                remaining = null;
            }
            if (!stopped.signal.aborted) {
                try { await sleep(backoff, stopped.signal); } catch { break; }
                backoff = Math.min(backoff * 2, 10000);
            }
        }
        await queue;
    }
    return {
        start() { return task ??= run(); },
        async stop() { stopped.abort(); connection?.abort(); if (task) await task; else await queue; }
    };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    const worker = createHostDings();
    process.once('SIGTERM', () => { void worker.stop(); });
    process.once('SIGINT', () => { void worker.stop(); });
    await worker.start();
}
