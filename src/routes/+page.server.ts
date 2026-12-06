import { env } from '$env/dynamic/private';

export function load() {
    return { forceAudio: env.EXAM_FORCE_AUDIO === '1', hostDings: env.EXAM_HOST_DINGS === '1' };
}
