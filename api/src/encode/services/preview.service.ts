import { Injectable, Logger } from '@nestjs/common';
import {
    aacArgs,
    decodeArgs,
    previewVideoArgs,
    USE_YOUR_OWN_FFMPEG,
    type AccelMode,
} from './encoder-selection';
import { acquireEncoderSession } from './encoder-sessions';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { join } from 'path';
import { createReadStream, existsSync } from 'fs';
import { mkdir, rm, writeFile, stat } from 'fs/promises';
import type { ReadStream } from 'fs';
import { SessionService } from './session.service.js';
import type { ProbeResult, AudioTrackInfo } from './probe.service.js';
import { FfmpegService } from './ffmpeg.service.js';
import { ffmpegBin, ffprobeBin } from './ffbin.js';
import { displayDimensionsOf, isAnamorphic } from './aspect.js';
import { defaultAngleTracks } from './picture-groups.js';

const MAX_AUDIO_BITRATE_KBPS = 150;

export interface PreviewAudioTrack {
    index: number;
    streamIndex: number;
    language?: string;
    name?: string;
    bitrateKbps?: number;
    codec?: string;
    isDefault: boolean;
    sampleRate?: number;
    channels?: number;
    /** Where the track begins in the source, which can be well after the picture. */
    startTime?: number;
}

const execFileAsync = promisify(execFile);

/**
 * The audio of a segment the track has not fully reached yet, or null when it
 * has. The player only plays where it holds both picture and sound, so a span
 * with picture alone never plays and a seek into it never lands: the missing
 * part has to be silence rather than nothing.
 */
function lateAudioFilter(
    track: PreviewAudioTrack | undefined,
    start: number,
    segDur: number,
    audioInput: number
): string | null {
    const audioStart = track?.startTime ?? 0;
    if (!track || audioStart - start <= LANDING_TOLERANCE_SECONDS) return null;
    const sampleRate = track.sampleRate ?? 48000;
    if (audioStart >= start + segDur) {
        return (
            `anullsrc=r=${sampleRate}:cl=${track.channels ?? 2}c,` +
            `atrim=duration=${segDur},asetpts=N/SR/TB+${start}/TB[a]`
        );
    }
    const firstPts = Math.round(start * sampleRate);
    return `[${audioInput}:a:${track.streamIndex}]aresample=async=1:first_pts=${firstPts}[a]`;
}

// Codecs that can be remuxed to MPEG-TS for browser MSE playback
const TS_COPY_CODECS = new Set(['h264', 'vp8', 'vp9']);

const SEGMENT_DURATION = 4;
const MAX_PREVIEW_HEIGHT = 480;

interface SegmentBoundary {
    start: number;
    duration: number;
}

interface Rendition {
    /** Type-relative video stream index (for -map 0:v:N), -1 when audioOnly */
    videoIndex: number;
    width: number;
    height: number;
    bitrateKbps: number;
    canCopy: boolean;
    /** Scale filter value for transcode mode (e.g. "480:-2") */
    scaleFilter?: string;
    /** When true, the rendition carries only audio (MP3/FLAC/etc. sources) */
    audioOnly?: boolean;
}

interface PreviewState {
    filePath: string;
    duration: number;
    segmentBoundaries: SegmentBoundary[];
    audioTracks: PreviewAudioTrack[];
    renditions: Rendition[];
    previewDir: string;
    masterPlaylist: string;
    mediaPlaylists: string[];
    /** When set, media playlists are filtered to only include overlapping segments */
    trimSegments?: { inSec: number; outSec: number }[];
    /** Median keyframe spacing of the scanned stream's grid, seconds. */
    keyframeStep?: number;
    /**
     * Measured seek hop per rendition index — see {@link extractSegment}. A
     * rendition learns its hop on its first extraction and every later
     * segment starts exactly on its boundary, first try.
     */
    seekHops: Map<number, number>;
    /**
     * The in-flight learning for a rendition that has no hop yet.
     *
     * Prefetch starts several segments of one rendition at once, so without
     * this they would all find `seekHops` empty, all probe, and the last write
     * would win — and the writers disagree, because the segment holding the
     * file head lands within tolerance and keeps the aimed hop while a real
     * miss corrects it. One learns; the rest wait for it.
     */
    seekHopLearners: Map<number, Promise<number>>;
    /**
     * Per source video track: whether the hardware decodes it. Checked once,
     * on the first transcoded segment, and shared by every later one.
     */
    hardwareDecodes: Map<number, Promise<boolean>>;
}

const MAX_CONCURRENT = 3;

/** Thrown when a measured hop is not trustworthy enough to cache. */
class UnlearnedHop extends Error {}

/** Keeps a seek target strictly past a boundary the landing rule compares ≤. */
const SEEK_AIM_EPSILON_SECONDS = 0.001;

/**
 * How far a measured landing may sit from its boundary and still count as on
 * it. Generous because misses are whole keyframe intervals, and the segment
 * holding the file head is legitimately late by the stream's reorder delay.
 */
const LANDING_TOLERANCE_SECONDS = 0.1;

@Injectable()
export class PreviewService {
    private readonly logger = new Logger(PreviewService.name);
    private readonly workDir =
        process.env.WORK_DIR || join(process.cwd(), 'work');
    private readonly states = new Map<string, PreviewState>();
    private readonly pending = new Map<string, Promise<string>>();
    /** Builds in progress, so concurrent requests share one keyframe scan. */
    private readonly building = new Map<string, Promise<void>>();
    // Concurrency limiter for FFmpeg processes
    private activeCount = 0;
    private readonly waitQueue: Array<() => void> = [];

    constructor(
        private readonly sessionService: SessionService,
        private readonly ffmpegService: FfmpegService
    ) {}

    async init(sessionId: string): Promise<void> {
        const session = this.sessionService.get(sessionId);
        if (!session?.filePath || !session.probeResult) {
            this.logger.warn(
                `Cannot init preview for ${sessionId}: no file or probe`
            );
            return;
        }

        const { filePath, probeResult } = session;
        // Under the session's work directory, never beside the source file:
        // a shared folder like ~/Downloads would share one cache across every
        // session and file previewed from it, serving stale segments by index.
        const previewDir = join(this.workDir, sessionId, 'preview');
        await mkdir(previewDir, { recursive: true });

        const duration = probeResult.format.duration;
        const audioTracks = this.selectAudioTracks(probeResult);

        // Build renditions from available video tracks, or a single
        // audio-only rendition when the source has no video tracks.
        let renditions = this.buildRenditions(probeResult);
        if (renditions.length === 0) {
            if (audioTracks.length === 0) {
                this.logger.warn(
                    `No suitable video renditions for ${sessionId}`
                );
                return;
            }
            renditions = [
                {
                    videoIndex: -1,
                    width: 0,
                    height: 0,
                    bitrateKbps: 128,
                    canCopy: false,
                    audioOnly: true,
                },
            ];
        }

        // Keyframe scan for copy-mode renditions (skipped for audio-only)
        const copyRendition = renditions.find((r) => r.canCopy);
        const scan = copyRendition
            ? await this.scanKeyframes(
                  sessionId,
                  filePath,
                  copyRendition.videoIndex,
                  duration
              )
            : { boundaries: [], keyframeStep: undefined };
        const boundaries = scan.boundaries;
        if (copyRendition && boundaries.length > 0) {
            renditions = await this.alignRenditions(
                sessionId,
                filePath,
                renditions,
                copyRendition,
                boundaries
            );
        }

        // Generate playlists
        const mediaPlaylists = renditions.map((_, i) =>
            this.generateMediaPlaylist(boundaries, duration, i)
        );
        const masterPlaylist = this.generateMasterPlaylist(renditions);

        this.states.set(sessionId, {
            filePath,
            duration,
            segmentBoundaries: boundaries,
            audioTracks,
            renditions,
            previewDir,
            masterPlaylist,
            mediaPlaylists,
            keyframeStep: scan.keyframeStep,
            seekHops: new Map(),
            seekHopLearners: new Map(),
            hardwareDecodes: new Map(),
        });

        const renditionSummary = renditions
            .map((r) =>
                r.audioOnly
                    ? 'audio-only(aac)'
                    : `${r.width}x${r.height}(${r.canCopy ? 'copy' : 'transcode'})`
            )
            .join(', ');
        const audioSummary =
            audioTracks.length > 1
                ? `, ${audioTracks.length} audio track(s) [${audioTracks.map((a) => a.language ?? a.name ?? 'und').join(', ')}]`
                : '';
        this.logger.log(
            `Preview initialized for ${sessionId}: ${renditions.length} rendition(s) [${renditionSummary}]${audioSummary}, ` +
                `${boundaries.length || Math.ceil(duration / SEGMENT_DURATION)} segments`
        );
    }

    isReady(sessionId: string): boolean {
        return this.states.has(sessionId);
    }

    /**
     * Whether the session has a preview, building it first when it can.
     *
     * The state lives in memory and is built when a file is attached, so a
     * session restored after a restart has its file, its probe and its cached
     * segments, but no preview until something builds it again — the player
     * waited on "Coming soon" for good. Cuts the encode was started with are
     * applied again, as they were before the restart.
     */
    async ensureReady(sessionId: string): Promise<boolean> {
        if (this.states.has(sessionId)) return true;
        const session = this.sessionService.get(sessionId);
        if (!session?.filePath || !session.probeResult) return false;

        let build = this.building.get(sessionId);
        if (!build) {
            build = this.init(sessionId).finally(() =>
                this.building.delete(sessionId)
            );
            this.building.set(sessionId, build);
        }
        try {
            await build;
        } catch (err) {
            this.logger.warn(
                `Could not rebuild the preview for ${sessionId}: ${(err as Error).message}`
            );
            return false;
        }

        const trims = session.encodeConfig?.trimSegments;
        if (trims?.length && !this.states.get(sessionId)?.trimSegments) {
            this.setTrimSegments(sessionId, trims);
        }
        return this.states.has(sessionId);
    }

    /** Get available audio tracks for client-side track selector */
    getAudioTracks(sessionId: string): PreviewAudioTrack[] | null {
        const state = this.states.get(sessionId);
        return state ? state.audioTracks : null;
    }

    /** Store trim segments and regenerate filtered media playlists */
    setTrimSegments(
        sessionId: string,
        segments: { inSec: number; outSec: number }[]
    ): void {
        const state = this.states.get(sessionId);
        if (!state) return;

        state.trimSegments = segments;

        // Regenerate media playlists filtered to trim ranges
        state.mediaPlaylists = state.renditions.map((_, i) =>
            this.generateFilteredMediaPlaylist(state, i)
        );

        this.logger.log(
            `Preview playlists filtered to ${segments.length} trim segment(s) for session ${sessionId}`
        );
    }

    /** Get master or media playlist */
    getPlaylist(
        sessionId: string,
        token: string,
        renditionIndex?: number,
        audioTrackIndex?: number
    ): string | null {
        const state = this.states.get(sessionId);
        if (!state) return null;

        let playlist: string;
        if (
            renditionIndex !== undefined &&
            renditionIndex < state.mediaPlaylists.length
        ) {
            playlist = state.mediaPlaylists[renditionIndex];
        } else {
            playlist = state.masterPlaylist;
        }

        // Append token (and audio track for cache isolation) to all URLs
        const audioParam =
            audioTrackIndex !== undefined && state.audioTracks.length > 1
                ? `&audio=${audioTrackIndex}`
                : '';
        return playlist.replace(
            /((?:segment\d+\.ts|r\d+\/playlist\.m3u8))/g,
            `$1?token=${token}${audioParam}`
        );
    }

    /** Get a segment file stream, extracting on demand if not cached */
    async getSegmentStream(
        sessionId: string,
        renditionIndex: number,
        segmentIndex: number,
        audioTrackIndex?: number
    ): Promise<{ stream: ReadStream; size: number } | null> {
        const state = this.states.get(sessionId);
        if (!state) return null;
        if (renditionIndex < 0 || renditionIndex >= state.renditions.length)
            return null;

        const totalSegments =
            state.segmentBoundaries.length > 0
                ? state.segmentBoundaries.length
                : Math.ceil(state.duration / SEGMENT_DURATION);
        if (segmentIndex < 0 || segmentIndex >= totalSegments) return null;

        const ai = audioTrackIndex ?? 0;
        // Cache segments per (rendition, audioTrack) pair when multi-audio
        const cacheDir =
            state.audioTracks.length > 1
                ? `r${renditionIndex}a${ai}`
                : `r${renditionIndex}`;
        const segDir = join(state.previewDir, cacheDir);
        const segPath = join(segDir, `segment${segmentIndex}.ts`);

        // Return cached segment (ignore empty files left by killed FFmpeg processes)
        if (existsSync(segPath)) {
            const s = await stat(segPath);
            if (s.size > 0) {
                return { stream: createReadStream(segPath), size: s.size };
            }
            // Empty file from cancelled extraction — delete and re-extract
            await rm(segPath, { force: true }).catch(() => {});
        }

        // Extract on demand (deduplicate concurrent requests).
        // .catch on the stored promise prevents unhandled rejections
        // when cancelPending kills the process and clears the map.
        const cacheKey = `${sessionId}:${cacheDir}:${segmentIndex}`;
        let promise = this.pending.get(cacheKey);
        if (!promise) {
            promise = this.extractSegment(
                state,
                renditionIndex,
                segmentIndex,
                segPath,
                ai
            );
            promise.catch(() => {}); // prevent unhandled rejection if cancelled
            this.pending.set(cacheKey, promise);
            promise
                .finally(() => this.pending.delete(cacheKey))
                .catch(() => {});
        }

        try {
            await promise;
        } catch (e: any) {
            this.logger.warn(
                `Segment ${cacheDir}/s${segmentIndex} extraction error: ${e.message}`
            );
            return null;
        }

        if (existsSync(segPath)) {
            const s = await stat(segPath);
            if (s.size > 0) {
                this.prefetchSegments(
                    sessionId,
                    state,
                    cacheDir,
                    renditionIndex,
                    segmentIndex + 1,
                    3,
                    ai
                );
                return { stream: createReadStream(segPath), size: s.size };
            }
            this.logger.warn(
                `Segment r${renditionIndex}/s${segmentIndex} produced empty file, deleting`
            );
            await rm(segPath, { force: true }).catch(() => {});
        } else {
            this.logger.warn(
                `Segment r${renditionIndex}/s${segmentIndex} file not found after extraction`
            );
        }

        return null;
    }

    /** Pre-extract upcoming segments in background so they're cached for VHS */
    private prefetchSegments(
        sessionId: string,
        state: PreviewState,
        cacheDir: string,
        renditionIndex: number,
        startIndex: number,
        count: number,
        audioTrackIndex: number
    ): void {
        const totalSegments =
            state.segmentBoundaries.length > 0
                ? state.segmentBoundaries.length
                : Math.ceil(state.duration / SEGMENT_DURATION);

        for (
            let i = startIndex;
            i < startIndex + count && i < totalSegments;
            i++
        ) {
            const segPath = join(state.previewDir, cacheDir, `segment${i}.ts`);
            const cacheKey = `${sessionId}:${cacheDir}:${i}`;

            if (existsSync(segPath) || this.pending.has(cacheKey)) continue;

            const promise = this.extractSegment(
                state,
                renditionIndex,
                i,
                segPath,
                audioTrackIndex
            );
            promise.catch(() => {});
            this.pending.set(cacheKey, promise);
            promise
                .finally(() => this.pending.delete(cacheKey))
                .catch(() => {});
        }
    }

    async destroy(sessionId: string): Promise<void> {
        const state = this.states.get(sessionId);
        if (!state) return;
        this.states.delete(sessionId);
        await rm(state.previewDir, { recursive: true, force: true }).catch(
            () => {}
        );
    }

    // -----------------------------------------------------------------------
    // Private: audio track selection
    // -----------------------------------------------------------------------

    /** Select audio tracks for preview: one per language, or treat each as distinct when no language metadata */
    /** Expose all audio tracks for the preview selector */
    private selectAudioTracks(probe: ProbeResult): PreviewAudioTrack[] {
        return probe.audioTracks.map((t, i) => ({
            index: i,
            streamIndex: t.index,
            language: t.language,
            name: t.name,
            bitrateKbps: t.bitrateKbps,
            codec: t.codec,
            isDefault: i === 0,
            sampleRate: t.sampleRate,
            channels: t.channels,
            startTime: t.startTime,
        }));
    }

    // -----------------------------------------------------------------------
    // Private: rendition building
    // -----------------------------------------------------------------------

    /** Build ABR renditions from available video tracks, capped at MAX_PREVIEW_HEIGHT */
    private buildRenditions(probe: ProbeResult): Rendition[] {
        // One camera's tracks: several tracks are only a quality ladder when
        // they are one picture, and offering two cameras as two qualities made
        // the preview change picture when it changed size.
        const videos = defaultAngleTracks(probe);
        if (videos.length === 0) return [];

        const codec = videos[0].codec.toLowerCase();
        // An anamorphic track is never copied here, however cheap it would be.
        // The trim player is where the user first sees the shape of their
        // source, and a copied preview carries the source's own sample aspect
        // ratio — leaving the picture correct only if the browser honours SAR
        // in MPEG-TS. Transcoding it costs a preview and settles the question.
        const canCopyCodec =
            TS_COPY_CODECS.has(codec) && !videos.some((v) => isAnamorphic(v));

        // A copied preview is cut on one track's keyframes and lasts as long as
        // it does: only the tracks on the first track's keyframe grid (the same
        // keyframes, the same length) can stand in for it.
        const grid = videos[0].keyframeGrid;
        const onGrid =
            grid === undefined
                ? videos
                : videos.filter((v) => v.keyframeGrid === grid);

        if (canCopyCodec && onGrid.length > 1) {
            // Multi-stream file with copy-compatible codec — use existing streams as renditions
            const eligible = onGrid
                .filter((v) => v.height <= MAX_PREVIEW_HEIGHT)
                .sort((a, b) => b.height - a.height); // highest first

            if (eligible.length > 0) {
                return eligible.map((v) => ({
                    videoIndex: v.index,
                    width: v.width,
                    height: v.height,
                    bitrateKbps: v.bitrateKbps,
                    canCopy: true,
                }));
            }

            // All streams > 480p — use the smallest one
            const smallest = [...onGrid].sort((a, b) => a.height - b.height)[0];
            return [
                {
                    videoIndex: smallest.index,
                    width: smallest.width,
                    height: smallest.height,
                    bitrateKbps: smallest.bitrateKbps,
                    canCopy: true,
                },
            ];
        }

        if (canCopyCodec) {
            const v = videos[0];
            if (v.height <= MAX_PREVIEW_HEIGHT) {
                // Source fits within preview height — single copy rendition
                return [
                    {
                        videoIndex: v.index,
                        width: v.width,
                        height: v.height,
                        bitrateKbps: v.bitrateKbps,
                        canCopy: true,
                    },
                ];
            }
            // Source > 480p — fall through to generate multiple transcode renditions
        }

        // Transcode mode (HEVC, ProRes, >480p H.264, anamorphic, …) — 2-3 renditions
        const renditions: Rendition[] = [];
        const v = videos[0];
        // Display dimensions: the preview has to show the picture's real shape,
        // and for an anamorphic source its coded size is not it.
        const display = displayDimensionsOf(v);
        const heights = [480, 360, 240].filter(
            (h) => h <= Math.max(display.height, 240)
        );

        for (const h of heights) {
            const w = Math.round((display.width * h) / display.height / 2) * 2;
            renditions.push({
                videoIndex: v.index,
                width: w,
                height: h,
                bitrateKbps: Math.round(h * 2), // rough estimate
                canCopy: false,
                // Both dimensions stated, never `-2`: that derives the height
                // from the *input's storage* ratio, so `scale=854:-2` on a
                // 720x576 input gives 683, not 480. It only ever worked because
                // `w` came from that same storage ratio.
                scaleFilter: `${w}:${h}`,
            });
        }

        return renditions;
    }

    // -----------------------------------------------------------------------
    // Private: concurrency, keyframe scan, playlists, segment extraction
    // -----------------------------------------------------------------------

    private async acquireSlot(): Promise<void> {
        if (this.activeCount < MAX_CONCURRENT) {
            this.activeCount++;
            return;
        }
        await new Promise<void>((resolve) => this.waitQueue.push(resolve));
        this.activeCount++;
    }

    private releaseSlot(): void {
        this.activeCount--;
        const next = this.waitQueue.shift();
        if (next) next();
    }

    private async scanKeyframes(
        sessionId: string,
        filePath: string,
        videoStreamIndex: number,
        duration: number
    ): Promise<{ boundaries: SegmentBoundary[]; keyframeStep?: number }> {
        try {
            const keyframes = await this.ffmpegService.scanKeyframeGrid(
                filePath,
                videoStreamIndex,
                join(this.workDir, sessionId, 'kfscan')
            );
            let keyframeStep: number | undefined;
            if (keyframes.length >= 2) {
                const gaps = keyframes
                    .slice(1)
                    .map((k, i) => k - keyframes[i])
                    .sort((a, b) => a - b);
                keyframeStep = gaps[Math.floor(gaps.length / 2)];
            }
            return {
                boundaries: this.groupKeyframes(keyframes, duration),
                keyframeStep,
            };
        } catch (e) {
            this.logger.warn(`Keyframe scan failed: ${e}`);
            return { boundaries: [] };
        }
    }

    /**
     * The renditions, with every one that cannot be copied on the reference's
     * segment boundaries switched to transcoding.
     *
     * Every rendition is cut on those boundaries, and a copied segment can only
     * start on its own stream's keyframe. A stream whose keyframes fall
     * elsewhere would start each segment early, by a different amount each
     * time, so a switch to it jumps the picture back and leaves the audio out
     * of step. Transcoded, it is cut exactly on the boundaries instead.
     */
    private async alignRenditions(
        sessionId: string,
        filePath: string,
        renditions: Rendition[],
        reference: Rendition,
        boundaries: SegmentBoundary[]
    ): Promise<Rendition[]> {
        const kept: Rendition[] = [];
        for (const rendition of renditions) {
            if (rendition === reference || !rendition.canCopy) {
                kept.push(rendition);
                continue;
            }
            let keyframes: number[];
            try {
                keyframes = await this.ffmpegService.scanKeyframeGrid(
                    filePath,
                    rendition.videoIndex,
                    join(this.workDir, sessionId, 'kfscan')
                );
            } catch (e) {
                this.logger.warn(
                    `Re-encoding stream ${rendition.videoIndex} for the preview of ${sessionId}: keyframe scan failed (${e})`
                );
                kept.push({ ...rendition, canCopy: false });
                continue;
            }
            const aligned = boundaries.every((b) =>
                keyframes.some(
                    (k) => Math.abs(k - b.start) <= LANDING_TOLERANCE_SECONDS
                )
            );
            if (aligned) {
                kept.push(rendition);
            } else {
                this.logger.warn(
                    `Re-encoding stream ${rendition.videoIndex} (${rendition.width}x${rendition.height}) for the preview ` +
                        `of ${sessionId}: its keyframes are not on the segment boundaries`
                );
                kept.push({ ...rendition, canCopy: false });
            }
        }
        return kept;
    }

    /**
     * Keyframes grouped into preview segments, the way a segment muxer asked
     * for {@link SEGMENT_DURATION} would have cut them: a segment ends at the
     * first keyframe at or past the next whole multiple of the target, so a
     * keyframe that arrives late does not push every later boundary with it.
     *
     * The last segment runs to the source duration — a keyframe grid says
     * where keyframes are, not where the file ends.
     */
    private groupKeyframes(
        keyframes: number[],
        duration: number
    ): SegmentBoundary[] {
        if (keyframes.length === 0) return [];
        const boundaries: SegmentBoundary[] = [];
        let start = keyframes[0];
        for (const keyframe of keyframes.slice(1)) {
            if (keyframe < SEGMENT_DURATION * (boundaries.length + 1)) continue;
            boundaries.push({ start, duration: keyframe - start });
            start = keyframe;
        }
        boundaries.push({ start, duration: Math.max(0, duration - start) });
        return boundaries;
    }

    private generateMasterPlaylist(renditions: Rendition[]): string {
        const lines = ['#EXTM3U'];
        for (let i = 0; i < renditions.length; i++) {
            const r = renditions[i];
            const bandwidth = r.bitrateKbps * 1000;
            if (r.audioOnly) {
                lines.push(
                    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="mp4a.40.2"`,
                    `r${i}/playlist.m3u8`
                );
            } else {
                lines.push(
                    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${r.width}x${r.height}`,
                    `r${i}/playlist.m3u8`
                );
            }
        }
        lines.push('');
        return lines.join('\n');
    }

    private generateMediaPlaylist(
        boundaries: SegmentBoundary[],
        duration: number,
        renditionIndex: number
    ): string {
        const segCount =
            boundaries.length > 0
                ? boundaries.length
                : Math.ceil(duration / SEGMENT_DURATION);

        let maxDuration = SEGMENT_DURATION;
        if (boundaries.length > 0) {
            maxDuration = Math.ceil(
                Math.max(...boundaries.map((b) => b.duration))
            );
        }

        const lines = [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            `#EXT-X-TARGETDURATION:${maxDuration}`,
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD',
        ];

        // No per-segment discontinuities: segments are extracted with -copyts,
        // so consecutive segments share one continuous timestamp domain. A
        // discontinuity here would make the player stitch by EXTINF instead
        // and replay each segment's seek lead-in at every boundary.
        for (let i = 0; i < segCount; i++) {
            const segDur =
                boundaries.length > 0
                    ? boundaries[i].duration
                    : Math.min(
                          SEGMENT_DURATION,
                          duration - i * SEGMENT_DURATION
                      );
            lines.push(`#EXTINF:${segDur.toFixed(3)},`);
            lines.push(`segment${i}.ts`);
        }

        lines.push('#EXT-X-ENDLIST', '');
        return lines.join('\n');
    }

    private generateFilteredMediaPlaylist(
        state: PreviewState,
        renditionIndex: number
    ): string {
        const trims = state.trimSegments;
        if (!trims?.length) {
            return this.generateMediaPlaylist(
                state.segmentBoundaries,
                state.duration,
                renditionIndex
            );
        }

        const boundaries = state.segmentBoundaries;
        const segCount =
            boundaries.length > 0
                ? boundaries.length
                : Math.ceil(state.duration / SEGMENT_DURATION);

        // Find segments that overlap any trim range
        const included: number[] = [];
        for (let i = 0; i < segCount; i++) {
            const segStart =
                boundaries.length > 0
                    ? boundaries[i].start
                    : i * SEGMENT_DURATION;
            const segDur =
                boundaries.length > 0
                    ? boundaries[i].duration
                    : Math.min(
                          SEGMENT_DURATION,
                          state.duration - i * SEGMENT_DURATION
                      );
            const segEnd = segStart + segDur;

            for (const trim of trims) {
                if (segStart < trim.outSec && segEnd > trim.inSec) {
                    included.push(i);
                    break;
                }
            }
        }

        if (included.length === 0) {
            return this.generateMediaPlaylist(
                boundaries,
                state.duration,
                renditionIndex
            );
        }

        // Compute max duration for #EXT-X-TARGETDURATION
        let maxDuration = SEGMENT_DURATION;
        for (const idx of included) {
            const dur =
                boundaries.length > 0
                    ? boundaries[idx].duration
                    : Math.min(
                          SEGMENT_DURATION,
                          state.duration - idx * SEGMENT_DURATION
                      );
            if (dur > maxDuration) maxDuration = dur;
        }

        const lines = [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            `#EXT-X-TARGETDURATION:${Math.ceil(maxDuration)}`,
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD',
        ];

        for (let j = 0; j < included.length; j++) {
            const idx = included[j];
            // Segments carry source timestamps (-copyts): adjacent segments are
            // continuous, so a discontinuity is only real where the trim filter
            // skipped segments and the timeline actually jumps.
            if (j > 0 && idx !== included[j - 1] + 1)
                lines.push('#EXT-X-DISCONTINUITY');
            const segDur =
                boundaries.length > 0
                    ? boundaries[idx].duration
                    : Math.min(
                          SEGMENT_DURATION,
                          state.duration - idx * SEGMENT_DURATION
                      );
            lines.push(`#EXTINF:${segDur.toFixed(3)},`);
            lines.push(`segment${idx}.ts`);
        }

        lines.push('#EXT-X-ENDLIST', '');
        return lines.join('\n');
    }

    private buildSegmentArgs(
        filePath: string,
        start: number,
        segDur: number,
        videoMap: string,
        audioMap: string | null,
        rendition: Rendition,
        accelMode: AccelMode,
        useGpu: boolean,
        /**
         * Where the copy path asks the demuxer to seek — ahead of `start` by
         * the rendition's seek hop, so the landing IS the boundary. See
         * {@link extractSegment}; ignored by the transcode and audio paths,
         * whose accurate seek has no hop.
         */
        copySeekStart = start,
        audioTrack?: PreviewAudioTrack,
        /** The source decodes on the CPU; see {@link hardwareDecodes}. */
        softwareDecode = false
    ): string[] {
        const args: string[] = [];

        // Every segment keeps the source's own timestamps (-copyts, with the
        // mpegts muxer's fixed 1.4 s preload/delay offset zeroed). The media
        // playlists declare no per-segment discontinuities, so this is what
        // stitches independently extracted segments together: content is
        // placed by timestamp, and a segment that starts exactly on its
        // boundary needs no placing at all.
        const TS_OUTPUT = [
            '-copyts',
            '-muxdelay',
            '0',
            '-muxpreload',
            '0',
            '-f',
            'mpegts',
            'pipe:1',
        ];

        if (rendition.audioOnly) {
            args.push(
                '-ss',
                String(start),
                '-t',
                String(segDur),
                '-i',
                filePath,
                '-vn'
            );
            if (audioMap) args.push('-map', audioMap);
            args.push(...aacArgs(), '-b:a', '128k', ...TS_OUTPUT);
            return args;
        }

        // HW accel input flags must come before -i.
        //
        // `-hwaccel_output_format` is not optional here: without it CUDA decodes
        // on the GPU and then hands back software frames, while `scale_cuda`
        // below only accepts frames that stayed on the device. FFmpeg cannot
        // bridge the two and refuses to build the filter graph ("Impossible to
        // convert between the formats supported by the filter ... and
        // auto_scale_0"), so every segment failed over to CPU. Copy-mode
        // renditions never reach the filter, which is why this only showed on
        // sources that have to be transcoded — HEVC and the like.
        args.push(
            ...decodeArgs(accelMode, 'preview', useGpu && !softwareDecode)
        );

        if (rendition.canCopy) {
            // The demuxer lands on the largest keyframe at or before the seek
            // target minus the stream's hop, so the copy path aims past the
            // boundary by that hop, and `-to` (absolute under -copyts) ends
            // the segment exactly where the playlist says it does — the aim
            // must not stretch the tail the way `-t` from the target would.
            //
            // Audio gets the same file as a second input, seeked to the
            // boundary itself: it is transcoded, and a transcode's accurate
            // seek drops everything before its target — fed the video's
            // aimed seek it would start a whole keyframe interval late, an
            // audio hole at the head of every segment that plays as a stall.
            args.push(
                '-ss',
                String(copySeekStart),
                '-i',
                filePath,
                ...(audioMap ? ['-ss', String(start), '-i', filePath] : [])
            );
            const lateAudio = lateAudioFilter(audioTrack, start, segDur, 1);
            if (lateAudio) args.push('-filter_complex', lateAudio);
            args.push('-map', videoMap);
            if (lateAudio) args.push('-map', '[a]');
            else if (audioMap)
                args.push('-map', audioMap.replace(/^0:/, '1:'));
            args.push('-c:v', 'copy', '-to', String(start + segDur));
            if (audioMap) args.push(...aacArgs(), '-b:a', '128k');
            args.push(...TS_OUTPUT);
            return args;
        }

        args.push(
            '-ss',
            String(start),
            '-t',
            String(segDur),
            '-i',
            filePath
        );
        const lateAudio = lateAudioFilter(audioTrack, start, segDur, 0);
        if (lateAudio) args.push('-filter_complex', lateAudio);
        args.push('-map', videoMap);
        if (lateAudio) args.push('-map', '[a]');
        else if (audioMap) args.push('-map', audioMap);

        args.push(
            ...previewVideoArgs(
                accelMode,
                useGpu,
                rendition.scaleFilter,
                softwareDecode
            )
        );

        if (audioMap) args.push(...aacArgs(), '-b:a', '128k');
        args.push(...TS_OUTPUT);

        return args;
    }

    private hardwareDecodes(
        state: PreviewState,
        videoIndex: number
    ): Promise<boolean> {
        let check = state.hardwareDecodes.get(videoIndex);
        if (!check) {
            check = this.ffmpegService
                .decodesTrackOnDevice(state.filePath, videoIndex)
                .then((onDevice) => {
                    if (!onDevice)
                        this.logger.warn(
                            `Preview of ${state.filePath} track ${videoIndex}: ` +
                                `the hardware cannot decode it, decoding in software`
                        );
                    return onDevice;
                });
            state.hardwareDecodes.set(videoIndex, check);
        }
        return check;
    }

    private async extractSegment(
        state: PreviewState,
        renditionIndex: number,
        segmentIndex: number,
        outputPath: string,
        audioTrackIndex?: number
    ): Promise<string> {
        const rendition = state.renditions[renditionIndex];
        const boundary = state.segmentBoundaries[segmentIndex];
        const start = boundary?.start ?? segmentIndex * SEGMENT_DURATION;
        const segDur =
            boundary?.duration ??
            Math.min(SEGMENT_DURATION, state.duration - start);

        // Ensure output directory exists
        await mkdir(join(outputPath, '..'), { recursive: true });

        const videoMap = rendition.audioOnly
            ? ''
            : `0:v:${rendition.videoIndex}`;
        const audioTrack = state.audioTracks[audioTrackIndex ?? 0] ?? null;
        const audioMap = audioTrack ? `0:a:${audioTrack.streamIndex}` : null;

        const accelMode = this.ffmpegService.getAccelMode();
        const useGpu =
            !rendition.canCopy &&
            !rendition.audioOnly &&
            accelMode !== 'cpu' &&
            accelMode !== 'none';

        // A source the hardware cannot decode (interlaced H.264 or MPEG-2 on
        // VideoToolbox) hands the hardware scaler frames in system memory,
        // which it refuses, so every segment would fail. Such a source decodes
        // and scales on the CPU and still encodes on the hardware.
        const softwareDecode =
            useGpu &&
            !(await this.hardwareDecodes(state, rendition.videoIndex));

        this.logger.debug(
            `Segment r${renditionIndex}/s${segmentIndex} (${useGpu ? accelMode : rendition.canCopy ? 'copy' : 'cpu'}${softwareDecode ? ', software decode' : ''})`
        );

        const runOnce = async (copySeekStart: number): Promise<void> => {
            const args = this.buildSegmentArgs(
                state.filePath,
                start,
                segDur,
                videoMap,
                audioMap,
                rendition,
                accelMode,
                useGpu,
                copySeekStart,
                audioTrack ?? undefined,
                softwareDecode
            );
            const timeout = rendition.canCopy ? 30_000 : 120_000;
            const opts = {
                timeout,
                maxBuffer: 50 * 1024 * 1024,
                encoding: 'buffer' as BufferEncoding,
            };

            // No CPU retry: this FFmpeg has no software H.264 encoder to retry
            // with, so one would fail on a missing encoder and report that
            // instead of the hardware error that actually stopped the preview.
            // The session limit that motivated the retry is now kept away by the
            // shared session budget above.
            const result: { stdout: any } = await execFileAsync(
                ffmpegBin(),
                args,
                opts
            ).catch((err: any) => {
                const via = useGpu
                    ? accelMode
                    : rendition.canCopy
                      ? 'stream copy'
                      : 'cpu';
                // The substitution hint belongs to encoder failures: a copied
                // segment never opened an encoder, so a different FFmpeg is not
                // the remedy for whatever stopped it.
                const hint = rendition.canCopy
                    ? ''
                    : `\n\n${USE_YOUR_OWN_FFMPEG}`;
                throw new Error(
                    `Preview segment r${renditionIndex}/s${segmentIndex} failed on ` +
                        `${via}: ${err.message}${hint}`
                );
            });

            // Write segment data ourselves — guaranteed flushed via writeFile
            await writeFile(outputPath, result.stdout);
        };

        // Wait for a concurrency slot
        await this.acquireSlot();

        // Two separate limits. The slot above bounds ffmpeg *processes*, which
        // is about this service's own load. This one bounds hardware encode
        // *sessions*, whose cap belongs to the graphics driver and is shared
        // with the ladder — previews staying under three on their own is no
        // help while a six-rung ladder is running beside them.
        //
        // Only a transcoding segment opens an encoder. Copy mode hands bytes
        // to the muxer and takes no session.
        let releaseEncoderSession: () => void = () => {};

        try {
            if (!rendition.canCopy) {
                releaseEncoderSession = await acquireEncoderSession();
            }

            if (!rendition.canCopy || !state.keyframeStep) {
                await runOnce(start);
                return outputPath;
            }

            // The copy path aims past the boundary by the rendition's seek
            // hop — the demuxer lands on the largest keyframe at or before
            // target minus hop, one keyframe interval for streams other than
            // the file's default and zero for it. A segment that starts a
            // whole GOP before its boundary played as a jump-back at every
            // boundary once the overlap grew past what the player's
            // timestamp handling absorbs. The hop is learned from the first
            // extraction of each rendition and every later segment starts on
            // its boundary, first try.
            const known = state.seekHops.get(renditionIndex);
            if (known !== undefined) {
                await runOnce(start + known + SEEK_AIM_EPSILON_SECONDS);
                return outputPath;
            }

            const learning = state.seekHopLearners.get(renditionIndex);
            if (learning) {
                // Another segment of this rendition is measuring the hop.
                // Waiting costs a slot but saves a probe and a re-extraction,
                // and avoids two learners writing different answers.
                const learned = await learning;
                await runOnce(start + learned + SEEK_AIM_EPSILON_SECONDS);
                return outputPath;
            }

            const learn = (async (): Promise<number> => {
                let hop = state.keyframeStep as number;
                await runOnce(start + hop + SEEK_AIM_EPSILON_SECONDS);

                // No video packet is a miss too: when a segment is one GOP
                // long, landing a GOP late leaves nothing before `-to`, and a
                // hop cached from that ships every segment without a picture.
                const landed = await this.probeFirstVideoPts(outputPath);
                if (
                    landed === null ||
                    Math.abs(landed - start) > LANDING_TOLERANCE_SECONDS
                ) {
                    const corrected =
                        landed === null
                            ? 0
                            : Math.max(0, hop + (start - landed));
                    this.logger.warn(
                        `Segment r${renditionIndex}/s${segmentIndex} ` +
                            (landed === null
                                ? 'has no video'
                                : `landed at ${landed.toFixed(3)}s`) +
                            ` for ${start.toFixed(3)}s — ` +
                            `re-extracting with a ${corrected.toFixed(3)}s seek hop`
                    );
                    await runOnce(start + corrected + SEEK_AIM_EPSILON_SECONDS);
                    hop = corrected;

                    // The correction is checked rather than assumed: a hop is
                    // cached for the session's remaining segments, and one that
                    // is wrong mis-starts every one of them with no further
                    // probe to notice.
                    const after = await this.probeFirstVideoPts(outputPath);
                    if (
                        after === null ||
                        Math.abs(after - start) > LANDING_TOLERANCE_SECONDS
                    ) {
                        this.logger.warn(
                            `Segment r${renditionIndex}/s${segmentIndex} still ` +
                                (after === null
                                    ? 'has no video'
                                    : `landed at ${after.toFixed(3)}s`) +
                                ' — leaving the hop unlearned so the next ' +
                                'segment measures again'
                        );
                        throw new UnlearnedHop();
                    }
                }
                state.seekHops.set(renditionIndex, hop);
                return hop;
            })();

            state.seekHopLearners.set(renditionIndex, learn);
            try {
                await learn;
            } catch (e) {
                // An unlearned hop is not a failed segment: the extraction ran
                // and its output is on disk, just not from a hop worth caching.
                if (!(e instanceof UnlearnedHop)) throw e;
            } finally {
                state.seekHopLearners.delete(renditionIndex);
            }
        } catch (e: any) {
            this.logger.error(
                `Segment r${renditionIndex}/s${segmentIndex} failed: ${e.message}`
            );
            throw e;
        } finally {
            releaseEncoderSession();
            this.releaseSlot();
        }

        return outputPath;
    }

    /** First video packet presentation time of a segment, or null. */
    private async probeFirstVideoPts(path: string): Promise<number | null> {
        try {
            const { stdout } = await execFileAsync(ffprobeBin(), [
                '-v',
                'error',
                '-select_streams',
                'v:0',
                '-show_entries',
                'packet=pts_time',
                '-of',
                'csv=p=0',
                '-read_intervals',
                '%+#1',
                path,
            ]);
            const value = parseFloat(String(stdout).trim().split(',')[0]);
            return Number.isFinite(value) ? value : null;
        } catch {
            return null;
        }
    }
}
