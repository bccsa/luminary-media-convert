import { Hls } from '@videojs/hlsjs-video';
import type { HlsJsConfig } from './hlsTypes';

/** As much of a media element as the handover reads and drives. */
export interface HandoverMedia extends EventTarget {
    currentTime: number;
    readonly duration: number;
    readonly paused: boolean;
    readonly readyState: number;
    readonly seeking?: boolean;
    readonly buffered?: {
        length: number;
        start(i: number): number;
        end(i: number): number;
    };
    muted?: boolean;
    volume?: number;
    playbackRate: number;
    play(): Promise<void>;
    pause(): void;
}

/** A hidden player of the sound alone, with an hls.js engine of its own. */
export interface SoundBridge {
    readonly media: HandoverMedia;
    destroy(): void;
}

export type CreateSoundBridge = (
    url: string,
    config: HlsJsConfig,
    startAt: number
) => SoundBridge;

/** An `<audio>` outside the document, so the player's store never registers it as its media. */
export const createSoundBridge: CreateSoundBridge = (url, config, startAt) => {
    const media = document.createElement('audio');
    media.preload = 'auto';
    const engine = new Hls({
        ...(config as object),
        startPosition: startAt,
        autoStartLoad: true,
    });
    engine.attachMedia(media);
    engine.loadSource(url);
    return {
        media,
        destroy() {
            engine.destroy();
            media.removeAttribute('src');
            media.load();
        },
    };
};

export type HandoverResult = 'handed-over' | 'cold' | 'cancelled';

interface FrameTarget {
    requestVideoFrameCallback?(callback: () => void): number;
}

export interface WarmHandoverOptions {
    /** The element on screen, which keeps its source until the bridge has the sound. */
    visible: HandoverMedia;
    /** Already loading the sound, from `startAt`. */
    bridge: SoundBridge;
    /** Where the bridge was asked to start: a little ahead of the playhead. */
    startAt: number;
    /** The `<video>` that draws the picture, for its frame callback. */
    frameTarget: () => FrameTarget | null;
    /** Hands the visible element the new source; resolves once it has begun reloading. */
    loadVisible: () => Promise<void>;
    timeoutMs?: number;
    /** How far ahead of the sound the picture is put to wait for it, in seconds. */
    pictureLead?: number;
}

/** Ended before it could finish: the run stops at its next step. */
class Ended extends Error {}

/** A sound clock this close to a target has reached it: the start of playback takes about this long. */
const START_SLACK = 0.03;

/**
 * Moves playback from the sound alone to a picture without a silence (#2702).
 *
 * The visible element cannot change source without a reload, so the sound hops over to a hidden bridge for the
 * length of that reload: the bridge waits ahead of the playhead and comes in as the playhead reaches it, the visible
 * element reloads with the picture and waits, paused, a little ahead of the bridge, and starts as the bridge reaches
 * it. The visible element is never replaced, so nothing holding it has to be told.
 */
export class WarmHandover {
    /** The bridge has the sound, and the visible element is loading the picture. */
    carrying = false;
    /** The visible element has been handed the new source. */
    loadStarted = false;
    settled = false;
    /** Where playback stands when it ended: the place a cold load picks up from. */
    endedAt = 0;
    readonly done: Promise<HandoverResult>;

    private finish!: (result: HandoverResult) => void;
    private readonly cleanups: (() => void)[] = [];
    private readonly wakers = new Set<() => void>();

    constructor(private readonly options: WarmHandoverOptions) {
        this.done = new Promise((resolve) => (this.finish = resolve));
        const timer = setTimeout(
            () => this.end('cold'),
            options.timeoutMs ?? 15_000
        );
        this.cleanups.push(() => clearTimeout(timer));
        const { visible } = options;
        const sound = options.bridge.media;
        sound.playbackRate = visible.playbackRate || 1;
        // The host sets volume and mute on the visible element; the bridge follows while it plays.
        const followVolume = (): void => {
            if (typeof visible.volume === 'number')
                sound.volume = visible.volume;
            if (typeof visible.muted === 'boolean') sound.muted = visible.muted;
        };
        followVolume();
        this.listen(visible, 'volumechange', followVolume);
        void this.run().catch(() => this.end('cold'));
    }

    get bridge(): SoundBridge {
        return this.options.bridge;
    }

    /** Where playback stands now: the bridge's clock while it has the sound. */
    get position(): number {
        if (this.settled) return this.endedAt;
        return this.carrying
            ? this.bridge.media.currentTime
            : this.options.visible.currentTime;
    }

    /** Lets the bridge go. `at` overrides where a cold load picks up (a seek the viewer made). */
    end(result: HandoverResult, at?: number): void {
        if (this.settled) return;
        this.endedAt = at ?? this.position;
        this.settled = true;
        for (const cleanup of this.cleanups.splice(0)) cleanup();
        for (const wake of [...this.wakers]) wake();
        this.bridge.media.pause();
        this.bridge.destroy();
        this.finish(result);
    }

    private async run(): Promise<void> {
        const { visible } = this.options;
        const sound = this.bridge.media;

        // The bridge comes in where the playhead reaches it; one that is ready too late waits further ahead.
        let lead = Math.max(0.5, this.options.startAt - visible.currentTime);
        for (;;) {
            await this.until(
                sound,
                ['canplay', 'canplaythrough', 'seeked', 'loadeddata'],
                () => sound.readyState >= 3 && !sound.seeking
            );
            if (visible.currentTime < sound.currentTime - START_SLACK) break;
            lead *= 2;
            sound.currentTime = visible.currentTime + lead;
        }
        await this.reach(
            () => visible.currentTime,
            sound.currentTime - START_SLACK,
            visible
        );
        await sound.play();
        this.check();
        this.carrying = true;
        this.loadStarted = true;
        await this.options.loadVisible();
        this.check();

        // The picture waits, paused, a little ahead of the sound, until it has a frame there.
        await this.until(
            visible,
            ['loadedmetadata', 'loadeddata'],
            () => visible.readyState >= 1
        );
        let pictureLead = this.options.pictureLead ?? 2;
        for (;;) {
            const target = sound.currentTime + pictureLead;
            visible.currentTime = target;
            await this.until(
                visible,
                ['seeked', 'canplay', 'canplaythrough'],
                () =>
                    visible.readyState >= 3 &&
                    !visible.seeking &&
                    Math.abs(visible.currentTime - target) < 0.5
            );
            await this.firstFrame();
            if (sound.currentTime < visible.currentTime - START_SLACK) break;
            pictureLead *= 2;
        }

        // The picture starts as the sound reaches it, and the bridge goes once it has.
        await this.reach(
            () => sound.currentTime,
            visible.currentTime - START_SLACK,
            sound
        );
        await visible.play();
        this.check();
        this.end('handed-over');
    }

    private check(): void {
        if (this.settled) throw new Ended();
    }

    private listen(
        target: EventTarget,
        type: string,
        handler: () => void
    ): () => void {
        target.addEventListener(type, handler);
        const off = (): void => target.removeEventListener(type, handler);
        this.cleanups.push(off);
        return off;
    }

    /** Resolves once `ready` holds, checked now and on each of `events`; throws if it ends meanwhile. */
    private async until(
        target: EventTarget,
        events: string[],
        ready: () => boolean
    ): Promise<void> {
        this.check();
        if (ready()) return;
        await new Promise<void>((resolve) => {
            const offs: (() => void)[] = [];
            const done = (): void => {
                for (const off of offs) off();
                this.wakers.delete(done);
                resolve();
            };
            this.wakers.add(done);
            for (const type of events)
                offs.push(this.listen(target, type, () => ready() && done()));
        });
        this.check();
    }

    private sleep(ms: number): Promise<void> {
        return new Promise<void>((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                this.wakers.delete(done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.wakers.add(done);
        });
    }

    /** Waits for a playing clock to reach `target`, sleeping for as long as that should take. */
    private async reach(
        clock: () => number,
        target: number,
        media: HandoverMedia
    ): Promise<void> {
        for (;;) {
            this.check();
            const ahead = target - clock();
            if (ahead <= 0) return;
            await this.sleep(
                Math.max(10, (ahead / (media.playbackRate || 1)) * 1000)
            );
        }
    }

    /** A drawn frame where the picture waits, where the browser can say so; a moment otherwise. */
    private async firstFrame(): Promise<void> {
        const target = this.options.frameTarget();
        if (!target?.requestVideoFrameCallback) return;
        await Promise.race([
            new Promise<void>((resolve) =>
                target.requestVideoFrameCallback!(() => resolve())
            ),
            this.sleep(300),
        ]);
        this.check();
    }
}
