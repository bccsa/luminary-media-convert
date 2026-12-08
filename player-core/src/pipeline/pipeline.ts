/**
 * The munging pipeline.
 *
 * Fetch master → derive angles/qualities/tracks → extract the requested angle →
 * cap quality → rewrite + serve the media playlists → serve the master → hand
 * the result to the adapter. EVERY source takes that path, encrypted or not,
 * narrowed or not: the media playlists it reads on the way are the same ones
 * the engine was about to fetch anyway, and having them in hand is what lets
 * the wrapper reason about the output (chunk boundaries for prefetch, key
 * requirements, absolutized segment URIs) instead of guessing.
 */

import {
    extractAnglePlaylist,
    isEncryptedPayload,
    listAngles,
    listChapterEntries,
    listThumbnailEntries,
    stripLuminarySessionData,
    type SessionDataEntry,
} from '@luminary-media-converter/hls-core';
import {
    AUDIO_ONLY_ANGLE_ID,
    type AdapterSource,
    type Angle,
    type AudioTrack,
    type ChapterSidecar,
    type Quality,
    type ServeStrategy,
    type SubtitleTrack,
} from '../types.js';
import { collapseAudioGroups } from './audio-groups.js';
import { preferAudioLanguage } from './preferred-audio.js';
import {
    buildAudioOnlyMaster,
    canRenderAudioOnly,
    isAudioOnlyMaster,
    measureAudioOnlyBandwidth,
} from './audio-only.js';
import {
    KEY_CONTENT_TYPE,
    PLAYLIST_CONTENT_TYPE,
    VTT_CONTENT_TYPE,
} from './content-types.js';
import type { LivePlaylistSpec } from '../policy/live.js';
import { keyBytes, type SubtleLike } from './decrypt.js';
import {
    PipelineError,
    decodeMaybeEncrypted,
    fetchBytes,
    fetchMaybeEncrypted,
} from './fetch.js';
import { scanMediaPlaylist, type MediaPlaylistScan } from './media-scan.js';
import {
    absolutize,
    absolutizeAgainst,
    anchorToDocument,
    collectMasterRefs,
    isMasterModel,
    masterHasVideo,
    parseMasterText,
    substituteMasterRefs,
} from './playlist-text.js';
import { applyQualityCap, listQualities } from './quality-cap.js';
import {
    LUMINARY_KEY_PLACEHOLDER_URI,
    rewriteMediaPlaylist,
} from './rewrite-media.js';

/** Angle id used when the master declares no `TYPE=VIDEO` rendition groups. */
export const DEFAULT_ANGLE_ID = 'default';

export interface PipelineContext {
    fetchImpl: typeof fetch;
    /** How munged text reaches the engine. */
    serveStrategy: ServeStrategy;
    /** Mirrors {@link AdapterCapabilities.keyDelivery}. */
    keyDelivery: 'memory' | 'url';
    keyHex?: string;
    signal?: AbortSignal;
    subtle?: SubtleLike;
    /** Raw decoded playlist text per absolute URL, for the current source. */
    cache: Map<string, string>;
    /**
     * What the current source has already served. Optional: without one, every
     * munge serves everything afresh, as a one-off munge should.
     */
    served?: ServeMemo;
}

/**
 * The media playlists a source has served, so re-munging it — an angle switch,
 * the audio toggle, a recovery — serves only what it has not served yet.
 *
 * A media playlist's served form depends on its text, its URL and the session
 * key, none of which an angle or a quality cap changes, so the URL it was
 * served at stays good for the life of the source. Without this, every switch
 * minted a full new set of blobs — every playlist, the key blob, the live
 * registrations, re-downloaded subtitle segments — and nothing revoked them
 * before the next `load()`. With it, a switch serves a master and whatever
 * playlists the new angle is the first to need.
 *
 * Owned by the controller, which starts a new one with every source.
 */
export interface ServeMemo {
    /** Absolute media playlist URL → the URL it is served at, and its scan. */
    playlists: Map<string, { url: string; scan: MediaPlaylistScan }>;
    /** The key URI, once a playlist has needed one. */
    keyUri?: string;
    /** A playlist served before it was read could not be served after all: the next munge reads every one first. */
    readAllFirst?: boolean;
}

/** Everything derived from a master playlist, before any narrowing. */
export interface MasterInfo {
    /** Absolute URL of the master. */
    url: string;
    /** Decoded text (decrypted when the object was LMCENC). */
    text: string;
    wasEncrypted: boolean;
    /** False when the URL actually served a media playlist. */
    isMaster: boolean;
    angles: Angle[];
    audioTracks: AudioTrack[];
    /**
     * The language of the audio an engine starts on when nobody chooses: the
     * first `TYPE=AUDIO` entry marked `DEFAULT=YES`, else the first one. Not
     * always `audioTracks[0]`, which follows the master's order — a master may
     * list French first and mark English the default. Absent when that entry
     * names no language, and on a master described by hand.
     */
    defaultAudioLang?: string;
    subtitleTracks: SubtitleTrack[];
    /** The master carries no video at all. */
    nativelyAudioOnly: boolean;
    /**
     * The chapter files the master names (`com.luminary.chapters`, one per
     * language), URLs absolute. An edit saves chapters under a new name, so
     * this — not a name a host builds — is what is current for this revision.
     * Empty for a master from before the index; absent on one described by hand.
     */
    chapters?: ChapterSidecar[];
    /**
     * The thumbnail strips the master names (`com.luminary.thumbnails[.<group>]`),
     * `uri` resolved to an absolute URL, `video` naming the angle a strip
     * belongs to. Pick one with `resolveThumbnails`. Empty and absent as for
     * {@link chapters}.
     */
    thumbnails?: SessionDataEntry[];
}

export interface MungeOptions {
    /** `null` → the master's default angle; {@link AUDIO_ONLY_ANGLE_ID} → audio only. */
    angleId: string | null;
    maxHeight?: number;
    /**
     * A viewer's quality choice, for an engine that cannot pin a rendition
     * (`variantSwitching: false`): the served master keeps only renditions at
     * or below it, applied after `maxHeight`. `qualities` is still listed from
     * the `maxHeight`-capped master, so the choices on offer do not shrink to
     * the one that was chosen.
     */
    selectHeight?: number;
    /** The language the sound starts in: the served master makes it each audio group's default. */
    audioLanguage?: string | null;
}

/** One media playlist read while munging, as it was before the rewrite. */
export interface MungedMediaPlaylist {
    /** Absolute URL the playlist was fetched from; relative URIs resolve against it. */
    url: string;
    /** `VIDEO` for a variant reference, else the `#EXT-X-MEDIA` `TYPE`. */
    mediaType: string;
    /** Decoded text: post-LMCENC-decryption, pre-rewrite. */
    text: string;
    /**
     * The munge's scan of `text`, so a consumer after the segment layout —
     * `buildChunkSchedules` — does not read the playlist a second time. Absent
     * on a playlist described by hand; consumers scan `text` themselves then.
     */
    scan?: MediaPlaylistScan;
}

/**
 * A munged source, short of the one thing the pipeline does not own: the
 * recovery policy the controller resolves and the adapter's ladder runs on.
 * The controller completes it at the point of attach.
 */
export type MungedSource = Omit<AdapterSource, 'recovery'>;

export interface MungeResult {
    source: MungedSource;
    /**
     * At least one media playlist is still being written (no `#EXT-X-ENDLIST`),
     * so the source has to be re-read for as long as it plays. Byte-range chunk
     * warming is meaningless for such a source and disables itself.
     */
    isLive: boolean;
    /**
     * The renditions on offer, as derived from the playlist text: after
     * `maxHeight`, before `selectHeight`.
     */
    qualities: Quality[];
    isAudioOnly: boolean;
    /** The playlist text actually handed to the engine (specs assert on it). */
    masterText: string;
    /**
     * Every media playlist this munge read, for consumers that need the segment
     * layout rather than the engine-facing text — chunk prefetch, today. Empty
     * when nothing was fetched.
     */
    mediaPlaylists: MungedMediaPlaylist[];
    /**
     * Every media playlist, once those served before they were read have arrived (see
     * {@link ServeStrategy.reserve}); absent when none were. Rejects when one of them could not be served.
     */
    allMediaPlaylists?: Promise<MungedMediaPlaylist[]>;
}

// ---------------------------------------------------------------------------
// Step 1–2: fetch + derive
// ---------------------------------------------------------------------------

export async function loadMaster(
    url: string,
    ctx: PipelineContext,
): Promise<MasterInfo> {
    // Everything read from here on resolves against this URL, so it is made
    // absolute once rather than on every URI that needs it.
    const absolute = anchorToDocument(url);
    const asset = await fetchMaybeEncrypted(absolute, {
        fetchImpl: ctx.fetchImpl,
        keyHex: ctx.keyHex,
        expect: 'playlist',
        signal: ctx.signal,
        // Checked with the server on every load: a master can be replaced
        // under the same name (an encoder that edits in place), and one stored
        // without a Cache-Control header would otherwise be served stale from
        // the HTTP cache for as long as the browser guesses it fresh. It is
        // small, and an unchanged one costs a 304.
        httpCache: 'no-cache',
        subtle: ctx.subtle,
    });
    ctx.cache.set(absolute, asset.text);
    return describeMaster(absolute, asset.text, asset.wasEncrypted);
}

/** Pure derivation half of {@link loadMaster}; exported for fixture specs. */
export function describeMaster(
    url: string,
    served: string,
    wasEncrypted = false,
): MasterInfo {
    // Every engine plays what is derived from here, so a language served twice
    // (a stereo and a mono group) is offered once on all of them.
    const text = collapseAudioGroups(served);
    // Parsed once, and every question below asked of the one model. It was
    // five parses, one of them building a whole audio-only master only to
    // compare it with null.
    const parsed = parseMasterText(text);
    const { master } = parsed;

    if (!isMasterModel(master)) {
        return {
            url,
            text,
            wasEncrypted,
            isMaster: false,
            angles: [],
            audioTracks: [],
            subtitleTracks: [],
            nativelyAudioOnly: false,
        };
    }

    const nativelyAudioOnly = !masterHasVideo(master);
    // Both tags are carried only when the master states them, so an untagged
    // angle keeps its three-field shape and the synthesized ones below carry
    // neither: they belong to no language and are no kind of view.
    const videoAngles = listAngles(master).map<Angle>((angle) => ({
        id: angle.id,
        name: angle.name,
        isDefault: angle.isDefault,
        ...(angle.language ? { lang: angle.language } : {}),
        ...(angle.characteristics
            ? { characteristics: angle.characteristics }
            : {}),
    }));

    const angles: Angle[] = [...videoAngles];
    if (!nativelyAudioOnly && angles.length === 0) {
        angles.push({ id: DEFAULT_ANGLE_ID, name: 'Default', isDefault: true });
    }
    if (!nativelyAudioOnly && angles.length > 0 && canRenderAudioOnly(master)) {
        const groups = new Set(
            master.audioGroups.flatMap((entry) =>
                entry.groupId && entry.uri ? [entry.groupId] : [],
            ),
        );
        angles.push({
            id: AUDIO_ONLY_ANGLE_ID,
            name: 'Audio only',
            isDefault: false,
            soundTiers: groups.size,
        });
    }

    const audioTracks: AudioTrack[] = [];
    const subtitleTracks: SubtitleTrack[] = [];
    for (const entry of parsed.media) {
        if (entry.type === 'AUDIO') {
            audioTracks.push({
                id: masterTrackId(
                    'a',
                    entry.groupId,
                    entry.name,
                    entry.language,
                ),
                lang: entry.language,
                label: entry.name ?? entry.language ?? 'Audio',
            });
        } else if (entry.type === 'SUBTITLES') {
            subtitleTracks.push({
                id: masterTrackId(
                    'm',
                    entry.groupId,
                    entry.name,
                    entry.language,
                ),
                lang: entry.language,
                label: entry.name ?? entry.language ?? 'Subtitles',
                source: 'master',
            });
        }
    }

    // From the collapsed text, as the track list is: the entry an engine
    // starts on is one of the tracks it is offered.
    const audio = parsed.media.filter((entry) => entry.type === 'AUDIO');
    const defaultAudioLang = (
        audio.find((entry) => entry.isDefault) ?? audio[0]
    )?.language;

    // Read off the text as served: the index lines are relative to the master's
    // own URL, which is the last place they can be resolved against — the
    // master the engine is handed is served from somewhere else.
    const chapters = listChapterEntries(served).map<ChapterSidecar>(
        (entry) => ({
            lang: entry.language!,
            url: absolutize(entry.uri!, url),
        }),
    );
    const thumbnails = listThumbnailEntries(served).map((entry) => ({
        ...entry,
        uri: absolutize(entry.uri!, url),
    }));

    return {
        url,
        text,
        wasEncrypted,
        isMaster: true,
        angles,
        audioTracks: dedupeByName(dedupeById(audioTracks)),
        ...(defaultAudioLang ? { defaultAudioLang } : {}),
        subtitleTracks: dedupeById(subtitleTracks),
        nativelyAudioOnly,
        chapters,
        thumbnails,
    };
}

// ---------------------------------------------------------------------------
// Step 3–6: narrow, cap, rewrite, serve
// ---------------------------------------------------------------------------

export async function mungeSource(
    info: MasterInfo,
    options: MungeOptions,
    ctx: PipelineContext,
): Promise<MungeResult> {
    const narrowedText = narrow(info, options.angleId);
    const offered = applyQualityCap(narrowedText, options.maxHeight);
    const qualities = info.isMaster ? listQualities(offered) : [];
    const capped = applyQualityCap(offered, options.selectHeight);
    const isAudioOnly =
        options.angleId === AUDIO_ONLY_ANGLE_ID ||
        info.nativelyAudioOnly ||
        (info.isMaster && isAudioOnlyMaster(capped));

    let keyUri = ctx.served?.keyUri;
    const resolveKeyUri = (): string | undefined => {
        if (!ctx.keyHex) return undefined;
        if (keyUri) return keyUri;
        keyUri =
            ctx.keyDelivery === 'memory'
                ? LUMINARY_KEY_PLACEHOLDER_URI
                : ctx.serveStrategy.serve(
                      keyBytes(ctx.keyHex),
                      KEY_CONTENT_TYPE,
                  );
        if (ctx.served) ctx.served.keyUri = keyUri;
        return keyUri;
    };

    const mediaPlaylists: MungedMediaPlaylist[] = [];
    /** Media playlists served before they were read, on their way. */
    const deferred: Promise<MungedMediaPlaylist>[] = [];
    let isLive = false;

    /**
     * Hand a live playlist to the serving layer, which owns keeping it fresh.
     *
     * Returns the URL to serve it from, or throws when the strategy cannot do
     * the job. Refusing is the point: served statically, a live playlist would
     * play its first snapshot and then sit at the end of it forever, which
     * looks like playback and is not.
     */
    const serveLivePlaylist = (
        url: string,
        scan: MediaPlaylistScan,
    ): string => {
        const spec: LivePlaylistSpec = {
            url,
            baseUrl: url,
            ...(ctx.keyHex
                ? { keyUri: resolveKeyUri(), keyBytes: keyBytes(ctx.keyHex) }
                : {}),
            refreshSec: scan.targetDurationSec,
        };
        const served = ctx.serveStrategy.serveLive?.(spec);
        if (!served) {
            throw new PipelineError(
                'live-unsupported',
                `${url} is still being written (no #EXT-X-ENDLIST) and this ` +
                    'player cannot refresh a live playlist',
                { url },
            );
        }
        return served;
    };

    let servedMasterText: string;
    let url: string;
    if (!info.isMaster) {
        const memo = ctx.served?.playlists.get(info.url);
        // One read of the playlist answers every question asked of it below.
        const scan = memo?.scan ?? scanMediaPlaylist(capped);
        requireKeyFor(scan, info.url, ctx);
        // The URL served a media playlist directly — it IS the only stream, so
        // it counts as video for anything reading the list back.
        mediaPlaylists.push({
            url: info.url,
            mediaType: 'VIDEO',
            text: capped,
            scan,
        });
        if (scan.isLive) {
            isLive = true;
            // Nothing to serve as a master: the live URL IS the source.
            const liveUrl = memo?.url ?? serveLivePlaylist(info.url, scan);
            ctx.served?.playlists.set(info.url, { url: liveUrl, scan });
            return {
                source: {
                    url: liveUrl,
                    isBlob: true,
                    ...(ctx.keyHex && ctx.keyDelivery === 'memory'
                        ? { keyHex: ctx.keyHex }
                        : {}),
                },
                qualities,
                isAudioOnly,
                masterText: capped,
                mediaPlaylists,
                isLive,
            };
        }
        // Rewritten even when already served: the text is part of the result,
        // and without the per-segment URL parses it costs next to nothing.
        servedMasterText = rewriteMediaPlaylist(capped, {
            playlistUrl: info.url,
            keyUri: scan.hasAes128Key ? resolveKeyUri() : undefined,
        });
        url =
            memo?.url ??
            ctx.serveStrategy.serve(servedMasterText, PLAYLIST_CONTENT_TYPE);
        ctx.served?.playlists.set(info.url, { url, scan });
    } else {
        const replacements = new Map<string, string>();
        const texts = new Map<string, string>();
        const refs = collectMasterRefs(capped).map((ref) => ({
            ref,
            absolute: absolutize(ref.uri, info.url),
        }));
        // Every read starts here, at once; the loop consumes them in master
        // order. None depends on another, and reading them one after another
        // put a round trip per playlist in front of playback — twenty on a
        // multi-language live ladder. Consuming in order keeps everything
        // observable as it was: which failure is reported when several reads
        // fail, the order of `mediaPlaylists`, and the order the strategy is
        // asked to serve in.
        const reads = startPlaylistReads(
            refs.map(({ absolute }) => absolute),
            ctx,
        );
        const rewriteForServing = async (
            ref: (typeof refs)[number]['ref'],
            absolute: string,
            text: string,
            scan: MediaPlaylistScan,
        ): Promise<string> => {
            const segmentReplacements =
                ref.mediaType === 'SUBTITLES' && ctx.keyHex
                    ? await serveDecryptedVttSegments(scan, absolute, ctx)
                    : undefined;
            return rewriteMediaPlaylist(text, {
                playlistUrl: absolute,
                keyUri: scan.hasAes128Key ? resolveKeyUri() : undefined,
                segmentReplacements,
            });
        };

        // Where the engine waits for a playlist still on its way, the master goes as soon as one playlist is in and
        // the rest follow as they arrive: a ladder of languages and qualities is a dozen reads or more, and the
        // engine starts on two of them. The first to arrive says whether the source is live, which has to be served
        // as live; audio only measures its tiers off every playlist, so both read everything first.
        const reserve =
            ctx.serveStrategy.reserve &&
            options.angleId !== AUDIO_ONLY_ANGLE_ID &&
            !ctx.served?.readAllFirst
                ? ctx.serveStrategy.reserve.bind(ctx.serveStrategy)
                : undefined;
        const arrived = new Set<string>();
        let deferring = false;
        if (reserve && reads.size > 1) {
            for (const [readUrl, read] of reads) {
                void read.then(
                    () => arrived.add(readUrl),
                    () => undefined,
                );
            }
            const first = await Promise.race(reads.values());
            deferring = !scanMediaPlaylist(first).isLive;
        }
        for (const { ref, absolute } of refs) {
            if (
                deferring &&
                !arrived.has(absolute) &&
                !ctx.served?.playlists.has(absolute)
            ) {
                const slot = reserve!(PLAYLIST_CONTENT_TYPE);
                replacements.set(ref.uri, slot.url);
                deferred.push(
                    reads.get(absolute)!.then(async (text) => {
                        const scan = scanMediaPlaylist(text);
                        if (scan.isLive) {
                            throw new PipelineError(
                                'live-unsupported',
                                `${absolute} is still being written, and was served before it was read`,
                                { url: absolute },
                            );
                        }
                        requireKeyFor(scan, absolute, ctx);
                        slot.fill(
                            await rewriteForServing(ref, absolute, text, scan),
                        );
                        ctx.served?.playlists.set(absolute, {
                            url: slot.url,
                            scan,
                        });
                        return {
                            url: absolute,
                            mediaType: ref.mediaType ?? 'VIDEO',
                            text,
                            scan,
                        };
                    }),
                );
                continue;
            }
            const text = await reads.get(absolute)!;
            texts.set(ref.uri, text);
            const memo = ctx.served?.playlists.get(absolute);
            // One read of the playlist answers every question asked of it
            // below, and travels on to the chunk schedules with it.
            const scan = memo?.scan ?? scanMediaPlaylist(text);
            requireKeyFor(scan, absolute, ctx);
            mediaPlaylists.push({
                url: absolute,
                mediaType: ref.mediaType ?? 'VIDEO',
                text,
                scan,
            });
            if (scan.isLive) isLive = true;

            // Served for this source already, and nothing that differs between
            // munges of it changes what serving it again would produce.
            if (memo) {
                replacements.set(ref.uri, memo.url);
                continue;
            }

            let served: string;
            if (scan.isLive) {
                served = serveLivePlaylist(absolute, scan);
            } else {
                const rewritten = await rewriteForServing(
                    ref,
                    absolute,
                    text,
                    scan,
                );
                served = ctx.serveStrategy.serve(
                    rewritten,
                    PLAYLIST_CONTENT_TYPE,
                );
            }
            ctx.served?.playlists.set(absolute, { url: served, scan });
            replacements.set(ref.uri, served);
        }
        // The `com.luminary.*` index lines are the controller's (read off the
        // master in `describeMaster`), not the engine's, and their relative
        // URIs would resolve against the URL this text is served at.
        // Only now are the tiers' playlists in hand to measure.
        const measured =
            options.angleId === AUDIO_ONLY_ANGLE_ID
                ? measureAudioOnlyBandwidth(capped, (uri) => texts.get(uri))
                : capped;
        servedMasterText = preferAudioLanguage(
            stripLuminarySessionData(
                substituteMasterRefs(measured, replacements),
            ),
            options.audioLanguage,
        );
        url = ctx.serveStrategy.serve(servedMasterText, PLAYLIST_CONTENT_TYPE);
    }

    const allMediaPlaylists =
        deferred.length > 0
            ? Promise.all(deferred).then((rest) => [...mediaPlaylists, ...rest])
            : undefined;
    void allMediaPlaylists?.catch(() => {
        if (ctx.served) ctx.served.readAllFirst = true;
    });

    return {
        source: {
            url,
            isBlob: true,
            ...(ctx.keyHex && ctx.keyDelivery === 'memory'
                ? { keyHex: ctx.keyHex }
                : {}),
        },
        qualities,
        isAudioOnly,
        masterText: servedMasterText,
        mediaPlaylists,
        isLive,
        ...(allMediaPlaylists ? { allMediaPlaylists } : {}),
    };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function narrow(info: MasterInfo, angleId: string | null): string {
    if (!info.isMaster) return info.text;
    if (angleId === AUDIO_ONLY_ANGLE_ID) {
        return buildAudioOnlyMaster(info.text) ?? info.text;
    }
    if (!angleId || angleId === DEFAULT_ANGLE_ID) return info.text;
    return extractAnglePlaylist(info.text, angleId);
}

async function fetchPlaylistText(
    url: string,
    ctx: PipelineContext,
): Promise<string> {
    const cached = ctx.cache.get(url);
    if (cached !== undefined) return cached;
    const asset = await fetchMaybeEncrypted(url, {
        fetchImpl: ctx.fetchImpl,
        keyHex: ctx.keyHex,
        expect: 'playlist',
        signal: ctx.signal,
        subtle: ctx.subtle,
    });
    ctx.cache.set(url, asset.text);
    return asset.text;
}

/**
 * Start reading every URL at once, one read per distinct URL, and return the
 * pending reads by URL for the caller to await in the order it needs.
 *
 * Each read is marked handled as it starts. The caller awaits them one at a
 * time, so a read that fails before its turn would otherwise surface as an
 * unhandled rejection — and once an earlier read has thrown, its turn never
 * comes at all.
 */
function startPlaylistReads(
    urls: readonly string[],
    ctx: PipelineContext,
): Map<string, Promise<string>> {
    const reads = new Map<string, Promise<string>>();
    for (const url of urls) {
        if (reads.has(url)) continue;
        const read = fetchPlaylistText(url, ctx);
        void read.catch(() => undefined);
        reads.set(url, read);
    }
    return reads;
}

/**
 * Subtitle segments read at once: enough to overlap the round trips, few enough
 * to leave the connections the engine is about to need.
 */
const VTT_READS_IN_FLIGHT = 4;

/**
 * The engine fetches a SUBTITLES playlist's `.vtt` segments itself and cannot
 * decrypt LMCENC, so encrypted ones are decrypted here and served as plaintext.
 * Plaintext ones are left alone (the rewrite absolutizes them). VOD only —
 * the segment list is finite.
 *
 * Each distinct segment is read once, a few at a time: read one after another,
 * a segmented track put a round trip per segment in front of playback. They
 * are consumed in playlist order, as the media playlists are, so the failure
 * reported and the order the strategy is asked to serve in are as they were.
 */
async function serveDecryptedVttSegments(
    playlist: MediaPlaylistScan,
    playlistUrl: string,
    ctx: PipelineContext,
): Promise<Map<string, string>> {
    const resolve = absolutizeAgainst(playlistUrl);
    const urls = [...new Set(playlist.runs.map((run) => resolve(run.uri)))];

    const reads: Promise<Uint8Array>[] = [];
    const startRead = (index: number): void => {
        const read = fetchBytes(urls[index]!, ctx);
        // Marked handled as it starts, as in `startPlaylistReads`: once an
        // earlier read has thrown, a later one's turn never comes.
        void read.catch(() => undefined);
        reads[index] = read;
    };
    for (let i = 0; i < Math.min(VTT_READS_IN_FLIGHT, urls.length); i++) {
        startRead(i);
    }

    const replacements = new Map<string, string>();
    for (let i = 0; i < urls.length; i++) {
        const bytes = await reads[i]!;
        if (i + VTT_READS_IN_FLIGHT < urls.length) {
            startRead(i + VTT_READS_IN_FLIGHT);
        }
        if (!isEncryptedPayload(bytes)) continue;
        const absolute = urls[i]!;
        const asset = await decodeMaybeEncrypted(bytes, absolute, {
            keyHex: ctx.keyHex,
            expect: 'vtt',
            subtle: ctx.subtle,
        });
        replacements.set(
            absolute,
            ctx.serveStrategy.serve(asset.text, VTT_CONTENT_TYPE),
        );
    }
    return replacements;
}

function requireKeyFor(
    playlist: MediaPlaylistScan,
    url: string,
    ctx: PipelineContext,
): void {
    if (ctx.keyHex || !playlist.hasAes128Key) return;
    throw new PipelineError(
        'key-required',
        `${url} declares AES-128 segments but no session key was supplied`,
        { url },
    );
}

export function masterTrackId(
    prefix: string,
    groupId: string | undefined,
    name: string | undefined,
    language: string | undefined,
): string {
    return `${prefix}:${groupId ?? ''}:${name ?? language ?? ''}`;
}

/** One entry per language and name: a master that repeats its audio in each group lists a track once. */
export function dedupeByName<T extends { lang?: string; label: string }>(items: T[]): T[] {
    const seen = new Set<string>();
    return items.filter((item) => {
        const key = `${item.lang ?? ''}|${item.label}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
    const seen = new Set<string>();
    return items.filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
    });
}
