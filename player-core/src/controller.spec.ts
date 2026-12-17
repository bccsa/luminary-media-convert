import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PlayerController,
    type PlayerControllerOptions,
} from './controller.js';
import { DEFAULT_ANGLE_ID } from './pipeline/pipeline.js';
import { DEFAULT_POLL_INTERVAL_MS } from './poller.js';
import { DEFAULT_LEAD_SECONDS, DEFAULT_WARM_BYTES } from './prefetch.js';
import {
    AUDIO_ONLY_ANGLE_ID,
    DEFAULT_RECOVERY_POLICY,
    type PlayerError,
} from './types.js';
import {
    CHAPTERS_VTT,
    CHUNKED_MEDIA_PLAYLIST,
    FakeAdapter,
    FakeLiveServeStrategy,
    FakeServeStrategy,
    MULTI_ANGLE_MASTER,
    PLAIN_MEDIA_PLAYLIST,
    SIMPLE_MASTER,
    SUBTITLE_MEDIA_PLAYLIST,
    TEST_KEY_HEX,
    encryptLmcenc,
    flush,
    makeFetch,
    type FakeAdapterOptions,
    type RouteBody,
} from './test-support/index.js';

const BASE = 'https://cdn.example.com/out/session';
const MASTER_URL = `${BASE}/master.m3u8`;
const EN_CHAPTERS = `${BASE}/chapters/en.vtt`;
const FR_CHAPTERS = `${BASE}/chapters/fr.vtt`;

const FR_VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nOuverture\n';

const simpleRoutes: Record<string, RouteBody> = {
    [MASTER_URL]: SIMPLE_MASTER,
    [`${BASE}/stream_1080/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/stream_720/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/stream_480/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/audio_hi_128kbps/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/audio_lo_64kbps/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
};

const multiAngleRoutes: Record<string, RouteBody> = {
    [MASTER_URL]: MULTI_ANGLE_MASTER,
    [`${BASE}/angle0_1080/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/angle0_720/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/angle1_1080/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/audio_128kbps/playlist.m3u8`]: PLAIN_MEDIA_PLAYLIST,
    [`${BASE}/subs_en/playlist.m3u8`]: SUBTITLE_MEDIA_PLAYLIST,
    [`${BASE}/subs_en/en_0.vtt`]: CHAPTERS_VTT,
};

function setup(
    routes: Record<string, RouteBody>,
    adapterOptions: FakeAdapterOptions = {},
    options: PlayerControllerOptions = {},
) {
    const adapter = new FakeAdapter(adapterOptions);
    const fake = makeFetch(routes);
    const serveStrategy = new FakeServeStrategy();
    const controller = new PlayerController(adapter, {
        fetchImpl: fake.fetchImpl,
        serveStrategy,
        // Off by default here: chunk warming has its own spec, and every other
        // test in this file counts fetches.
        prefetch: { enabled: false },
        ...options,
    });
    const errors: PlayerError[] = [];
    controller.on('error', (error) => errors.push(error));
    return { adapter, controller, serveStrategy, errors, ...fake };
}

describe('PlayerController — a subtitle pick', () => {
    it('tells the adapter the name and language of the track, and that none is chosen', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        const track = controller.getState().subtitleTracks[0]!;

        controller.setSubtitleTrack(track.id);
        expect(adapter.activeTextTrackId).toBe(track.id);
        expect(adapter.activeTextTrackHint).toEqual({
            label: track.label,
            lang: track.lang,
        });

        controller.setSubtitleTrack(null);
        expect(adapter.activeTextTrackId).toBeNull();
        expect(adapter.activeTextTrackHint).toBeUndefined();
    });
});

describe('PlayerController — a subtitle picked as a source loads', () => {
    /** The adapter's source loads and subtitle choices, in the order they reached it. */
    function recordOrder(adapter: FakeAdapter): string[] {
        const order: string[] = [];
        const load = adapter.loadSource.bind(adapter);
        const choose = adapter.setActiveTextTrack.bind(adapter);
        adapter.loadSource = async (src) => {
            order.push('load');
            return load(src);
        };
        adapter.setActiveTextTrack = (id, track) => {
            order.push(`subtitle:${id}`);
            choose(id, track);
        };
        return order;
    }

    it('tells the engine again once it has the source, so a pick made while it was prepared is not lost', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        const order = recordOrder(adapter);
        // The host picks as soon as the tracks are listed, before the engine has the source.
        let picked = false;
        controller.subscribe((state) => {
            if (!picked && state.subtitleTracks.length > 0) {
                picked = true;
                controller.setSubtitleTrack(state.subtitleTracks[0]!.id);
            }
        });
        await controller.load({ masterUrl: MASTER_URL });
        const id = controller.getState().subtitleTracks[0]!.id;
        expect(order).toEqual([`subtitle:${id}`, 'load', `subtitle:${id}`]);
        expect(controller.getState().activeSubtitleTrackId).toBe(id);
    });

    it('keeps the subtitles on across an angle switch', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        const id = controller.getState().subtitleTracks[0]!.id;
        controller.setSubtitleTrack(id);
        const order = recordOrder(adapter);

        await controller.setAngle('angle_1');
        expect(order.slice(-2)).toEqual(['load', `subtitle:${id}`]);
    });

    it('tells the engine nothing after the source when no subtitle is chosen', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        const order = recordOrder(adapter);
        await controller.load({ masterUrl: MASTER_URL });
        expect(order).toEqual(['load']);
    });
});

describe('PlayerController — a subtitle track read for its words', () => {
    it('reads the lines once per track, and nothing before a source is loaded', async () => {
        const { controller, calls } = setup(multiAngleRoutes);
        expect(await controller.readSubtitleCues('m:subs:English')).toEqual([]);

        await controller.load({ masterUrl: MASTER_URL });
        const track = controller.getState().subtitleTracks[0]!;
        const lines = await controller.readSubtitleCues(track.id);
        expect(lines.map((line) => line.text)).toEqual([
            'Opening',
            'The interview',
        ]);

        const reads = calls.filter((url) => url.endsWith('en_0.vtt')).length;
        expect(await controller.readSubtitleCues(track.id)).toEqual(lines);
        expect(calls.filter((url) => url.endsWith('en_0.vtt'))).toHaveLength(
            reads,
        );
    });

    it('is empty when the track cannot be read, and tries again when asked again', async () => {
        const { controller, routes } = setup({
            ...multiAngleRoutes,
            [`${BASE}/subs_en/en_0.vtt`]: { status: 500 },
        });
        await controller.load({ masterUrl: MASTER_URL });
        const track = controller.getState().subtitleTracks[0]!;
        expect(await controller.readSubtitleCues(track.id)).toEqual([]);

        routes.set(`${BASE}/subs_en/en_0.vtt`, CHAPTERS_VTT);
        expect(await controller.readSubtitleCues(track.id)).toHaveLength(2);
    });
});

describe('PlayerController — a live source', () => {
    const LIVE_PLAYLIST =
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:7\n' +
        '#EXTINF:4.0,\nseg7.ts\n#EXTINF:4.0,\nseg8.ts\n';
    const liveRoutes: Record<string, RouteBody> = {
        ...simpleRoutes,
        [`${BASE}/stream_1080/playlist.m3u8`]: LIVE_PLAYLIST,
        [`${BASE}/stream_720/playlist.m3u8`]: LIVE_PLAYLIST,
        [`${BASE}/stream_480/playlist.m3u8`]: LIVE_PLAYLIST,
        [`${BASE}/audio_hi_128kbps/playlist.m3u8`]: LIVE_PLAYLIST,
        [`${BASE}/audio_lo_64kbps/playlist.m3u8`]: LIVE_PLAYLIST,
    };

    it('says so in its state, while a recorded one does not', async () => {
        const live = setup(
            liveRoutes,
            {},
            { serveStrategy: new FakeLiveServeStrategy() },
        );
        expect(live.controller.getState().live).toBe(false);
        await live.controller.load({ masterUrl: MASTER_URL });
        expect(live.controller.getState().live).toBe(true);

        const recorded = setup(simpleRoutes);
        await recorded.controller.load({ masterUrl: MASTER_URL });
        expect(recorded.controller.getState().live).toBe(false);
    });

    it('switches to audio and back without carrying the old position into the reload', async () => {
        const { adapter, controller } = setup(liveRoutes, {}, { serveStrategy: new FakeLiveServeStrategy() });
        await controller.load({ masterUrl: MASTER_URL });
        adapter.emit('playing', undefined);
        adapter.advanceTo(35.9);

        await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
        adapter.advanceTo(41.2);
        await controller.setAngle(controller.getState().angles[0]!.id);

        expect(adapter.loads).toHaveLength(3);
        expect(adapter.seeks).toEqual([]);
        expect(adapter.playCount).toBe(2);
    });
});

describe('PlayerController — load', () => {
    it('serves a munged master even for an unencrypted, un-narrowed source', async () => {
        const { adapter, controller, serveStrategy } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        expect(controller.getState().lifecycle).toBe('ready');
        expect(adapter.loads).toHaveLength(1);
        expect(adapter.loads[0]?.isBlob).toBe(true);
        expect(serveStrategy.textOf(adapter.loads[0]!.url)).toContain(
            '#EXT-X-STREAM-INF',
        );
        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '1080',
            '720',
            '480',
        ]);
    });

    it('exposes angles including the audio-only pseudo-angle', async () => {
        const { controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        const state = controller.getState();
        expect(state.angles.map((a) => a.id)).toEqual([
            'angle_0',
            'angle_1',
            AUDIO_ONLY_ANGLE_ID,
        ]);
        expect(state.activeAngleId).toBe('angle_0');
        expect(state.subtitleTracks.map((t) => t.source)).toEqual(['master']);
    });

    it('applies the load-time quality cap', async () => {
        const { controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL, maxHeight: 720 });

        const state = controller.getState();
        expect(state.maxHeight).toBe(720);
        expect(state.qualities.map((q) => q.id)).toEqual(['720', '480']);
    });

    it("hands the host's bandwidth estimate to the engine as a hint, only when usable", async () => {
        const { adapter, controller } = setup(simpleRoutes);
        const spy = vi.spyOn(adapter, 'loadSource');

        await controller.load({
            masterUrl: MASTER_URL,
            bandwidthEstimate: 2_500_000,
        });
        expect(spy.mock.calls.at(-1)![0].bandwidthEstimate).toBe(2_500_000);

        for (const unusable of [
            0,
            -1,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            undefined,
        ]) {
            await controller.load({
                masterUrl: MASTER_URL,
                bandwidthEstimate: unusable,
            });
            expect(spy.mock.calls.at(-1)![0]).not.toHaveProperty(
                'bandwidthEstimate',
            );
        }
    });

    it('starts a data saver low, whatever the host measured', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        const spy = vi.spyOn(adapter, 'loadSource');

        await controller.load({
            masterUrl: MASTER_URL,
            bandwidthEstimate: 20_000_000,
            dataSaver: true,
        });
        expect(spy.mock.calls.at(-1)![0]).toMatchObject({
            bandwidthEstimate: 1_000_000,
            dataSaver: true,
        });

        await controller.load({
            masterUrl: MASTER_URL,
            bandwidthEstimate: 400_000,
            dataSaver: true,
        });
        expect(spy.mock.calls.at(-1)![0].bandwidthEstimate).toBe(400_000);

        await controller.load({ masterUrl: MASTER_URL, dataSaver: true });
        expect(spy.mock.calls.at(-1)![0].bandwidthEstimate).toBe(1_000_000);

        await controller.load({
            masterUrl: MASTER_URL,
            bandwidthEstimate: 20_000_000,
        });
        expect(spy.mock.calls.at(-1)![0]).not.toHaveProperty('dataSaver');
    });

    it('seeks to startPosition without autoplaying', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL, startPosition: 42 });
        expect(adapter.seeks).toEqual([42]);
        expect(adapter.playCount).toBe(0);
    });

    it('reports a fatal load failure as lifecycle error', async () => {
        const { controller, errors } = setup({
            [MASTER_URL]: { status: 500 },
        });
        await controller.load({ masterUrl: MASTER_URL });
        expect(controller.getState().lifecycle).toBe('error');
        expect(controller.getState().error?.code).toBe('fetch-failed');
        expect(errors).toHaveLength(1);
    });

    it('releases the previous generation on every load and on destroy', async () => {
        const { controller, serveStrategy } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        await controller.load({ masterUrl: MASTER_URL });
        expect(serveStrategy.releaseCount).toBe(2);
        controller.destroy();
        expect(serveStrategy.releaseCount).toBe(3);
    });

    it('hands the original URL to a nativeHls adapter without munging', async () => {
        const { adapter, controller, calls } = setup(multiAngleRoutes, {
            nativeHls: true,
        });
        await controller.load({ masterUrl: MASTER_URL, keyHex: TEST_KEY_HEX });
        expect(adapter.loads).toEqual([
            {
                url: MASTER_URL,
                isBlob: false,
                keyHex: TEST_KEY_HEX,
                // Resolved, never partial: the adapter runs the ladder on it.
                recovery: DEFAULT_RECOVERY_POLICY,
            },
        ]);
        // Only the master was read; no sub-playlists were fetched.
        expect(calls).toEqual([MASTER_URL]);
    });
});

describe('PlayerController — coming-soon polling', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it.each([404, 403])(
        'waits on HTTP %i and loads when the master appears — no autoplay',
        async (status) => {
            const { adapter, controller, routes, calls } = setup({
                [MASTER_URL]: { status },
            });
            const available = vi.fn();
            controller.on('master-available', available);

            await controller.load({ masterUrl: MASTER_URL });
            expect(controller.getState().lifecycle).toBe('waiting-for-master');
            expect(calls).toHaveLength(1); // the immediate first check
            // Regression: a previously loaded source must not keep playing
            // (invisibly, under the coming-soon surface) while waiting.
            expect(adapter.pauseCount).toBeGreaterThan(0);
            expect(controller.getState().playing).toBe(false);

            await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS - 1);
            expect(calls).toHaveLength(1);

            for (const [url, body] of Object.entries(simpleRoutes)) {
                routes.set(url, body);
            }
            await vi.advanceTimersByTimeAsync(1);
            await flush();

            expect(available).toHaveBeenCalledTimes(1);
            expect(controller.getState().lifecycle).toBe('ready');
            expect(adapter.loads).toHaveLength(1);
            expect(adapter.playCount).toBe(0);
        },
    );

    it('unloads the previous source, so play cannot resume it under coming soon', async () => {
        const NEXT_URL = `${BASE}/next/master.m3u8`;
        const { adapter, controller } = setup({
            ...simpleRoutes,
            [NEXT_URL]: { status: 404 },
        });
        await controller.load({ masterUrl: MASTER_URL });
        expect(adapter.unloadCount).toBe(0);

        await controller.load({ masterUrl: NEXT_URL });

        expect(controller.getState().lifecycle).toBe('waiting-for-master');
        expect(adapter.unloadCount).toBe(1);
    });

    it('shows no time from the previous source under coming soon', async () => {
        const NEXT_URL = `${BASE}/next/master.m3u8`;
        const { adapter, controller } = setup({
            ...simpleRoutes,
            [NEXT_URL]: { status: 404 },
        });
        await controller.load({ masterUrl: MASTER_URL });

        const next = controller.load({ masterUrl: NEXT_URL });
        // The old source plays on while the next master is fetched.
        adapter.advanceTo(49);
        adapter.emit('progress', { bufferedEnd: 60 });
        await next;

        expect(controller.getState().lifecycle).toBe('waiting-for-master');
        expect(controller.getState().currentTime).toBe(0);
        expect(controller.getState().bufferedEnd).toBe(0);
    });

    it('still pauses an adapter that cannot unload', async () => {
        const { adapter, controller } = setup({
            [MASTER_URL]: { status: 404 },
        });
        adapter.unload = undefined;

        await controller.load({ masterUrl: MASTER_URL });

        expect(controller.getState().lifecycle).toBe('waiting-for-master');
        expect(adapter.pauseCount).toBe(1);
    });

    it('keeps re-checking on the fixed cadence', async () => {
        const { controller, calls } = setup({ [MASTER_URL]: { status: 404 } });
        await controller.load({ masterUrl: MASTER_URL });

        await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS * 3);
        expect(calls).toHaveLength(4);
        controller.destroy();
    });

    it('stops polling on destroy()', async () => {
        const { controller, calls } = setup({ [MASTER_URL]: { status: 404 } });
        await controller.load({ masterUrl: MASTER_URL });
        controller.destroy();

        await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS * 5);
        expect(calls).toHaveLength(1);
    });

    it('fails immediately when polling is disabled', async () => {
        const { controller } = setup({ [MASTER_URL]: { status: 404 } });
        await controller.load({
            masterUrl: MASTER_URL,
            poll: { enabled: false },
        });
        expect(controller.getState().lifecycle).toBe('error');
    });
});

describe('PlayerController — setAngle', () => {
    it('preserves position and play state', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        adapter.emit('playing', undefined);
        adapter.advanceTo(73.5);
        expect(controller.getState().playing).toBe(true);

        const changed = vi.fn();
        controller.on('angle-changed', changed);
        await controller.setAngle('angle_1');

        expect(controller.getState().activeAngleId).toBe('angle_1');
        expect(changed).toHaveBeenCalledWith({ angleId: 'angle_1' });
        expect(adapter.loads).toHaveLength(2);
        expect(adapter.seeks).toEqual([73.5]);
        expect(adapter.playCount).toBe(1);
    });

    it('does not resume a paused player', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.advanceTo(10);

        await controller.setAngle('angle_1');
        expect(adapter.playCount).toBe(0);
        expect(adapter.seeks).toEqual([10]);
    });

    it('switches to the audio-only pseudo-angle with zero video fetches', async () => {
        const { adapter, controller, calls } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        const before = calls.length;

        await controller.setAngle(AUDIO_ONLY_ANGLE_ID);

        expect(controller.getState().isAudioOnly).toBe(true);
        const after = calls.slice(before);
        expect(after.some((url) => url.includes('angle'))).toBe(false);
        expect(adapter.loads.at(-1)?.isBlob).toBe(true);
    });

    it('ignores unknown ids and no-op re-selection', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        await controller.setAngle('nope');
        await controller.setAngle('angle_0');
        expect(adapter.loads).toHaveLength(1);
    });

    describe('a warm handover', () => {
        it('is asked for only when leaving audio only for a picture', async () => {
            const { adapter, controller } = setup(multiAngleRoutes, { warmHandover: true });
            await controller.load({ masterUrl: MASTER_URL });
            adapter.emit('playing', undefined);

            await controller.setAngle('angle_1');
            await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
            await controller.setAngle('angle_0');

            expect(adapter.loads.map((load) => load.handover)).toEqual([undefined, undefined, undefined, 'warm']);
        });

        it('is never asked of an adapter that cannot take one', async () => {
            const { adapter, controller } = setup(multiAngleRoutes);
            await controller.load({ masterUrl: MASTER_URL });
            await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
            await controller.setAngle('angle_0');

            expect(adapter.loads.every((load) => load.handover === undefined)).toBe(true);
        });

        it('neither seeks nor plays once the picture has taken over', async () => {
            const { adapter, controller } = setup(multiAngleRoutes, { warmHandover: true });
            await controller.load({ masterUrl: MASTER_URL });
            adapter.emit('playing', undefined);
            await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
            adapter.advanceTo(20);
            adapter.seeks.splice(0);
            const plays = adapter.playCount;

            adapter.loadOutcome = { handedOver: true };
            const changed = vi.fn();
            controller.on('angle-changed', changed);
            await controller.setAngle('angle_0');

            expect(adapter.seeks).toEqual([]);
            expect(adapter.playCount).toBe(plays);
            expect(controller.getState().activeAngleId).toBe('angle_0');
            expect(changed).toHaveBeenCalledWith({ angleId: 'angle_0' });
        });

        it('falls back to where the sound got to when the adapter loads cold', async () => {
            const { adapter, controller } = setup(multiAngleRoutes, { warmHandover: true });
            await controller.load({ masterUrl: MASTER_URL });
            adapter.emit('playing', undefined);
            await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
            adapter.advanceTo(20);
            adapter.seeks.splice(0);
            const plays = adapter.playCount;

            const loadSource = adapter.loadSource.bind(adapter);
            adapter.loadSource = async (src) => {
                await loadSource(src);
                // The sound played on while the adapter tried, and gave up.
                adapter.currentTime = 31;
            };
            await controller.setAngle('angle_0');

            expect(adapter.seeks).toEqual([31]);
            expect(adapter.playCount).toBe(plays + 1);
        });
    });
});

/**
 * A source's media playlists are served once for its whole life. An angle
 * switch, the audio toggle and a recovery re-munge serve a new master and
 * whatever playlist the new angle is the first to need, and nothing else —
 * each used to mint the whole set again, and none of it was released before
 * the next load.
 */
describe('PlayerController — serving a source once', () => {
    /** The masters served, told apart from media playlists by what they carry. */
    function masters(serveStrategy: FakeServeStrategy) {
        return serveStrategy.served.filter((item) =>
            String(item.content).includes('#EXT-X-STREAM-INF'),
        );
    }

    it('serves each media playlist once across angle switches and the audio toggle', async () => {
        const { adapter, controller, serveStrategy } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        await controller.setAngle('angle_1');
        await controller.setAngle('angle_0');
        await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
        await controller.setAngle('angle_0');

        expect(adapter.loads).toHaveLength(5);
        expect(masters(serveStrategy)).toHaveLength(5);
        // Both angle_0 renditions, angle_1's, audio and subtitles: once each.
        expect(
            serveStrategy.served.length - masters(serveStrategy).length,
        ).toBe(5);
    });

    it('reuses them on a recovery re-munge', async () => {
        const { adapter, controller, serveStrategy } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        const before = serveStrategy.served.length;

        adapter.emit('reload-requested', { reason: 'fatal', attempt: 2 });
        await flush();

        expect(adapter.loads).toHaveLength(2);
        // A new master, pointing where the first one did.
        expect(serveStrategy.served).toHaveLength(before + 1);
        expect(serveStrategy.textOf(adapter.loads[1]!.url)).toBe(
            serveStrategy.textOf(adapter.loads[0]!.url),
        );
    });

    it('never hands a new load what the last one released', async () => {
        const { controller, serveStrategy } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        const perLoad = serveStrategy.served.length;

        await controller.load({ masterUrl: MASTER_URL });

        // Everything served again, and all of it after the release.
        expect(serveStrategy.served).toHaveLength(perLoad * 2);
        expect(serveStrategy.live).toHaveLength(perLoad);
    });
});

/**
 * An adapter drops its text tracks with the source they belong to, on every
 * `loadSource`. Sidecar subtitles are loaded once per source, so every attach
 * after the first has to hand them back — or a switch leaves the store listing
 * subtitles the engine no longer has.
 */
describe('PlayerController — sidecar subtitles across attaches', () => {
    const SIDECAR = `${BASE}/subs/fr.vtt`;
    const routes: Record<string, RouteBody> = {
        ...multiAngleRoutes,
        [SIDECAR]: FR_VTT,
    };
    const source = {
        masterUrl: MASTER_URL,
        sidecars: {
            subtitles: [{ lang: 'fr', label: 'Français', url: SIDECAR }],
        },
    };

    it('hands them back after an angle switch and the audio toggle', async () => {
        const { adapter, controller } = setup(routes);
        await controller.load(source);
        const tracks = adapter.textTracks;
        expect(tracks.map((track) => track.id)).toEqual(['s:fr']);

        await controller.setAngle('angle_1');
        expect(adapter.textTracks).toEqual(tracks);

        await controller.setAngle(AUDIO_ONLY_ANGLE_ID);
        expect(adapter.textTracks).toEqual(tracks);
    });

    it('hands them back after a recovery re-munge', async () => {
        const { adapter, controller } = setup(routes);
        await controller.load(source);

        adapter.emit('reload-requested', { reason: 'fatal', attempt: 2 });
        await flush();

        expect(adapter.loads).toHaveLength(2);
        expect(adapter.textTracks.map((track) => track.id)).toEqual(['s:fr']);
    });

    it('fetches and serves a sidecar once, however many attaches', async () => {
        const { adapter, controller, serveStrategy, calls } = setup(routes);
        await controller.load(source);
        const { blobUrl } = adapter.textTracks[0]!;

        await controller.setAngle('angle_1');
        await controller.setAngle('angle_0');

        expect(adapter.textTracks[0]?.blobUrl).toBe(blobUrl);
        expect(calls.filter((url) => url === SIDECAR)).toHaveLength(1);
        expect(
            serveStrategy.contentTypes().filter((type) => type === 'text/vtt'),
        ).toHaveLength(1);
    });

    it("does not carry one source's subtitles into the next", async () => {
        const { adapter, controller } = setup(routes);
        await controller.load(source);
        await controller.load({ masterUrl: MASTER_URL });
        await controller.setAngle('angle_1');

        expect(adapter.textTracks).toEqual([]);
    });
});

/**
 * An engine rebuilds its audio track list on every attach — an angle switch,
 * the audio toggle, a re-munge, its own re-attach — and selects the stream's
 * default in the list it builds. The track somebody chose is handed back, or a
 * viewer who picked French hears the default after pressing the audio toggle.
 */
describe('PlayerController — the chosen audio track across attaches', () => {
    const TRACKS = [
        { id: 'hls-0', lang: 'en', label: 'English' },
        { id: 'hls-1', lang: 'fr', label: 'Français' },
    ];

    /** A loaded source whose engine lists {@link TRACKS}, with French chosen. */
    async function frenchChosen() {
        const context = setup(multiAngleRoutes);
        await context.controller.load({ masterUrl: MASTER_URL });
        context.adapter.publishAudioTracks(TRACKS);
        context.controller.setAudioTrack('hls-1');
        await flush();
        context.adapter.audioTrackCalls.splice(0);
        return context;
    }

    it('hands it back after an angle switch and the audio toggle', async () => {
        const { adapter, controller } = await frenchChosen();

        for (const angle of ['angle_1', AUDIO_ONLY_ANGLE_ID]) {
            await controller.setAngle(angle);
            adapter.publishAudioTracks(TRACKS);
            await flush();

            expect(adapter.audioTrackCalls.splice(0)).toEqual(['hls-1']);
            expect(controller.getState().activeAudioTrackId).toBe('hls-1');
        }
    });

    it('hands it back after a recovery re-munge', async () => {
        const { adapter, controller } = await frenchChosen();

        adapter.emit('reload-requested', { reason: 'fatal', attempt: 2 });
        await flush();
        adapter.publishAudioTracks(TRACKS);
        await flush();

        expect(adapter.loads).toHaveLength(2);
        expect(adapter.audioTrackCalls).toEqual(['hls-1']);
    });

    it("hands it back after the adapter's own re-attach, announced by the emptied list", async () => {
        const { adapter } = await frenchChosen();

        await adapter.reattach();
        adapter.publishAudioTracks(TRACKS);
        await flush();

        expect(adapter.audioTrackCalls).toEqual(['hls-1']);
    });

    it('waits for a list that carries it: VHS adds its tracks one at a time', async () => {
        const { adapter, controller } = await frenchChosen();
        await controller.setAngle('angle_1');

        adapter.publishAudioTracks(TRACKS.slice(0, 1));
        await flush();
        expect(adapter.audioTrackCalls).toEqual([]);

        adapter.publishAudioTracks(TRACKS);
        await flush();
        expect(adapter.audioTrackCalls).toEqual(['hls-1']);
    });

    it('selects a microtask after the list is announced, not inside the announcement', async () => {
        // video.js announces each track before it listens to it, so a track
        // enabled from inside the announcement is enabled without VHS hearing.
        const { adapter, controller } = await frenchChosen();
        await controller.setAngle('angle_1');

        adapter.publishAudioTracks(TRACKS);
        expect(adapter.audioTrackCalls).toEqual([]);

        await Promise.resolve();
        expect(adapter.audioTrackCalls).toEqual(['hls-1']);
    });

    it('hands over a choice made before the engine listed it', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.setAudioTrack('hls-1');
        adapter.audioTrackCalls.splice(0);

        adapter.publishAudioTracks(TRACKS);
        await flush();

        expect(adapter.audioTrackCalls).toEqual(['hls-1']);
        expect(controller.getState().activeAudioTrackId).toBe('hls-1');
    });

    it('lets a newer choice overtake one still waiting to be handed back', async () => {
        const { adapter, controller } = await frenchChosen();
        await controller.setAngle('angle_1');

        adapter.publishAudioTracks(TRACKS);
        controller.setAudioTrack('hls-0');
        await flush();

        expect(adapter.audioTrackCalls).toEqual(['hls-0']);
        expect(controller.getState().activeAudioTrackId).toBe('hls-0');
    });

    it('leaves a list that was not rebuilt alone', async () => {
        // An engine republishes its list for reasons of its own — a pick in its
        // own menu, a level switch — and selecting again then would fight the
        // viewer who just chose.
        const { adapter } = await frenchChosen();

        adapter.publishAudioTracks(TRACKS);
        await flush();

        expect(adapter.audioTrackCalls).toEqual([]);
    });

    it('forgets the choice on a new load', async () => {
        const { adapter, controller } = await frenchChosen();

        await controller.load({ masterUrl: MASTER_URL });
        adapter.publishAudioTracks(TRACKS);
        await flush();

        expect(adapter.audioTrackCalls).toEqual([]);
        expect(controller.getState().activeAudioTrackId).toBe('hls-0');
    });
});

describe('PlayerController — a height cap held in place', () => {
    const variants = [
        { id: 'level-0', height: 480, bandwidth: 1_000_000 },
        { id: 'level-1', height: 720, bandwidth: 2_500_000 },
        { id: 'level-2', height: 1080, bandwidth: 5_000_000 },
    ];

    it('loads the whole ladder, caps the engine and lists only what fits', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            liveMaxHeight: true,
            variants,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeight: 720,
            maxHeightInPlace: true,
        });

        expect(adapter.maxHeightCalls).toEqual([720]);
        expect(adapter.loads[0]!.url).toBeDefined();
        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '720',
            '480',
        ]);
    });

    it('moves at once: capped, the list shrinks and a held quality above it goes to Auto; lifted, all of it', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            liveMaxHeight: true,
            variants,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeightInPlace: true,
        });
        controller.setQuality('1080');

        expect(controller.setMaxHeight(480)).toBe(true);
        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '480',
        ]);
        expect(controller.getState().activeQualityId).toBe('auto');

        controller.setMaxHeight(null);
        expect(adapter.maxHeightCalls.at(-1)).toBeNull();
        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '1080',
            '720',
            '480',
        ]);
        expect(controller.getState().activeQualityId).toBe('auto');
    });

    it('keeps a hand pick across both flips of the cap', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            liveMaxHeight: true,
            variants,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeightInPlace: true,
        });
        controller.setQuality('480');
        const picks = adapter.variantCalls.length;
        controller.setMaxHeight(720);
        controller.setMaxHeight(null);
        expect(controller.getState().activeQualityId).toBe('480');
        expect(adapter.variantCalls).toHaveLength(picks);
    });

    it('keeps a hand pick within the cap', async () => {
        const { controller } = setup(simpleRoutes, {
            liveMaxHeight: true,
            variants,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeightInPlace: true,
        });
        controller.setQuality('480');
        controller.setMaxHeight(720);
        expect(controller.getState().activeQualityId).toBe('480');
    });

    it('keeps a moved cap when the same video loads again', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            liveMaxHeight: true,
            variants,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeightInPlace: true,
        });
        controller.setMaxHeight(480);
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeightInPlace: true,
            preservePosition: true,
        });
        expect(adapter.maxHeightCalls.at(-1)).toBe(480);
        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '480',
        ]);
    });

    it('does nothing in place where the engine cannot, and the source cap applies at load', async () => {
        const { adapter, controller } = setup(simpleRoutes, { variants });
        await controller.load({
            masterUrl: MASTER_URL,
            maxHeight: 720,
            maxHeightInPlace: true,
        });
        expect(controller.canCapInPlace).toBe(false);
        expect(controller.setMaxHeight(480)).toBe(false);
        expect(adapter.maxHeightCalls).toEqual([]);
    });
});

describe('PlayerController — quality and tracks', () => {
    it('maps contract quality ids onto adapter variant ids', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            variants: [
                { id: 'level-0', height: 480, bandwidth: 1_000_000 },
                { id: 'level-1', height: 720, bandwidth: 2_500_000 },
            ],
        });
        await controller.load({ masterUrl: MASTER_URL });

        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '720',
            '480',
        ]);
        controller.setQuality('720');
        expect(adapter.variantCalls).toEqual(['level-1']);
        expect(controller.getState().activeQualityId).toBe('720');

        controller.setQuality('auto');
        expect(adapter.variantCalls).toEqual(['level-1', 'auto']);
    });

    it('takes over the audio track list when the engine publishes one', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        adapter.publishAudioTracks([
            { id: 'hls-0', lang: 'en', label: 'English' },
            { id: 'hls-1', lang: 'fr', label: 'Français' },
        ]);
        expect(controller.getState().audioTracks.map((t) => t.id)).toEqual([
            'hls-0',
            'hls-1',
        ]);

        controller.setAudioTrack('hls-1');
        expect(adapter.audioTrackCalls).toEqual(['hls-1']);
        expect(controller.getState().activeAudioTrackId).toBe('hls-1');
    });

    it('forwards subtitle selection to the adapter', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        controller.setSubtitleTrack('m::English');
        expect(adapter.activeTextTrackId).toBe('m::English');
        controller.setSubtitleTrack(null);
        expect(adapter.activeTextTrackId).toBeNull();
        expect(controller.getState().activeSubtitleTrackId).toBeNull();
    });

    it('starts each load with no subtitle active', async () => {
        const { controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.setSubtitleTrack('m::English');

        await controller.load({ masterUrl: MASTER_URL });

        expect(controller.getState().activeSubtitleTrackId).toBeNull();
    });

    it('serves sidecar subtitles to the engine as text tracks', async () => {
        const { adapter, controller, serveStrategy } = setup({
            ...simpleRoutes,
            [`${BASE}/subs/en.vtt`]: encryptLmcenc(CHAPTERS_VTT),
        });
        await controller.load({
            masterUrl: MASTER_URL,
            keyHex: TEST_KEY_HEX,
            sidecars: {
                subtitles: [
                    {
                        lang: 'en',
                        label: 'English',
                        url: `${BASE}/subs/en.vtt`,
                    },
                ],
            },
        });

        expect(adapter.textTracks).toHaveLength(1);
        expect(serveStrategy.textOf(adapter.textTracks[0]!.blobUrl)).toBe(
            CHAPTERS_VTT,
        );
        expect(
            controller.getState().subtitleTracks.map((t) => t.source),
        ).toContain('sidecar');
    });
});

describe('PlayerController — an engine that cannot pin a rendition', () => {
    const cannotPin = { variantSwitching: false };

    /** Heights of the variants in the master the engine was last handed. */
    function servedHeights(
        adapter: FakeAdapter,
        serveStrategy: FakeServeStrategy,
    ): number[] {
        const master = serveStrategy.textOf(adapter.loads.at(-1)!.url);
        return [...master.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) =>
            Number(m[1]),
        );
    }

    it('reloads with the chosen height as a cap, keeping position and play state', async () => {
        const { adapter, controller, serveStrategy } = setup(
            simpleRoutes,
            cannotPin,
        );
        await controller.load({ masterUrl: MASTER_URL });
        adapter.advanceTo(42);
        adapter.emit('playing', undefined);
        const plays = adapter.playCount;

        controller.setQuality('720');
        await flush();

        expect(adapter.loads).toHaveLength(2);
        expect(servedHeights(adapter, serveStrategy)).toEqual([720, 480]);
        expect(adapter.seeks.at(-1)).toBe(42);
        expect(adapter.playCount).toBe(plays + 1);
        expect(adapter.variantCalls).toEqual([]);
        expect(controller.getState()).toMatchObject({
            activeQualityId: '720',
            lifecycle: 'ready',
        });
        // The choices on offer do not shrink to the one chosen.
        expect(controller.getState().qualities.map((q) => q.id)).toEqual([
            '1080',
            '720',
            '480',
        ]);
    });

    it("lifts the cap on 'auto', back to the source's own maxHeight", async () => {
        const { adapter, controller, serveStrategy } = setup(
            simpleRoutes,
            cannotPin,
        );
        await controller.load({ masterUrl: MASTER_URL, maxHeight: 720 });

        controller.setQuality('480');
        await flush();
        expect(servedHeights(adapter, serveStrategy)).toEqual([480]);

        controller.setQuality('auto');
        await flush();
        expect(servedHeights(adapter, serveStrategy)).toEqual([720, 480]);
        expect(controller.getState().activeQualityId).toBe('auto');
    });

    it('keeps the choice across an angle switch', async () => {
        const { adapter, controller, serveStrategy } = setup(
            multiAngleRoutes,
            cannotPin,
        );
        await controller.load({ masterUrl: MASTER_URL });
        controller.setQuality('720');
        await flush();

        await controller.setAngle('angle_1');
        await controller.setAngle('angle_0');

        expect(servedHeights(adapter, serveStrategy)).toEqual([720]);
        expect(controller.getState().activeQualityId).toBe('720');
    });

    it('does not reload for the choice already in effect', async () => {
        const { adapter, controller } = setup(simpleRoutes, cannotPin);
        await controller.load({ masterUrl: MASTER_URL });

        controller.setQuality('auto');
        await flush();
        expect(adapter.loads).toHaveLength(1);

        controller.setQuality('720');
        await flush();
        controller.setQuality('720');
        await flush();
        expect(adapter.loads).toHaveLength(2);
    });

    it('forgets the choice on a new load', async () => {
        const { adapter, controller, serveStrategy } = setup(
            simpleRoutes,
            cannotPin,
        );
        await controller.load({ masterUrl: MASTER_URL });
        controller.setQuality('480');
        await flush();

        await controller.load({ masterUrl: MASTER_URL });

        expect(servedHeights(adapter, serveStrategy)).toEqual([1080, 720, 480]);
        expect(controller.getState().activeQualityId).toBe('auto');
    });
});

describe('PlayerController — an engine that cannot render side-loaded text', () => {
    it('neither fetches nor offers sidecar subtitles', async () => {
        const url = `${BASE}/subs/en.vtt`;
        const { adapter, controller, calls } = setup(
            { ...simpleRoutes, [url]: CHAPTERS_VTT },
            { renderText: false },
        );
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { subtitles: [{ lang: 'en', label: 'English', url }] },
        });
        await flush();

        expect(calls).not.toContain(url);
        expect(adapter.textTracks).toEqual([]);
        expect(
            controller.getState().subtitleTracks.map((t) => t.source),
        ).not.toContain('sidecar');
    });
});

describe('PlayerController — chapters', () => {
    it('loads the language matching the active audio track by default', async () => {
        const { controller, calls } = setup({
            ...simpleRoutes,
            [EN_CHAPTERS]: CHAPTERS_VTT,
            [FR_CHAPTERS]: FR_VTT,
        });

        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: {
                chapters: [
                    { lang: 'fr', label: 'Français', url: FR_CHAPTERS },
                    { lang: 'en', label: 'English', url: EN_CHAPTERS },
                ],
            },
        });
        await flush();

        const state = controller.getState();
        // The master's audio rendition is LANGUAGE="en".
        expect(state.activeChapterTrackId).toBe('c:en');
        expect(state.chapters.map((c) => c.title)).toEqual([
            'Opening',
            'The interview',
        ]);
        // Lazy: the French file was never fetched.
        expect(calls).not.toContain(FR_CHAPTERS);
    });

    it('falls back to the first sidecar when no language matches', async () => {
        const { controller } = setup({
            ...simpleRoutes,
            [FR_CHAPTERS]: FR_VTT,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { chapters: [{ lang: 'fr', url: FR_CHAPTERS }] },
        });
        await flush();

        expect(controller.getState().activeChapterTrackId).toBe('c:fr');
        expect(controller.getState().chapters).toHaveLength(1);
    });

    it('switches languages on demand and caches each one', async () => {
        const { controller, calls } = setup({
            ...simpleRoutes,
            [EN_CHAPTERS]: CHAPTERS_VTT,
            [FR_CHAPTERS]: FR_VTT,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: {
                chapters: [
                    { lang: 'en', url: EN_CHAPTERS },
                    { lang: 'fr', url: FR_CHAPTERS },
                ],
            },
        });
        await flush();

        controller.setChapterTrack('c:fr');
        await flush();
        expect(controller.getState().chapters.map((c) => c.title)).toEqual([
            'Ouverture',
        ]);

        controller.setChapterTrack('c:en');
        await flush();
        controller.setChapterTrack('c:fr');
        await flush();
        expect(calls.filter((url) => url === FR_CHAPTERS)).toHaveLength(1);
    });

    it("keeps the host's chapter files for languages the master does not name", async () => {
        // A video from before the index, with English and French chapters. An
        // English save names only English in the master; French is still the
        // host's file.
        const EN_SAVED = `${BASE}/chapters/en_1a2b3c4d.vtt`;
        const master = SIMPLE_MASTER.replace(
            '#EXTM3U\n',
            '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="com.luminary.chapters",LANGUAGE="en",URI="chapters/en_1a2b3c4d.vtt",FORMAT=RAW\n',
        );
        const { controller } = setup({
            ...simpleRoutes,
            [MASTER_URL]: master,
            [EN_SAVED]: CHAPTERS_VTT,
            [FR_CHAPTERS]: FR_VTT,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: {
                chapters: [
                    { lang: 'en', label: 'English', url: EN_CHAPTERS },
                    { lang: 'fr', label: 'Français', url: FR_CHAPTERS },
                ],
            },
        });
        await flush();

        const tracks = controller.getState().chapterTracks;
        expect(tracks.map((t) => [t.lang, t.label])).toEqual([
            ['en', 'English'],
            ['fr', 'Français'],
        ]);
        controller.setChapterTrack('c:fr');
        await flush();
        expect(controller.getState().chapters.map((c) => c.title)).toEqual([
            'Ouverture',
        ]);
    });

    it('reads encrypted chapter sidecars with the session key', async () => {
        const { controller } = setup({
            ...simpleRoutes,
            [EN_CHAPTERS]: encryptLmcenc(CHAPTERS_VTT),
        });
        await controller.load({
            masterUrl: MASTER_URL,
            keyHex: TEST_KEY_HEX,
            sidecars: { chapters: [{ lang: 'en', url: EN_CHAPTERS }] },
        });
        // Decrypting runs on WebCrypto, which can take longer than a few event
        // loop turns on a slow runner: wait for the chapters, not for ticks.
        await vi.waitFor(() =>
            expect(controller.getState().chapters).toHaveLength(2),
        );
    });

    it('turns chapters off without touching playback', async () => {
        const { controller } = setup({
            ...simpleRoutes,
            [EN_CHAPTERS]: CHAPTERS_VTT,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { chapters: [{ lang: 'en', url: EN_CHAPTERS }] },
        });
        await flush();

        controller.setChapterTrack(null);
        await flush();
        expect(controller.getState().activeChapterTrackId).toBeNull();
        expect(controller.getState().chapters).toEqual([]);
        expect(controller.getState().lifecycle).toBe('ready');
    });

    it('reports a broken chapter file non-fatally', async () => {
        const { controller, errors } = setup(simpleRoutes);
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { chapters: [{ lang: 'en', url: EN_CHAPTERS }] },
        });
        await flush();

        expect(controller.getState().lifecycle).toBe('ready');
        expect(errors[0]).toMatchObject({ code: 'fetch-failed', fatal: false });
    });
});

describe('PlayerController — playback state', () => {
    it('mirrors adapter events into the store', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        adapter.emit('durationchange', { duration: 300 });
        adapter.emit('playing', undefined);
        adapter.advanceTo(12);
        expect(controller.getState()).toMatchObject({
            duration: 300,
            playing: true,
            currentTime: 12,
        });

        adapter.emit('pause', undefined);
        expect(controller.getState().playing).toBe(false);

        adapter.emit('ended', undefined);
        expect(controller.getState().ended).toBe(true);
    });

    it('togglePlay follows the current state', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        controller.togglePlay();
        expect(adapter.playCount).toBe(1);

        adapter.emit('playing', undefined);
        controller.togglePlay();
        expect(adapter.pauseCount).toBe(1);
    });

    it('notifies subscribers with frozen snapshots', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        const seen: string[] = [];
        controller.subscribe((state) => {
            expect(Object.isFrozen(state)).toBe(true);
            seen.push(state.lifecycle);
        });

        await controller.load({ masterUrl: MASTER_URL });
        adapter.emit('playing', undefined);
        expect(seen).toContain('loading');
        expect(seen).toContain('ready');
    });
});

describe('PlayerController — an adapter that has exhausted its recovery', () => {
    it('ignores non-fatal engine errors', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        adapter.emit('error', { category: 'network', fatal: false });
        await flush();
        expect(controller.getState().lifecycle).toBe('ready');
    });

    it('maps a network category onto a network error', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            recoverResult: false,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            recovery: { maxReloadAttempts: 0 },
        });

        adapter.emit('error', { category: 'network', fatal: true });
        expect(controller.getState().error?.code).toBe('network');
    });
});

describe('PlayerController — a source that fails to load', () => {
    it('unloads the previous source, so play cannot resume it under the error', async () => {
        const NEXT_URL = `${BASE}/next/master.m3u8`;
        const { adapter, controller } = setup({
            ...simpleRoutes,
            [NEXT_URL]: { status: 500 },
        });
        await controller.load({ masterUrl: MASTER_URL });

        await controller.load({ masterUrl: NEXT_URL });

        expect(controller.getState().lifecycle).toBe('error');
        expect(adapter.unloadCount).toBe(1);
    });
});

describe('PlayerController — a fatal error during playback', () => {
    it('only pauses: the source and the position stay for a retry or a recovery', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            recoverResult: false,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            recovery: { maxReloadAttempts: 0 },
        });
        adapter.advanceTo(30);

        adapter.emit('error', { category: 'network', fatal: true });

        expect(controller.getState().lifecycle).toBe('error');
        expect(adapter.pauseCount).toBe(1);
        expect(adapter.unloadCount).toBe(0);
        expect(controller.getState().currentTime).toBe(30);
    });

    it('only pauses when an angle switch fails', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.advanceTo(42);
        adapter.loadSource = async () => {
            throw new Error('engine refused the angle');
        };

        await controller.setAngle('angle_1');

        expect(controller.getState().lifecycle).toBe('error');
        expect(adapter.unloadCount).toBe(0);
        expect(controller.getState().currentTime).toBe(42);
    });
});

describe('PlayerController — an error the engine recovers from', () => {
    it('clears the error panel when playback starts again by itself', async () => {
        const { adapter, controller } = setup(simpleRoutes, {
            recoverResult: false,
        });
        await controller.load({
            masterUrl: MASTER_URL,
            recovery: { maxReloadAttempts: 0 },
        });
        adapter.emit('error', { category: 'network', fatal: true });
        expect(controller.getState().lifecycle).toBe('error');

        adapter.emit('playing', undefined);

        const state = controller.getState();
        expect(state.lifecycle).toBe('ready');
        expect(state.error).toBeNull();
        expect(state.playing).toBe(true);
        expect(adapter.unloadCount).toBe(0);
    });

    it('leaves a destroyed player destroyed when a late playing event arrives', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.destroy();

        adapter.emit('playing', undefined);

        expect(controller.getState().lifecycle).toBe('destroyed');
    });
});

describe('PlayerController — destroy', () => {
    it('tears the engine down and goes inert', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        const destroyed = vi.fn();
        controller.on('destroyed', destroyed);
        controller.destroy();

        expect(destroyed).toHaveBeenCalledTimes(1);
        expect(adapter.destroyed).toBe(true);
        expect(controller.getState().lifecycle).toBe('destroyed');

        await controller.load({ masterUrl: MASTER_URL });
        expect(adapter.loads).toHaveLength(1);
    });

    it('ignores adapter events after destroy', async () => {
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.destroy();

        adapter.emit('timeupdate', { currentTime: 999 });
        expect(controller.getState().currentTime).not.toBe(999);
    });
});

describe('PlayerController — encrypted sources', () => {
    it('munges an encrypted session and passes the key in memory', async () => {
        const encrypted: Record<string, RouteBody> = {
            [MASTER_URL]: encryptLmcenc(SIMPLE_MASTER),
            [`${BASE}/stream_1080/playlist.m3u8`]:
                encryptLmcenc(PLAIN_MEDIA_PLAYLIST),
            [`${BASE}/stream_720/playlist.m3u8`]:
                encryptLmcenc(PLAIN_MEDIA_PLAYLIST),
            [`${BASE}/stream_480/playlist.m3u8`]:
                encryptLmcenc(PLAIN_MEDIA_PLAYLIST),
            [`${BASE}/audio_hi_128kbps/playlist.m3u8`]:
                encryptLmcenc(PLAIN_MEDIA_PLAYLIST),
            [`${BASE}/audio_lo_64kbps/playlist.m3u8`]:
                encryptLmcenc(PLAIN_MEDIA_PLAYLIST),
        };
        const { adapter, controller, serveStrategy } = setup(encrypted);
        await controller.load({ masterUrl: MASTER_URL, keyHex: TEST_KEY_HEX });

        expect(controller.getState().lifecycle).toBe('ready');
        expect(adapter.loads[0]).toMatchObject({
            isBlob: true,
            keyHex: TEST_KEY_HEX,
        });
        // Memory key delivery: no key bytes are ever served.
        expect(serveStrategy.contentTypes()).not.toContain(
            'application/octet-stream',
        );
    });

    it('fails with key-required when the key is missing', async () => {
        const { controller } = setup({
            [MASTER_URL]: encryptLmcenc(SIMPLE_MASTER),
        });
        await controller.load({ masterUrl: MASTER_URL });
        expect(controller.getState().error?.code).toBe('key-required');
    });
});

describe('PlayerController — preservePosition across sources', () => {
    it('carries position and play state into the next load', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.emit('playing', undefined);
        adapter.advanceTo(120);

        await controller.load({
            masterUrl: MASTER_URL,
            preservePosition: true,
        });
        expect(adapter.seeks).toEqual([120]);
        expect(adapter.playCount).toBe(1);
        expect(controller.getState().lifecycle).toBe('ready');
    });

    it('resumes where a failure stopped playback, playing again', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.emit('playing', undefined);
        adapter.advanceTo(1200);
        adapter.emit('error', { category: 'network', fatal: true });
        expect(controller.getState().lifecycle).toBe('error');

        await controller.load({
            masterUrl: MASTER_URL,
            preservePosition: true,
        });
        expect(adapter.seeks).toEqual([1200]);
        expect(adapter.playCount).toBe(1);
        expect(controller.getState().lifecycle).toBe('ready');
    });

    it('resumes where the failure stopped playback though the engine moved since', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.emit('playing', undefined);
        adapter.advanceTo(1200);
        adapter.emit('error', { category: 'network', fatal: true });
        // A stalled seek settling at the start, as Android Chrome does once segments return.
        adapter.advanceTo(0);

        await controller.load({
            masterUrl: MASTER_URL,
            preservePosition: true,
        });
        expect(adapter.seeks).toEqual([1200]);
        expect(adapter.playCount).toBe(1);
    });

    it('plays on after a second failure reported over the first', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.emit('playing', undefined);
        adapter.advanceTo(600);
        adapter.emit('error', { category: 'network', fatal: true });
        adapter.emit('error', { category: 'media', fatal: true });

        await controller.load({
            masterUrl: MASTER_URL,
            preservePosition: true,
        });
        expect(adapter.playCount).toBe(1);
    });

    it('stays paused after a failure that came while paused', async () => {
        const { adapter, controller } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        adapter.advanceTo(300);
        adapter.emit('error', { category: 'network', fatal: true });

        await controller.load({
            masterUrl: MASTER_URL,
            preservePosition: true,
        });
        expect(adapter.seeks).toEqual([300]);
        expect(adapter.playCount).toBe(0);
    });
});

/**
 * The warming LOOP belongs to the adapter (`PlayerAdapter.warmChunks`), so
 * what is checked here is the handover: the right chains, fully resolved
 * options, and a stop at every point the source goes away.
 */
describe('PlayerController — chunk warming', () => {
    const chunkedRoutes: Record<string, RouteBody> = {
        ...simpleRoutes,
        [`${BASE}/stream_1080/playlist.m3u8`]: CHUNKED_MEDIA_PLAYLIST,
        [`${BASE}/stream_720/playlist.m3u8`]: CHUNKED_MEDIA_PLAYLIST,
        [`${BASE}/stream_480/playlist.m3u8`]: CHUNKED_MEDIA_PLAYLIST,
    };

    it('hands the adapter the attached chains with every option resolved', async () => {
        const { adapter, controller, fetchImpl } = setup(
            chunkedRoutes,
            {},
            { prefetch: { enabled: true } },
        );
        await controller.load({ masterUrl: MASTER_URL });

        const warmed = adapter.warmCalls.filter(
            (call) => call.schedules.length > 0,
        );
        expect(warmed).toHaveLength(1);
        expect(warmed[0]?.schedules[0]).toEqual([
            { url: `${BASE}/media/v0_0.m4s`, start: 0, end: 8 },
            { url: `${BASE}/media/v0_1.m4s`, start: 8, end: 12 },
        ]);
        // Defaults are applied here, not left for the adapter to guess.
        expect(warmed[0]?.options).toEqual({
            leadSeconds: DEFAULT_LEAD_SECONDS,
            warmBytes: DEFAULT_WARM_BYTES,
            fetchImpl,
        });
    });

    it('passes the host overrides through, log included', async () => {
        const { adapter, controller } = setup(
            chunkedRoutes,
            {},
            {
                prefetch: {
                    enabled: true,
                    leadSeconds: 2,
                    warmBytes: 1024,
                    debug: true,
                },
            },
        );
        await controller.load({ masterUrl: MASTER_URL });

        const warmed = adapter.warmCalls.at(-1);
        expect(warmed?.options.leadSeconds).toBe(2);
        expect(warmed?.options.warmBytes).toBe(1024);
        expect(typeof warmed?.options.log).toBe('function');
    });

    it('stops warming when the source goes away', async () => {
        const { adapter, controller } = setup(
            chunkedRoutes,
            {},
            { prefetch: { enabled: true } },
        );
        await controller.load({ masterUrl: MASTER_URL });
        controller.destroy();

        expect(adapter.warmCalls.at(-1)?.schedules).toEqual([]);
    });

    it('never arms warming when the host switched it off', async () => {
        const { adapter, controller } = setup(
            chunkedRoutes,
            {},
            { prefetch: { enabled: false } },
        );
        await controller.load({ masterUrl: MASTER_URL });

        expect(
            adapter.warmCalls.every((call) => call.schedules.length === 0),
        ).toBe(true);
    });

    it('has nothing to warm in output without byte ranges', async () => {
        const { adapter, controller } = setup(
            simpleRoutes,
            {},
            { prefetch: { enabled: true } },
        );
        await controller.load({ masterUrl: MASTER_URL });

        expect(
            adapter.warmCalls.every((call) => call.schedules.length === 0),
        ).toBe(true);
    });

    it('drives an adapter that implements no warming at all', async () => {
        const { adapter, controller } = setup(
            chunkedRoutes,
            {},
            { prefetch: { enabled: true } },
        );
        adapter.warmChunks = undefined;

        await controller.load({ masterUrl: MASTER_URL });
        expect(controller.getState().lifecycle).toBe('ready');
    });
});

describe('PlayerController — default angle', () => {
    it('pins the master DEFAULT=YES angle rather than leaving ABR free', async () => {
        const { controller, adapter } = setup(multiAngleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        expect(controller.getState().activeAngleId).toBe('angle_0');
        expect(adapter.loads[0]?.isBlob).toBe(true);
    });

    it('uses the synthesized Default angle for a single-angle master', async () => {
        const { controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        expect(controller.getState().activeAngleId).toBe(DEFAULT_ANGLE_ID);
    });

    it('starts on the angle a source asks for: audio only, fetching no video', async () => {
        const { controller, calls } = setup(multiAngleRoutes);
        await controller.load({
            masterUrl: MASTER_URL,
            startAngleId: AUDIO_ONLY_ANGLE_ID,
        });

        expect(controller.getState().activeAngleId).toBe(AUDIO_ONLY_ANGLE_ID);
        expect(controller.getState().isAudioOnly).toBe(true);
        expect(calls.some((url) => url.includes('angle'))).toBe(false);
    });

    it('starts on another camera a source asks for', async () => {
        const { controller } = setup(multiAngleRoutes);
        await controller.load({
            masterUrl: MASTER_URL,
            startAngleId: 'angle_1',
        });
        expect(controller.getState().activeAngleId).toBe('angle_1');
    });

    it('falls back to the default for an angle the master does not have', async () => {
        const { controller } = setup(multiAngleRoutes);
        await controller.load({
            masterUrl: MASTER_URL,
            startAngleId: 'angle_9',
        });
        expect(controller.getState().activeAngleId).toBe('angle_0');
    });
});

describe('PlayerController — scrub thumbnails', () => {
    const THUMBS_URL = `${BASE}/thumbnails.vtt`;
    const THUMBS_VTT = [
        'WEBVTT',
        '',
        '00:00:00.000 --> 00:00:10.000',
        'sprite_0.jpg#xywh=0,0,160,90',
        '',
        '00:00:10.000 --> 00:00:20.000',
        'sprite_0.jpg#xywh=160,0,160,90',
        '',
    ].join('\n');

    const routes = { ...simpleRoutes, [THUMBS_URL]: THUMBS_VTT };

    it('reports readiness and answers lookups once loaded', async () => {
        const { controller, adapter } = setup(routes);

        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { thumbnails: { url: THUMBS_URL } },
        });
        adapter.emit('durationchange', { duration: 20 });

        expect(controller.state.thumbnailsReady).toBe(true);
        expect(controller.thumbnailAt(3)).toMatchObject({ x: 0 });
        expect(controller.thumbnailAt(15)).toMatchObject({ x: 160 });
        // Past the last cue there is no frame to show, and guessing one would
        // show a viewer the wrong moment with full confidence.
        expect(controller.thumbnailAt(9999)).toBeNull();
    });

    it('is not ready until the video length is known, and not for frames that stop early', async () => {
        // An encode whose frame pass was cut short leaves the roster blank past its last frame.
        const { controller, adapter } = setup(routes);

        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { thumbnails: { url: THUMBS_URL } },
        });
        expect(controller.state.thumbnailsReady).toBe(false);

        adapter.emit('durationchange', { duration: 6150 });
        expect(controller.state.thumbnailsReady).toBe(false);

        adapter.emit('durationchange', { duration: 21 });
        expect(controller.state.thumbnailsReady).toBe(true);
    });

    it('stays quiet and unready when no sidecar is passed', async () => {
        // The common case: audio-only encodes and sessions made with
        // `thumbnails: false` have no VTT, and neither is an error.
        const { controller, errors } = setup(routes);

        await controller.load({ masterUrl: MASTER_URL });

        expect(controller.state.thumbnailsReady).toBe(false);
        expect(controller.thumbnailAt(3)).toBeNull();
        expect(errors).toEqual([]);
    });

    it('does not surface a missing sidecar as an error', async () => {
        const { controller, errors } = setup(routes);

        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { thumbnails: { url: `${BASE}/absent.vtt` } },
        });

        expect(controller.state.thumbnailsReady).toBe(false);
        expect(errors).toEqual([]);
    });

    describe('a strip per angle', () => {
        const WIDE_STRIP = `${BASE}/thumbnails/wide.vtt`;
        const CLOSE_STRIP = `${BASE}/thumbnails/close.vtt`;
        const CLOSE_VTT = THUMBS_VTT.replace(/sprite_0/g, 'close_0');
        const master = MULTI_ANGLE_MASTER.replace(
            '#EXTM3U\n',
            [
                '#EXTM3U',
                '#EXT-X-SESSION-DATA:DATA-ID="com.luminary.thumbnails.angle_0",VIDEO="angle_0",URI="thumbnails/wide.vtt",FORMAT=RAW',
                '#EXT-X-SESSION-DATA:DATA-ID="com.luminary.thumbnails.angle_1",VIDEO="angle_1",URI="thumbnails/close.vtt",FORMAT=RAW',
                '',
            ].join('\n'),
        );
        const angleRoutes = {
            ...multiAngleRoutes,
            [MASTER_URL]: master,
            [WIDE_STRIP]: THUMBS_VTT,
            [CLOSE_STRIP]: CLOSE_VTT,
        };

        it("shows none of the old angle's frames while the new strip loads", async () => {
            const { controller, adapter } = setup(angleRoutes);
            await controller.load({ masterUrl: MASTER_URL });
            adapter.emit('durationchange', { duration: 20 });
            await flush();
            expect(controller.thumbnailAt(3)?.spriteUrl).toContain('sprite_0');

            await controller.setAngle('angle_1');
            // Before the close strip is read: no frame beats the wide one.
            expect(controller.thumbnailAt(3)).toBeNull();
            await flush();
            expect(controller.thumbnailAt(3)?.spriteUrl).toContain('close_0');
        });

        it('reads a shared strip that failed again on the next angle switch', async () => {
            // One strip for every angle: the URL never changes on a switch, so
            // without a retry one failed read hides the frames for good.
            const SHARED = `${BASE}/thumbnails/all.vtt`;
            const { controller, adapter, routes } = setup({
                ...multiAngleRoutes,
                [MASTER_URL]: MULTI_ANGLE_MASTER.replace(
                    '#EXTM3U\n',
                    '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="com.luminary.thumbnails",URI="thumbnails/all.vtt",FORMAT=RAW\n',
                ),
                [SHARED]: { status: 503 },
            });
            await controller.load({ masterUrl: MASTER_URL });
            adapter.emit('durationchange', { duration: 20 });
            await flush();
            expect(controller.thumbnailAt(3)).toBeNull();

            routes.set(SHARED, THUMBS_VTT);
            await controller.setAngle('angle_1');
            await flush();
            expect(controller.thumbnailAt(3)?.spriteUrl).toContain('sprite_0');
        });
    });

    it("does not carry one source's frames into the next", async () => {
        /*
         * The failure this prevents: load a video with sprites, then load one
         * without, and the scrubber previews frames from the first video —
         * confidently, and at the wrong moments.
         */
        const { controller } = setup(routes);
        await controller.load({
            masterUrl: MASTER_URL,
            sidecars: { thumbnails: { url: THUMBS_URL } },
        });
        expect(controller.thumbnailAt(3)).not.toBeNull();

        await controller.load({ masterUrl: MASTER_URL });

        expect(controller.state.thumbnailsReady).toBe(false);
        expect(controller.thumbnailAt(3)).toBeNull();
    });
});

describe('PlayerController — sleep timer', () => {
    const chaptered = { ...simpleRoutes, [EN_CHAPTERS]: CHAPTERS_VTT };
    const withChapters = {
        masterUrl: MASTER_URL,
        sidecars: { chapters: [{ lang: 'en', url: EN_CHAPTERS }] },
    };

    afterEach(() => vi.useRealTimers());

    it('pauses the engine when the minutes are up, and the state is clear again', async () => {
        vi.useFakeTimers();
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });

        controller.setSleepTimer({ kind: 'minutes', minutes: 10 });
        expect(controller.state.sleepTimer?.kind).toBe('minutes');
        expect(adapter.pauseCount).toBe(0);

        vi.advanceTimersByTime(10 * 60_000);
        expect(adapter.pauseCount).toBe(1);
        expect(controller.state.sleepTimer).toBeNull();
    });

    it('is cleared by null, and nothing pauses', async () => {
        vi.useFakeTimers();
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.setSleepTimer({ kind: 'minutes', minutes: 10 });
        controller.setSleepTimer(null);
        vi.advanceTimersByTime(60 * 60_000);
        expect(adapter.pauseCount).toBe(0);
        expect(controller.state.sleepTimer).toBeNull();
    });

    it('stops at the end of the chapter playing, which is where the next one starts', async () => {
        const { adapter, controller } = setup(chaptered);
        await controller.load(withChapters);
        await flush();

        adapter.advanceTo(30);
        controller.setSleepTimer({ kind: 'chapter' });
        expect(controller.state.sleepTimer).toEqual({
            kind: 'chapter',
            endTime: 90.5,
        });

        adapter.advanceTo(90);
        expect(adapter.pauseCount).toBe(0);
        adapter.advanceTo(90.5);
        expect(adapter.pauseCount).toBe(1);
        expect(controller.state.sleepTimer).toBeNull();
    });

    it('ignores a chapter timer when the video has no chapters', async () => {
        const { controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.setSleepTimer({ kind: 'chapter' });
        expect(controller.state.sleepTimer).toBeNull();
    });

    it('keeps a minutes timer across a new source, and drops a chapter timer', async () => {
        vi.useFakeTimers();
        const { adapter, controller } = setup(chaptered);
        await controller.load(withChapters);
        await flush();
        controller.setSleepTimer({ kind: 'minutes', minutes: 10 });
        await controller.load(withChapters);
        await flush();
        expect(controller.state.sleepTimer?.kind).toBe('minutes');
        vi.advanceTimersByTime(10 * 60_000);
        expect(adapter.pauseCount).toBe(1);

        adapter.advanceTo(10);
        controller.setSleepTimer({ kind: 'chapter' });
        await controller.load(withChapters);
        await flush();
        expect(controller.state.sleepTimer).toBeNull();
    });

    it('hands a minutes timer to an engine that can keep it beside itself', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-13T10:00:00Z'));
        const { adapter, controller } = setup(simpleRoutes);
        const handed: (number | null)[] = [];
        adapter.setSleepTimer = (endsAt) => void handed.push(endsAt);
        await controller.load({ masterUrl: MASTER_URL });

        controller.setSleepTimer({ kind: 'minutes', minutes: 5 });
        controller.setSleepTimer(null);
        expect(handed).toEqual([Date.now() + 5 * 60_000, null]);
    });

    it('is stopped when the controller is destroyed', async () => {
        vi.useFakeTimers();
        const { adapter, controller } = setup(simpleRoutes);
        await controller.load({ masterUrl: MASTER_URL });
        controller.setSleepTimer({ kind: 'minutes', minutes: 5 });
        controller.destroy();
        const pauses = adapter.pauseCount;
        vi.advanceTimersByTime(10 * 60_000);
        expect(adapter.pauseCount).toBe(pauses);
    });
});
