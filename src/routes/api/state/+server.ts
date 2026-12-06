import { json, type RequestEvent } from '@sveltejs/kit';
import { updateState, usageState } from '$lib/server/state';
import { validBreaks } from '$lib/breaks.js';

export async function POST({ request }: RequestEvent) {
    const data = await request.json();

    if (data === null || typeof data !== 'object' || Array.isArray(data) ||
        (Object.hasOwn(data, 'breaks') && !validBreaks(data.breaks))) {
        return json({ success: false, error: 'Invalid break schedule' }, { status: 400 });
    }
    updateState(data);

    return json({ success: true, state: usageState });
}
