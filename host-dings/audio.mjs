import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sound = join(homedir(), 'Library', 'Sounds', 'TD_Default.wav');

// Only fixed commands and a fixed user sound path are ever passed to native processes.
export function createMacAudio(command = run) {
    const osa = (script) => command('/usr/bin/osascript', ['-e', script], { timeout: 5000 });
    return {
        async play(signal) {
            const { stdout } = await osa('output muted of (get volume settings)');
            const wasMuted = stdout.trim() === 'true';
            if (!wasMuted && stdout.trim() !== 'false') throw new Error('Unknown output mute state');
            let restore = false;
            try {
                if (wasMuted) {
                    // Restore even if this command fails after changing system state.
                    restore = true;
                    await osa('set volume output muted false');
                }
                await command('/usr/bin/afplay', [sound], { timeout: 5000, signal });
            } finally {
                if (restore) {
                    try { await osa('set volume output muted true'); }
                    catch {
                        // A transient AppleScript failure must not be the last restoration attempt.
                        await osa('set volume output muted true');
                    }
                }
            }
        }
    };
}
