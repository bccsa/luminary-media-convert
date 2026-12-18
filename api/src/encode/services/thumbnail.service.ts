import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { promisify } from 'util';
import { ffmpegBin, ffprobeBin } from './ffbin.js';
import { displayDimensionsOf } from './aspect.js';

const execFileAsync = promisify(execFile);

const THUMB_WIDTH = 160;
const INTERVAL_SECONDS = 5;
const COLUMNS = 5;
const ROWS = 5;
const THUMBS_PER_SPRITE = COLUMNS * ROWS;
/** How long each frame lasts in the packing pass; any fixed value will do. */
const PACK_FRAME_SECONDS = 0.04;

/**
 * How long a sampling pass may go without writing a thumbnail before it counts as stuck.
 * The pass is judged on progress, not total time: how fast it walks the source depends
 * on the machine, and a slow one must be allowed to finish, however long that takes.
 */
const STALL_MS = 180_000;

/** Individual thumbs, one per sampled instant, as written at ingest. */
const THUMB_FILE_RE = /^thumb_\d+\.(webp|jpg|jpeg|png)$/;

interface SpriteFormat {
    encoder: string;
    ext: string;
    args: string[];
}

export interface ThumbnailResult {
    vttRelativePath: string;
    /** The source video track the frames were sampled from, when known: which angle the strip shows. */
    trackIndex?: number;
}

/**
 * The source video track the storyboard samples: dense video index plus dims.
 *
 * The dimensions are the track's **display** dimensions, in square pixels —
 * what the thumbnail geometry is a fraction of, not necessarily what the frame
 * is coded at. A 720x576 broadcast carrying 16:9 is 1024x576 of these, and
 * sized from its coded frame the storyboard came out 160x128: a 5:4 squash of a
 * 16:9 picture, faithfully reproduced by every client that renders the cue.
 */
export interface StoryboardTrack {
    index: number;
    width: number;
    height: number;
}

/** A kept range of the source, in source seconds. */
interface KeptRange {
    inSec: number;
    outSec: number;
}

export interface PreviewThumbnails {
    /** WebVTT cue text, thumbnail files referenced by bare filename. */
    vtt: string;
    /** Directory holding the images the VTT refers to. */
    dir: string;
    /**
     * False while the sampling pass is still running: the cues cover only the
     * part of the source sampled so far, and asking again later gets more.
     */
    complete: boolean;
}

/**
 * Which video track the storyboard should sample.
 *
 * FFmpeg's default stream pick is "best", which on a multi-angle file is
 * whichever track it decides is highest quality — in practice it has landed on
 * a 256x144 proxy angle, so the timeline showed a postage stamp of the wrong
 * camera. Choose deliberately instead: the smallest track that is still at
 * least twice the thumbnail width (so the downscale to 160px has something to
 * work with), otherwise the largest track there is. Small first, because the
 * pass decodes the entire file and a 4K angle costs many times a 240p one for
 * frames nobody sees above 160px.
 *
 * The returned `index` is the dense per-type index ProbeService assigns, which
 * is exactly what `-map 0:v:N` wants.
 */
export function selectStoryboardTrack(
    tracks:
        | readonly {
              index: number;
              width?: number;
              height?: number;
              displayWidth?: number;
              displayHeight?: number;
          }[]
        | undefined
): StoryboardTrack | null {
    const usable = (tracks ?? [])
        .filter((t) => (t.width ?? 0) > 0 && (t.height ?? 0) > 0)
        .map((t) => {
            const display = displayDimensionsOf({
                width: t.width as number,
                height: t.height as number,
                displayWidth: t.displayWidth,
                displayHeight: t.displayHeight,
            });
            return {
                track: {
                    index: t.index,
                    width: display.width,
                    height: display.height,
                },
                // Selection compares coded width, deliberately: it asks how
                // much real detail there is to downscale from and how much the
                // decode costs, and both are questions about stored samples.
                // An anamorphic track carries 720 of them however wide it is
                // shown.
                codedWidth: t.width as number,
            };
        });
    if (usable.length === 0) return null;

    const wideEnough = usable.filter((t) => t.codedWidth >= THUMB_WIDTH * 2);
    if (wideEnough.length > 0) {
        return wideEnough.reduce((best, t) =>
            t.codedWidth < best.codedWidth ? t : best
        ).track;
    }
    return usable.reduce((best, t) =>
        t.codedWidth > best.codedWidth ? t : best
    ).track;
}

@Injectable()
export class ThumbnailService {
    private readonly logger = new Logger(ThumbnailService.name);
    private spriteFormat: SpriteFormat | null | undefined = undefined;
    private readonly workDir =
        process.env.WORK_DIR || join(process.cwd(), 'work');
    /** Overridable so tests need not wait minutes for a stall. */
    private readonly stallMs = STALL_MS;
    private readonly progressTickMs = 1000;
    /** In-flight generations keyed by sessionId, so two tabs share one ffmpeg pass. */
    private readonly inFlight = new Map<
        string,
        Promise<ThumbnailResult | null>
    >();
    /** Stops the in-flight generation of a session, for a regenerate to start over. */
    private readonly stops = new Map<string, AbortController>();
    /**
     * A regenerate clearing the old storyboard. A request arriving meanwhile
     * waits for it: otherwise it would serve the old frames as complete, or start
     * a pass of its own into the directory being removed.
     */
    private readonly clearing = new Map<string, Promise<void>>();

    /** Where a session's pre-encode storyboard lives. */
    previewDir(sessionId: string): string {
        return join(this.workDir, sessionId, 'preview-thumbnails');
    }

    /**
     * Drop the source storyboard. Once the encode has produced its own, this one
     * describes material the client no longer looks at, and the session directory
     * is not otherwise pruned until the session is deleted.
     */
    async removePreview(sessionId: string): Promise<void> {
        try {
            await rm(this.previewDir(sessionId), {
                recursive: true,
                force: true,
            });
        } catch (err) {
            this.logger.warn(
                `Could not remove source storyboard for ${sessionId}: ${(err as Error).message}`
            );
        }
    }

    /**
     * Throw the source storyboard away and sample it again: for frames that came
     * out wrong, or a pass that stopped short. A pass still running is stopped
     * and waited for first, or the two would write over each other's frames.
     */
    async regeneratePreview(
        sessionId: string,
        opts: Parameters<ThumbnailService['getOrGeneratePreview']>[1]
    ): Promise<void> {
        this.stops.get(sessionId)?.abort();
        const previous = this.inFlight.get(sessionId);
        const clear = (async () => {
            await previous?.catch(() => null);
            await this.removePreview(sessionId);
        })();
        this.clearing.set(sessionId, clear);
        try {
            await clear;
        } finally {
            this.clearing.delete(sessionId);
        }
        await this.getOrGeneratePreview(sessionId, opts);
    }

    /**
     * Storyboard for the uploaded source, generated before any encode so the trim
     * timeline has frames to show. These are individual thumbnails, one per
     * sampled instant: the delivered output packs a selection of them into
     * sprite sheets at encode time, which is what makes a trimmed encode cost
     * nothing extra — no second decode of the source.
     *
     * Returns null when the source has no usable video, or ffmpeg cannot produce
     * images — the timeline simply goes without.
     */
    async getOrGeneratePreview(
        sessionId: string,
        opts: {
            inputPath: string;
            duration: number;
            trackIndex: number;
            sourceWidth: number;
            sourceHeight: number;
            /**
             * Called as thumbnails land, so a watching client can be told there
             * is more to fetch instead of guessing on a timer; `complete` is
             * true on the one report made after the final VTT is written. Only
             * invoked for a generation this call actually starts — a cache hit
             * has nothing to report.
             */
            onProgress?: (thumbCount: number, complete?: boolean) => void;
        }
    ): Promise<PreviewThumbnails | null> {
        await this.clearing.get(sessionId);
        const dir = this.previewDir(sessionId);
        // generateIndividualThumbs writes into <outputDir>/thumbnails. The
        // finished VTT lands there too — looking for it one level up meant the
        // cache never hit, and every request after the first started another
        // full pass.
        const producedDir = join(dir, 'thumbnails');
        const vttPath = join(producedDir, 'thumbnails.vtt');

        if (existsSync(vttPath)) {
            try {
                return {
                    vtt: await readFile(vttPath, 'utf-8'),
                    dir: producedDir,
                    complete: true,
                };
            } catch (err) {
                this.logger.warn(
                    `Failed to read cached storyboard for ${sessionId}: ${(err as Error).message}. Regenerating.`
                );
            }
        }

        if (!this.inFlight.has(sessionId)) {
            const stop = new AbortController();
            this.stops.set(sessionId, stop);
            const run = this.generateIndividualThumbs({
                signal: stop.signal,
                inputPath: opts.inputPath,
                outputDir: dir,
                duration: opts.duration,
                trackIndex: opts.trackIndex,
                sourceWidth: opts.sourceWidth,
                sourceHeight: opts.sourceHeight,
                onProgress: opts.onProgress,
            })
                .catch((err: Error) => {
                    this.logger.warn(
                        `Storyboard generation failed for ${sessionId}: ${err.message}`
                    );
                    return null;
                })
                .finally(() => {
                    this.inFlight.delete(sessionId);
                    this.stops.delete(sessionId);
                });
            this.inFlight.set(sessionId, run);
        }

        // Deliberately not awaited. Sampling an hour of video takes a while, and
        // waiting for the last frame held the request open for all of it — the
        // timeline stayed empty with nothing to say why. Thumbs are numbered and
        // each covers a fixed span, so the ones already written make a perfectly
        // valid storyboard for the part of the timeline they cover.
        return this.partialPreview(producedDir, opts);
    }

    /** A storyboard for however much of the source has been sampled so far. */
    private async partialPreview(
        producedDir: string,
        opts: { duration: number; sourceWidth: number; sourceHeight: number }
    ): Promise<PreviewThumbnails | null> {
        const thumbs = await this.listThumbFiles(producedDir);
        if (thumbs.length === 0) return null;

        return {
            vtt: this.buildIndividualVtt(
                opts.duration,
                thumbs,
                THUMB_WIDTH,
                this.thumbHeightFor(opts.sourceWidth, opts.sourceHeight)
            ),
            dir: producedDir,
            complete: false,
        };
    }

    /** The individual thumbs on disk, in sampling order. */
    private async listThumbFiles(dir: string): Promise<string[]> {
        try {
            return (await readdir(dir))
                .filter((f) => THUMB_FILE_RE.test(f))
                .sort();
        } catch {
            return []; // Nothing written yet.
        }
    }

    /**
     * Thumbnail height for the source's aspect ratio, kept even for the
     * encoders.
     *
     * Display dimensions, not coded ones — the thumbnail is a picture of the
     * picture. See {@link StoryboardTrack}.
     */
    private thumbHeightFor(
        displayWidth: number,
        displayHeight: number
    ): number {
        return (
            Math.ceil(((THUMB_WIDTH / displayWidth) * displayHeight) / 2) * 2
        );
    }

    private async detectSpriteFormat(): Promise<SpriteFormat | null> {
        if (this.spriteFormat !== undefined) return this.spriteFormat;
        try {
            const { stdout } = await execFileAsync(ffmpegBin(), ['-encoders'], {
                timeout: 10_000,
            });
            if (stdout.includes('libwebp')) {
                this.spriteFormat = {
                    encoder: 'libwebp',
                    ext: 'webp',
                    args: ['-quality', '30', '-compression_level', '6'],
                };
            } else if (/\bmjpeg\b/.test(stdout)) {
                this.spriteFormat = {
                    encoder: 'mjpeg',
                    ext: 'jpg',
                    args: ['-q:v', '8'],
                };
            } else {
                this.spriteFormat = null;
            }
        } catch {
            this.spriteFormat = null;
        }
        if (!this.spriteFormat) {
            this.logger.warn(
                'No suitable image encoder (libwebp/mjpeg) available — thumbnail generation disabled'
            );
        } else {
            this.logger.log(
                `Thumbnail sprite format: ${this.spriteFormat.ext} (${this.spriteFormat.encoder})`
            );
        }
        return this.spriteFormat;
    }

    /**
     * Whether decoding keyframes alone still yields a frame for every sampling
     * interval. `fps=1/N` makes ffmpeg decode the whole stream to keep one frame
     * in N * fps — for HEVC 1080p50 that was measured at 17x slower than
     * decoding keyframes only. When keyframes are never further apart than the
     * interval nothing is lost; with sparser ones thumbnails would repeat, so
     * the full decode stays. Read off the packet flags of the first half minute only — no decoding — and false on
     * anything unexpected.
     */
    private async keyframesDenseEnough(
        inputPath: string,
        trackIndex: number
    ): Promise<boolean> {
        try {
            const { stdout } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'quiet',
                    '-select_streams',
                    `v:${trackIndex}`,
                    '-read_intervals',
                    '%+30',
                    '-show_entries',
                    'packet=pts_time,flags',
                    '-print_format',
                    'compact=p=0',
                    inputPath,
                ],
                { timeout: 30000 }
            );
            const times = stdout
                .split('\n')
                .filter((line) => /\|flags=K/.test(line))
                .map((line) =>
                    parseFloat(/pts_time=([^|]*)/.exec(line)?.[1] ?? '')
                )
                .filter((t) => Number.isFinite(t))
                .sort((a, b) => a - b);
            if (times.length < 3) return false;
            for (let i = 1; i < times.length; i++) {
                if (times[i] - times[i - 1] > INTERVAL_SECONDS) return false;
            }
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Sample the source into individual thumbnails, one every INTERVAL_SECONDS.
     *
     * Deliberately software-decoded on every platform. `-hwaccel videotoolbox`
     * without `-hwaccel_output_format` was measured at 337s against 13.9s in
     * software on the same 55-minute file, for byte-identical images: the filter
     * chain scales in software, so every decoded frame is read back from the GPU
     * at roughly 2ms a frame, and the readback costs far more than the decode
     * saves. Worse, VideoToolbox logged "hardware accelerator failed to decode
     * picture" per frame and still exited 0, so the software-retry guard that
     * used to sit here never fired — a silent failure mode a retry cannot catch.
     * CUDA is unmeasured but is the same class of arrangement, so it goes too.
     */
    async generateIndividualThumbs(opts: {
        inputPath: string;
        outputDir: string;
        duration: number;
        trackIndex: number;
        sourceWidth: number;
        sourceHeight: number;
        /**
         * Reports how many thumbnails exist on disk, whenever that number
         * changes. ffmpeg says nothing useful about its own progress here, so
         * the directory listing is the measurement: it is what the partial VTT
         * is built from, which makes it exactly the signal a client needs to
         * decide there is something new to fetch.
         *
         * `complete` is true exactly once, after the final VTT is on disk. It
         * has to be its own flag: the last watcher tick usually reports the
         * full count already, and a completion report carrying the same number
         * would not read as a change on the other end.
         */
        onProgress?: (thumbCount: number, complete?: boolean) => void;
        /** Decode every frame even when the keyframes look dense enough to skip the rest. */
        fullDecode?: boolean;
        /** Stops the pass, leaving whatever it has written. */
        signal?: AbortSignal;
    }): Promise<ThumbnailResult | null> {
        const format = await this.detectSpriteFormat();
        if (!format) return null;
        if (opts.duration <= 0) return null;

        const thumbHeight = this.thumbHeightFor(
            opts.sourceWidth,
            opts.sourceHeight
        );

        const thumbnailDir = join(opts.outputDir, 'thumbnails');
        await mkdir(thumbnailDir, { recursive: true });

        // %06d, not %03d: an hour of source is 720 thumbs at one per five
        // seconds, and a three-digit counter wraps long before that.
        const thumbPattern = join(thumbnailDir, `thumb_%06d.${format.ext}`);

        const keyframesOnly =
            !opts.fullDecode &&
            (await this.keyframesDenseEnough(opts.inputPath, opts.trackIndex));
        const args = [
            // A second pass writes over the first one's files.
            '-y',
            // Progress lines would pile up in execFile's output buffer over a
            // long pass on a slow machine, and overflowing it kills ffmpeg.
            '-nostats',
            ...(keyframesOnly ? ['-skip_frame', 'nokey'] : []),
            '-i',
            opts.inputPath,
            '-map',
            `0:v:${opts.trackIndex}`,
            '-vf',
            `fps=1/${INTERVAL_SECONDS},scale=${THUMB_WIDTH}:${thumbHeight}`,
            '-c:v',
            format.encoder,
            ...format.args,
            '-an',
            thumbPattern,
        ];

        // Watch the directory fill while ffmpeg runs: the count is both the
        // progress reported to the client and the sign the pass is not stuck.
        // `stopped` exists because the listing is async: a tick can be
        // mid-readdir when the interval is cleared, and reporting a count after
        // the final one below would walk the client's progress backwards.
        let stopped = false;
        // Zero is the state before the pass wrote anything, so it is the one
        // count worth staying quiet about — reporting it would wake a client up
        // to fetch a storyboard that is still empty.
        let reported = 0;
        let lastProgressAt = Date.now();
        const abort = new AbortController();
        const stopPass = () => abort.abort();
        opts.signal?.addEventListener('abort', stopPass);
        const watcher = setInterval(() => {
            void this.listThumbFiles(thumbnailDir)
                .then((files) => {
                    if (stopped) return;
                    if (files.length === reported) {
                        if (Date.now() - lastProgressAt > this.stallMs)
                            abort.abort();
                        return;
                    }
                    reported = files.length;
                    lastProgressAt = Date.now();
                    opts.onProgress?.(reported);
                })
                // A caller's callback throwing is its problem, not a reason to
                // abandon a generation pass that is working.
                .catch(() => {});
        }, this.progressTickMs);

        try {
            await execFileAsync(ffmpegBin(), args, { signal: abort.signal });
        } catch (err) {
            this.logger.warn(
                opts.signal?.aborted
                    ? `FFmpeg thumbnail generation stopped after ${reported} thumbnail(s)`
                    : abort.signal.aborted
                      ? `FFmpeg thumbnail generation stalled: no thumbnail for ${this.stallMs / 1000}s after ${reported}`
                      : `FFmpeg thumbnail generation failed: ${(err as Error).message}`
            );
            return null;
        } finally {
            stopped = true;
            clearInterval(watcher);
            opts.signal?.removeEventListener('abort', stopPass);
        }

        const thumbFiles = await this.listThumbFiles(thumbnailDir);
        // The keyframe flags are read off the container, but the decoder decides
        // what `-skip_frame nokey` drops: it can discard keyframes the container
        // marks (open-GOP recovery points, some encoders' I-frames), and then the
        // pass ends early, short of the source, without an error. Counted rather
        // than predicted, and decoded in full when it falls short.
        if (keyframesOnly && !coversSource(thumbFiles.length, opts.duration)) {
            this.logger.warn(
                `Keyframe-only sampling gave ${thumbFiles.length} thumbnail(s) for ` +
                    `${Math.floor(opts.duration)}s of source; decoding every frame instead`
            );
            return this.generateIndividualThumbs({ ...opts, fullDecode: true });
        }
        if (thumbFiles.length === 0) {
            this.logger.warn('No thumbnails were generated');
            return null;
        }

        // The VTT is the completeness marker: it exists only once the pass has
        // finished, which is what getOrGeneratePreview's cache check and the
        // X-Storyboard-Complete header both read.
        const vttContent = this.buildIndividualVtt(
            opts.duration,
            thumbFiles,
            THUMB_WIDTH,
            thumbHeight
        );
        await writeFile(
            join(thumbnailDir, 'thumbnails.vtt'),
            vttContent,
            'utf-8'
        );

        // The last word on the count, emitted after the VTT is on disk so a
        // client acting on it finds the complete storyboard rather than the
        // partial one the watcher was describing a moment ago.
        try {
            opts.onProgress?.(thumbFiles.length, true);
        } catch {
            // As above: a broken callback does not fail the generation.
        }

        this.logger.log(
            `Generated ${thumbFiles.length} thumbnail(s) from video track ${opts.trackIndex} ` +
                `(${opts.sourceWidth}x${opts.sourceHeight}) for ${Math.floor(opts.duration)}s source`
        );

        return { vttRelativePath: 'thumbnails/thumbnails.vtt' };
    }

    /**
     * Pack the ingest-time thumbs into delivered sprite sheets plus a VTT on the
     * *output* timeline, and write them into the encode's output directory.
     *
     * Nothing is decoded from the source here: the frames already exist from the
     * ingest pass, and a trimmed encode is a matter of choosing which of them to
     * lay out. Returns null when there is nothing to deliver — a source with no
     * usable video, a failed prime, no image encoder. That is not an error: the
     * output simply ships without a storyboard, exactly as before.
     */
    async packForDelivery(opts: {
        sessionId: string;
        inputPath: string;
        outputDir: string;
        sourceDuration: number;
        /** Where the output's t=0 sits in the source: the head the encode seeked past. */
        alignmentOffset?: number;
        trimSegments?: { inSec: number; outSec: number }[];
        videoTracks?: Array<{ index: number; width: number; height: number }>;
    }): Promise<ThumbnailResult | null> {
        const format = await this.detectSpriteFormat();
        if (!format) return null;

        // An encode started while the ingest prime is still running would
        // otherwise pack a half-written set. The wait is bounded by the pass
        // itself and is visible to the user as the thumbnail phase.
        const pending = this.inFlight.get(opts.sessionId);
        if (pending) {
            try {
                await pending;
            } catch {
                // Its own catch already logged; the listing below decides.
            }
        }

        const track = selectStoryboardTrack(opts.videoTracks);
        const sourceDir = join(this.previewDir(opts.sessionId), 'thumbnails');
        let thumbFiles = await this.listThumbFiles(sourceDir);

        // Sampled again when the cached thumbs do not reach the end of the
        // source. None at all covers both "the prime never ran" and "this
        // session was restored from before individual thumbs existed, so the
        // cache holds sprite_* sheets" — a filename check, no VTT parsing. Too
        // few is a prime that stopped early: killed by its timeout while an
        // encode had every core, or cut short by keyframe-only decoding. Packing
        // that would lay its last frame over the rest of the video, which reads
        // as thumbnails that stop partway.
        if (!coversSource(thumbFiles.length, opts.sourceDuration)) {
            if (!track || opts.sourceDuration <= 0) {
                this.logger.warn(
                    `No thumbnails to pack for ${opts.sessionId} and no usable video track to regenerate from`
                );
                return null;
            }
            this.logger.log(
                thumbFiles.length === 0
                    ? `No individual thumbnails cached for ${opts.sessionId} — regenerating before packing`
                    : `Only ${thumbFiles.length} thumbnail(s) cached for ${opts.sessionId}, short of ` +
                          `${Math.floor(opts.sourceDuration)}s of source — regenerating before packing`
            );
            await rm(this.previewDir(opts.sessionId), {
                recursive: true,
                force: true,
            });
            const regenerated = await this.generateIndividualThumbs({
                inputPath: opts.inputPath,
                outputDir: this.previewDir(opts.sessionId),
                duration: opts.sourceDuration,
                trackIndex: track.index,
                sourceWidth: track.width,
                sourceHeight: track.height,
            });
            if (!regenerated) return null;
            thumbFiles = await this.listThumbFiles(sourceDir);
            // Better no storyboard than one whose frames stop partway.
            if (!coversSource(thumbFiles.length, opts.sourceDuration)) {
                this.logger.warn(
                    `Thumbnails for ${opts.sessionId} still cover only ${thumbFiles.length} of ` +
                        `${Math.floor(opts.sourceDuration)}s at ${INTERVAL_SECONDS}s each — shipping no storyboard`
                );
                return null;
            }
        }

        if (!track) {
            // The dims decide the VTT geometry, and guessing them puts the
            // client's crop rectangles in the wrong place — better no storyboard
            // than a misaligned one.
            this.logger.warn(
                `Cannot pack thumbnails for ${opts.sessionId}: no usable video track dimensions`
            );
            return null;
        }
        return this.packStrip({
            sessionId: opts.sessionId,
            format,
            sourceDir,
            thumbFiles,
            track,
            sourceDuration: opts.sourceDuration,
            alignmentOffset: opts.alignmentOffset,
            trimSegments: opts.trimSegments,
            thumbnailDir: join(opts.outputDir, 'thumbnails'),
            vttRelativePath: 'thumbnails/thumbnails.vtt',
        });
    }

    /**
     * A strip for one more camera angle, sampled from `track` now: the upload
     * samples the default angle only. Packed into `thumbnails/<groupId>/`, and
     * null when there is nothing to deliver, as for the default strip.
     */
    async packAngleForDelivery(opts: {
        sessionId: string;
        inputPath: string;
        outputDir: string;
        sourceDuration: number;
        alignmentOffset?: number;
        trimSegments?: { inSec: number; outSec: number }[];
        track: StoryboardTrack;
        /** The angle's `GROUP-ID`, which is safe as a folder name. */
        groupId: string;
    }): Promise<ThumbnailResult | null> {
        const format = await this.detectSpriteFormat();
        if (!format || opts.sourceDuration <= 0) return null;

        const sampleDir = join(
            this.workDir,
            opts.sessionId,
            'angle-thumbnails',
            String(opts.track.index)
        );
        await rm(sampleDir, { recursive: true, force: true });
        try {
            const sampled = await this.generateIndividualThumbs({
                inputPath: opts.inputPath,
                outputDir: sampleDir,
                duration: opts.sourceDuration,
                trackIndex: opts.track.index,
                sourceWidth: opts.track.width,
                sourceHeight: opts.track.height,
            });
            if (!sampled) return null;
            const sourceDir = join(sampleDir, 'thumbnails');
            const thumbFiles = await this.listThumbFiles(sourceDir);
            // Better no strip than one whose frames stop partway.
            if (!coversSource(thumbFiles.length, opts.sourceDuration)) {
                this.logger.warn(
                    `Thumbnails for ${opts.sessionId} angle ${opts.groupId} cover only ` +
                        `${thumbFiles.length} of ${Math.floor(opts.sourceDuration)}s — shipping no strip for it`
                );
                return null;
            }
            return await this.packStrip({
                sessionId: opts.sessionId,
                format,
                sourceDir,
                thumbFiles,
                track: opts.track,
                sourceDuration: opts.sourceDuration,
                alignmentOffset: opts.alignmentOffset,
                trimSegments: opts.trimSegments,
                thumbnailDir: join(opts.outputDir, 'thumbnails', opts.groupId),
                vttRelativePath: `thumbnails/${opts.groupId}/thumbnails.vtt`,
            });
        } finally {
            await rm(sampleDir, { recursive: true, force: true });
        }
    }

    /** Lays `thumbFiles` out as sprite sheets and a VTT on the output timeline. */
    private async packStrip(opts: {
        sessionId: string;
        format: SpriteFormat;
        sourceDir: string;
        thumbFiles: string[];
        track: StoryboardTrack;
        sourceDuration: number;
        alignmentOffset?: number;
        trimSegments?: { inSec: number; outSec: number }[];
        thumbnailDir: string;
        vttRelativePath: string;
    }): Promise<ThumbnailResult | null> {
        const { format, sourceDir, thumbFiles, track, thumbnailDir } = opts;
        const thumbHeight = this.thumbHeightFor(track.width, track.height);

        const ranges = encodedRanges(
            opts.trimSegments ?? [],
            opts.alignmentOffset ?? 0,
            opts.sourceDuration
        );
        const outDuration = ranges.reduce(
            (sum, r) => sum + (r.outSec - r.inSec),
            0
        );
        if (outDuration <= 0) return null;

        const selected = this.selectThumbsForOutput(
            thumbFiles,
            outDuration,
            ranges
        );
        if (selected.length === 0) return null;

        await mkdir(thumbnailDir, { recursive: true });

        // Packed through the concat demuxer rather than a glob or an image2
        // sequence: the selection has gaps (trimmed material) and duplicates (a
        // kept range shorter than the sampling interval reuses a frame), neither
        // of which a numbered-sequence input can express. It also names every
        // file outright, so there is no shell glob to be unavailable on Windows.
        /*
         * Absolute paths, because the concat demuxer resolves relative entries
         * against the *list file's own directory* rather than the process's
         * working directory.
         *
         * `WORK_DIR` defaults to `./work` when the API runs standalone, so every
         * browser-dev session produced entries like
         * `work/<id>/preview-thumbnails/...` inside a list living at
         * `work/<id>/output/thumbnails/`, which ffmpeg dutifully looked for at
         * the two paths concatenated and could not open. It surfaced only as a
         * warning and a session with no sprites — invisible under Electron,
         * which passes an absolute workDir.
         *
         * Each entry carries a `duration`: a still image has no timestamp of its
         * own, and without one every frame after the first two sheets' worth
         * came in with an invalid time and was dropped — silently, ffmpeg still
         * exits 0 — so storyboards stopped about four minutes in.
         */
        const listPath = join(thumbnailDir, 'pack-list.txt');
        await writeFile(
            listPath,
            selected
                .map(
                    (f) =>
                        `file '${concatEscape(resolve(sourceDir, f))}'\nduration ${PACK_FRAME_SECONDS}`
                )
                .join('\n') + '\n',
            'utf-8'
        );

        const spritePattern = join(thumbnailDir, `sprite_%03d.${format.ext}`);
        try {
            await execFileAsync(
                ffmpegBin(),
                [
                    '-f',
                    'concat',
                    '-safe',
                    '0',
                    '-i',
                    listPath,
                    '-vf',
                    `tile=${COLUMNS}x${ROWS}`,
                    '-c:v',
                    format.encoder,
                    ...format.args,
                    '-an',
                    spritePattern,
                ],
                // Fixed budget: this only ever re-encodes a few hundred 160px
                // images, with no source decode in sight.
                { timeout: 60_000 }
            );
        } catch (err) {
            this.logger.warn(
                `Thumbnail packing failed for ${opts.sessionId}: ${(err as Error).message}`
            );
            return null;
        } finally {
            await rm(listPath, { force: true });
        }

        const spriteFiles = (await readdir(thumbnailDir))
            .filter(
                (f) => f.startsWith('sprite_') && f.endsWith(`.${format.ext}`)
            )
            .sort();
        if (spriteFiles.length === 0) {
            this.logger.warn(
                `No sprite sheets were produced for ${opts.sessionId}`
            );
            return null;
        }
        // Better no storyboard than one that stops partway: ffmpeg can drop
        // frames and still succeed.
        const expectedSprites = Math.ceil(selected.length / THUMBS_PER_SPRITE);
        if (spriteFiles.length < expectedSprites) {
            this.logger.warn(
                `Only ${spriteFiles.length} of ${expectedSprites} sprite sheet(s) were produced for ` +
                    `${opts.sessionId} — shipping no storyboard`
            );
            await rm(thumbnailDir, { recursive: true, force: true });
            return null;
        }

        // The packed thumbs are a uniform grid on the output timeline, which is
        // exactly the shape buildVtt already assumes.
        const vttContent = this.buildVtt(
            outDuration,
            spriteFiles,
            THUMB_WIDTH,
            thumbHeight
        );
        await writeFile(
            join(thumbnailDir, 'thumbnails.vtt'),
            vttContent,
            'utf-8'
        );

        this.logger.log(
            `Packed ${selected.length} thumbnail(s) into ${spriteFiles.length} sprite sheet(s) ` +
                `for ${Math.floor(outDuration)}s of output`
        );

        return {
            vttRelativePath: opts.vttRelativePath,
            trackIndex: track.index,
        };
    }

    /**
     * One source thumbnail per output cue.
     *
     * Chosen on the output grid rather than by filtering the source grid: the
     * output VTT has to have a cue for every five seconds of programme, and a
     * kept range shorter than the sampling interval contains no sampled instant
     * at all — filtering would silently drop it.
     *
     * The clamp is the part that matters. `floor(tSrc / 5)` alone can name a
     * thumb sampled up to five seconds *before* the cut-in, which is material
     * the user deleted; bounding the index by the kept range it falls in makes
     * that impossible. A range too short to contain a sample instant has its
     * bounds cross, and the cut-in side wins: a frame from just inside the
     * neighbouring bucket is a small inaccuracy, a frame from deleted material
     * is a bug.
     */
    private selectThumbsForOutput(
        thumbFiles: string[],
        outDuration: number,
        ranges: KeptRange[]
    ): string[] {
        const selected: string[] = [];
        const cues = Math.ceil(outDuration / INTERVAL_SECONDS);

        for (let j = 0; j < cues; j++) {
            // The cue midpoint, so a frame is picked from the middle of what the
            // cue covers rather than from its very edge.
            const tOut = Math.min(
                j * INTERVAL_SECONDS + INTERVAL_SECONDS / 2,
                Math.max(0, outDuration - 0.001)
            );
            const { tSrc, range } = outputToSource(tOut, ranges);

            let idx = Math.floor(tSrc / INTERVAL_SECONDS);
            if (range) {
                const lo = Math.ceil(range.inSec / INTERVAL_SECONDS);
                const hi = Math.floor(range.outSec / INTERVAL_SECONDS);
                idx = lo > hi ? lo : Math.min(Math.max(idx, lo), hi);
            }
            idx = Math.min(Math.max(idx, 0), thumbFiles.length - 1);

            selected.push(thumbFiles[idx]!);
        }

        return selected;
    }

    /**
     * VTT over individual thumbnails: each cue is a whole image, so the crop
     * rectangle is the full frame. Clients render `#xywh` the same way either
     * way, so nothing downstream has to know which kind of storyboard it has.
     */
    buildIndividualVtt(
        duration: number,
        thumbFiles: string[],
        thumbWidth: number,
        thumbHeight: number
    ): string {
        const total = Math.min(
            Math.ceil(duration / INTERVAL_SECONDS),
            thumbFiles.length
        );
        const lines: string[] = ['WEBVTT', ''];

        for (let i = 0; i < total; i++) {
            const startTime = i * INTERVAL_SECONDS;
            const endTime = Math.min((i + 1) * INTERVAL_SECONDS, duration);

            lines.push(
                `${formatVttTime(startTime)} --> ${formatVttTime(endTime)}`
            );
            lines.push(
                `${thumbFiles[i]}#xywh=0,0,${thumbWidth},${thumbHeight}`
            );
            lines.push('');
        }

        return lines.join('\n');
    }

    buildVtt(
        duration: number,
        spriteFiles: string[],
        thumbWidth: number,
        thumbHeight: number
    ): string {
        const totalThumbs = Math.ceil(duration / INTERVAL_SECONDS);
        const lines: string[] = ['WEBVTT', ''];

        for (let i = 0; i < totalThumbs; i++) {
            const startTime = i * INTERVAL_SECONDS;
            const endTime = Math.min((i + 1) * INTERVAL_SECONDS, duration);

            const spriteIndex = Math.floor(i / THUMBS_PER_SPRITE);
            const posInSprite = i % THUMBS_PER_SPRITE;
            const col = posInSprite % COLUMNS;
            const row = Math.floor(posInSprite / COLUMNS);

            const spriteFile = spriteFiles[spriteIndex];
            if (!spriteFile) break;

            const x = col * thumbWidth;
            const y = row * thumbHeight;

            lines.push(
                `${formatVttTime(startTime)} --> ${formatVttTime(endTime)}`
            );
            lines.push(
                `${spriteFile}#xywh=${x},${y},${thumbWidth},${thumbHeight}`
            );
            lines.push('');
        }

        return lines.join('\n');
    }
}

/**
 * The source ranges the encode actually wrote, in order. The encode seeks past
 * a head of `alignmentOffset` seconds, so each trim's in-point is clamped to it
 * (as the concat list's `inpoint` is), and an untrimmed encode is the one range
 * from the offset to the end.
 */
function encodedRanges(
    trims: readonly KeptRange[],
    alignmentOffset: number,
    sourceDuration: number
): KeptRange[] {
    const kept = trims.length
        ? trims.map((r) => ({
              inSec: Math.max(r.inSec, alignmentOffset),
              outSec: r.outSec,
          }))
        : [{ inSec: alignmentOffset, outSec: sourceDuration }];
    return orderedRanges(kept);
}

// ---------------------------------------------------------------------------
// Source <-> output mapping
//
// A server-side twin of app/src/utils/trimTimeline.ts (ordered/outputToSource).
// The api workspace cannot import from app, and the two have to agree: the
// client draws the trim timeline with that walk, and this one decides which
// frame the delivered storyboard shows for the same instant. Kept deliberately
// line-for-line comparable — change one, change the other.
// ---------------------------------------------------------------------------

/** Ranges sorted, with anything degenerate dropped. */
function orderedRanges(ranges: readonly KeptRange[]): KeptRange[] {
    return ranges
        .filter((r) => r.outSec > r.inSec)
        .slice()
        .sort((a, b) => a.inSec - b.inSec);
}

/**
 * Where an output position sits in the source file, plus the kept range it
 * landed in — the client twin returns only the position, but the packer needs
 * the range to keep its thumb index out of deleted material.
 */
function outputToSource(
    t: number,
    ranges: readonly KeptRange[]
): { tSrc: number; range: KeptRange | null } {
    if (ranges.length === 0) return { tSrc: t, range: null };
    let remaining = Math.max(0, t);
    for (const r of ranges) {
        const length = r.outSec - r.inSec;
        if (remaining < length) return { tSrc: r.inSec + remaining, range: r };
        remaining -= length;
    }
    const last = ranges[ranges.length - 1]!;
    return { tSrc: last.outSec, range: last };
}

/**
 * Escape a path for a concat demuxer `file '...'` line. Paths here are ours and
 * quote-free in practice, but a single quote in a session path would otherwise
 * end the string and hand ffmpeg a filename it cannot open.
 */
/**
 * Whether `count` thumbs, one per INTERVAL_SECONDS, reach the end of the source.
 * One short is allowed: the sampling filter's last frame depends on how the final
 * partial interval rounds, and the cue that would show it can reuse its neighbour.
 */
function coversSource(count: number, durationSeconds: number): boolean {
    return count >= Math.max(1, Math.floor(durationSeconds / INTERVAL_SECONDS));
}

function concatEscape(path: string): string {
    return path.replace(/'/g, `'\\''`);
}

export function formatVttTime(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.round((seconds - Math.floor(seconds)) * 1000);

    return (
        String(h).padStart(2, '0') +
        ':' +
        String(m).padStart(2, '0') +
        ':' +
        String(s).padStart(2, '0') +
        '.' +
        String(ms).padStart(3, '0')
    );
}
