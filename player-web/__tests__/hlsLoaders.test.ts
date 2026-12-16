import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hls } from '@videojs/hlsjs-video';
import {
    BYTE_RANGE_TTFB_MS,
    SEGMENT_RETRY_CEILING,
    SEGMENT_RETRY_MAX_DELAY_MS,
    SEGMENT_RETRY_MIN_GAP_MS,
    SEGMENT_RETRY_WINDOW_MS,
    SegmentOutage,
    createLuminaryLoader,
    loadPolicyConfig,
    shouldRetrySegment,
} from '../src/adapter/hlsLoaders';
import type { LoaderCallbacks, LoaderContext } from '../src/adapter/hlsTypes';

const KEY = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

function callbacks() {
    return {
        onSuccess: vi.fn(),
        onError: vi.fn(),
        onTimeout: vi.fn(),
        onAbort: vi.fn(),
    } satisfies Partial<LoaderCallbacks> as unknown as LoaderCallbacks & Record<'onSuccess' | 'onError' | 'onTimeout', ReturnType<typeof vi.fn>>;
}

const ctx = (url: string) => ({ url }) as unknown as LoaderContext;
const loaderConfig = (timeout = 0) => ({ timeout }) as never;

function build(state: Partial<Parameters<typeof createLuminaryLoader>[0]> = {}) {
    const Loader = createLuminaryLoader({
        keyBytes: () => KEY,
        liveSource: () => undefined,
        ...state,
    });
    return new Loader(Hls.DefaultConfig as never);
}

afterEach(() => vi.restoreAllMocks());

describe('luminary://key', () => {
    it('is answered from memory with a copy of the key and never reaches the network', () => {
        const base = vi.spyOn(Hls.DefaultConfig.loader.prototype, 'load').mockImplementation(() => {});
        const cb = callbacks();
        build().load(ctx('luminary://key'), loaderConfig(), cb);

        expect(base).not.toHaveBeenCalled();
        const [response] = cb.onSuccess.mock.calls[0]!;
        expect(new Uint8Array(response.data)).toEqual(KEY);
        // hls.js keeps the result, so it must not alias the adapter's own bytes.
        expect(response.data).not.toBe(KEY.buffer);
    });

    it('tolerates the trailing slash a URL resolver appends', () => {
        const cb = callbacks();
        build().load(ctx('luminary://key/'), loaderConfig(), cb);
        expect(cb.onSuccess).toHaveBeenCalledOnce();
    });

    it('reports an error rather than a zero-length key when there is none', () => {
        const cb = callbacks();
        build({ keyBytes: () => null }).load(ctx('luminary://key'), loaderConfig(), cb);
        expect(cb.onError).toHaveBeenCalledOnce();
        expect(cb.onSuccess).not.toHaveBeenCalled();
    });

    it('reads the key at request time, so one config serves every source', () => {
        let current: Uint8Array | null = KEY;
        const loader = build({ keyBytes: () => current });
        current = null;
        const cb = callbacks();
        loader.load(ctx('luminary://key'), loaderConfig(), cb);
        expect(cb.onError).toHaveBeenCalledOnce();
    });
});

describe('everything else', () => {
    it('goes to the loader hls.js would have used', () => {
        const base = vi.spyOn(Hls.DefaultConfig.loader.prototype, 'load').mockImplementation(() => {});
        const cb = callbacks();
        build().load(ctx('https://cdn.example.com/seg.m4s'), loaderConfig(), cb);
        expect(base).toHaveBeenCalledOnce();
    });
});

describe('luminary://live/<n>', () => {
    it('is answered by the live source, as text', async () => {
        const resolveLive = vi.fn(async () => '#EXTM3U\n#EXT-X-VERSION:7\n');
        const cb = callbacks();
        build({ liveSource: () => ({ resolveLive }) }).load(ctx('luminary://live/3'), loaderConfig(), cb);
        await vi.waitFor(() => expect(cb.onSuccess).toHaveBeenCalledOnce());
        expect(resolveLive).toHaveBeenCalledWith('luminary://live/3', expect.any(AbortSignal));
        expect(cb.onSuccess.mock.calls[0]![0].data).toBe('#EXTM3U\n#EXT-X-VERSION:7\n');
    });

    it('reports the upstream status so the engine reacts to a 404 as it would have directly', async () => {
        const resolveLive = vi.fn(async () => {
            throw Object.assign(new Error('gone'), { status: 404 });
        });
        const cb = callbacks();
        build({ liveSource: () => ({ resolveLive }) }).load(ctx('luminary://live/3'), loaderConfig(), cb);
        await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledOnce());
        expect(cb.onError.mock.calls[0]![0].code).toBe(404);
    });

    it('fails with a 404 when nothing serves live playlists', () => {
        const cb = callbacks();
        build().load(ctx('luminary://live/3'), loaderConfig(), cb);
        expect(cb.onError.mock.calls[0]![0].code).toBe(404);
    });

    it('times out on the engine\'s own timeout', async () => {
        vi.useFakeTimers();
        const cb = callbacks();
        const resolveLive = () => new Promise<string>(() => {});
        build({ liveSource: () => ({ resolveLive }) }).load(ctx('luminary://live/3'), loaderConfig(500), cb);
        await vi.advanceTimersByTimeAsync(600);
        expect(cb.onTimeout).toHaveBeenCalledOnce();
        vi.useRealTimers();
    });

    it('stops listening to a request that was aborted', async () => {
        const seen: AbortSignal[] = [];
        const cb = callbacks();
        let resolve!: (text: string) => void;
        const loader = build({
            liveSource: () => ({
                resolveLive: (_uri, signal) => {
                    seen.push(signal);
                    return new Promise<string>((r) => (resolve = r));
                },
            }),
        });
        loader.load(ctx('luminary://live/3'), loaderConfig(), cb);
        loader.abort();
        resolve('#EXTM3U');
        await Promise.resolve();
        expect(seen[0]!.aborted).toBe(true);
        expect(cb.onSuccess).not.toHaveBeenCalled();
    });
});

describe('load policy', () => {
    it('waits at least a minute for the first byte of a cold byte-range chunk', () => {
        const policy = loadPolicyConfig().fragLoadPolicy!.default;
        expect(policy.maxTimeToFirstByteMs).toBeGreaterThanOrEqual(BYTE_RANGE_TTFB_MS);
    });

    it('keeps hls.js\'s load and timeout limits', () => {
        const base = Hls.DefaultConfig.fragLoadPolicy.default;
        const policy = loadPolicyConfig().fragLoadPolicy!.default;
        expect(policy.maxLoadTimeMs).toBe(base.maxLoadTimeMs);
        expect(policy.timeoutRetry).toEqual(base.timeoutRetry);
    });

    it('leaves ending a lasting outage to the player, never waiting longer than the cap', () => {
        const retry = loadPolicyConfig().fragLoadPolicy!.default.errorRetry!;
        expect(retry.maxRetryDelayMs).toBe(SEGMENT_RETRY_MAX_DELAY_MS);
        expect(retry.maxNumRetry).toBe(SEGMENT_RETRY_CEILING);
        // Even back to back, the loader's gap keeps the ceiling out of reach within the window.
        expect(SEGMENT_RETRY_CEILING * SEGMENT_RETRY_MIN_GAP_MS).toBeGreaterThan(SEGMENT_RETRY_WINDOW_MS);
        expect(retry.shouldRetry).toBe(shouldRetrySegment);
    });
});

describe('shouldRetrySegment', () => {
    const config = { maxNumRetry: 3 };

    it('retries a missing segment, a dropped connection, a server error and a timeout', () => {
        expect(shouldRetrySegment(config, 0, false, { code: 404 })).toBe(true);
        expect(shouldRetrySegment(config, 0, false, { code: 0 })).toBe(true);
        expect(shouldRetrySegment(config, 0, false, { code: 503 })).toBe(true);
        expect(shouldRetrySegment(config, 0, true, undefined)).toBe(true);
    });

    it('gives up on refused access, on a failure that is not a load, and at the ceiling', () => {
        expect(shouldRetrySegment(config, 0, false, { code: 401 })).toBe(false);
        expect(shouldRetrySegment(config, 0, false, { code: 403 })).toBe(false);
        expect(shouldRetrySegment(config, 0, false, undefined)).toBe(false);
        expect(shouldRetrySegment(config, 3, false, { code: 404 })).toBe(false);
        expect(shouldRetrySegment(null, 0, false, { code: 404 })).toBe(false);
    });
});

describe('SegmentOutage', () => {
    let clock = 0;
    const outage = (onLasting = vi.fn()) => new SegmentOutage(onLasting, () => clock);

    it('reports once it has lasted the window, and with every failure after', () => {
        clock = 0;
        const onLasting = vi.fn();
        const run = outage(onLasting);
        run.failed('seg_10.ts');
        clock = SEGMENT_RETRY_WINDOW_MS - 1;
        run.failed('seg_10.ts');
        expect(onLasting).not.toHaveBeenCalled();
        clock = SEGMENT_RETRY_WINDOW_MS;
        run.failed('seg_10.ts');
        clock += 4_000;
        run.failed('seg_10.ts');
        expect(onLasting).toHaveBeenCalledTimes(2);
    });

    it('starts over once playback moves again, not when a segment arrives', () => {
        clock = 0;
        const onLasting = vi.fn();
        const run = outage(onLasting);
        run.failed('seg_10.ts');
        clock = SEGMENT_RETRY_WINDOW_MS;
        // A rebuilt engine loads again the segment it was already playing.
        run.loaded('seg_9.ts');
        run.failed('seg_10.ts');
        expect(onLasting).toHaveBeenCalledOnce();

        run.recovered();
        run.failed('seg_11.ts');
        expect(onLasting).toHaveBeenCalledOnce();
    });

    it('holds back a segment that failed less than the gap ago, and only that one', () => {
        clock = 0;
        const run = outage();
        run.failed('seg_10.ts');
        clock = 300;
        expect(run.holdFor('seg_10.ts')).toBe(SEGMENT_RETRY_MIN_GAP_MS - 300);
        expect(run.holdFor('seg_11.ts')).toBe(0);
        clock = SEGMENT_RETRY_MIN_GAP_MS;
        expect(run.holdFor('seg_10.ts')).toBe(0);
    });
});

describe('segment loads', () => {
    const fragCtx = (url: string) => ({ url, frag: {} }) as unknown as LoaderContext;

    function buildWith(outage: SegmentOutage) {
        const Loader = createLuminaryLoader({ keyBytes: () => KEY, liveSource: () => undefined }, outage);
        return new Loader(Hls.DefaultConfig as never);
    }

    it('tells the outage of each failure and success', () => {
        const base = vi.spyOn(Hls.DefaultConfig.loader.prototype, 'load');
        const run = new SegmentOutage();
        const failed = vi.spyOn(run, 'failed');
        const loaded = vi.spyOn(run, 'loaded');

        base.mockImplementationOnce((_c, _cfg, cb) => cb.onError({ code: 404, text: '' }, _c, null, {} as never));
        buildWith(run).load(fragCtx('seg_10.ts'), loaderConfig(), callbacks());
        expect(failed).toHaveBeenCalledWith('seg_10.ts');

        base.mockImplementationOnce((_c, _cfg, cb) => cb.onSuccess({ url: 'seg_11.ts', data: '' }, {} as never, _c, null));
        buildWith(run).load(fragCtx('seg_11.ts'), loaderConfig(), callbacks());
        expect(loaded).toHaveBeenCalledWith('seg_11.ts');
    });

    it('sends a held request once the gap has passed, and drops it when aborted', () => {
        vi.useFakeTimers();
        try {
            const base = vi.spyOn(Hls.DefaultConfig.loader.prototype, 'load').mockImplementation(() => {});
            const run = new SegmentOutage();
            vi.spyOn(run, 'holdFor').mockReturnValue(600);

            buildWith(run).load(fragCtx('seg_10.ts'), loaderConfig(), callbacks());
            expect(base).not.toHaveBeenCalled();
            vi.advanceTimersByTime(600);
            expect(base).toHaveBeenCalledOnce();

            const aborted = buildWith(run);
            aborted.load(fragCtx('seg_10.ts'), loaderConfig(), callbacks());
            aborted.abort();
            vi.advanceTimersByTime(600);
            expect(base).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it('leaves playlists and keys alone', () => {
        const base = vi.spyOn(Hls.DefaultConfig.loader.prototype, 'load').mockImplementation(() => {});
        const run = new SegmentOutage();
        vi.spyOn(run, 'holdFor').mockReturnValue(600);
        buildWith(run).load(ctx('media.m3u8'), loaderConfig(), callbacks());
        expect(base).toHaveBeenCalledOnce();
    });
});
