import { Hls } from '@videojs/hlsjs-video';
import {
    DEFAULT_RECOVERY_POLICY,
    keyBytes,
    type AdapterAudioTrack,
    type AdapterCapabilities,
    type AdapterErrorCategory,
    type AdapterEventMap,
    type AdapterEventName,
    type AdapterLoadOutcome,
    type AdapterSource,
    type AdapterTextTrack,
    type AdapterVariant,
    type AdapterVideoTrack,
    type ChunkBoundary,
    type ChunkWarmOptions,
    type PlayerAdapter,
    type Unsubscribe,
} from '@luminary-media-converter/player-core';
import { RecoveryLadder } from '../drivers/RecoveryLadder';
import type { LivePlaylistSource } from '../serve/livePlaylistUri';
import { ChunkPrefetcher } from './chunkWarming';
import { initialBandwidth, persistBandwidth } from './hlsBandwidth';
import { createLuminaryLoader, loadPolicyConfig } from './hlsLoaders';
import { HlsStallSignals } from './hlsStallSignals';
import type {
    HlsEngine,
    HlsErrorData,
    HlsJsConfig,
    HlsJsVideoElement,
    NativeMediaTrack,
    NativeMediaTrackList,
} from './hlsTypes';
import { WarmHandover, createSoundBridge, type CreateSoundBridge, type HandoverMedia } from './warmHandover';

/** How far ahead of the playhead the sound bridge waits to come in, in seconds. */
const BRIDGE_LEAD = 1;

/** The MIME type that routes a source to hls.js; a blob master has no `.m3u8` to infer it from. */
const HLS_MIME_TYPE = 'application/vnd.apple.mpegurl';

/**
 * The type that routes a source away from hls.js, to the element's native delegate. It names no codec and decides
 * nothing about the file: a WebM or an MP3 handed over under it plays the same, because the `<video>` sniffs what it
 * is given. It only has to be a type the element knows is not HLS.
 */
const FILE_MIME_TYPE = 'video/mp4';

/**
 * Thrown by {@link HlsJsVideoAdapter.loadSource} when the browser has no Media Source
 * implementation and the source *requires* munged playback. The wrapper maps the `code` onto
 * `PlayerError{ code: 'unsupported-browser', fatal: true }`.
 */
export class UnsupportedBrowserError extends Error {
    readonly code = 'unsupported-browser' as const;

    constructor(message = 'This browser cannot play munged HLS content.') {
        super(message);
        this.name = 'UnsupportedBrowserError';
    }
}

/**
 * True when hls.js can drive playback here: it prefers `ManagedMediaSource` where that exists
 * (iOS 17.1+), and the second clause is a belt-and-braces feature detect.
 */
export function isHlsEngineSupported(): boolean {
    try {
        if (Hls.isSupported()) return true;
    } catch {
        /* engine unavailable in this environment */
    }
    return (
        typeof globalThis !== 'undefined' && 'ManagedMediaSource' in globalThis
    );
}

/** The end of the buffered range holding the playhead; nought in a gap. */
function bufferedEndAt(media: HandoverMedia): number {
    const buffered = media.buffered;
    const time = media.currentTime;
    for (let i = 0; buffered && i < buffered.length; i++) {
        if (time >= buffered.start(i) - 0.1 && time <= buffered.end(i)) return buffered.end(i);
    }
    return 0;
}

function errorCategory(type: string): AdapterErrorCategory {
    if (type === Hls.ErrorTypes.NETWORK_ERROR) return 'network';
    if (type === Hls.ErrorTypes.MEDIA_ERROR) return 'media';
    return 'other';
}

function variantId(rendition: {
    height?: number | undefined;
    bitrate?: number | undefined;
}): string {
    return rendition.height
        ? String(rendition.height)
        : `b${rendition.bitrate ?? 0}`;
}

/** `MediaError.MEDIA_ERR_NETWORK`, spelled out: the global is absent where the specs run. */
const MEDIA_ERR_NETWORK = 2;

/**
 * How long a file may take to report its metadata before it counts as one the browser cannot play. A stuck load
 * reports no error of its own; a file on the same machine that has said nothing about itself by then never will.
 */
const FILE_METADATA_TIMEOUT_MS = 20_000;

interface NativeTrackEntry {
    id: string;
    lang: string | undefined;
    label: string;
    track: NativeMediaTrack;
}

/**
 * A native track list as the wrapper sees it. Every track gets an id and a name that no other track in the list has:
 * the wrapper folds tracks sharing a name and language into one, and here each one is a stream of its own, which a
 * host addresses by its position in the file.
 */
function nativeTrackEntries(list: NativeMediaTrackList, fallbackLabel: (index: number) => string): NativeTrackEntry[] {
    const entries: NativeTrackEntry[] = [];
    const ids = new Set<string>();
    const names = new Set<string>();
    for (let i = 0; i < list.length; i++) {
        const track = list[i];
        if (!track) continue;
        const id = track.id && !ids.has(track.id) ? track.id : `t${i}`;
        ids.add(id);
        const lang = track.language || undefined;
        let label = track.label || fallbackLabel(i);
        if (names.has(`${lang ?? ''}|${label}`)) label = `${label} (${i + 1})`;
        names.add(`${lang ?? ''}|${label}`);
        entries.push({ id, lang, label, track });
    }
    return entries;
}

export interface HlsJsVideoAdapterOptions {
    /**
     * Who answers the `luminary://live/…` URIs a live source's munged master names — the
     * `BlobServeStrategy` handed to the controller, which minted them.
     */
    liveSource?: LivePlaylistSource;
    /** hls.js config merged under the adapter's own, for the settings a host must own. */
    hlsConfig?: HlsJsConfig;
    /** @internal Test seam: builds the hidden player that carries the sound through a warm handover. */
    createSoundBridge?: CreateSoundBridge;
    /** How long a warm handover may take before the source loads cold. Default 15 s. */
    warmHandoverTimeoutMs?: number;
}

/**
 * {@link PlayerAdapter} over a caller-supplied `<hlsjs-video>` element.
 *
 * The element belongs to the component that created it: a new source goes through `source`,
 * never dispose-and-recreate, so an angle switch keeps one set of DOM and chrome alive. For the
 * same reason {@link destroy} detaches what this adapter attached and stops there.
 */
export class HlsJsVideoAdapter implements PlayerAdapter {
    readonly capabilities: AdapterCapabilities = {
        nativeHls: false,
        keyDelivery: 'memory',
        variantSwitching: true,
        renderText: true,
        liveMaxHeight: true,
        warmHandover: true,
    };
    /** The cap on the picture's height ({@link setMaxHeight}), applied to every hls.js instance as its levels arrive. */
    private maxHeight: number | null = null;

    private readonly el: HlsJsVideoElement;
    private readonly options: HlsJsVideoAdapterOptions;
    private readonly stallSignals: HlsStallSignals;
    private readonly ladder: RecoveryLadder;
    private prefetcher: ChunkPrefetcher | null = null;
    private keyBytes: Uint8Array | null = null;
    private lastSource: AdapterSource | null = null;
    /** Where forward progress is measured from: the furthest played position since the last seek. */
    private lastProgressTime = 0;
    private onVisibilityChange: (() => void) | null = null;
    /** A seek waiting for the new source's metadata: where it will land, and the listener that lands it. */
    private deferredSeek: { seconds: number; handler: () => void } | null = null;
    private elementListeners: [string, () => void][] = [];
    private listListeners: (() => void)[] = [];
    private engine: HlsEngine | null = null;
    /** The master's own subtitle choice has been put aside for this source: see {@link onSubtitleTracks}. */
    private subtitlesSettled = false;
    private stopPersistingBandwidth: (() => void) | null = null;
    private textTracks = new Map<string, HTMLTrackElement>();
    private activeTextTrackId: string | null = null;
    /** Bumped to rebuild the engine for the same source; hls.js reads its config only at construction. */
    private engineGeneration = 0;
    /**
     * The last key the current engine was handed. hls.js caches an AES-128 key by URI for its lifetime, and every
     * source's URI is `luminary://key`, so a source with a different key needs a new engine.
     */
    private engineKeyHex: string | undefined;
    /**
     * The element's audio tracks that still belong to the source being replaced, or null when there
     * are none: a track selected there is loaded by an engine about to be torn down, so the list
     * reads as empty and selections are refused until the element has rebuilt it.
     *
     * Kept as the tracks themselves, not a flag cleared when the list empties, because on an angle
     * switch the list never does: the element keeps its hls.js engine, which drops the old tracks and
     * adds the new ones in one turn, and the list announces both only afterwards.
     */
    /**
     * A `kind: 'file'` source whose metadata the element has not read yet. Until it has, the `<video>`'s own track
     * lists and `readyState` may still be the outgoing source's, so the lists read as empty and a seek waits.
     */
    private fileMetadataPending = false;
    private fileMetadataTimer: ReturnType<typeof setTimeout> | null = null;
    private nativeTrackListeners: (() => void)[] = [];
    private outgoingAudioTracks: ReadonlySet<unknown> | null = null;
    private listeners = new Map<
        AdapterEventName,
        Set<(payload: never) => void>
    >();
    private destroyed = false;
    private baseConfig: HlsJsConfig | null = null;
    private configKey = '';
    /** A warm handover under way: see {@link loadWarm}. */
    private warm: WarmHandover | null = null;

    constructor(el: HlsJsVideoElement, options: HlsJsVideoAdapterOptions = {}) {
        this.el = el;
        this.options = options;
        this.stallSignals = new HlsStallSignals({
            onStalled: (stalled) => this.emit('stalled', { stalled }),
        });
        // The real policy arrives with the first source; until then the published defaults.
        this.ladder = new RecoveryLadder(DEFAULT_RECOVERY_POLICY, {
            recoverInPlace: (category) => this.recover(category),
            reattach: () => this.reattach(),
            requestReload: (reason, attempt) =>
                this.emit('reload-requested', { reason, attempt }),
            onExhausted: (payload) => this.emit('error', payload),
        });
        this.attachElementListeners();
        this.attachListListeners();
        this.attachVisibilityListener();
    }

    // -- loading ------------------------------------------------------------

    /**
     * The hls.js config, built once so every source compares equal and the engine is reused across
     * angle switches. Everything per-source is read through closures at request time.
     */
    private config(): HlsJsConfig {
        // Rebuilt only when what the host supplied changes. The stored record moves every few
        // seconds, so it is read when the config is built and is not part of the key: the engine
        // is reused across angle switches.
        const dataSaver = this.lastSource?.dataSaver === true;
        const key = `${this.lastSource?.bandwidthEstimate ?? ''}|${dataSaver}`;
        if (this.baseConfig && key === this.configKey) return this.baseConfig;
        this.configKey = key;
        const start = initialBandwidth(
            this.lastSource?.bandwidthEstimate,
            undefined,
            dataSaver
        );
        this.baseConfig = {
            ...loadPolicyConfig(),
            loader: createLuminaryLoader({
                keyBytes: () => this.keyBytes,
                liveSource: () => this.options.liveSource,
            }),
            // v10's default caps the ladder to the element's size and drops it on FPS loss; the v8
            // build capped by size × device pixel ratio and never on FPS, so match that explicitly.
            capLevelToPlayerSize: false,
            capLevelOnFPSDrop: false,
            // VHS's `enableLowInitialPlaylist`: start from the lowest rendition and climb, unless
            // there is a measure to choose by (and the viewer is not on a data saver).
            startLevel: start && !dataSaver ? -1 : 0,
            ...(start ? { abrEwmaDefaultEstimate: start } : {}),
            ...this.options.hlsConfig,
        };
        return this.baseConfig;
    }

    async loadSource(src: AdapterSource): Promise<void | AdapterLoadOutcome> {
        // A newer source decides; whoever asked for the one under way is told it did not land.
        this.cancelWarm();
        if (src.handover === 'warm' && this.canWarm()) return this.loadWarm(src);
        this.beginLoad(src);
    }

    /** Only sound that is playing has anything to keep going. */
    private canWarm(): boolean {
        return (
            !this.destroyed &&
            typeof document !== 'undefined' &&
            isHlsEngineSupported() &&
            this.lastSource !== null &&
            !this.el.paused &&
            this.el.readyState >= 2
        );
    }

    /**
     * Loads `src` while a hidden bridge carries the sound through the reload (see {@link WarmHandover}). Falls back to
     * a cold load from where the sound got to on a timeout, an error, a refused play, or the viewer seeking or pausing.
     */
    private async loadWarm(src: AdapterSource): Promise<void | AdapterLoadOutcome> {
        const playing = this.lastSource!;
        const key = playing.keyHex ? keyBytes(playing.keyHex) : null;
        const startAt = this.getCurrentTime() + BRIDGE_LEAD;
        let warm: WarmHandover;
        try {
            const bridge = (this.options.createSoundBridge ?? createSoundBridge)(
                playing.url,
                {
                    ...this.config(),
                    // The bridge plays the outgoing source, whose key the next one may not share.
                    loader: createLuminaryLoader({
                        keyBytes: () => key,
                        liveSource: () => this.options.liveSource,
                    }),
                },
                startAt
            );
            warm = new WarmHandover({
                visible: this.el as unknown as HandoverMedia,
                bridge,
                startAt,
                frameTarget: () => this.mediaTarget(),
                loadVisible: async () => {
                    const reloading = this.nextLoadStart();
                    this.beginLoad(src);
                    await reloading;
                },
                timeoutMs: this.options.warmHandoverTimeoutMs,
            });
        } catch {
            this.beginLoad(src);
            return;
        }
        this.warm = warm;
        const detach = this.attachBridgeListeners(warm);
        const result = await warm.done;
        detach();
        if (this.warm === warm) this.warm = null;
        if (result === 'cancelled' || this.destroyed) return;
        if (result === 'handed-over') {
            this.announceHandover();
            return { handedOver: true };
        }
        if (!warm.loadStarted) {
            const reloading = this.nextLoadStart();
            this.beginLoad(src);
            await reloading;
            if (this.destroyed || this.lastSource !== src) return;
        }
        this.seek(warm.endedAt);
    }

    /** While the bridge has the sound, its clock and play state are the playback's. */
    private attachBridgeListeners(warm: WarmHandover): () => void {
        const media = warm.bridge.media;
        const forward: [string, () => void][] = [
            [
                'timeupdate',
                () => {
                    this.emit('timeupdate', { currentTime: media.currentTime });
                    this.emit('progress', { bufferedEnd: bufferedEndAt(media) });
                },
            ],
            ['playing', () => this.emit('playing', undefined)],
            ['waiting', () => this.emit('waiting', undefined)],
        ];
        const listeners = forward.map(([type, handler]): [string, () => void] => [
            type,
            () => {
                if (warm.carrying && !warm.settled) handler();
            },
        ]);
        for (const [type, handler] of listeners) media.addEventListener(type, handler);
        return () => {
            for (const [type, handler] of listeners) media.removeEventListener(type, handler);
        };
    }

    /** The picture took over playing: the state hears it from the element it now plays on. */
    private announceHandover(): void {
        const currentTime = this.getCurrentTime();
        this.lastProgressTime = currentTime;
        this.stallSignals.resetBaseline(currentTime);
        this.emit('durationchange', { duration: this.getDuration() });
        this.emit('timeupdate', { currentTime });
        this.emitProgress();
        this.emit('playing', undefined);
    }

    private cancelWarm(): void {
        this.warm?.end('cancelled');
        this.warm = null;
    }

    /** The bridge has the sound: the visible element's own events describe a reload, not the playback. */
    private get carryingSound(): boolean {
        return !!this.warm && this.warm.carrying && !this.warm.settled;
    }

    private beginLoad(src: AdapterSource): void {
        this.teardownSource();
        this.lastSource = src;
        this.subtitlesSettled = false;
        this.keyBytes = src.keyHex ? keyBytes(src.keyHex) : null;
        this.lastProgressTime = 0;
        this.ladder.setPolicy(src.recovery);
        // Resets the ladder — except for the re-munge the ladder asked for, which arrives here and
        // must not wipe the count deciding what is left.
        this.ladder.noteSourceLoaded();

        if (src.kind === 'file') {
            this.retireAudioTracks();
            this.loadFile(src.url);
            return;
        }

        if (!isHlsEngineSupported()) {
            if (src.isBlob) {
                const error = new UnsupportedBrowserError();
                this.emit('error', {
                    category: 'other',
                    fatal: true,
                    detail: error,
                });
                throw error;
            }
            // Best effort: hand the untouched URL to the platform player.
            this.el.src = src.url;
            return;
        }


        if (src.keyHex) {
            if (this.engineKeyHex && this.engineKeyHex !== src.keyHex)
                this.engineGeneration++;
            this.engineKeyHex = src.keyHex;
        }
        this.retireAudioTracks();
        this.setElementSource(src.url);
    }

    /**
     * A media file for the browser's own player: no hls.js, no MSE, the `<video>` fetches byte ranges itself.
     *
     * The type is not optional. With none, `<hlsjs-video>` infers one from the URL, and anything whose path does not
     * end in `.mp4` is taken for HLS and handed to hls.js, which fetches the whole file as a playlist and fails.
     */
    private loadFile(url: string): void {
        this.bindNativeTracks();
        this.awaitFileMetadata();
        this.emit('audiotracks-updated', undefined);
        this.emit('videotracks-updated', undefined);
        const sameUrl = this.el.src === url;
        this.el.source = { src: url, type: FILE_MIME_TYPE };
        // An equal source is no change to the element, which would leave the file where it was.
        if (sameUrl) void this.el.load();
    }

    private setElementSource(url: string): void {
        this.el.source = {
            src: url,
            type: HLS_MIME_TYPE,
            engine: {
                hlsJs: {
                    ...this.config(),
                    ...(this.engineGeneration
                        ? { engineGeneration: this.engineGeneration }
                        : {}),
                },
            },
        };
    }

    /**
     * Re-prepare the engine against the source already attached: rung 1 of the recovery obligation,
     * and the only rung a suspended runtime could still climb.
     *
     * The element rebuilds hls.js only when its engine options change, so a generation counter is
     * folded into them: the old engine is destroyed and a new one built, which is what a re-`src`
     * amounted to on VHS. Text tracks and the warming loop survive; position and play state are
     * restored here.
     */
    async reattach(): Promise<void> {
        // The ladder rebuilds what the picture plays on; the sound bridge goes, and the picture picks up where it was.
        this.warm?.end('cold');
        const src = this.lastSource;
        if (this.destroyed || !src) return;

        const seekTo = this.getCurrentTime();
        const wasPlaying = !this.el.paused;

        this.cancelDeferredSeek();
        if (src.kind === 'file') {
            // No engine to rebuild: the `<video>` loads the file again.
            this.awaitFileMetadata();
            this.emit('audiotracks-updated', undefined);
            this.emit('videotracks-updated', undefined);
            void this.el.load();
        } else {
            this.retireAudioTracks();
            this.engineGeneration++;
            const reloading = this.nextLoadStart();
            this.setElementSource(src.url);
            // The element batches a source change and reloads a microtask later, so until its
            // `loadstart` it still holds the media about to be discarded: a seek set now landed there
            // and was lost, and a play was aborted by the reload, leaving the picture paused at 0 with
            // the controller still reporting playback. Past it the element has nothing loaded, the seek
            // waits for the new metadata, and the play for the new media.
            await reloading;
            // A new source handed over meanwhile is the one to play; this restore belongs to the last.
            if (this.destroyed || this.lastSource !== src) return;
        }

        if (seekTo > 0) this.seek(seekTo);
        // A refused resume is swallowed: the picture is back either way, and the viewer can press play.
        // But the reload paused the element without a `pause` event, so a refusal is announced as
        // one: otherwise the controller keeps reporting playback and its toggle pauses a paused
        // picture. An interruption by a newer load is not a refusal, and that load decides.
        if (wasPlaying) {
            await this.el.play().catch((error: unknown) => {
                const refused = (error as { name?: string } | null)?.name === 'NotAllowedError';
                if (refused && this.el.paused) this.emit('pause', undefined);
            });
        }
    }

    /**
     * Resolves at the element's next `loadstart`: the moment a reload it was asked for begins. The
     * element announces one a microtask after a source change, ahead of any timer, so the fallback
     * timer only lets an element that never announces a reload go unwaited for rather than hang.
     */
    private nextLoadStart(): Promise<void> {
        return new Promise((resolve) => {
            const done = (): void => {
                clearTimeout(fallback);
                this.el.removeEventListener('loadstart', done);
                resolve();
            };
            const fallback = setTimeout(done, 0);
            this.el.addEventListener('loadstart', done);
        });
    }

    /**
     * Clearing the element's source destroys its hls.js engine, which empties the `<video>`; the next
     * `loadSource` builds a new one.
     */
    unload(): void {
        if (this.destroyed) return;
        this.cancelWarm();
        this.teardownSource();
        this.bindEngine(null);
        this.engineKeyHex = undefined;
        this.el.source = null;
    }

    // -- playback -----------------------------------------------------------

    async play(): Promise<void> {
        // The bridge is playing the sound; the picture starts when it reaches it.
        if (this.carryingSound) return;
        await this.el.play();
    }

    pause(): void {
        const carrying = this.carryingSound;
        // The handover ends here, and the source loads cold where the sound stopped.
        this.warm?.end('cold');
        this.el.pause();
        // The element was paused already, loading: the pause is announced for the bridge.
        if (carrying) this.emit('pause', undefined);
    }

    seek(seconds: number): void {
        // The viewer's seek ends the handover: the source loads cold, and lands there.
        if (this.warm && !this.warm.settled) {
            this.warm.end('cold', seconds);
            return;
        }
        this.cancelDeferredSeek();
        if (this.el.readyState === 0 || (this.lastSource?.kind === 'file' && this.fileMetadataPending)) {
            // Nothing to seek in yet. This is the angle-switch path: the wrapper restores the
            // previous position right after a new source, and setting currentTime now is discarded.
            const handler = (): void => {
                this.deferredSeek = null;
                this.el.removeEventListener('loadedmetadata', handler);
                this.seekNow(seconds);
            };
            this.deferredSeek = { seconds, handler };
            // Until it lands, the position reads as the target (see getCurrentTime), so the progress and stall
            // baselines move to it now, as they will when it lands: a fresh source's clock is not progress.
            this.lastProgressTime = seconds;
            this.stallSignals.resetBaseline(seconds);
            this.el.addEventListener('loadedmetadata', handler);
            return;
        }
        this.seekNow(seconds);
    }

    /**
     * A seek moves the playhead without playback having progressed, so it moves the progress
     * baseline with it — set before `currentTime`, because the browser fires `timeupdate` for the
     * seek itself, and a restored position must not read as the recovery having worked.
     */
    private seekNow(seconds: number): void {
        this.lastProgressTime = seconds;
        this.el.currentTime = seconds;
    }

    private cancelDeferredSeek(): void {
        if (!this.deferredSeek) return;
        this.el.removeEventListener('loadedmetadata', this.deferredSeek.handler);
        this.deferredSeek = null;
    }

    /**
     * Between a new source and its metadata, where a deferred seek is about to put the playhead: the
     * element reads 0 then, and a caller restoring the position across a second attach (or a re-attach
     * of this one) would carry the 0 forward.
     */
    getCurrentTime(): number {
        if (this.warm) return this.warm.position;
        if (this.deferredSeek) return this.deferredSeek.seconds;
        const currentTime = this.el.currentTime;
        return typeof currentTime === 'number' && Number.isFinite(currentTime)
            ? currentTime
            : 0;
    }

    getDuration(): number {
        // Mid-reload the element has no length yet; the sound playing has the same one.
        const duration =
            this.carryingSound && !Number.isFinite(this.el.duration)
                ? this.warm!.bridge.media.duration
                : this.el.duration;
        return typeof duration === 'number' && Number.isFinite(duration)
            ? duration
            : 0;
    }

    setPlaybackRate(rate: number): void {
        if (this.warm) this.warm.bridge.media.playbackRate = rate;
        this.el.playbackRate = rate;
    }

    // -- variants -----------------------------------------------------------

    getVariants(): AdapterVariant[] {
        const renditions = this.el.videoRenditions;
        if (!renditions) return [];
        const variants: AdapterVariant[] = [];
        for (const rendition of renditions) {
            variants.push({
                id: variantId(rendition),
                height: rendition.height || undefined,
                bandwidth: rendition.bitrate ?? 0,
            });
        }
        return variants;
    }

    /**
     * Caps ABR in place: hls.js's `autoLevelCapping` at the tallest level within `height`, or lifted with null. A
     * level playing above a new cap gives way at the next fragment; lifted, ABR is free to climb at once.
     */
    setMaxHeight(height: number | null): void {
        this.maxHeight = height && height > 0 ? height : null;
        this.applyMaxHeight();
    }

    private applyMaxHeight(): void {
        const engine = this.engine ?? this.el.engine;
        if (!engine || !engine.levels?.length) return;
        const cap = this.maxHeight;
        let index = -1;
        if (cap !== null) {
            engine.levels.forEach((level, i) => {
                if (
                    (level.height || 0) <= cap &&
                    (index < 0 || level.height > engine.levels[index]!.height)
                )
                    index = i;
            });
            // No level fits: the smallest is the least that can be shown.
            if (index < 0)
                index = engine.levels.reduce(
                    (low, level, i, all) =>
                        level.height < all[low]!.height ? i : low,
                    0
                );
        }
        const before = engine.autoLevelCapping;
        engine.autoLevelCapping = index;
        if (engine.currentLevel < 0) return;
        // Over the cap by its height, or, for levels with none (sound alone, capped to its lowest bitrate), by being
        // a level Auto may no longer use.
        const playingHeight = engine.levels[engine.currentLevel]?.height ?? 0;
        const overCap =
            cap !== null &&
            (playingHeight > cap ||
                (!playingHeight && engine.autoLevelEnabled && engine.currentLevel > index));
        // The change shows at once, as on the native players: hls.js sizes its forward buffer by bitrate (minutes at
        // 360p), so a climb would wait for it to play out, and a fragment in flight above a new cap would still land.
        // Setting `currentLevel` to Auto aborts that fragment and drops the buffer for a short refill. A hand pick
        // within the cap is left alone.
        const raised =
            before !== -1 && (index === -1 || index > before) && engine.autoLevelEnabled;
        if (overCap || raised) engine.currentLevel = -1;
    }

    setVariant(id: string | 'auto'): void {
        const engine = this.el.engine;
        const renditions = this.el.videoRenditions;
        if (!engine || !renditions) return;

        // An id matching no current rendition resolves to auto rather than to a pin nothing
        // satisfies: a stale id is the realistic way to get here (an angle switch rebuilds the
        // ladder under a pinned quality), and auto is the only outcome that leaves a watchable picture.
        let index = -1;
        if (id !== 'auto') {
            let i = 0;
            for (const rendition of renditions) {
                if (variantId(rendition) === id) {
                    index = Number(rendition.id ?? i);
                    break;
                }
                i++;
            }
        }
        // A pick is switched to at once; `nextLevel` waits for the next fragment, which took
        // seconds on a slow link. Auto only lifts the pin, so it has nothing to hurry.
        if (index >= 0) engine.currentLevel = index;
        else engine.nextLevel = index;
    }

    // -- audio --------------------------------------------------------------

    /**
     * Marks the element's current tracks as the outgoing source's and says so, since the wrapper
     * does not otherwise hear of a `reattach()`. An empty list is also its cue that the list will be
     * rebuilt with the stream's default selected.
     */
    private retireAudioTracks(): void {
        const tracks = this.el.audioTracks;
        if (!tracks || tracks.length === 0) return;
        this.outgoingAudioTracks = new Set(tracks);
        this.emit('audiotracks-updated', undefined);
    }

    /**
     * Whether the list is still the replaced source's: it holds one of the tracks retired with it.
     * Once none is left the list is the new source's, empty or not, and the retired tracks are let go.
     */
    private audioTracksOutgoing(): boolean {
        const outgoing = this.outgoingAudioTracks;
        if (!outgoing) return false;
        for (const track of this.el.audioTracks ?? []) if (outgoing.has(track)) return true;
        this.outgoingAudioTracks = null;
        return false;
    }

    getAudioTracks(): AdapterAudioTrack[] {
        if (this.lastSource?.kind === 'file') {
            return this.fileAudioTracks().map(({ id, lang, label }) => ({ id, lang, label }));
        }
        const tracks = this.el.audioTracks;
        if (!tracks || this.audioTracksOutgoing()) return [];
        const result: AdapterAudioTrack[] = [];
        let i = 0;
        for (const track of tracks) {
            const id = track.id || `a${i}`;
            result.push({
                id,
                lang: track.language || undefined,
                label: track.label || track.language || id,
            });
            i++;
        }
        return result;
    }

    setAudioTrack(id: string): void {
        if (this.lastSource?.kind === 'file') {
            const entries = this.fileAudioTracks();
            const chosen = entries.find((entry) => entry.id === id);
            if (!chosen) return;
            // A native list plays every enabled track at once, so the choice is the only one left enabled.
            // Every change restarts playback, and with no track enabled for a moment Chromium restarts
            // without sound and stalls: the choice is enabled first, and nothing already right is touched.
            if (chosen.track.enabled && entries.every((entry) => entry === chosen || !entry.track.enabled)) return;
            if (!chosen.track.enabled) chosen.track.enabled = true;
            for (const entry of entries) {
                if (entry !== chosen && entry.track.enabled) entry.track.enabled = false;
            }
            // Chromium restarts the sound alone and loses sync with the picture, which freezes or plays on
            // silent. A seek to where it stands restarts both together.
            const target = this.mediaTarget();
            if (target) target.currentTime = target.currentTime;
            return;
        }
        const engine = this.el.engine;
        const tracks = this.el.audioTracks;
        // The wrapper hands its choice to the new list once that arrives.
        if (!engine || !tracks || this.audioTracksOutgoing()) return;
        let i = 0;
        for (const track of tracks) {
            if ((track.id || `a${i}`) === id) {
                // The element's own list writes this through to `engine.audioTrack` and disables the others.
                track.enabled = true;
                return;
            }
            i++;
        }
    }

    // -- native tracks (kind: 'file') ---------------------------------------

    /**
     * The `<video>`'s own track lists. `<hlsjs-video>` reports tracks only for hls.js, so a file played by its native
     * delegate has them here or nowhere: Safari always, Chromium with its `AudioVideoTracks` feature (the desktop
     * shell turns it on). Absent, a file plays its default tracks and offers no others.
     */
    private nativeTrackList(kind: 'audioTracks' | 'videoTracks'): NativeMediaTrackList | null {
        const target = this.mediaTarget() as (HTMLVideoElement & Partial<Record<typeof kind, NativeMediaTrackList>>) | null;
        return target?.[kind] ?? null;
    }

    private fileAudioTracks(): NativeTrackEntry[] {
        const list = this.nativeTrackList('audioTracks');
        if (!list || this.fileMetadataPending) return [];
        return nativeTrackEntries(list, (i) => `Track ${i + 1}`);
    }

    private fileVideoTracks(): NativeTrackEntry[] {
        const list = this.nativeTrackList('videoTracks');
        if (!list || this.fileMetadataPending) return [];
        return nativeTrackEntries(list, (i) => `Angle ${i + 1}`);
    }

    getVideoTracks(): AdapterVideoTrack[] {
        if (this.lastSource?.kind !== 'file') return [];
        return this.fileVideoTracks().map(({ id, lang, label, track }) => ({
            id,
            lang,
            label,
            selected: track.selected === true,
        }));
    }

    setVideoTrack(id: string): void {
        if (this.lastSource?.kind !== 'file') return;
        const entry = this.fileVideoTracks().find((candidate) => candidate.id === id);
        // A video track list is exclusive: selecting one deselects the one showing.
        if (entry) entry.track.selected = true;
    }

    /** The lists live on the `<video>` and outlast every source, so they are bound per file and unbound with it. */
    private bindNativeTracks(): void {
        this.unbindNativeTracks();
        const bind = (kind: 'audioTracks' | 'videoTracks', event: 'audiotracks-updated' | 'videotracks-updated'): void => {
            const list = this.nativeTrackList(kind);
            if (!list) return;
            const handler = (): void => {
                // The outgoing file's tracks leaving, or the new one's arriving before its metadata: announced at once
                // when the metadata is read.
                if (!this.fileMetadataPending) this.emit(event, undefined);
            };
            for (const type of ['addtrack', 'removetrack', 'change'] as const) {
                list.addEventListener(type, handler);
                this.nativeTrackListeners.push(() => list.removeEventListener(type, handler));
            }
        };
        bind('audioTracks', 'audiotracks-updated');
        bind('videoTracks', 'videotracks-updated');
    }

    private unbindNativeTracks(): void {
        for (const unbind of this.nativeTrackListeners) unbind();
        this.nativeTrackListeners = [];
    }

    /** The file was handed to the browser: its tracks wait for its metadata, and so does the timeout. */
    private awaitFileMetadata(): void {
        this.fileMetadataPending = true;
        this.clearFileMetadataTimer();
        this.fileMetadataTimer = setTimeout(() => {
            this.fileMetadataTimer = null;
            if (this.lastSource?.kind !== 'file' || !this.fileMetadataPending) return;
            this.emit('error', {
                category: 'media',
                fatal: true,
                detail: new Error('The file did not load'),
            });
        }, FILE_METADATA_TIMEOUT_MS);
    }

    private stopAwaitingFileMetadata(): void {
        this.fileMetadataPending = false;
        this.clearFileMetadataTimer();
    }

    private clearFileMetadataTimer(): void {
        if (this.fileMetadataTimer) clearTimeout(this.fileMetadataTimer);
        this.fileMetadataTimer = null;
    }

    /**
     * The file's metadata is in: its tracks are the ones listed now, and its picture has a size — or has none, because
     * the browser dropped a video stream it cannot decode and plays the sound on its own. That is a failure for a source
     * that was expected to have one; the host's fallback is a converted preview, which only the host can arrange.
     */
    private onFileMetadata(): void {
        const src = this.lastSource;
        if (src?.kind !== 'file') return;
        this.stopAwaitingFileMetadata();
        this.emit('audiotracks-updated', undefined);
        this.emit('videotracks-updated', undefined);
        if (src.expectVideo && (this.mediaTarget()?.videoWidth ?? 0) === 0) {
            this.emit('error', {
                category: 'media',
                fatal: true,
                detail: new Error('The file has no picture this browser can decode'),
            });
        }
    }

    /**
     * A file the browser cannot play fails as a whole, with no engine primitive or re-munge that would change that:
     * the error goes straight out, and the host decides what to play instead. An HLS source's errors come from hls.js
     * and go through the recovery ladder.
     */
    private onFileError(): void {
        if (this.lastSource?.kind !== 'file') return;
        this.clearFileMetadataTimer();
        const error = this.el.error as { code?: number } | null;
        this.emit('error', {
            category: error?.code === MEDIA_ERR_NETWORK ? 'network' : 'media',
            fatal: true,
            detail: error ?? undefined,
        });
    }

    // -- text ---------------------------------------------------------------

    /**
     * The `<video>` the element renders into. Subtitle `<track>`s go on it directly: the browser
     * parses the WebVTT itself, which is what v8's remote text tracks amounted to.
     */
    private mediaTarget(): HTMLVideoElement | null {
        const el = this.el as unknown as {
            target?: HTMLVideoElement | null;
            shadowRoot?: ShadowRoot | null;
        };
        return el.target ?? el.shadowRoot?.querySelector('video') ?? null;
    }

    setTextTracks(tracks: AdapterTextTrack[]): void {
        this.removeTextTracks();
        const target = this.mediaTarget();
        if (!target) return;
        for (const track of tracks) {
            const trackEl = document.createElement('track');
            trackEl.kind = 'subtitles';
            trackEl.src = track.blobUrl;
            trackEl.label = track.label;
            if (track.lang) trackEl.srclang = track.lang;
            trackEl.id = track.id;
            target.appendChild(trackEl);
            this.textTracks.set(track.id, trackEl);
        }
        this.applyActiveTextTrack();
    }

    setActiveTextTrack(id: string | null): void {
        this.activeTextTrackId = id;
        this.applyActiveTextTrack();
    }

    private applyActiveTextTrack(): void {
        for (const [id, trackEl] of this.textTracks) {
            // `track` is absent in non-browser environments (jsdom).
            if (trackEl.track)
                trackEl.track.mode =
                    id === this.activeTextTrackId ? 'showing' : 'disabled';
        }
        this.applyMasterSubtitle();
    }

    /**
     * The master's own subtitles are hls.js's text tracks, not ours: the page's choice (`m:<group>:<name>`) turns the
     * one with that name on and the rest off, and none turns them all off, so a host's menu drives what is shown.
     */
    private applyMasterSubtitle(): void {
        const id = this.activeTextTrackId;
        if (id !== null && !id.startsWith('m:')) return;
        const label = id === null ? null : id.split(':').slice(2).join(':');
        for (const track of Array.from(this.mediaTarget()?.textTracks ?? [])) {
            if (track.kind !== 'subtitles' || this.textTracks.has(track.id))
                continue;
            const wanted =
                label !== null &&
                (track.label === label || track.language === label);
            const mode = wanted ? 'showing' : 'disabled';
            if (track.mode !== mode) track.mode = mode;
        }
    }

    /** hls.js's index of the master subtitle the page picked, or -1 for none (or one of ours). */
    private masterSubtitleIndex(engine: HlsEngine): number {
        const id = this.activeTextTrackId;
        if (id === null || !id.startsWith('m:')) return -1;
        const label = id.split(':').slice(2).join(':');
        return (engine.subtitleTracks ?? []).findIndex(
            (track) => track.name === label || track.lang === label
        );
    }

    private removeTextTracks(): void {
        for (const trackEl of this.textTracks.values()) {
            if (trackEl.track) trackEl.track.mode = 'disabled';
            trackEl.remove();
        }
        this.textTracks.clear();
    }

    // -- recovery -----------------------------------------------------------

    /**
     * Rung 0 of the ladder: hls.js's own in-place primitives, which `player-web-old` already used.
     * Reporting a repair that did nothing would have the ladder stop climbing, so a category with
     * nothing to try returns false.
     */
    recover(category: AdapterErrorCategory): boolean {
        const engine = this.el.engine;
        if (!engine) return false;
        if (category === 'media') {
            engine.recoverMediaError();
            return true;
        }
        if (category === 'network') {
            engine.startLoad();
            return true;
        }
        return false;
    }

    // -- chunk warming ------------------------------------------------------

    /**
     * Arm the warming loop for the chains the wrapper just attached, replacing whatever was running;
     * an empty schedule set means stop. The loop lives here because it is paced against this media
     * element and this platform's timers — see `PlayerAdapter.warmChunks`.
     */
    warmChunks(schedules: ChunkBoundary[][], options: ChunkWarmOptions): void {
        this.prefetcher?.stop();
        this.prefetcher = null;
        if (this.destroyed || schedules.length === 0) return;

        this.prefetcher = new ChunkPrefetcher(
            {
                // Buffer front first — that is what crosses a boundary — with the playhead as the
                // floor, so a video with nothing buffered yet still warms from where it is playing.
                getWatermark: () => {
                    const buffered = this.el.buffered;
                    const front = buffered?.length
                        ? Number(buffered.end(buffered.length - 1))
                        : 0;
                    return Math.max(front, this.getCurrentTime());
                },
            },
            options
        );
        this.prefetcher.start(schedules);
    }

    // -- events -------------------------------------------------------------

    on<E extends AdapterEventName>(
        event: E,
        listener: (payload: AdapterEventMap[E]) => void
    ): Unsubscribe {
        let set = this.listeners.get(event);
        if (!set) {
            set = new Set();
            this.listeners.set(event, set);
        }
        set.add(listener as (payload: never) => void);
        return () => {
            set?.delete(listener as (payload: never) => void);
        };
    }

    private emit<E extends AdapterEventName>(
        event: E,
        payload: AdapterEventMap[E]
    ): void {
        const set = this.listeners.get(event);
        if (!set) return;
        for (const listener of [...set]) {
            (listener as (value: AdapterEventMap[E]) => void)(payload);
        }
    }

    /** Element events are attached once: the element re-dispatches them across every source. */
    private attachElementListeners(): void {
        const add = (type: string, handler: () => void): void => {
            // The engine still has to be bound while the bridge carries the sound.
            const guarded = (): void => {
                if (type !== 'loadstart' && this.carryingSound) return;
                handler();
            };
            this.el.addEventListener(type, guarded);
            this.elementListeners.push([type, guarded]);
        };
        add('timeupdate', () => {
            const currentTime = this.getCurrentTime();
            if (currentTime > this.lastProgressTime) {
                this.lastProgressTime = currentTime;
                // Real forward progress: whatever went wrong is behind us.
                this.ladder.notePlaybackHealthy();
            }
            this.stallSignals.noteTime(currentTime);
            this.emit('timeupdate', { currentTime });
            // `progress` alone is too coarse: it fires on network activity, so the band would sit
            // still while the playhead ran through media that is already buffered.
            this.emitProgress();
        });
        // The engine is built when the source loads and replaced when its options change, so
        // everything that hangs off it is re-subscribed per load.
        add('loadstart', () => this.bindEngine(this.el.engine));
        add('loadedmetadata', () => this.onFileMetadata());
        add('error', () => this.onFileError());
        add('durationchange', () =>
            this.emit('durationchange', { duration: this.getDuration() })
        );
        add('progress', () => this.emitProgress());
        add('playing', () => this.emit('playing', undefined));
        // `play` fires before buffering completes; emitting on both keeps the UI responsive.
        add('play', () => this.emit('playing', undefined));
        add('pause', () => {
            this.stallSignals.clear();
            this.emit('pause', undefined);
        });
        add('ended', () => {
            this.stallSignals.clear();
            this.emit('ended', undefined);
        });
        add('waiting', () => this.emit('waiting', undefined));
        // Seeks the adapter did not issue (the viewer's, the engine's gap skips) move the baseline too.
        add('seeking', () => {
            this.lastProgressTime = this.getCurrentTime();
        });
        add('seeked', () => {
            this.stallSignals.resetBaseline(this.getCurrentTime());
            this.emit('seeked', undefined);
        });
    }

    /**
     * Hooks everything that lives on one hls.js instance. Fatal errors go into the ladder, not out
     * to the wrapper: by contract `error` reaches the wrapper only once every rung is spent.
     */
    private bindEngine(engine: HlsEngine | null): void {
        if (engine === this.engine) return;
        this.engine?.off(Hls.Events.ERROR, this.onEngineError);
        this.engine?.off(
            Hls.Events.SUBTITLE_TRACKS_UPDATED,
            this.onSubtitleTracks
        );
        this.engine?.off(Hls.Events.MANIFEST_PARSED, this.onLevels);
        this.stopPersistingBandwidth?.();
        this.stopPersistingBandwidth = null;
        // A new engine brings a list of its own, so nothing in it is outgoing; the old one's tracks went with it.
        this.outgoingAudioTracks = null;
        this.engine = engine;
        this.stallSignals.attach(engine);
        this.attachListListeners();
        if (!engine) return;
        engine.on(Hls.Events.ERROR, this.onEngineError);
        engine.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, this.onSubtitleTracks);
        engine.on(Hls.Events.MANIFEST_PARSED, this.onLevels);
        this.stopPersistingBandwidth = persistBandwidth(engine);
        this.applyMaxHeight();
    }

    /**
     * Subtitles are off until the viewer picks one, whatever the master marks as its default, as on the native
     * players. hls.js selects the default track when the list arrives, so it is put aside once per source, and
     * again after the tracks have settled; a pick the viewer makes later is left alone.
     */
    private readonly onLevels = (): void => this.applyMaxHeight();

    private readonly onSubtitleTracks = (): void => {
        if (this.subtitlesSettled || !this.engine) return;
        this.subtitlesSettled = true;
        const engine = this.engine;
        // The page's choice, not the master's default: none turns them all off, and one the page picked before the
        // tracks existed (it picks as soon as it has read the master) is turned on now that it can be. hls.js is told
        // which track that is rather than none: told none, it turns the text tracks off on its own time, after ours.
        const settle = (): void => {
            if (this.engine !== engine || this.destroyed) return;
            engine.subtitleTrack = this.masterSubtitleIndex(engine);
            this.applyMasterSubtitle();
        };
        settle();
        setTimeout(settle, 0);
        setTimeout(settle, 400);
    };

    private readonly onEngineError = (
        _event: string,
        data: HlsErrorData
    ): void => {
        if (!data.fatal) return;
        this.warm?.end('cold');
        this.ladder.note({
            category: errorCategory(data.type),
            fatal: true,
            detail: data.error ?? data,
        });
    };

    /**
     * Catch the state store up after the runtime was frozen. Every field the wrapper publishes is
     * pushed from an adapter event, so a suspension leaves the playhead, the buffered band and the
     * transport state showing whatever they showed when the screen locked; on resume the adapter
     * says again what is true now.
     */
    private attachVisibilityListener(): void {
        if (typeof document === 'undefined') return;
        const handler = (): void => {
            if (document.visibilityState !== 'visible') {
                this.ladder.noteSuspended();
                return;
            }
            this.emitResumeState();
        };
        this.onVisibilityChange = handler;
        document.addEventListener('visibilitychange', handler);
    }

    private emitResumeState(): void {
        if (this.destroyed) return;
        const currentTime = this.getCurrentTime();
        this.lastProgressTime = currentTime;
        this.stallSignals.resetBaseline(currentTime);

        this.emit('timeupdate', { currentTime });
        this.emit('durationchange', { duration: this.getDuration() });
        this.emitProgress();
        this.emit(this.el.paused ? 'pause' : 'playing', undefined);

        // A re-munge asked for while the runtime was frozen reached nobody.
        this.ladder.noteResumed();
    }

    /**
     * Forwards the rendition and audio-track lists' change events.
     *
     * `<hlsjs-video>` builds a fresh pair of lists with each engine and has none while there is no
     * engine, so these are bound when an engine appears (see {@link bindEngine}), not once at
     * construction, when there is nothing to bind to yet. Bound once, no track change after the first load
     * would ever reach the controller: the element's own list says Deutsch and the player's state says English.
     */
    private attachListListeners(): void {
        // Re-entrant: each engine builds its own lists, so this runs again for every one.
        this.detachListListeners();
        const renditions = this.el.videoRenditions;
        if (renditions) {
            const onVariants = (): void =>
                this.emit('variants-updated', undefined);
            for (const type of [
                'addrendition',
                'removerendition',
                'change',
            ] as const) {
                renditions.addEventListener(type, onVariants);
                this.listListeners.push(() =>
                    renditions.removeEventListener(type, onVariants)
                );
            }
        }
        const tracks = this.el.audioTracks;
        if (tracks) {
            const onAudioTracks = (): void => {
                // Rebuilt, or torn down: whatever the list holds now is the new source's. Settled here, before
                // the wrapper reads it, so the first event after a rebuild already serves the new tracks.
                this.audioTracksOutgoing();
                this.emit('audiotracks-updated', undefined);
            };
            for (const type of ['addtrack', 'removetrack', 'change'] as const) {
                tracks.addEventListener(type, onAudioTracks);
                this.listListeners.push(() =>
                    tracks.removeEventListener(type, onAudioTracks)
                );
            }
        }
    }

    private detachListListeners(): void {
        for (const detach of this.listListeners) detach();
        this.listListeners = [];
    }

    /**
     * How far the media is continuously buffered from where it is playing. Only the range
     * containing the playhead can be played through, so that is the one reported; nought when the
     * playhead sits in a gap, which is a stall in progress.
     */
    private emitProgress(): void {
        const buffered = this.el.buffered;
        const currentTime = this.getCurrentTime();
        for (let i = 0; buffered && i < buffered.length; i++) {
            const start = Number(buffered.start(i));
            const end = Number(buffered.end(i));
            // A hair of tolerance at the seam: the playhead routinely sits a few microseconds
            // outside the range it is actually playing from.
            if (currentTime >= start - 0.1 && currentTime <= end) {
                this.emit('progress', { bufferedEnd: end });
                return;
            }
        }
        this.emit('progress', { bufferedEnd: 0 });
    }

    /** Drops everything tied to the current source, keeping the element itself. */
    private teardownSource(): void {
        // A loop that outlives its source warms chunks nothing will play; the wrapper re-arms it
        // right after the next loadSource() resolves.
        this.prefetcher?.stop();
        this.prefetcher = null;
        this.cancelDeferredSeek();
        this.stallSignals.clear();
        this.removeTextTracks();
        this.unbindNativeTracks();
        this.stopAwaitingFileMetadata();
        this.keyBytes = null;
        this.lastSource = null;
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.cancelWarm();
        this.teardownSource();
        this.ladder.destroy();
        this.bindEngine(null);
        if (this.onVisibilityChange && typeof document !== 'undefined') {
            document.removeEventListener(
                'visibilitychange',
                this.onVisibilityChange
            );
        }
        this.onVisibilityChange = null;
        for (const [type, handler] of this.elementListeners)
            this.el.removeEventListener(type, handler);
        this.elementListeners = [];
        this.detachListListeners();
        this.activeTextTrackId = null;
        this.listeners.clear();
        // The element is not disposed: it belongs to the component that made it.
    }
}
