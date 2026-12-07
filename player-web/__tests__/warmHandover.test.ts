import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hls } from '@videojs/hlsjs-video';
import { HlsJsVideoAdapter } from '../src/adapter/HlsJsVideoAdapter';
import type { SoundBridge } from '../src/adapter/warmHandover';
import { adapterSource, fakeElement } from './helpers';

/** The bridge's hidden `<audio>`, driven by hand. */
class FakeBridgeMedia extends EventTarget {
    currentTime = 0;
    duration = 600;
    paused = true;
    readyState = 0;
    seeking = false;
    muted = false;
    volume = 1;
    playbackRate = 1;
    play = vi.fn(async () => {
        this.paused = false;
    });
    pause = vi.fn(() => {
        this.paused = true;
    });
}

let el: ReturnType<typeof fakeElement>;
let adapter: HlsJsVideoAdapter;
let bridges: {
    media: FakeBridgeMedia;
    destroy: ReturnType<typeof vi.fn>;
    url: string;
    startAt: number;
}[];

function events(...names: Parameters<HlsJsVideoAdapter['on']>[0][]) {
    const seen: string[] = [];
    for (const name of names) adapter.on(name, () => seen.push(name));
    return seen;
}

/** Playing the sound alone at `time`, as an item opened as sound is. */
async function playingSound(time: number): Promise<void> {
    await adapter.loadSource(adapterSource({ url: 'blob:audio' }));
    el.currentTime = time;
    el.readyState = 4;
    el.paused = false;
}

/** The bridge has loaded where it waits. */
function bridgeReady(bridge = bridges[0]!): void {
    bridge.media.currentTime = bridge.startAt;
    bridge.media.readyState = 4;
    bridge.media.dispatchEvent(new Event('canplay'));
}

/** Runs the handover up to the bridge carrying the sound, the visible element reloading. */
async function carrying(): Promise<void> {
    // The reload starts once the bridge plays: the element has nothing until the new metadata.
    const media = bridges[0]!.media;
    media.play.mockImplementationOnce(async () => {
        media.paused = false;
        el.readyState = 0;
        el.paused = true;
    });
    bridgeReady();
    await vi.advanceTimersByTimeAsync(0);
    el.currentTime = bridges[0]!.startAt;
    await vi.advanceTimersByTimeAsync(1000);
    expect(media.play).toHaveBeenCalled();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Hls, 'isSupported').mockReturnValue(true);
    el = fakeElement();
    bridges = [];
    adapter = new HlsJsVideoAdapter(el, {
        createSoundBridge: (url, _config, startAt): SoundBridge => {
            const bridge = {
                media: new FakeBridgeMedia(),
                destroy: vi.fn(),
                url,
                startAt,
            };
            bridges.push(bridge);
            return bridge as unknown as SoundBridge;
        },
    });
});

afterEach(() => {
    adapter.destroy();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('a warm handover', () => {
    it('keeps the sound on a bridge through the reload, and lets the picture take over at its first frame', async () => {
        await playingSound(10);
        let frame: (() => void) | undefined;
        (el as unknown as { target: unknown }).target = {
            requestVideoFrameCallback: (callback: () => void) => (
                (frame = callback),
                1
            ),
        };
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );

        // The outgoing source, from a little ahead of the playhead, while the element plays on untouched.
        expect(bridges[0]).toMatchObject({ url: 'blob:audio', startAt: 11 });
        expect(el.source).toMatchObject({ src: 'blob:audio' });

        await carrying();
        expect(el.source).toMatchObject({ src: 'blob:video' });
        // The playhead is the bridge's while it has the sound.
        bridges[0]!.media.currentTime = 11.5;
        expect(adapter.getCurrentTime()).toBe(11.5);

        el.readyState = 4;
        el.dispatchEvent(new Event('loadedmetadata'));
        await vi.advanceTimersByTimeAsync(0);
        // The picture waits ahead of the sound, paused, for a frame.
        expect(el.currentTime).toBe(13.5);
        expect(el.play).not.toHaveBeenCalled();
        frame!();
        await vi.advanceTimersByTimeAsync(0);

        bridges[0]!.media.currentTime = 13.5;
        await vi.advanceTimersByTimeAsync(2000);
        expect(el.play).toHaveBeenCalled();
        await expect(loading).resolves.toEqual({ handedOver: true });
        expect(bridges[0]!.destroy).toHaveBeenCalled();
        expect(adapter.getCurrentTime()).toBe(13.5);
    });

    it('to the sound alone, plays that sound on the bridge, so the picture stops downloading at once', async () => {
        await adapter.loadSource(adapterSource({ url: 'blob:video' }));
        el.currentTime = 10;
        el.readyState = 4;
        el.paused = false;
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:audio', handover: 'warm', soundOnly: true })
        );

        // The incoming sound, not the outgoing picture, from a little ahead of the playhead.
        expect(bridges[0]).toMatchObject({ url: 'blob:audio', startAt: 11 });
        expect(el.source).toMatchObject({ src: 'blob:video' });

        await carrying();
        expect(el.source).toMatchObject({ src: 'blob:audio' });
        el.readyState = 4;
        el.dispatchEvent(new Event('loadedmetadata'));
        await vi.advanceTimersByTimeAsync(0);
        // No picture to wait for: the element takes over once it can play where it waits.
        bridges[0]!.media.currentTime = el.currentTime;
        await vi.advanceTimersByTimeAsync(2000);
        expect(el.play).toHaveBeenCalled();
        await expect(loading).resolves.toEqual({ handedOver: true });
        expect(bridges[0]!.destroy).toHaveBeenCalled();
    });

    it("speaks for the bridge while it has the sound, not for the element's reload", async () => {
        await playingSound(10);
        void adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        await carrying();
        const seen = events('timeupdate', 'pause', 'waiting');

        el.dispatchEvent(new Event('pause'));
        el.dispatchEvent(new Event('waiting'));
        el.dispatchEvent(new Event('timeupdate'));
        bridges[0]!.media.dispatchEvent(new Event('timeupdate'));

        expect(seen).toEqual(['timeupdate']);
    });

    it('loads cold from where the sound got to when the picture is not ready in time', async () => {
        await playingSound(10);
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        await carrying();
        bridges[0]!.media.currentTime = 25;

        await vi.advanceTimersByTimeAsync(15_001);

        await expect(loading).resolves.toBeUndefined();
        expect(bridges[0]!.destroy).toHaveBeenCalled();
        expect(el.source).toMatchObject({ src: 'blob:video' });
        // Nothing loaded yet: the position waits for the metadata, and reads as where it will land.
        expect(adapter.getCurrentTime()).toBe(25);
    });

    it('loads cold when the bridge never gets going', async () => {
        await playingSound(10);
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        el.currentTime = 14;

        await vi.advanceTimersByTimeAsync(15_001);

        await expect(loading).resolves.toBeUndefined();
        expect(bridges[0]!.media.play).not.toHaveBeenCalled();
        expect(el.source).toMatchObject({ src: 'blob:video' });
        expect(adapter.getCurrentTime()).toBe(14);
    });

    it('loads cold when the browser refuses to start the bridge', async () => {
        await playingSound(10);
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        bridges[0]!.media.play.mockRejectedValueOnce(
            new Error('NotAllowedError')
        );
        bridgeReady();
        await vi.advanceTimersByTimeAsync(0);
        el.currentTime = 11;
        await vi.advanceTimersByTimeAsync(1000);

        await expect(loading).resolves.toBeUndefined();
        expect(bridges[0]!.destroy).toHaveBeenCalled();
        expect(el.source).toMatchObject({ src: 'blob:video' });
    });

    it('is dropped by a newer source, which loads cold', async () => {
        await playingSound(10);
        const first = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        await carrying();

        await adapter.loadSource(adapterSource({ url: 'blob:other' }));

        await expect(first).resolves.toBeUndefined();
        expect(bridges[0]!.destroy).toHaveBeenCalled();
        expect(el.source).toMatchObject({ src: 'blob:other' });
    });

    it("ends at the viewer's pause, announced for the bridge", async () => {
        await playingSound(10);
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        await carrying();
        const seen = events('pause');
        bridges[0]!.media.currentTime = 12;

        adapter.pause();

        expect(seen).toEqual(['pause']);
        await expect(loading).resolves.toBeUndefined();
        expect(bridges[0]!.destroy).toHaveBeenCalled();
        expect(adapter.getCurrentTime()).toBe(12);
    });

    it('lands a seek the viewer makes meanwhile', async () => {
        await playingSound(10);
        const loading = adapter.loadSource(
            adapterSource({ url: 'blob:video', handover: 'warm' })
        );
        await carrying();

        adapter.seek(200);

        await expect(loading).resolves.toBeUndefined();
        expect(adapter.getCurrentTime()).toBe(200);
    });

    it('is not tried for sound that is paused', async () => {
        await playingSound(10);
        el.paused = true;

        await expect(
            adapter.loadSource(
                adapterSource({ url: 'blob:video', handover: 'warm' })
            )
        ).resolves.toBeUndefined();

        expect(bridges).toHaveLength(0);
        expect(el.source).toMatchObject({ src: 'blob:video' });
    });

    it('says it can take one', () => {
        expect(adapter.capabilities.warmHandover).toBe(true);
    });
});
