/** @typedef {{ time: string, message: string }} BreakMessage */
export const MAX_BREAK_MESSAGE_LENGTH = 160;

/** @param {unknown} value @returns {value is BreakMessage[]} */
export function validBreaks(value) {
    if (!Array.isArray(value)) return false;
    const seen = new Set();
    return value.every((entry) => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry) ||
            typeof entry.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(entry.time) ||
            typeof entry.message !== 'string' || !entry.message.trim() ||
            entry.message.length > MAX_BREAK_MESSAGE_LENGTH || seen.has(entry.time)) return false;
        seen.add(entry.time);
        return true;
    });
}

/** @param {unknown} schedule @param {number | null} now @param {string | null} timeZone @param {number | null} examStartTime */
export function activeBreak(schedule, now, timeZone, examStartTime = null) {
    if (!validBreaks(schedule) || now === null || !Number.isFinite(now) || !timeZone) return null;
    try {
        const formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
            hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit'
        });
        /** @param {number} instant */
        const fields = (instant) => Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
        const current = fields(now);
        if (Number(current.second) >= 10) return null;
        const entry = schedule.find((item) => item.time === `${current.hour}:${current.minute}`);
        if (!entry) return null;
        const wallMinute = Date.UTC(Number(current.year), Number(current.month) - 1, Number(current.day), Number(current.hour), Number(current.minute));
        // Offsets before and after a fall-back transition produce both possible instants for a wall minute.
        const offsets = [now, now - 86_400_000].map((instant) => {
            const local = fields(instant);
            const wall = Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day), Number(local.hour), Number(local.minute), Number(local.second));
            return wall - Math.floor(instant / 1000) * 1000;
        });
        const eligible = [...new Set(offsets.map((offset) => wallMinute - offset))]
            .filter((instant) => {
                const local = fields(instant);
                return local.year === current.year && local.month === current.month &&
                    local.day === current.day && `${local.hour}:${local.minute}` === entry.time &&
                    (examStartTime === null || instant >= examStartTime);
            });
        const first = Math.min(...eligible);
        return now >= first && now < first + 10_000 ? entry : null;
    } catch {
        return null;
    }
}

/** Key a local scheduled occurrence once, including a repeated DST hour.
 * @param {unknown} schedule @param {number | null} now @param {string | null} timeZone
 * @param {number | null} examStartTime @param {number | null} examEndTime
 */
export function breakOccurrence(schedule, now, timeZone, examStartTime, examEndTime) {
    if (now === null || !timeZone || examStartTime === null || now < examStartTime ||
        (examEndTime !== null && now >= examEndTime)) return null;
    const entry = activeBreak(schedule, now, timeZone, examStartTime);
    if (!entry) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}T${entry.time}`;
}
