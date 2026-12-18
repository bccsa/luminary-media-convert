import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ffmpegBin, ffprobeBin } from './ffbin.js';
import {
    MIN_INFORMATIVE,
    SAMPLE_BYTES,
    SAMPLE_HEIGHT,
    SAMPLE_WIDTH,
    VERIFY_BATCH,
    VERIFY_SAMPLE_COUNT,
    comparePair,
    groupPictures,
    instantAligner,
    keyframeGrids,
    keyframesAligned,
    provenDifferent,
    recheckInstants,
    sameAspect,
    sampleInstants,
    edgesComparable,
    stillAlike,
    type PairEvidence,
} from './picture-groups.js';

const execFileAsync = promisify(execFile);

export interface VideoTrackInfo {
    index: number;
    codec: string;
    width: number;
    height: number;
    /**
     * The dimensions this picture is meant to be shown at, in square pixels.
     *
     * A 720x576 PAL broadcast carrying 16:9 stores non-square samples and its
     * coded size says nothing about its shape; it is shown 1024x576. Equal to
     * {@link width} / {@link height} for the overwhelmingly common square-pixel
     * source, which is what makes the inequality the whole of the question "is
     * this track anamorphic" — see `isAnamorphic` in `aspect.ts`.
     *
     * Absent on a session restored from before the API reported it, like the
     * other optional fields here. Read it through `displayDimensionsOf` rather
     * than directly, so the fallback to the coded size happens in one place.
     */
    displayWidth?: number;
    /** See {@link displayWidth}. */
    displayHeight?: number;
    bitrateKbps: number;
    frameRate: number;
    profile?: string;
    language?: string;
    name?: string;
    /**
     * Where this stream's first frame sits on the container timeline, seconds.
     *
     * Streams in the same file routinely do not start together, and the encode
     * seeks past the head to make them. That decides whether a copy-mode
     * rendition is safe, so the number has to reach the caller rather than
     * staying inside the encoder.
     */
    startTime?: number;
    /** Frames between consecutive keyframes, as sampled from the head. */
    gopFrames?: number;
    /** {@link gopFrames} in seconds, for saying out loud. */
    gopSeconds?: number;
    /**
     * Every sampled keyframe interval was the same length. False means the
     * source cuts keyframes where it likes, which no segment duration can be
     * made to divide into.
     */
    gopRegular?: boolean;
    /**
     * Frames the decoder must hold to reorder this stream — ffprobe's
     * `has_b_frames`, which is a reorder depth rather than a flag.
     */
    hasBFrames?: number;
    /** Chroma format and bit depth, e.g. `yuv420p`. */
    pixFmt?: string;
    /**
     * Codec level, in the codec's own numbering (H.264 4.0 reports 40).
     * Negative or absent when the container does not say.
     */
    level?: number;
    /**
     * Clockwise quarter turns the picture is shown at, in degrees (90, 180 or
     * 270), from the stream's display matrix. A phone stores a portrait video
     * landscape and says to turn it. Absent when the picture is shown as
     * stored. The display size already counts the turn.
     */
    rotation?: number;
    /**
     * The camera angle this track is one quality of, when the source carries
     * the same picture more than once. The id is the lowest track index in the
     * angle — an identifier, not a ranking. Absent on a track that is its own
     * angle, and on every track when {@link ProbeResult.anglesDetected} is not
     * set. See `picture-groups.ts`.
     */
    pictureGroup?: number;
    /**
     * The fewest sampled instants at which this track was seen to show the
     * same picture as another member of its `pictureGroup`. Absent without a
     * group.
     */
    pictureMatches?: number;
    /**
     * The comparison behind this track's `pictureGroup` ran to the end. False
     * when the time allowed cut it short: the tracks agreed everywhere they
     * were compared, but at fewer instants than a grouping is normally trusted
     * on. Absent without a group.
     */
    pictureVerified?: boolean;
    /**
     * Tracks this one may show the same picture as, but was kept apart from:
     * they agreed at enough instants, and a disagreement was still waiting to
     * be re-checked when the time allowed ran out. Absent when there are none.
     */
    pictureUndecided?: number[];
    /**
     * The keyframe grid this track is cut on: the lowest index among the video
     * tracks that cut keyframes at the same instants, sampled through the whole
     * file, and run as long as it does. Tracks with the same id can be copied as
     * rungs of one ladder; a track alone on its grid carries its own index.
     * Absent when the tracks' keyframes were not compared.
     */
    keyframeGrid?: number;
}

export interface AudioTrackInfo {
    index: number;
    codec: string;
    bitrateKbps: number;
    channels: number;
    sampleRate: number;
    language?: string;
    name?: string;
    /** See {@link VideoTrackInfo.startTime}. */
    startTime?: number;
}

/** What {@link ProbeService.probeGopInfo} could work out about a track's GOP. */
export interface GopInfo {
    gopFrames: number;
    gopSeconds: number;
    regular: boolean;
}

export interface ProbeResult {
    format: {
        duration: number;
        bitrateKbps: number;
        formatName: string;
    };
    videoTracks: VideoTrackInfo[];
    audioTracks: AudioTrackInfo[];
    /**
     * The video tracks were compared for which show the same picture, and the
     * comparison finished. Without it a track with no `pictureGroup` may be a
     * separate angle or may simply never have been looked at — a session from
     * before detection existed, or one where it failed — and the form keeps
     * its old treatment of every track as an angle.
     */
    anglesDetected?: boolean;
    /** Chapters embedded in the source, on its own timeline. Absent for none. */
    chapters?: SourceChapter[];
}

/** One chapter embedded in the source, in source seconds. */
export interface SourceChapter {
    inSec: number;
    outSec: number;
    title?: string;
}

interface FfprobeStream {
    index: number;
    codec_type: string;
    codec_name?: string;
    width?: number;
    height?: number;
    sample_aspect_ratio?: string;
    bit_rate?: string;
    start_time?: string;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    profile?: string;
    has_b_frames?: number;
    pix_fmt?: string;
    level?: number;
    channels?: number;
    sample_rate?: string;
    tags?: Record<string, string>;
    disposition?: { attached_pic?: number };
    duration?: string;
    side_data_list?: { side_data_type?: string; rotation?: number }[];
}

interface FfprobeFormat {
    duration?: string;
    start_time?: string;
    bit_rate?: string;
    format_name?: string;
}

export interface FfprobeChapter {
    start_time?: string;
    end_time?: string;
    tags?: Record<string, string>;
}

interface FfprobeOutput {
    streams: FfprobeStream[];
    format: FfprobeFormat;
    chapters?: FfprobeChapter[];
}

/**
 * The chapters a source carries (Matroska and MP4 both can), in time order
 * and inside the file. One with no length, or none at all, is dropped.
 */
export function chaptersOf(
    raw: readonly FfprobeChapter[] | undefined,
    duration: number
): SourceChapter[] {
    const chapters: SourceChapter[] = [];
    for (const c of raw ?? []) {
        const inSec = Math.max(0, parseFloat(c.start_time ?? ''));
        let outSec = parseFloat(c.end_time ?? '');
        if (duration > 0) outSec = Math.min(outSec, duration);
        if (!Number.isFinite(inSec) || !(outSec > inSec)) continue;
        const title = (c.tags?.title ?? c.tags?.TITLE)?.trim();
        chapters.push({ inSec, outSec, ...(title ? { title } : {}) });
    }
    return chapters.sort((a, b) => a.inSec - b.inSec);
}

/**
 * A stream's language, or nothing when it does not have one.
 *
 * FFprobe reports the literal `und` for an untagged stream — ISO 639-2 for
 * "undetermined" — and a placeholder that is not blank is worse than a blank
 * one, because every reader has to know it. Three places downstream already
 * did: `audioGroups.ts` normalises it away before building a config, and
 * `SessionView` filters it out of a label. The one that forgot was the guard in
 * `applySavedTrackLabels`, which fills only fields it finds empty — `und` is
 * truthy, so a saved language was never restored to a source that had none,
 * while saved track names came back correctly and made the omission look
 * arbitrary.
 *
 * Normalising here rather than at each reader means a language is present or it
 * is absent, and nothing has to remember a third case. Empty and whitespace-only
 * tags go the same way; casing is not guaranteed by ffprobe, so the comparison
 * does not rely on it.
 *
 * Note this reaches the wire: `probeResult` travels on the status response and
 * over SSE, so a consumer sees the field missing rather than carrying `und`.
 */
function normalizeLanguage(tag?: string): string | undefined {
    const trimmed = tag?.trim();
    if (!trimmed || trimmed.toLowerCase() === 'und') return undefined;
    return trimmed;
}

/**
 * What a muxer writes as a track's handler for every track alike, which names
 * nothing a listener could choose by.
 */
const GENERIC_HANDLER =
    /handler|^(core media|iso media|gpac|l-smash|bento4|mainconcept|apple|google)\b/i;

/**
 * A stream's own title, as the container records it: MKV calls it `title`, an
 * MP4 `name`, and some muxers put it in `handler_name` — where most write a
 * generic one instead, which is left out. Quotes and line breaks are dropped,
 * since the name ends up in a playlist attribute that cannot hold them.
 */
function trackName(tags?: Record<string, string>): string | undefined {
    if (!tags) return undefined;
    const lower = new Map(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v]));
    const handler = lower.get('handler_name')?.trim();
    const raw =
        lower.get('title') ??
        lower.get('name') ??
        (handler && !GENERIC_HANDLER.test(handler) ? handler : undefined);
    const clean = raw?.replace(/["\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    return clean || undefined;
}

/**
 * A frame rate exactly as the container states it (`30000/1001`, not 29.97),
 * or undefined when it states none worth trusting. Exact, because a frame grid
 * laid out from a rounded rate drifts a frame off within minutes.
 */
function exactFrameRate(raw?: string): number | undefined {
    const [num, den = '1'] = (raw ?? '').split('/');
    const fps = parseInt(num, 10) / parseInt(den, 10);
    return Number.isFinite(fps) && fps >= 1 && fps <= 240 ? fps : undefined;
}

/**
 * A stream's start time in seconds, with `N/A` and an absent tag both reading
 * as the top of the timeline.
 *
 * Zero rather than undefined, deliberately: everything that reads this compares
 * one stream's start against another's, and a missing third case would have to
 * be answered somewhere. A container that does not say where a stream starts is
 * saying it starts where the file does.
 */
function parseStartTime(raw?: string): number {
    const parsed = parseFloat(raw ?? '');
    return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The dimensions a track's picture is meant to be shown at, in square pixels,
 * with an unstated, unknown (`0:1`) or `N/A` sample aspect ratio all reading as
 * square.
 *
 * Definite rather than undefined, for {@link parseStartTime}'s reason:
 * everything that reads this is about to build a rendition or a thumbnail out
 * of it, and a third case would have to be answered at every one of those
 * places. A container that does not say what shape its samples are is saying
 * they are square, and for all but broadcast SD it is telling the truth.
 *
 * **Never downscales.** The correction scales the short axis up and leaves the
 * long one alone, so no sample the source actually carries is thrown away:
 * 720x576 at 64:45 widens to 1024x576, and 720x480 at 8:9 heightens to 720x540
 * rather than narrowing to 640x480 and discarding eighty columns of real
 * detail.
 *
 * Rounded even because these are dimensions an H.264/yuv420p encoder will be
 * asked for. The common ratios land exactly anyway — 720 at 64:45 is 1024, 704
 * at 12:11 is 768 — but nothing guarantees the next source is that tidy.
 */
function displayDimensions(
    codedWidth: number,
    codedHeight: number,
    sar?: string
): { width: number; height: number } {
    const [num, den] = (sar ?? '').split(':').map(Number);
    if (!(num > 0) || !(den > 0) || num === den)
        return { width: codedWidth, height: codedHeight };
    // A stream that reports no dimensions has no shape to correct, and the even
    // floor below would invent a 2x2 picture for it rather than leave the
    // absence visible. Nothing downstream wants a fabricated size: every reader
    // already filters on a positive dimension.
    if (!(codedWidth > 0) || !(codedHeight > 0))
        return { width: codedWidth, height: codedHeight };

    const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
    return num > den
        ? { width: even((codedWidth * num) / den), height: even(codedHeight) }
        : { width: even(codedWidth), height: even((codedHeight * den) / num) };
}

/**
 * The clockwise turn a stream is shown at: 0, 90, 180 or 270.
 *
 * ffprobe reports the display matrix's angle counter-clockwise and signed (an
 * iPhone portrait video says 90 or -90 depending on how it was held), while
 * the older `rotate` tag counts clockwise; both are folded onto a clockwise
 * quarter turn. Only the turn's size matters downstream: FFmpeg's autorotate
 * reads the matrix itself.
 */
function rotationOf(s: FfprobeStream): number {
    const matrix = s.side_data_list?.find(
        (d) => d.side_data_type === 'Display Matrix'
    );
    const clockwise =
        matrix?.rotation != null
            ? -Number(matrix.rotation)
            : Number(s.tags?.rotate ?? 0);
    if (!Number.isFinite(clockwise)) return 0;
    const quarter = Math.round(clockwise / 90) * 90;
    return ((quarter % 360) + 360) % 360;
}

/** A size turned by a quarter turn trades its width and height. */
function turned(
    size: { width: number; height: number },
    rotation: number
): { width: number; height: number } {
    return rotation === 90 || rotation === 270
        ? { width: size.height, height: size.width }
        : size;
}

/**
 * Keyframes this far apart, in seconds, are one keyframe. Under a frame at any
 * rate shipped, and the same figure the copy-mode gate aligns streams to.
 */
const KEYFRAME_TOLERANCE_SECONDS = 0.02;

/**
 * How much shorter one rung of a copied ladder may be than another, in
 * seconds. Half a second, because containers disagree with themselves by a
 * frame or two at the tail; past that, one rung stops while the others play.
 */
const LENGTH_TOLERANCE_SECONDS = 0.5;

/**
 * How long angle detection may take, all of it: the pictures and the keyframe
 * grids, which run side by side. Past it, a first look not finished means the
 * source is treated as never compared; a verifying round not finished leaves
 * its groups marked unverified. Typical is a second or two per track.
 */
const ANGLE_DETECTION_BUDGET_MS = 45_000;

/** The longest one sample frame may take, deadline allowing. */
const SAMPLE_GRAB_TIMEOUT_MS = 20_000;

/** The longest the keyframe read may take, deadline allowing. */
const KEYFRAME_READ_TIMEOUT_MS = 60_000;

/**
 * How far ahead of a sample a track with no known, regular GOP is seeked, in
 * seconds, and the most a known GOP is trusted for. See `detectAngles`.
 */
const SAMPLE_LEAD_UNKNOWN_GOP_SECONDS = 10;
const SAMPLE_LEAD_MAX_SECONDS = 12;

/** Run `fn` over `items`, at most `limit` at a time. */
async function runLimited<T>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<void>
): Promise<void> {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await fn(items[next++]);
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, worker)
    );
}

@Injectable()
export class ProbeService {
    private readonly logger = new Logger(ProbeService.name);

    async probe(filePath: string): Promise<ProbeResult> {
        const data = await this.runFfprobe(filePath);

        const videoTracks: VideoTrackInfo[] = [];
        const audioTracks: AudioTrackInfo[] = [];

        let videoStreamIndex = 0;
        let audioStreamIndex = 0;

        for (const s of data.streams) {
            if (s.codec_type === 'video') {
                if (s.disposition?.attached_pic === 1) continue;
                const rotation = rotationOf(s);
                const display = turned(
                    displayDimensions(
                        s.width ?? 0,
                        s.height ?? 0,
                        s.sample_aspect_ratio
                    ),
                    rotation
                );
                videoTracks.push({
                    index: videoStreamIndex++,
                    codec: s.codec_name ?? 'unknown',
                    width: s.width ?? 0,
                    height: s.height ?? 0,
                    displayWidth: display.width,
                    displayHeight: display.height,
                    bitrateKbps: this.extractBitrateKbps(s),
                    frameRate: this.parseFrameRate(
                        s.avg_frame_rate ?? s.r_frame_rate ?? '0/1'
                    ),
                    profile: s.profile,
                    language: normalizeLanguage(s.tags?.language),
                    name: trackName(s.tags),
                    startTime: parseStartTime(s.start_time),
                    hasBFrames: s.has_b_frames,
                    pixFmt: s.pix_fmt,
                    level: s.level,
                    ...(rotation ? { rotation } : {}),
                });
            } else if (s.codec_type === 'audio') {
                audioTracks.push({
                    index: audioStreamIndex++,
                    codec: s.codec_name ?? 'unknown',
                    bitrateKbps: this.extractBitrateKbps(s),
                    channels: s.channels ?? 2,
                    sampleRate: s.sample_rate
                        ? parseInt(s.sample_rate, 10)
                        : 44100,
                    language: normalizeLanguage(s.tags?.language),
                    name: trackName(s.tags),
                    startTime: parseStartTime(s.start_time),
                });
            }
        }

        const formatBitrateKbps = data.format.bit_rate
            ? Math.round(parseInt(data.format.bit_rate, 10) / 1000)
            : 0;

        const hasMissingBitrates = [...videoTracks, ...audioTracks].some(
            (t) => t.bitrateKbps === 0
        );
        if (hasMissingBitrates) {
            const duration = data.format.duration
                ? parseFloat(data.format.duration)
                : 0;
            await this.computeBitratesFromPackets(
                filePath,
                data.streams,
                videoTracks,
                audioTracks,
                duration
            );
        }

        // Keyframe cadence, per video track. It answers one question — may this
        // track be copied rather than re-encoded — and the form asks it before
        // the encode is submitted, so it is settled here alongside everything
        // else the caller decides from. One extra ffprobe per video track, each
        // reading two hundred frames off the head; sources have few.
        await Promise.all(
            videoTracks.map(async (track) => {
                const gop = await this.probeGopInfo(
                    filePath,
                    track.index,
                    track.frameRate
                );
                if (!gop) return;
                track.gopFrames = gop.gopFrames;
                track.gopSeconds = gop.gopSeconds;
                track.gopRegular = gop.regular;
            })
        );

        const format = {
            duration: data.format.duration
                ? parseFloat(data.format.duration)
                : 0,
            bitrateKbps: formatBitrateKbps,
            formatName: data.format.format_name ?? 'unknown',
        };

        // Which tracks are one picture, which are separate angles. Only a file
        // with a choice to make pays for it; a failure leaves the tracks as
        // they always were, every one its own angle.
        let anglesDetected = false;
        if (videoTracks.length > 1 && format.duration > 0) {
            try {
                await this.detectAngles(
                    filePath,
                    data,
                    videoTracks,
                    format.duration
                );
                anglesDetected = true;
            } catch (err) {
                for (const track of videoTracks) {
                    delete track.pictureGroup;
                    delete track.pictureMatches;
                    delete track.pictureVerified;
                    delete track.pictureUndecided;
                    delete track.keyframeGrid;
                }
                this.logger.warn(
                    `Angle detection failed, treating every video track as its own angle: ${(err as Error).message}`
                );
            }
        }

        this.logger.log(
            `Probed: ${videoTracks.length} video track(s), ${audioTracks.length} audio track(s), ` +
                `duration=${format.duration.toFixed(1)}s`
        );

        const chapters = chaptersOf(data.chapters, format.duration);
        return {
            format,
            videoTracks,
            audioTracks,
            ...(anglesDetected ? { anglesDetected } : {}),
            ...(chapters.length > 0 ? { chapters } : {}),
        };
    }

    /**
     * How long a stream runs, in seconds, or undefined when the container does
     * not say. MP4 states it on the stream; Matroska in a `DURATION` tag.
     */
    private streamLength(stream: FfprobeStream): number | undefined {
        const stated = parseFloat(stream.duration ?? '');
        if (Number.isFinite(stated) && stated > 0) return stated;
        const tag = Object.entries(stream.tags ?? {}).find(
            ([key]) => key.toUpperCase() === 'DURATION'
        )?.[1];
        const tagged = tag ? this.parseDurationTag(tag.trim()) : 0;
        return tagged > 0 ? tagged : undefined;
    }

    /**
     * Mark which video tracks show the same picture (`pictureGroup`, with
     * `pictureMatches` and `pictureVerified`) and which cut their keyframes
     * together (`keyframeGrid`).
     *
     * Throws when the first look could not be taken, or not in the time
     * allowed, so the caller can tell "compared, all different" from "never
     * compared".
     */
    private async detectAngles(
        filePath: string,
        data: FfprobeOutput,
        videoTracks: VideoTrackInfo[],
        duration: number
    ): Promise<void> {
        const started = Date.now();
        // One budget for the whole of it, not only each frame: a long-GOP 4K
        // source can take seconds per frame, the session is not usable until
        // this returns, and "not compared" is an answer the form already has a
        // behaviour for.
        const deadline = started + ANGLE_DETECTION_BUDGET_MS;

        // Packets, not pictures: the keyframe read does not wait on the
        // frames, nor they on it. Its own failure is not the comparison's —
        // without grids no angle of several tracks can be copied, and
        // everything else still holds.
        const grids = this.markKeyframeGrids(
            filePath,
            data,
            videoTracks,
            duration,
            deadline
        ).catch((err: Error) => {
            for (const track of videoTracks) delete track.keyframeGrid;
            this.logger.warn(
                `Could not compare the video tracks' keyframes: ${err.message}`
            );
        });
        try {
            await this.markPictureGroups(
                filePath,
                data,
                videoTracks,
                duration,
                started,
                deadline
            );
        } finally {
            // Not left running behind a failure: the caller clears what
            // detection marked, and that has to come after the grids land.
            await grids;
        }
    }

    /**
     * Mark which video tracks show the same picture: see `picture-groups.ts`
     * for what the frames are taken to mean.
     *
     * A first look at {@link SAMPLE_COUNT} instants from every track; each
     * disagreement looked at again either side; then, for the pairs still
     * agreeing, {@link VERIFY_SAMPLE_COUNT} more instants, a batch at a time,
     * until each such pair has disagreed or they run out.
     */
    private async markPictureGroups(
        filePath: string,
        data: FfprobeOutput,
        videoTracks: VideoTrackInfo[],
        duration: number,
        started: number,
        deadline: number
    ): Promise<void> {
        const formatStart = parseStartTime(data.format.start_time);
        const rawVideo = data.streams.filter(
            (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1
        );

        // Inside the span every track covers: a proxy that stops early has
        // nothing to show at the instant the master is sampled, and an empty
        // sample says nothing about whether they are one picture.
        const starts = videoTracks.map((t) => t.startTime ?? formatStart);
        const ends = rawVideo.map((s, i) => {
            const own = this.streamLength(s);
            return own != null ? starts[i] + own : formatStart + duration;
        });
        // Whole milliseconds on the source timeline, which is what frames are
        // filed under: an instant computed twice must find the same frame.
        const spanStart = Math.round(Math.max(...starts) * 1000);
        const spanEnd = Math.round(Math.min(...ends) * 1000);
        const aligner = instantAligner(
            rawVideo.map((s, i) => {
                const fps =
                    exactFrameRate(s.r_frame_rate) ??
                    exactFrameRate(s.avg_frame_rate);
                return fps ? { start: starts[i], period: 1 / fps } : undefined;
            })
        );
        const aligned = (
            instants: readonly number[],
            taken: ReadonlySet<number> = new Set()
        ) =>
            [...new Set(instants.map((at) => aligner.align(at)))].filter(
                (at) => !taken.has(at)
            );
        const firstLook = aligned(sampleInstants(spanStart, spanEnd));
        if (firstLook.length === 0)
            throw new Error('the video tracks share no stretch of time');

        // Only the MP4 family seeks every stream to its own keyframe. Anywhere
        // else the file is positioned by its first video stream, and a second
        // one starts decoding at whatever keyframe of its own comes next — so a
        // proxy with a longer GOP than its master gave a frame from seconds
        // after the instant asked for, or none, and one picture read as two.
        // Seeking a GOP early and discarding up to the instant makes sure the
        // track has a keyframe behind it; the length of its GOP is the price.
        const seeksPerStream = /\b(mov|mp4)\b/.test(
            data.format.format_name ?? ''
        );
        const leadFor = (track: VideoTrackInfo): number => {
            if (seeksPerStream) return 0;
            return track.gopRegular === true && (track.gopSeconds ?? 0) > 0
                ? Math.min(track.gopSeconds! + 0.5, SAMPLE_LEAD_MAX_SECONDS)
                : SAMPLE_LEAD_UNKNOWN_GOP_SECONDS;
        };

        // Track index → instant (ms) → frame, null where the track had none.
        // An instant absent was never asked, or the deadline cut it off.
        const frames = new Map<number, Map<number, Uint8Array | null>>();
        for (const track of videoTracks) frames.set(track.index, new Map());
        let asked = 0;
        let grabbed = 0;

        /**
         * Take every frame in `wanted` not yet taken, four at a time. False
         * when the deadline stopped any of them.
         */
        const take = async (
            wanted: readonly { track: number; at: number }[]
        ): Promise<boolean> => {
            const seen = new Set<string>();
            const jobs = wanted.filter(({ track, at }) => {
                const key = `${track}@${at}`;
                if (seen.has(key) || frames.get(track)!.has(at)) return false;
                seen.add(key);
                return true;
            });
            let cut = false;
            await runLimited(jobs, 4, async (job) => {
                const left = deadline - Date.now();
                if (left <= 0) {
                    cut = true;
                    return;
                }
                const timeout = Math.min(SAMPLE_GRAB_TIMEOUT_MS, left);
                asked++;
                const frame = await this.grabSampleFrame(
                    filePath,
                    job.track,
                    aligner.seekFor(job.at) - formatStart,
                    leadFor(videoTracks[job.track]),
                    timeout
                );
                // Killed by the deadline is not "no frame there": left unasked,
                // so it can never be read as evidence either way.
                if (frame === undefined && timeout < SAMPLE_GRAB_TIMEOUT_MS) {
                    cut = true;
                    return;
                }
                frames.get(job.track)!.set(job.at, frame ?? null);
                if (frame) grabbed++;
            });
            return !cut;
        };
        const everyTrackAt = (
            instants: readonly number[],
            tracks: readonly number[]
        ) => tracks.flatMap((track) => instants.map((at) => ({ track, at })));

        const allTracks = videoTracks.map((t) => t.index);
        if (!(await take(everyTrackAt(firstLook, allTracks))))
            throw new Error(
                `comparing the tracks took longer than ${ANGLE_DETECTION_BUDGET_MS / 1000} s`
            );
        if (grabbed === 0) throw new Error('no sample frame could be decoded');

        // Only pairs that could be one picture are compared at all.
        const pairs: {
            a: number;
            b: number;
            edges: boolean;
            evidence: PairEvidence;
        }[] = [];
        for (let i = 0; i < videoTracks.length; i++)
            for (let j = i + 1; j < videoTracks.length; j++)
                if (sameAspect(videoTracks[i], videoTracks[j]))
                    pairs.push({
                        a: videoTracks[i].index,
                        b: videoTracks[j].index,
                        edges: edgesComparable(
                            videoTracks[i].height,
                            videoTracks[j].height
                        ),
                        evidence: {
                            informative: 0,
                            matched: 0,
                            explained: 0,
                            confirmed: 0,
                            needed: [],
                        },
                    });
        const primary = [...firstLook];
        const neighbours = (at: number) =>
            aligned(recheckInstants(at, spanStart, spanEnd), new Set([at]));
        const judge = () => {
            for (const pair of pairs)
                pair.evidence = comparePair(
                    frames.get(pair.a)!,
                    frames.get(pair.b)!,
                    primary,
                    neighbours,
                    pair.edges
                );
        };
        // Judge, take what the disagreements want looked at again, and judge
        // again, until nothing waits. Every pass takes at least one frame not
        // taken before, so it ends. False when the deadline stopped it.
        const settle = async (): Promise<boolean> => {
            for (;;) {
                judge();
                const wanted = pairs
                    .filter((p) => !provenDifferent(p.evidence))
                    .flatMap((p) =>
                        everyTrackAt(p.evidence.needed, [p.a, p.b])
                    );
                if (wanted.length === 0) return true;
                if (!(await take(wanted))) {
                    judge();
                    return false;
                }
            }
        };

        // Pairs still agreeing are sampled further, a batch at a time, so a
        // pair that disagrees early stops costing frames early. A pair with
        // too few informative instants yet is not settled either way, and is
        // sampled further too.
        const verifying = aligned(
            sampleInstants(spanStart, spanEnd, VERIFY_SAMPLE_COUNT, 0.25),
            new Set(firstLook)
        );
        // A track that gave no frame at the first look is not asked again: no
        // pair of its can ever agree, and sampling it 40 more times only spends
        // the budget the pairs that can are verified with.
        const silent = new Set(
            allTracks.filter(
                (track) => ![...frames.get(track)!.values()].some(Boolean)
            )
        );
        let inTime = await settle();
        let batchesWhole = true;
        while (inTime && verifying.length > 0) {
            const open = pairs.filter(
                (p) =>
                    !provenDifferent(p.evidence) &&
                    !silent.has(p.a) &&
                    !silent.has(p.b)
            );
            if (open.length === 0) break;
            const batch = verifying.splice(0, VERIFY_BATCH);
            const tracks = [...new Set(open.flatMap((p) => [p.a, p.b]))];
            primary.push(...batch);
            if (!(await take(everyTrackAt(batch, tracks)))) {
                batchesWhole = false;
                judge();
                inTime = false;
                break;
            }
            inTime = await settle();
        }
        // A pair is verified when it was compared at every instant there is
        // and every disagreement it showed was re-checked. Short of that the
        // agreement may be real but was not tested as hard as a grouping
        // normally is, and the form says so.
        const sampledAll = verifying.length === 0 && batchesWhole;
        const verifiedPair = (e: PairEvidence) =>
            sampledAll && e.needed.length === 0;
        // Cut short, a pair that agreed everywhere it was compared is grouped,
        // unverified, and the form flags it. One with a disagreement still
        // waiting for its re-check is not: a disagreement nobody could excuse
        // is what a programme feed and its camera look like, and grouping
        // them would at worst drop a camera. It is kept apart, undecided, and
        // the form says so — a ladder on a slow disk offered as two angles
        // costs an encode, not a picture.
        const alike = (e: PairEvidence) =>
            stillAlike(e) ||
            (!verifiedPair(e) &&
                !provenDifferent(e) &&
                e.needed.length === 0 &&
                e.matched >= MIN_INFORMATIVE);
        const undecided = (e: PairEvidence) =>
            !verifiedPair(e) &&
            !provenDifferent(e) &&
            !alike(e) &&
            e.matched >= MIN_INFORMATIVE;

        const evidenceOf = (a: number, b: number): PairEvidence | undefined =>
            pairs.find(
                (p) => (p.a === a && p.b === b) || (p.a === b && p.b === a)
            )?.evidence;
        const groups = groupPictures(videoTracks, (a, b) => {
            const evidence = evidenceOf(a, b);
            return evidence != null && alike(evidence);
        });
        let unverified = false;
        for (const [index, id] of groups) {
            const mates = [...groups]
                .filter(([other, group]) => group === id && other !== index)
                .map(([other]) => evidenceOf(index, other)!);
            const track = videoTracks[index];
            track.pictureGroup = id;
            track.pictureMatches = Math.min(...mates.map((e) => e.matched));
            track.pictureVerified = mates.every(verifiedPair);
            unverified ||= !track.pictureVerified;
        }
        // Undecided pairs the grouping did not join some other way, on both
        // tracks, so the form can say which tracks it could not tell apart.
        for (const p of pairs) {
            if (!undecided(p.evidence)) continue;
            const ga = groups.get(p.a);
            if (ga != null && ga === groups.get(p.b)) continue;
            for (const [self, other] of [
                [p.a, p.b],
                [p.b, p.a],
            ]) {
                const track = videoTracks[self];
                track.pictureUndecided = [
                    ...(track.pictureUndecided ?? []),
                    other,
                ];
            }
            unverified = true;
        }

        for (const p of pairs) {
            const e = p.evidence;
            this.logger.debug(
                `#${p.a} vs #${p.b}: ` +
                    (provenDifferent(e)
                        ? 'two pictures'
                        : undecided(e)
                          ? 'undecided: out of time'
                          : !alike(e)
                            ? 'too little to compare'
                            : verifiedPair(e)
                              ? 'one picture'
                              : 'one picture, unverified') +
                    ` (agreed at ${e.matched} of ${e.informative} instant(s), ` +
                    `${e.explained} disagreement(s) explained)`
            );
        }
        const angles = new Set(
            videoTracks.map((t) => t.pictureGroup ?? t.index)
        ).size;
        this.logger.log(
            `Angle detection: ${videoTracks.length} video track(s) are ${angles} angle(s) ` +
                `(${grabbed}/${asked} frames at ${primary.length} instants` +
                `${unverified ? ', out of time before all were settled' : ''}, ` +
                `${Date.now() - started} ms)`
        );
    }

    /**
     * One sample frame, shrunk to 32x18 greyscale; null when the track had no
     * frame to give at `seek` (seconds from the top of the file); undefined
     * when `timeout` ran out first.
     *
     * An accurate seek, deliberately: a keyframe-only read would compare one
     * track's frame from two seconds ago with another's from now, and a
     * disagreement is re-checked half a second either side, which only an
     * exact instant can answer. `lead` seconds of that are decoded and
     * discarded — see `markPictureGroups` for when a track needs it. Software
     * decode, as the storyboard does: one frame does not repay a GPU's setup.
     */
    private async grabSampleFrame(
        filePath: string,
        videoTrackIndex: number,
        seek: number,
        lead = 0,
        timeout = SAMPLE_GRAB_TIMEOUT_MS
    ): Promise<Uint8Array | null | undefined> {
        const at = Math.max(0, seek);
        // A lead that reaches the top of the file decodes from the top, with
        // no input seek at all. Seeking to 0 is not the same: in Matroska the
        // file is still positioned by the first video stream, and a second one
        // whose only earlier keyframe is the very first waits for its next —
        // so every instant in a long-GOP proxy's first GOP read as the frame
        // after it.
        const from = Math.max(0, at - lead);
        // Output timestamps count from the input seek, so the frame at `at` is
        // the one `at - from` into the output.
        const discard = at - from;
        try {
            const { stdout } = await execFileAsync(
                ffmpegBin(),
                [
                    '-v',
                    'error',
                    '-nostdin',
                    ...(from > 0 ? ['-ss', from.toFixed(3)] : []),
                    '-i',
                    filePath,
                    '-map',
                    `0:v:${videoTrackIndex}`,
                    ...(discard > 0 ? ['-ss', discard.toFixed(3)] : []),
                    '-frames:v',
                    '1',
                    '-vf',
                    `scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:flags=area,format=gray`,
                    '-f',
                    'rawvideo',
                    'pipe:1',
                ],
                { timeout, encoding: 'buffer', maxBuffer: 1024 * 1024 }
            );
            const frame = new Uint8Array(stdout);
            return frame.length === SAMPLE_BYTES ? frame : null;
        } catch (err) {
            return (err as { killed?: boolean }).killed ? undefined : null;
        }
    }

    /**
     * Give every video track the id of its keyframe grid: tracks sharing one
     * cut keyframes at the same instants and run the same length.
     *
     * Asked of every pair of tracks, not only of those detected as one picture:
     * the operator can move a track into another angle, and whether that angle
     * can then be copied as a ladder is this same question.
     *
     * Keyframe flags come off packets, which ffprobe reads without decoding, in
     * the same windows spread through the file that the bitrate sampler uses —
     * a cadence that holds at the head and drifts by the middle is exactly the
     * one a head-only check would miss.
     *
     * Throws past `deadline` (epoch ms), the angle detection's own.
     */
    private async markKeyframeGrids(
        filePath: string,
        data: FfprobeOutput,
        videoTracks: VideoTrackInfo[],
        duration: number,
        deadline: number
    ): Promise<void> {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('no time left to read them');
        const windowSeconds = Math.min(20, duration);
        // On the container's own timeline, where packet timestamps and
        // ffprobe's read-interval starts both live: a recorder's MPEG-TS can
        // start hours in, and windows counted from zero would be read from the
        // file's head and match none of its keyframes. A lone window from the
        // top is still read without a seek, which in MPEG-TS can land a
        // stream past its first keyframe.
        const formatStart = parseStartTime(data.format.start_time);
        const fromZero = this.packetSampleStarts(duration, windowSeconds);
        const windows = fromZero.map((start) => start + formatStart);
        const intervals = this.readIntervalsArg(
            fromZero.length === 1 && fromZero[0] === 0 ? fromZero : windows,
            windowSeconds
        );
        const rawToVideo = new Map<number, number>();
        let vi = 0;
        for (const s of data.streams) {
            if (s.codec_type !== 'video' || s.disposition?.attached_pic === 1)
                continue;
            rawToVideo.set(s.index, vi++);
        }

        const { stdout } = await execFileAsync(
            ffprobeBin(),
            [
                '-v',
                'quiet',
                '-select_streams',
                'v',
                '-print_format',
                'compact=p=0',
                '-read_intervals',
                intervals,
                '-show_entries',
                'packet=stream_index,pts_time,flags',
                filePath,
            ],
            {
                timeout: Math.min(KEYFRAME_READ_TIMEOUT_MS, left),
                maxBuffer: 32 * 1024 * 1024,
            }
        );

        // keyframes[videoIndex][window] = ascending keyframe times.
        const keyframes = new Map<number, number[][]>();
        for (const line of stdout.split('\n')) {
            if (!line) continue;
            const fields = new Map<string, string>();
            for (const pair of line.split('|')) {
                const eq = pair.indexOf('=');
                if (eq > 0) fields.set(pair.slice(0, eq), pair.slice(eq + 1));
            }
            if (!(fields.get('flags') ?? '').includes('K')) continue;
            const video = rawToVideo.get(
                parseInt(fields.get('stream_index') ?? '', 10)
            );
            const pts = parseFloat(fields.get('pts_time') ?? '');
            if (video == null || !Number.isFinite(pts)) continue;
            if (!keyframes.has(video))
                keyframes.set(
                    video,
                    windows.map(() => [])
                );
            // Only inside the window it was read for. ffprobe starts a read at
            // the keyframe before the window, and in MP4 a keyframe earlier
            // still for every stream but the first; filed into the window
            // before, that run-in made two tracks cut alike count unequal.
            const w = this.sampleIndexFor(pts, windows);
            if (
                pts < windows[w] - KEYFRAME_TOLERANCE_SECONDS ||
                pts > windows[w] + windowSeconds + KEYFRAME_TOLERANCE_SECONDS
            )
                continue;
            keyframes.get(video)![w].push(pts);
        }
        // Each keyframe once. On a source under about 80 s the windows overlap
        // and ffprobe reads the overlap twice; where its seek lands one stream
        // a keyframe earlier than another, that stream's repeat falls into the
        // window before, and two tracks cut identically compared unequal.
        for (const perWindow of keyframes.values())
            for (let w = 0; w < perWindow.length; w++)
                perWindow[w] = [...new Set(perWindow[w])].sort((x, y) => x - y);

        // Compared window by window, so the gap between two windows is never
        // read as a stretch with no keyframes in it. A window too short to hold
        // two keyframes of either track says nothing and is skipped; a pair
        // with no window that says anything is not aligned.
        //
        // And the same length: a rung that stops early leaves a player that
        // stepped onto it with nothing to play, however well its keyframes
        // line up while it lasts. A track whose length the container does not
        // state is not refused for it — the keyframe windows still have to
        // agree, and the last one sits near the end of the file.
        const lengths = new Map<number, number>();
        for (const s of data.streams) {
            const video = rawToVideo.get(s.index);
            const own = this.streamLength(s);
            if (video != null && own != null) lengths.set(video, own);
        }
        const aligned = (a: number, b: number): boolean => {
            const la = lengths.get(a);
            const lb = lengths.get(b);
            if (la != null && lb != null && Math.abs(la - lb) > LENGTH_TOLERANCE_SECONDS)
                return false;
            const ka = keyframes.get(a);
            const kb = keyframes.get(b);
            if (!ka || !kb) return false;
            let conclusive = 0;
            for (let w = 0; w < windows.length; w++) {
                if (ka[w].length < 2 || kb[w].length < 2) continue;
                conclusive++;
                if (
                    !keyframesAligned(ka[w], kb[w], KEYFRAME_TOLERANCE_SECONDS)
                )
                    return false;
            }
            return conclusive > 0;
        };

        const grids = keyframeGrids(
            videoTracks.map((t) => t.index),
            aligned
        );
        for (const track of videoTracks)
            track.keyframeGrid = grids.get(track.index);
    }

    /**
     * A video track's keyframe cadence, or null when it cannot be established.
     *
     * Measures *every* interval in the sampled window rather than the first
     * two. A source that opens with a keyframe pair and then cuts them wherever
     * the picture changes would otherwise report a tidy GOP it does not keep,
     * and copy mode would be allowed on the strength of it — which is precisely
     * the case that produces segments of the wrong length.
     *
     * Two hundred frames is a window, not the file: at 30 fps and a two-second
     * GOP that is three or four intervals, enough to catch an irregular source
     * without decoding minutes of video at ingest. The frames trailing the last
     * keyframe are a partial GOP and are not an interval, so they are ignored.
     */
    async probeGopInfo(
        filePath: string,
        videoTrackIndex: number,
        frameRate: number
    ): Promise<GopInfo | null> {
        if (!(frameRate > 0)) return null;
        try {
            const { stdout } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'error',
                    '-select_streams',
                    `v:${videoTrackIndex}`,
                    '-show_frames',
                    '-show_entries',
                    'frame=pict_type',
                    '-of',
                    'csv=p=0',
                    '-read_intervals',
                    '%+#200',
                    filePath,
                ],
                { timeout: 60000 }
            );

            // The pict_type is the first CSV field, not the whole line:
            // ffprobe appends any side data to the same row, so a keyframe
            // carrying an SEI message arrives as
            // "I,H.26[45] User Data Unregistered SEI message". Comparing the
            // whole line missed those, which read as "one keyframe in the
            // window" and refused copy mode on perfectly ordinary sources.
            const keyframeIndices: number[] = [];
            const frames = stdout.split('\n');
            for (let i = 0; i < frames.length; i++) {
                if (frames[i].split(',')[0].trim() === 'I')
                    keyframeIndices.push(i);
            }
            if (keyframeIndices.length < 2) return null;

            const intervals: number[] = [];
            for (let i = 1; i < keyframeIndices.length; i++) {
                intervals.push(keyframeIndices[i] - keyframeIndices[i - 1]);
            }

            const gopFrames = intervals[0];
            if (gopFrames <= 0) return null;
            return {
                gopFrames,
                gopSeconds: Math.round((gopFrames / frameRate) * 1000) / 1000,
                regular: intervals.every((n) => n === gopFrames),
            };
        } catch {
            this.logger.warn(
                `Could not probe keyframe cadence for video track ${videoTrackIndex}`
            );
            return null;
        }
    }

    private async runFfprobe(filePath: string): Promise<FfprobeOutput> {
        const { stdout } = await execFileAsync(
            ffprobeBin(),
            [
                '-v',
                'quiet',
                '-print_format',
                'json',
                '-show_format',
                '-show_streams',
                '-show_chapters',
                filePath,
            ],
            { timeout: 60000 }
        );
        return JSON.parse(stdout);
    }

    private extractBitrateKbps(stream: FfprobeStream): number {
        if (stream.bit_rate) {
            return Math.round(parseInt(stream.bit_rate, 10) / 1000);
        }
        if (stream.tags?.BPS) {
            return Math.round(parseInt(stream.tags.BPS, 10) / 1000);
        }
        if (stream.tags?.NUMBER_OF_BYTES && stream.tags?.DURATION) {
            const bytes = parseInt(stream.tags.NUMBER_OF_BYTES, 10);
            const duration = this.parseDurationTag(stream.tags.DURATION);
            if (duration > 0) {
                return Math.round((bytes * 8) / duration / 1000);
            }
        }
        return 0;
    }

    /**
     * When stream-level bitrates are unavailable (common in Matroska),
     * compute actual bitrates by summing packet sizes per stream via ffprobe.
     */
    private async computeBitratesFromPackets(
        filePath: string,
        rawStreams: FfprobeStream[],
        videoTracks: VideoTrackInfo[],
        audioTracks: AudioTrackInfo[],
        duration: number
    ): Promise<void> {
        if (duration <= 0) return;

        this.logger.log(
            'Stream-level bitrates missing, computing from packet data...'
        );

        try {
            // Scanning a multi-GB file to price it is not worth the wait, so
            // this samples. But sampling only the opening prices the programme
            // by its introduction: a broadcast that starts quietly reported
            // four of five audio tracks at 2 kbps, and every suggestion built
            // on those numbers inherited the mistake. Sample at several points
            // instead and keep the loudest, which is the one that describes
            // what the stream actually needs.
            const sampleDuration = Math.min(10, duration);
            const starts = this.packetSampleStarts(duration, sampleDuration);
            const { stdout: packets } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'quiet',
                    '-print_format',
                    'compact=p=0',
                    '-read_intervals',
                    this.readIntervalsArg(starts, sampleDuration),
                    '-show_entries',
                    'packet=stream_index,size,pts_time',
                    filePath,
                ],
                { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }
            );

            // Kept per sample so a quiet stretch cannot drag down a loud one.
            // Each packet carries the timestamp that places it in its sample.
            const bytesPerSample = new Map<number, number[]>();
            // A read starts at the keyframe before its start, so the packets
            // just before one sample can be printed again by the next: each
            // is counted once, by stream and timestamp.
            const counted = new Set<string>();
            for (const line of packets.split('\n')) {
                if (!line) continue;
                // Keyed, because ffprobe prints packet fields in its own order
                // (stream_index, pts_time, size), not the order requested.
                const fields = new Map<string, string>();
                for (const pair of line.split('|')) {
                    const eq = pair.indexOf('=');
                    if (eq > 0)
                        fields.set(pair.slice(0, eq), pair.slice(eq + 1));
                }
                const streamIndex = parseInt(
                    fields.get('stream_index') ?? '',
                    10
                );
                const size = parseInt(fields.get('size') ?? '', 10);
                if (isNaN(streamIndex) || isNaN(size)) continue;
                const ptsTime = fields.get('pts_time') ?? '';
                const pts = parseFloat(ptsTime);
                if (Number.isFinite(pts)) {
                    const key = `${streamIndex}|${ptsTime}`;
                    if (counted.has(key)) continue;
                    counted.add(key);
                }
                if (!bytesPerSample.has(streamIndex)) {
                    bytesPerSample.set(
                        streamIndex,
                        new Array(starts.length).fill(0)
                    );
                }
                const sample = this.sampleIndexFor(pts, starts);
                bytesPerSample.get(streamIndex)![sample] += size;
            }

            const bytesPerStream = new Map<number, number>();
            for (const [streamIndex, samples] of bytesPerSample) {
                bytesPerStream.set(streamIndex, Math.max(...samples));
            }

            const avStreamToType = new Map<
                number,
                { type: 'video' | 'audio'; localIndex: number }
            >();
            let vi = 0;
            let ai = 0;
            for (const s of rawStreams) {
                if (s.codec_type === 'video') {
                    if (s.disposition?.attached_pic === 1) continue;
                    avStreamToType.set(s.index, {
                        type: 'video',
                        localIndex: vi++,
                    });
                } else if (s.codec_type === 'audio') {
                    avStreamToType.set(s.index, {
                        type: 'audio',
                        localIndex: ai++,
                    });
                }
            }

            for (const [streamIndex, totalBytes] of bytesPerStream) {
                const mapping = avStreamToType.get(streamIndex);
                if (!mapping) continue;
                const bitrateKbps = Math.round(
                    (totalBytes * 8) / sampleDuration / 1000
                );
                if (mapping.type === 'video') {
                    const track = videoTracks[mapping.localIndex];
                    if (track && track.bitrateKbps === 0) {
                        track.bitrateKbps = bitrateKbps;
                    }
                } else {
                    const track = audioTracks[mapping.localIndex];
                    if (track && track.bitrateKbps === 0) {
                        track.bitrateKbps = bitrateKbps;
                    }
                }
            }

            this.logger.log(
                `Packet-based bitrate computation complete ` +
                    `(${starts.length} sample(s) of ${sampleDuration.toFixed(1)}s)`
            );
        } catch (err) {
            this.logger.warn(
                `Packet-based bitrate computation failed: ${(err as Error).message}`
            );
        }
    }

    /**
     * Offsets to sample from, in seconds — spread through the file so a quiet
     * opening cannot speak for the whole of it. A file barely longer than one
     * sample has nowhere else to look and keeps the original head-only read.
     */
    private packetSampleStarts(
        duration: number,
        sampleDuration: number
    ): number[] {
        if (duration <= sampleDuration * 2) return [0];
        const latestStart = duration - sampleDuration;
        const starts = [0.1, 0.5, 0.9].map(
            (fraction) =>
                Math.round(
                    Math.max(0, Math.min(latestStart, duration * fraction)) *
                        1000
                ) / 1000
        );
        // Clamping to the last usable start makes samples overlap on shorter
        // files, and ffprobe prints a packet in an overlap once per sample, so
        // a start that would overlap the sample before it is dropped.
        const kept: number[] = [];
        for (const start of starts) {
            const previous = kept[kept.length - 1];
            if (previous === undefined || start >= previous + sampleDuration) {
                kept.push(start);
            }
        }
        return kept;
    }

    /** ffprobe `-read_intervals`: `START%+DURATION`, comma separated. */
    private readIntervalsArg(starts: number[], sampleDuration: number): string {
        // A lone sample from the top keeps the original spelling, so short
        // files issue exactly the request they always did.
        if (starts.length === 1 && starts[0] === 0)
            return `%+${sampleDuration}`;
        return starts.map((s) => `${s}%+${sampleDuration}`).join(',');
    }

    /**
     * Which sample a packet belongs to: the last one starting at or before its
     * timestamp. Packets without a usable timestamp fall to the first sample
     * rather than being discarded.
     */
    private sampleIndexFor(pts: number, starts: number[]): number {
        if (!Number.isFinite(pts)) return 0;
        let index = 0;
        for (let i = 0; i < starts.length; i++) {
            if (pts >= starts[i]) index = i;
        }
        return index;
    }

    private parseDurationTag(duration: string): number {
        const match = duration.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
        if (!match) return 0;
        return (
            parseInt(match[1], 10) * 3600 +
            parseInt(match[2], 10) * 60 +
            parseFloat(match[3])
        );
    }

    private parseFrameRate(rate: string): number {
        const parts = rate.split('/');
        if (parts.length === 2) {
            const num = parseInt(parts[0], 10);
            const den = parseInt(parts[1], 10);
            if (den > 0) return Math.round((num / den) * 100) / 100;
        }
        const parsed = parseFloat(rate);
        return isNaN(parsed) ? 0 : parsed;
    }
}
