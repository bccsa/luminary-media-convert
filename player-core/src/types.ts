/**
 * Public contract of the player wrapper.
 *
 * The wrapper is a headless controller: it owns HLS playlist munging (angle
 * extraction, quality capping, key handling, decryption), playback policy
 * (recovery, coming-soon polling) and a framework-free state
 * store. It drives an engine through the {@link PlayerAdapter} interface —
 * video.js (VHS) on the web today, AVPlayer / ExoPlayer in a Capacitor shell
 * later.
 *
 * Implementing projects (the media encoder app, the Luminary app, …) talk to
 * {@link PlayerController} only; they never touch the adapter or the engine.
 */

import type { ChunkBoundary } from './prefetch.js';
import type { LivePlaylistSpec } from './policy/live.js';
import type { LyricCue } from './lyrics.js';

// Re-exported so this file reads as the whole contract: an adapter author
// implementing warmChunks() needs the boundary shape in front of them, and a
// serving layer implementing serveLive() needs the spec shape, without either
// having to go looking in the module that happens to build it.
export type { ChunkBoundary, LivePlaylistSpec };

// ---------------------------------------------------------------------------
// Source description
// ---------------------------------------------------------------------------

/**
 * A chapter file for one language.
 *
 * The master names the current one in a `com.luminary.chapters` session-data
 * line, and the controller reads it from there: each save writes a new name.
 * One a host passes in {@link PlayerSource.sidecars} is the fallback for a
 * master that names none — from before the index, so the fixed
 * `chapters/<lang>.vtt` beside it — and lends its `label` to the master's file
 * for the same language.
 */
export interface ChapterSidecar {
    /** BCP-47 / ISO-639 language tag, e.g. `'en'`. */
    lang: string;
    /** Human label for the track; defaults to `lang`. */
    label?: string;
    /** URL of the WebVTT file. May be LMCENC-encrypted. */
    url: string;
}

/** An out-of-band subtitle sidecar (beyond any SUBTITLES media in the master). */
export interface SubtitleSidecar {
    lang: string;
    label: string;
    /** URL of the WebVTT file. May be LMCENC-encrypted. */
    url: string;
}

/** Polling policy for a master playlist that does not exist yet. */
export interface PollPolicy {
    /** Fixed re-check interval after the immediate first check. Default 30 000. */
    intervalMs?: number;
    /** Set false to fail immediately instead of waiting. Default true. */
    enabled?: boolean;
}

/**
 * Escape hatch over the recovery ladder's tuning. Defaults are sane.
 *
 * Data, not behaviour: the controller resolves a source's overrides into a
 * complete policy and hands it to the adapter in {@link AdapterSource.recovery},
 * which runs the ladder. See {@link PlayerAdapter} for the obligation itself.
 */
export interface RecoveryPolicy {
    /** Window in which a recurring same-category error counts as recurring. Default 10 000. */
    escalationWindowMs: number;
    /** Recovery attempts before giving up. Default 3. */
    maxReloadAttempts: number;
    /** Spacing of those attempts. Default [2 000, 4 000, 8 000]. */
    reloadDelaysMs: number[];
}

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
    escalationWindowMs: 10_000,
    maxReloadAttempts: 3,
    reloadDelaysMs: [2_000, 4_000, 8_000],
};

/** Fill a caller's partial overrides out to a complete policy. */
export function resolveRecoveryPolicy(
    overrides?: Partial<RecoveryPolicy>,
): RecoveryPolicy {
    return { ...DEFAULT_RECOVERY_POLICY, ...overrides };
}

/** Everything the wrapper needs to present one piece of content. */
/**
 * A thumbnail VTT and, through it, the sprite sheets it references.
 *
 * The master names the current strip in `com.luminary.thumbnails` session-data
 * lines — one for every angle, or one per angle — and the controller reads it
 * from there, picking again on every angle switch: a regeneration writes a new
 * name. One a host passes in {@link PlayerSource.sidecars} is the fallback for
 * a master that names none, from before the index, so the fixed
 * `thumbnails/thumbnails.vtt` beside it.
 *
 * LMCENC-wrapped on an encrypted session, like every other `.vtt` the encoder
 * writes, so it goes through the same decrypt path as chapters. The sprite
 * *images* are not encrypted — they are ordinary JPEGs, fetched by the browser
 * as image sources.
 */
export interface ThumbnailSidecar {
    /** Absolute URL of the VTT. Sprite paths inside it resolve against its directory. */
    url: string;
}

/**
 * What {@link PlayerSource.masterUrl} points at.
 *
 * - `'hls'` (the default): a master playlist, munged before the engine sees it.
 * - `'file'`: a progressive media file the engine plays as it is — an MP4, a
 *   WebM, an MP3 straight off a disk. There is no master to read, so nothing is
 *   munged: no quality ladder, no key, no polling. Its audio tracks are the
 *   engine's, and its video tracks are offered as {@link PlayerState.angles}
 *   when the engine can switch them ({@link PlayerAdapter.getVideoTracks}).
 */
export type PlayerSourceKind = 'hls' | 'file';

/** The loudness curve (`waveform.json`) beside the master, for a host that draws a waveform to scrub by. */
export interface WaveformSidecar {
    /** Absolute URL of the plaintext `waveform.json`. */
    url: string;
}

export interface PlayerSource {
    /**
     * URL of the (possibly multi-angle, possibly LMCENC-encrypted) master
     * playlist — or, with `kind: 'file'`, of the media file itself.
     */
    masterUrl: string;
    /** See {@link PlayerSourceKind}. Absent means `'hls'`. */
    kind?: PlayerSourceKind;
    /**
     * `kind: 'file'` only: the file has a picture. An engine that finds none
     * once it has read the file's metadata — its video stream was dropped as
     * undecodable, which a browser does silently while playing the sound — raises
     * a fatal `media` error rather than play the sound over a black frame.
     * Absent: no expectation either way, and the file is not checked.
     */
    expectVideo?: boolean;
    /**
     * AES-128 session key as 32 hex chars. When set, it is used to decrypt
     * LMCENC playlists/VTTs and is supplied to the engine for segment
     * decryption — it wins over any key URI the playlists carry.
     */
    keyHex?: string;
    /**
     * Quality cap as a video height (720, 480, …). LOAD-TIME ONLY: the munged
     * playlist simply omits higher renditions, so neither ABR nor manual
     * selection can exceed it. Changing the cap requires a new load();
     * a playing video keeps its old cap until then. When no rendition is at
     * or below the cap, the single lowest rendition above it is kept.
     */
    maxHeight?: number;
    /**
     * Holds {@link maxHeight} in place where the engine can (`canCapInPlace`): the whole ladder is loaded and ABR is
     * capped instead, so the controller's `setMaxHeight` can move or lift it mid-play with no reload. Where the engine
     * cannot, `maxHeight` stays the load-time cap above.
     */
    maxHeightInPlace?: boolean;
    /**
     * The host's own measure of the connection, in bits per second, for the
     * engine's adaptive logic to START from rather than guess: the host holds a
     * measurement the engine has not made yet (the first segment is the one
     * that costs). A HINT — an engine corrects it with what it measures and
     * may ignore it, and one that has already measured this device's real
     * throughput prefers its own. Not a cap: {@link maxHeight} is the cap.
     * Absent or non-positive: no hint.
     */
    bandwidthEstimate?: number;
    /**
     * The viewer is on the host's data saver. The engine starts from a low
     * rendition whatever {@link bandwidthEstimate} or its own record says (the
     * estimate is clamped to {@link DATA_SAVER_START_BPS}), and climbs only as it
     * measures. Not a cap: {@link maxHeight} is the cap.
     */
    dataSaver?: boolean;
    /** Start position in seconds for the initial load. */
    startPosition?: number;
    /**
     * The angle the load starts on, instead of the master's default. With
     * `AUDIO_ONLY_ANGLE_ID` the load fetches no video at all, which is what a
     * host offering "start as audio" needs: starting on video and switching
     * away would already have downloaded some. An id the master does not have
     * falls back to the default — or, when the master tags its angles with a
     * language, to the plain angle for the audio the load starts with (see
     * {@link preferredAudioLanguages}).
     */
    startAngleId?: string;
    /**
     * The languages the host will choose the audio by, most preferred first
     * (two- or three-letter codes, as `matchesPreferredLanguage` reads them).
     *
     * Used ONLY to choose the picture a load starts on — the host still
     * selects the audio track, through `setAudioTrack`, as it does today. The
     * controller cannot select it: the ids a host selects by are the engine's,
     * and the engine has not listed its tracks when the start angle has to be
     * chosen. What it can do is predict the language the host is about to
     * choose — the first entry the master has audio for — and start on the
     * angle tagged with it, so a viewer who prefers French starts on the
     * French titles rather than seeing the picture switch just after start.
     *
     * Read once per load, at load time: a host passes a snapshot, not a
     * reactive value, or every audio pick would reload the stream. Ignored on
     * a reload of the same `masterUrl` once the earlier load has read its
     * master: the reload keeps the language the picture was following. A
     * reload of one that never got that far (still waiting for its master,
     * or failed before reading it) uses it, as a new video does. Absent or
     * matched by nothing: the language of the stream's default audio
     * (`DEFAULT=YES`, else the first audio track).
     */
    preferredAudioLanguages?: readonly string[];
    /** Carry the previous source's position into this load. */
    preservePosition?: boolean;
    sidecars?: {
        /**
         * Multi-lingual chapter sidecars, for a master that names no chapter
         * files of its own (see {@link ChapterSidecar}). When it names any,
         * they replace this list for the load; a label given here still names
         * the master's file for the same language. The wrapper supports many
         * languages; an implementing app is free to pass a single one.
         */
        chapters?: ChapterSidecar[];
        subtitles?: SubtitleSidecar[];
        /**
         * Sprite sheets for the scrub preview, as `thumbnails/thumbnails.vtt`
         * beside the master, for a master that names no strip of its own (see
         * {@link ThumbnailSidecar}).
         *
         * Passed explicitly rather than derived from the master's prefix,
         * because before the index a strip was a convention and not something
         * the playlist pointed at: an audio-only encode and a session created
         * with `thumbnails: false` have none, and a player that guessed the URL
         * would be requesting a 404 on every load to find that out. Supplied
         * the same way {@link PlayerSource.keyHex} is — the host knows, the
         * player does not.
         */
        thumbnails?: ThumbnailSidecar;
        /**
         * Carried for the host's own UI and for engines that draw their own controls: the player never
         * fetches it. A file that is not there means no waveform.
         */
        waveform?: WaveformSidecar;
    };
    poll?: PollPolicy;
    recovery?: Partial<RecoveryPolicy>;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Imported for use below and re-exported, so a consumer can type a preview
// without also depending on `hls-core` — `player-web-old` drew these and had no
// other reason to know that package exists.
import type { ThumbnailSpriteCue } from '@luminary-media-converter/hls-core';
export type { ThumbnailSpriteCue };

export type Lifecycle =
    /** No source loaded. */
    | 'idle'
    /** Master playlist not published yet — "coming soon". Polling per {@link PollPolicy}. */
    | 'waiting-for-master'
    /** Munging / engine attach in progress. */
    | 'loading'
    /** Engine has the source; playback API is live. */
    | 'ready'
    /** Unrecoverable failure; see {@link PlayerState.error}. */
    | 'error'
    /** destroy() was called; the controller is inert. */
    | 'destroyed';

/** A camera angle derived from the master's `TYPE=VIDEO` rendition groups. */
export interface Angle {
    /** `GROUP-ID`, or {@link AUDIO_ONLY_ANGLE_ID} for the synthesized audio-only rendering. */
    id: string;
    name: string;
    isDefault: boolean;
    /**
     * The group's `LANGUAGE`: the audio language this picture belongs to
     * (burnt-in titles, lip sync). When the viewer chooses audio in another
     * language, the controller follows it to the angle tagged with that
     * language, of the same kind as the one playing (see `setAudioTrack`).
     * Omitted when the master states none; never set on the synthesized
     * Default and Audio-only angles.
     */
    lang?: string;
    /**
     * The group's `CHARACTERISTICS`, split into identifiers: the kind of view
     * this is for a hearing-impaired viewer — captions
     * (`public.accessibility.transcribes-spoken-dialog`), sign language
     * (`org.bccsa.luminary.sign-language`) or lip reading
     * (`org.bccsa.luminary.lip-reading`); see `ANGLE_ACCESSIBILITY` in
     * `hls-core`. Following the audio only ever moves to an angle with the
     * same set, so a viewer on their kind of view stays on it. Omitted when the
     * master states none, never `[]`; never set on the synthesized angles.
     */
    characteristics?: string[];
    /**
     * On the Audio-only angle: how many audio rendition groups (bitrates) its
     * rendering offers. Only that rendering lets an engine choose among them.
     */
    soundTiers?: number;
}

/**
 * Pseudo-angle id for the audio-only rendering synthesized from the master's
 * audio groups. Selecting it plays a munged master with ZERO video variants —
 * no video data is downloaded at all (restricted-bandwidth use case).
 */
export const AUDIO_ONLY_ANGLE_ID = '__audio__';

/** A selectable rendition after quality capping (the engine never sees more). */
export interface Quality {
    /** Stable id: `String(height)` for video, `b<bandwidth>` for resolution-less variants. */
    id: string;
    height?: number;
    /** From the master's `RESOLUTION`: with `height`, the picture's shape. */
    width?: number;
    bandwidth: number;
    label: string;
}

export interface AudioTrack {
    id: string;
    lang?: string;
    label: string;
}

export interface SubtitleTrack {
    id: string;
    lang?: string;
    label: string;
    /** Whether the track came from master `TYPE=SUBTITLES` media or a sidecar file. */
    source: 'master' | 'sidecar';
}

export interface ChapterTrack {
    id: string;
    lang: string;
    label: string;
}

export interface Chapter {
    startTime: number;
    endTime: number;
    title: string;
}

/** What a viewer can ask of the sleep timer: playback stops after some minutes, or at the end of the chapter playing. */
export type SleepTimerOption =
    | { kind: 'minutes'; minutes: number }
    | { kind: 'chapter' };

/** A running sleep timer. */
export type SleepTimerState =
    /** `endsAt` is a `Date.now()` time in ms, so a countdown can be drawn from it. */
    | { kind: 'minutes'; endsAt: number }
    /** `endTime` is the media time, in seconds, at which the chapter ends. */
    | { kind: 'chapter'; endTime: number };

/** Typed, user-presentable failure. */
export interface PlayerError {
    code: /** AES-128/LMCENC content encountered and no keyHex was supplied. */
    | 'key-required'
        /** LMCENC payload failed to decrypt (wrong key / corrupt file). */
        | 'decrypt-failed'
        /** Response was neither LMCENC nor a recognizable playlist/VTT. */
        | 'invalid-content'
        /**
         * The source is live, and the serving layer cannot keep a playlist
         * fresh — it declares no `serveLive`. Refused outright rather than
         * played from a snapshot frozen at its first read, which is the worst
         * of the available failures: it looks like playback and is not.
         */
        | 'live-unsupported'
        /** A referenced sub-playlist or sidecar failed to load. */
        | 'fetch-failed'
        /** Engine cannot play munged content in this browser (e.g. iOS < 17.1, no MSE). */
        | 'unsupported-browser'
        /** Engine reported a fatal media error that survived recovery. */
        | 'media'
        /** Network-level failure that survived recovery. */
        | 'network'
        | 'unknown';
    fatal: boolean;
    message: string;
    cause?: unknown;
}

/** Immutable snapshot published to {@link PlayerController.subscribe} listeners. */
export interface PlayerState {
    lifecycle: Lifecycle;
    playing: boolean;
    ended: boolean;
    /**
     * True while the engine reports playback stalled — stuck, not merely
     * buffering. Detection is the engine's: every engine watches its own
     * buffer far better than a wrapper sampling `currentTime` could, and
     * announces the verdict through {@link AdapterEventMap.stalled}.
     */
    stalled: boolean;
    currentTime: number;
    /** 0 until known. */
    duration: number;
    /**
     * End of the buffered range currently being played, in seconds; 0 when
     * nothing is buffered ahead or the engine does not report it.
     *
     * The range *containing* the playhead, not the furthest one the engine
     * holds — after a seek, media either side of a gap is buffered but not
     * continuous with here, and presenting it as one run would promise a viewer
     * smooth playback straight into a stall.
     */
    bufferedEnd: number;
    playbackRate: number;

    angles: Angle[];
    activeAngleId: string | null;
    /**
     * The camera angle that is playing, or the one the picture returns to from
     * Audio only: what a host's "Video" toggle selects. It follows the audio
     * language as the playing angle does — choosing French audio while Audio
     * only plays moves it to the French titles, with no video fetched — so a
     * host keeps no return-to-video bookkeeping of its own. Moves when an
     * angle switch is asked for, not when it lands: while one is under way it
     * names the angle on its way in, ahead of {@link activeAngleId}, and a
     * switch that fails puts it back to the camera angle still loaded. Null
     * when the master has no video.
     */
    videoAngleId: string | null;

    /** Post-cap rendition set. */
    qualities: Quality[];
    /** `'auto'` = adapter ABR chooses within the capped set. */
    activeQualityId: string | 'auto';
    /** The cap the CURRENT load was munged with, if any. */
    maxHeight?: number;

    audioTracks: AudioTrack[];
    activeAudioTrackId: string | null;

    subtitleTracks: SubtitleTrack[];
    /** null = subtitles off. */
    activeSubtitleTrackId: string | null;

    chapterTracks: ChapterTrack[];
    activeChapterTrackId: string | null;
    /** Cues of the active chapter track (loaded lazily per language). */
    chapters: Chapter[];
    /** The sleep timer that is running, or null. */
    sleepTimer: SleepTimerState | null;

    /** True when the active rendering carries no video (audio-only master or pseudo-angle). */
    isAudioOnly: boolean;

    /**
     * True for a live source: a media playlist is still being written. Its `duration` is 0, because an engine
     * reports none for a stream with no end, so this is what tells a live stream from one whose length is not
     * known yet.
     */
    live: boolean;

    /**
     * True once a thumbnail sidecar has been fetched and parsed into at least
     * one cue.
     *
     * A UI reads this to decide whether to offer a scrub preview at all. False
     * covers every reason there might not be one — none passed, the file is
     * absent, it failed to parse — because none of them is a state a viewer can
     * act on, and all of them mean the same thing on screen.
     */
    thumbnailsReady: boolean;

    error: PlayerError | null;
}

// ---------------------------------------------------------------------------
// Controller events
// ---------------------------------------------------------------------------

export interface PlayerEventMap {
    /** Fired when coming-soon polling finds the master. */
    'master-available': void;
    /**
     * An angle switch reached the engine and the state describes it. Fired
     * once the attach carrying it lands, never for one superseded on the way:
     * of a burst of switches, only the last angle is announced, and a re-munge
     * or quality cap that supersedes a switch announces it when it lands.
     */
    'angle-changed': { angleId: string };
    error: PlayerError;
    /**
     * A recovery re-munge (`reload-requested`) restored playback: fired only
     * when the re-munge's own attach landed. One superseded by another attach
     * — an angle switch, a quality cap, a further re-munge — reports nothing.
     */
    recovered: { attempt: number };
    destroyed: void;
}

export type PlayerEventName = keyof PlayerEventMap;

/** Unsubscribe function returned by subscribe()/on(). */
export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------
// Adapter contract (implemented per engine)
// ---------------------------------------------------------------------------

export type AdapterErrorCategory = 'network' | 'media' | 'other';

export interface AdapterCapabilities {
    /**
     * True for engines that natively handle spec-compliant multi-angle HLS
     * (and thus receive the ORIGINAL master URL — the wrapper skips munging).
     * False for hls.js and every current target.
     */
    nativeHls: boolean;
    /**
     * 'memory': the adapter serves AES-128 key requests itself from
     * {@link AdapterSource.keyHex} (hls.js custom key loader, AVAsset
     * resource-loader delegate, ExoPlayer DataSource) — the wrapper never
     * mints a key blob URL and nothing key-shaped appears on the network.
     * 'url': the wrapper falls back to rewriting key URIs to a blob URL.
     */
    keyDelivery: 'memory' | 'url';
    /**
     * Supports pinning a specific variant via setVariant(). Without it the
     * wrapper turns a quality choice into a reload with a height cap.
     */
    variantSwitching: boolean;
    /**
     * Can render WebVTT text tracks handed over via setTextTracks(). Without it
     * the wrapper neither fetches side-loaded subtitles nor offers them.
     */
    renderText: boolean;
    /**
     * Caps the picture's height in place through setMaxHeight(), with no reload: ABR stays beneath the cap, a variant
     * pinned by hand stands. Without it a cap is the source's `maxHeight`, applied on the next load.
     */
    liveMaxHeight?: boolean;
    /**
     * Takes an {@link AdapterSource.handover} of `'warm'`: the sound playing now carries on while the new source
     * loads, and the new source takes over once it can show a picture at the playhead.
     */
    warmHandover?: boolean;
}

/** What a data saver starts the adaptive logic from, in bits per second: the lowest rungs. */
export const DATA_SAVER_START_BPS = 1_000_000;

/** What the wrapper hands the engine to play. */
export interface AdapterSource {
    /** Munged master (blob URL) — or the original URL when munging was skipped. */
    url: string;
    isBlob: boolean;
    /**
     * {@link PlayerSource.kind}. With `'file'`, `url` is a media file to play
     * natively, never a playlist; the adapter reports the file's audio tracks
     * and, if it can, its video tracks ({@link PlayerAdapter.getVideoTracks}).
     * Absent means `'hls'`.
     */
    kind?: PlayerSourceKind;
    /** {@link PlayerSource.expectVideo}, for `kind: 'file'`. */
    expectVideo?: boolean;
    /** Raw session key for 'memory' key delivery. */
    keyHex?: string;
    /** {@link PlayerSource.bandwidthEstimate}, passed on only when it is a usable number. */
    bandwidthEstimate?: number;
    /** {@link PlayerSource.dataSaver}: the engine ignores its own record of this device's throughput. */
    dataSaver?: boolean;
    /**
     * The recovery ladder's tuning for this source, already resolved — the
     * adapter is handed decisions, never a partial bag whose defaults it would
     * have to know. Travels with the source rather than the constructor so a
     * {@link PlayerSource.recovery} override reaches the adapter that runs it.
     */
    recovery: RecoveryPolicy;
    /**
     * `'warm'`: keep the sound playing until the new source can take over without a gap. Asked only of an adapter
     * with {@link AdapterCapabilities.warmHandover}, which may still load cold (see {@link AdapterLoadOutcome}).
     */
    handover?: 'warm';
}

/** What a `loadSource` asked for a warm handover reports. */
export interface AdapterLoadOutcome {
    /** The new source took over already playing, where the sound had got to: there is nothing to put back. */
    handedOver: boolean;
}

export interface AdapterVariant {
    id: string;
    height?: number;
    bandwidth: number;
}

export interface AdapterAudioTrack {
    id: string;
    lang?: string;
    label: string;
}

/** A video track of a `kind: 'file'` source: a second camera muxed into the same file. */
export interface AdapterVideoTrack {
    id: string;
    lang?: string;
    label: string;
    selected: boolean;
}

export interface AdapterTextTrack {
    id: string;
    lang?: string;
    label: string;
    /** Plaintext WebVTT served as a blob URL (already decrypted by the wrapper). */
    blobUrl: string;
}

export interface AdapterErrorPayload {
    category: AdapterErrorCategory;
    fatal: boolean;
    detail?: unknown;
}

export interface AdapterEventMap {
    timeupdate: { currentTime: number };
    durationchange: { duration: number };
    /**
     * Buffered-ahead position moved. Separate from `timeupdate` because
     * buffering continues while paused, when no time is passing to report.
     *
     * Optional in practice: an adapter that cannot report it simply never
     * emits, and the wrapper leaves `bufferedEnd` at 0.
     */
    progress: { bufferedEnd: number };
    playing: void;
    pause: void;
    ended: void;
    /** Engine is buffering / waiting for data. */
    waiting: void;
    /**
     * The engine's own verdict that playback is stuck (true) or moving again
     * (false) — not ordinary buffering, which is `waiting`. Detection belongs
     * to the engine: VHS's `PlaybackWatcher`, hls.js's gap controller and the
     * native players all watch their own buffer, and a wrapper timer sampling
     * `currentTime` cannot tell a slow request from a wedged decoder. An
     * adapter whose engine says nothing simply never emits this.
     */
    stalled: { stalled: boolean };
    seeked: void;
    /**
     * The adapter has exhausted its recovery obligation (see
     * {@link PlayerAdapter}) and playback is over. The wrapper does not retry:
     * by the time this arrives the engine's own primitive, the bounded
     * `reattach()`s and any re-munge it asked for have all been spent, so the
     * wrapper surfaces it as a fatal {@link PlayerError} and stops.
     *
     * A non-fatal payload is informational and ignored.
     */
    error: AdapterErrorPayload;
    /**
     * The adapter needs the munged source rebuilt — the one recovery step it
     * cannot perform itself, because only the wrapper knows what the source was
     * munged from (angles, quality cap, LMCENC, key).
     *
     * Requires JavaScript to be awake, so a native adapter cannot raise it
     * while the app is suspended; it holds the request and raises it on resume
     * instead of counting it as a failed attempt. `attempt` is the ladder's own
     * count, passed through to the wrapper's `recovered` event.
     */
    'reload-requested': { reason: 'wedged' | 'fatal'; attempt: number };
    'variants-updated': void;
    'audiotracks-updated': void;
    /** The list {@link PlayerAdapter.getVideoTracks} reports, or its selection, changed. */
    'videotracks-updated': void;
}

export type AdapterEventName = keyof AdapterEventMap;

/**
 * Resolved settings for {@link PlayerAdapter.warmChunks}. Every field is
 * already decided — the wrapper owns the policy and applies its defaults, so an
 * adapter never has to know what an omitted value would have meant.
 */
export interface ChunkWarmOptions {
    /**
     * Warm the next chunk once the watermark is within this many seconds of
     * the current boundary's end. Defaults to 60 in the wrapper.
     */
    leadSeconds: number;
    /**
     * Bytes to request from the head of the next chunk — enough to make the
     * edge start pulling the object. Defaults to 65 536 in the wrapper.
     */
    warmBytes: number;
    /**
     * The `fetch` to warm with: the wrapper's own, so an auth-wrapped fetch or
     * a Capacitor HTTP shim reaches the warming requests too.
     */
    fetchImpl: typeof fetch;
    /**
     * Instrumentation sink, absent unless the host asked for it. Warming is
     * invisible by design — one small range per chunk among hundreds of media
     * requests — so this is how it is watched: schedule shape when armed,
     * every warm with its trigger context, and the failures that are swallowed.
     */
    log?: (message: string) => void;
}

/**
 * The engine-facing contract.
 *
 * Adapters own intra-source ABR, stall detection and recovery; the wrapper owns
 * munging, coming-soon polling and the state store. The dividing line is what
 * survives a suspended JavaScript runtime: a native engine keeps pulling
 * segments from its own threads while a locked screen freezes the WebView, so
 * anything that must act during playback has to live beside the engine, and
 * only what genuinely cannot — rebuilding a munged source — is asked of the
 * wrapper. `docs/suspension-safe-playback.md` is the prose version.
 *
 * ### The recovery obligation
 *
 * Before emitting `error` with `fatal: true`, an adapter MUST, using the
 * {@link RecoveryPolicy} it was handed in {@link AdapterSource.recovery}:
 *
 * 1. **Try its engine's in-place primitive once**, if it has one — hls.js
 *    `recoverMediaError()` / `startLoad()`, ExoPlayer `prepare()`. An engine
 *    with nothing to try skips this rung rather than pretending to succeed.
 * 2. **Re-attach, bounded, with backoff.** {@link reattach} against the URLs it
 *    already holds, spaced by `reloadDelaysMs` and capped at
 *    `maxReloadAttempts`, measured on a MONOTONIC clock — wall-clock time jumps
 *    across a suspension, which makes an error that recurred the instant
 *    playback resumed look like a fresh one and restarts the ladder at the
 *    wrong rung.
 * 3. **Ask for a re-munge** via `reload-requested`, for the failures a
 *    re-attach cannot fix. This one needs JavaScript, so an adapter that cannot
 *    reach it while suspended holds the request and raises it on resume rather
 *    than counting it as a failed attempt.
 *
 * Only then is the obligation spent, and `error` means exactly that.
 *
 * The obligation is for HLS sources. A `kind: 'file'` source
 * ({@link AdapterSource.kind}) has nothing to re-attach or re-munge: its
 * failure is raised fatal at once, and the host decides what to play instead.
 *
 * A platform whose engine already provides rungs 1–2 satisfies the obligation
 * with it: ExoPlayer's `LoadErrorHandlingPolicy` is precisely a
 * retry-count-plus-backoff policy, and re-implementing ours beside it would be
 * two ladders fighting. A platform with no equivalent — AVPlayer — ports the
 * reference module, `player-web/src/drivers/RecoveryLadder.ts`, which
 * is self-contained for that reason.
 */
export interface PlayerAdapter {
    readonly capabilities: AdapterCapabilities;

    loadSource(src: AdapterSource): Promise<void | AdapterLoadOutcome>;
    destroy(): void;

    /**
     * Re-prepare the engine against the source it already holds — no munge, no
     * wrapper involvement, nothing that needs JavaScript beyond the adapter
     * itself. Rung 2 of the recovery obligation above.
     *
     * The munge is deterministic for an unchanged selection: narrowing and
     * capping are pure and the playlists come back byte-identical, so a full
     * reload would produce the same text behind a fresh set of URLs. All the
     * value is in the engine being re-created, which is what this does. Keeping
     * them separate is what lets a backgrounded native player recover on its
     * own, and a re-munge is then reserved for what genuinely changes the
     * source: an angle switch, a quality cap, a live refresh.
     *
     * Position and play state are the adapter's to restore, and whatever the
     * adapter attached to the source — text tracks, key delivery, a warming
     * loop — must survive or be re-armed, since the source has not changed.
     * A no-op is correct when nothing has been loaded yet.
     */
    reattach(): Promise<void>;

    /**
     * Let go of the source the engine holds; the adapter stays usable for the next `loadSource`.
     * Called when a new source turns out to be unplayable (coming soon, or a fatal error): the
     * previous one must not stay playable under that surface, whoever's controls press play.
     * Optional; an adapter without it is only paused.
     */
    unload?(): void;

    play(): Promise<void>;
    pause(): void;
    seek(seconds: number): void;
    getCurrentTime(): number;
    getDuration(): number;
    setPlaybackRate(rate: number): void;

    getVariants(): AdapterVariant[];
    /** `'auto'` re-enables ABR. */
    setVariant(id: string | 'auto'): void;
    /** With `liveMaxHeight`: ABR never goes above `height` px (null lifts it); holds across loads. */
    setMaxHeight?(height: number | null): void;

    /**
     * The audio tracks of the source the engine was last handed; empty until
     * it has them.
     *
     * From the moment `loadSource` or `reattach()` replaces the source, any
     * list the engine still holds is the outgoing source's: report no tracks,
     * and ignore `setAudioTrack`, until the new source's arrive. Announce the
     * empty list with `audiotracks-updated` — the wrapper hears of a
     * `reattach()` no other way. A track selected in the outgoing list is
     * loaded by an engine about to be torn down, from playlist URLs the wrapper
     * may already have released; and the empty list is how the wrapper knows
     * the engine is rebuilding with its own default selected, so that it hands
     * a viewer's choice back.
     */
    getAudioTracks(): AdapterAudioTrack[];
    setAudioTrack(id: string): void;

    /**
     * The video tracks of a `kind: 'file'` source, in the file's order; empty
     * for an HLS source, whose angles the wrapper reads from the master, and
     * until the file's metadata has been read. Announce changes with
     * `videotracks-updated`.
     *
     * Optional: an engine that cannot switch a file's video tracks omits both
     * methods, and the file plays its default track with no angles offered.
     */
    getVideoTracks?(): AdapterVideoTrack[];
    /** Selects one of {@link getVideoTracks}, replacing the one showing. */
    setVideoTrack?(id: string): void;

    setTextTracks(tracks: AdapterTextTrack[]): void;
    /**
     * `track` is what the controller knows of the one chosen: its name and language, so an engine that names its
     * tracks its own way can still find it.
     */
    setActiveTextTrack(
        id: string | null,
        track?: { label: string; lang?: string },
    ): void;

    /**
     * Attempt an in-place recovery for the given error category
     * (e.g. hls.js recoverMediaError()/startLoad()). Return false when the
     * engine has nothing to try — the wrapper will escalate to a reload.
     */
    recover?(category: AdapterErrorCategory): boolean;

    /**
     * Warm the chunk objects playback is about to need.
     *
     * Byte-range output packs many segments into a few large chunk objects
     * (all renditions of an angle share one chain, the audio groups share
     * another). A delivery edge forwards a requested range immediately while
     * backhauling the whole object behind it, so the FIRST request into a
     * chunk is the slow one. Asking for a few kilobytes of the next chunk
     * shortly before the engine crosses into it starts that backhaul early.
     *
     * The wrapper calls this on every source attach — initial load, angle
     * switch, recovery reload — with the schedules for the chains that attach
     * will actually pull, and calls it with an EMPTY array to mean *stop*
     * (source torn down, warming disabled, or output with no byte ranges).
     * Implementing it is optional; an adapter that omits it simply never warms.
     *
     * Normative semantics — an implementation MUST:
     *
     * 1. **Sample the buffer front, with the playhead as the floor**:
     *    `max(bufferedEnd, currentTime)` off the adapter's OWN media element.
     *    A playhead-only trigger is wrong: the engine buffers tens of seconds
     *    ahead and crosses the boundary long before the viewer reaches it, so
     *    the warm would land after the cold request it exists to prevent.
     * 2. **Warm on approach**: for each schedule, find the boundary containing
     *    the watermark; when its `end` minus the watermark is at or under
     *    `leadSeconds`, warm the NEXT boundary — but only if that boundary's
     *    `url` differs, since a run continuing in the same object needs
     *    nothing. The first chunk is never warmed: the engine's own start-up
     *    requests fetch it.
     * 3. **Warm each URL at most once per attached source**, marking it warmed
     *    BEFORE the request goes out — two ticks must not both fire — and
     *    never retrying a failure. The engine's own request is the fallback,
     *    later and slower, which is the un-warmed status quo anyway.
     * 4. **Request `Range: bytes=0-<warmBytes - 1>` through `fetchImpl`**, read
     *    the body to completion and discard it. The bytes are ciphertext that
     *    is never decrypted, parsed, cached or handed to the engine — reading
     *    them only completes the request.
     * 5. **Swallow every failure.** Warming is advisory in both directions: it
     *    must not block a load, surface an error, or change what the viewer
     *    sees. Report failures to `log` and move on.
     * 6. **Keep ticking while paused.** A static watermark fetches nothing by
     *    itself, and a player parked just short of a boundary gets its next
     *    chunk warmed before the viewer presses play again.
     * 7. **Sample about once a second.** Boundaries are tens of seconds apart;
     *    finer sampling buys nothing.
     * 8. **Stop** on an empty-schedules call, when a new source replaces the
     *    current one, and on `destroy()` — a loop outliving its source warms
     *    chunks nothing is going to play. It MAY also stop once every warmable
     *    boundary (each whose `url` differs from the one before it, a chain's
     *    first excepted) has been warmed: rule 3 leaves nothing more to do.
     *
     * The loop is deliberately adapter work rather than wrapper work: a JS
     * interval is throttled — or suspended outright — once the page or app is
     * backgrounded, which is exactly when a native player carries on playing.
     * A native adapter therefore re-implements the pacing loop beside its own
     * player (AVPlayer, ExoPlayer) instead of reusing a JS timer across the
     * bridge; the schedules themselves are plain data and serialize fine.
     *
     * Reference implementation:
     * `player-web/src/adapter/chunkWarming.ts` (`ChunkPrefetcher`),
     * wired up in `player-web/src/adapter/HlsJsVideoAdapter.ts`. Prose
     * versions, for porting: `docs/chunk-warming.md` for the loop itself, and
     * `docs/suspension-safe-playback.md` for the rule it is one case of.
     */
    warmChunks?(schedules: ChunkBoundary[][], options: ChunkWarmOptions): void;
    /**
     * Stops playback at a `Date.now()` time (ms), or clears it with `null`; the sleep timer done beside the
     * engine, for a shell whose JavaScript is suspended while the screen is locked. Absent: the controller keeps
     * the timer in JavaScript, which is enough for the web. Only the minutes timer is delegated: the chapter
     * timer follows the playhead, which the controller already watches.
     */
    setSleepTimer?(endsAt: number | null): void;

    on<E extends AdapterEventName>(
        event: E,
        listener: (payload: AdapterEventMap[E]) => void,
    ): Unsubscribe;
}

// ---------------------------------------------------------------------------
// Serve strategy (how munged text reaches the engine)
// ---------------------------------------------------------------------------

/**
 * Isolates "turn munged text into something the engine can load".
 * Web: object/blob URLs. Native shells: a loopback server or file URIs.
 *
 * Required by {@link PlayerControllerOptions} rather than defaulted, and the
 * reason is the native port: a shell that forgot to supply one used to be
 * handed `blob:` URLs silently, which its player cannot read at all. A missing
 * serving layer is now a compile error in the one place it can still be fixed.
 */
export interface ServeStrategy {
    /** Returns a URL serving `content` with the given MIME type. */
    serve(content: string | Uint8Array, contentType: string): string;
    /** Releases every URL handed out since the last release(). */
    release(): void;
    /**
     * Serve a LIVE media playlist: return a URL that re-resolves on every
     * engine request, refreshing itself per {@link LivePlaylistSpec}.
     *
     * Its presence IS the live capability — a strategy cannot claim what it
     * has not implemented, the way a boolean flag would let it — and its
     * absence is what makes the pipeline refuse a live source rather than serve
     * a snapshot that will never change again.
     *
     * What happens behind the returned URL is the strategy's business and never
     * the controller's: fetch, sniff for LMCENC, decrypt, rewrite, respond, on
     * whatever cadence the spec names. That is the whole point — on a native
     * shell it has to happen while JavaScript is frozen.
     */
    serveLive?(spec: LivePlaylistSpec): string;
    /**
     * An address now for content handed over later, through the returned `fill`. Present only where the engine
     * waits for an address of the source being loaded that has not arrived yet: the pipeline then hands over the
     * master once the first media playlist is read, and the rest follow as they arrive.
     */
    reserve?(contentType: string): ReservedServe;
}

/** An address {@link ServeStrategy.reserve} minted, and how its content reaches it. */
export interface ReservedServe {
    url: string;
    fill(content: string | Uint8Array): void;
}

// ---------------------------------------------------------------------------
// Controller surface
// ---------------------------------------------------------------------------

/**
 * The controller surface implementing projects and UI components code
 * against. The concrete class is {@link ../controller!PlayerController};
 * tests substitute fakes of this interface.
 */
export interface PlayerControllerApi {
    load(source: PlayerSource): Promise<void>;
    destroy(): void;

    play(): Promise<void>;
    pause(): void;
    togglePlay(): void;
    seek(seconds: number): void;
    setPlaybackRate(rate: number): void;
    /**
     * Starts, replaces or (with `null`) clears the sleep timer. A chapter timer needs chapters and a playhead
     * inside one; without either it is ignored. Playback pauses when the timer fires, and the state's
     * `sleepTimer` is null again. A minutes timer survives a new source; a chapter timer does not.
     */
    setSleepTimer(option: SleepTimerOption | null): void;

    /**
     * Re-munges and reloads, preserving position and play state as they stand
     * when the engine is handed the new source: a seek or a pause made while
     * its playlists were fetched is kept.
     *
     * A switch asked for while another attach is in flight supersedes it: the
     * one replaced never plays or announces, and the new one starts from the
     * position and play state that one was carrying — or, while the engine
     * still plays the angle that one was switching away from, from the
     * engine's own, so a seek or a pause made while a switch fetched is kept.
     * So a burst of switches lands on, and announces, the last angle alone.
     * Asking for the angle on its way in does nothing; asking for the one last
     * landed while another is on its way attaches it again, over the one in
     * flight. Resolves once the engine holds the angle that stays. A switch
     * that fails is a fatal error, and puts {@link PlayerState.videoAngleId}
     * back to the camera angle still loaded.
     *
     * A `kind: 'file'` source's angles are its video tracks, which the engine
     * switches in place instead.
     */
    setAngle(id: string): Promise<void>;
    /**
     * Chooses a rendition within the capped set; `'auto'` re-enables ABR.
     *
     * An engine that can pin a variant is asked to, with no reload. One that
     * cannot (`variantSwitching: false`, AVPlayer) is reloaded with the chosen
     * height as a cap, keeping position and play state, and its ABR stays at
     * or below it; the choice holds across angle switches until `'auto'` or
     * the next `load()`.
     */
    setQuality(id: string | 'auto'): void;
    /** The engine caps the picture's height in place: {@link setMaxHeight} applies at once. */
    readonly canCapInPlace: boolean;
    /**
     * Caps the picture's height in place (null lifts it), held across loads: the qualities above it leave
     * `state.qualities` at once and ABR stays beneath it; lifting it hands the choice back to Auto. False, and
     * nothing done, where the engine cannot (`canCapInPlace` false): the host caps the source on its next load.
     */
    setMaxHeight(height: number | null): boolean;
    /**
     * Selects an audio track and keeps it selected until the next `load()`.
     * An angle switch, the audio toggle and a recovery re-attach each rebuild
     * the engine's track list with the stream's default in it; the choice is
     * handed back every time.
     *
     * The picture follows the audio language. When the track's language
     * differs from the one the picture last followed, the controller moves to
     * the angle tagged with the new language ({@link Angle.lang}) and of the
     * same kind ({@link Angle.characteristics}) as the one playing — the
     * playing angle itself when it qualifies, else the default among those
     * that do, else the first. With none, the angle stays and only the audio
     * changes. The switch is one re-attach: the track is not selected on the
     * outgoing engine, which is about to be replaced, but handed to the new
     * one once it lists its tracks. (Should the outgoing engine rebuild its
     * list while the new angle is fetched, it is handed the choice early; the
     * new one is still handed it.) Choosing the same language
     * again does nothing to the angle, which is what lets a hand-picked angle
     * hold until the language next changes; while Audio only plays, only
     * {@link PlayerState.videoAngleId} moves. A master whose angles carry no
     * language behaves as it always has.
     */
    setAudioTrack(id: string): void;
    /** null = subtitles off. */
    setSubtitleTrack(id: string | null): void;
    /**
     * Every line of a subtitle track, read from the stream rather than the engine, for a host that shows the
     * words elsewhere (lyrics). Cached per track until the next `load()`; empty for a track the master does not
     * declare or that cannot be read.
     */
    readSubtitleCues(id: string): Promise<LyricCue[]>;
    /** Lazy-loads (fetch + decrypt + parse) and caches the language's cues. */
    setChapterTrack(id: string | null): void;

    /**
     * The sprite frame covering `seconds`, or null when there is none.
     *
     * A call rather than state: a scrub asks per pointer move, and nothing else
     * in a UI reacts to the answer — publishing it through the store would wake
     * every subscriber on every mouse move. Check
     * {@link PlayerState.thumbnailsReady} to decide whether to offer a preview
     * at all.
     */
    thumbnailAt(seconds: number): ThumbnailSpriteCue | null;

    getState(): Readonly<PlayerState>;
    /** Store subscription: called with every state snapshot change. */
    subscribe(listener: (state: Readonly<PlayerState>) => void): Unsubscribe;
    on<E extends PlayerEventName>(
        event: E,
        listener: (payload: PlayerEventMap[E]) => void,
    ): Unsubscribe;
}
