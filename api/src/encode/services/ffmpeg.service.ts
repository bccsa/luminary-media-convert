import {
    Injectable,
    Logger,
    OnModuleInit,
    OnModuleDestroy,
} from '@nestjs/common';
import {
    spawn,
    execFile,
    execFileSync,
    execSync,
    type ChildProcess,
} from 'child_process';
import {
    aacArgs,
    decodeArgs,
    USE_YOUR_OWN_FFMPEG,
    ladderVideoArgs,
    previewVideoArgs,
    scalerExpr,
    type AccelMode,
    AAC_LC_CODEC_ATTRIBUTE,
} from './encoder-selection';
import {
    mergeWaveMasters,
    planLadderWaves,
    waveProgressShares,
    type LadderWave,
} from './ladder-waves';
import { aacCodecAttribute } from './aac-codec-attribute';
import {
    acquireEncoderSessions,
    MAX_HARDWARE_SESSIONS,
} from './encoder-sessions';
import { mkdirSync, existsSync } from 'fs';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { promisify } from 'util';
import type {
    EncodeConfigDto,
    VideoRenditionDto,
    AudioGroupDto,
    TrimSegmentDto,
} from '../dto/encode-config.dto.js';
import dotenv from 'dotenv';
import { ffmpegBin, ffprobeBin, hlsOutputPath } from './ffbin.js';
import { audioCopyBitstreamArgs, probeAudioCodecs } from './audio-copy.js';
import { checkFfmpeg } from './ffmpeg-availability.js';
import { ALIGNMENT_TOLERANCE_SECONDS } from './copy-mode-eligibility.js';
import { angleOf, outputAngles, videoMediaLine } from './output-angles.js';
import type { QuickTrimPlan } from './quick-trim-plan.js';
import {
    runQuickTrim,
    type QuickTrimStreamTarget,
} from './quick-trim-runner.js';
import { FfmpegOutput } from './ffmpeg-output';

const execFileAsync = promisify(execFile);

dotenv.config();

/** Where a continued encode restarts. */
export interface EncodeRestart {
    /** Seconds of output before the restart: segment `startNumber`'s start. */
    fromSec: number;
    startNumber: number;
    /** Ticks per second of the restarted streams; audio's is its sample rate. */
    timescale: number;
}

export interface EncodeOptions {
    sessionId: string;
    inputPath: string;
    outputDir: string;
    encodeConfig: EncodeConfigDto;
    onProgress: (percent: number) => void;
    /**
     * Continue a failed encode: restart at `fromSec` of the output, numbering
     * segments from `startNumber`. A video encode restarts its video there and
     * encodes its audio again from the start; an audio-only one restarts its
     * audio one segment earlier, to warm the encoder up. Honoured by a single
     * run only; see `canResume`.
     */
    resume?: EncodeRestart;
    /**
     * Continue a failed encode run in waves: skip the first `skip` waves,
     * whose output is already in storage, and continue wave `skip` per
     * `resume` (or run it from the start when absent).
     */
    waveResume?: {
        skip: number;
        resume?: EncodeRestart;
    };
    /** Told when a wave of a ladder run in waves has finished. */
    onWaveDone?: (index: number) => Promise<void> | void;
    /**
     * How many encoder sessions the ladder may plan its waves around. Absent
     * means every session; one fewer leaves a session free for a transcoded
     * preview. Must be the value {@link FfmpegService.waveLayout} was given for
     * the same encode.
     */
    sessionCap?: number;
    /**
     * Decode on the CPU and still encode on the hardware. For a source shown
     * turned: FFmpeg turns the picture in the decode, and a hardware decode
     * that keeps its frames on the device skips the turn.
     */
    softwareDecode?: boolean;
}

/**
 * The kept ranges still to encode from `fromSec` of a trimmed output: the
 * output is the ranges laid end to end (each clamped to the alignment, as the
 * concat file writes them), so `fromSec` falls inside one of them, which then
 * starts there, and every range after it follows whole.
 */
export function remainingTrimSegments(
    segments: TrimSegmentDto[],
    alignmentOffset: number,
    fromSec: number
): TrimSegmentDto[] {
    const out: TrimSegmentDto[] = [];
    let elapsed = 0;
    for (const seg of segments) {
        const inSec = Math.max(seg.inSec, alignmentOffset);
        const length = Math.max(0, seg.outSec - inSec);
        if (out.length > 0) {
            out.push({ inSec, outSec: seg.outSec });
        } else if (fromSec < elapsed + length) {
            out.push({
                inSec: inSec + Math.max(0, fromSec - elapsed),
                outSec: seg.outSec,
            });
        }
        elapsed += length;
    }
    return out;
}

/**
 * A continued run's progress, on the whole encode's scale: the share already
 * done, then the run's own 0-100 across the rest. Reported at once, so the bar
 * starts where the earlier run left off rather than at zero.
 */
function continuedProgress(
    onProgress: (percent: number) => void,
    doneFraction: number
): (percent: number) => void {
    const done = Math.min(1, Math.max(0, doneFraction)) * 100;
    if (done === 0) return onProgress;
    onProgress(done);
    return (percent) => onProgress(done + (percent * (100 - done)) / 100);
}

/** One run of ffmpeg in an encode, by the stream directories it writes. */
export interface WaveLayout {
    /** What it calls its master playlist. */
    masterName: string;
    videoStreams: string[];
    audioStreams: string[];
}

/**
 * The container the output's segments arrive in.
 *
 * New encodes are always `'fmp4'` — a source whose streams do not start
 * together is aligned with an input seek rather than escaped into MPEG-TS, so
 * the container is not a property of the input. `'mpegts'` stays in the union
 * because a restored `session.json` has to report what it actually produced.
 */
export type SegmentFormat = 'fmp4' | 'mpegts';

export interface EncodeResult {
    outputDir: string;
    masterPlaylist: string;
    segmentFormat: SegmentFormat;
    /**
     * Source seconds the encode seeked past to bring the streams into line, so
     * the output's t=0 is the source's t=alignmentOffset. Reported because
     * anything describing the output on its own timeline — the waveform sidecar
     * — has to remove the same head, and this is the only place the figure is
     * worked out. 0 on an already-aligned source, and folded into the concat
     * in-points rather than added to them on a trimmed encode.
     */
    alignmentOffset: number;
}

/** Samples in one AAC-LC frame. */
const AAC_FRAME_SAMPLES = 1024;

/**
 * Packets read to find a stream's first keyframe: ten seconds at 60 fps, more
 * than any GOP a recording uses, and still a quick read.
 */
const FIRST_KEYFRAME_PROBE_PACKETS = 600;

/**
 * Where a continued audio-only encode starts reading, in seconds of output, so
 * that its second segment is sample for sample segment K of the failed run.
 *
 * The failed run's frames cover the source in steps of 1024 samples from t=0,
 * and segment K starts on one of them. Starting the warm-up on that same grid,
 * exactly one segment's worth of frames before it, gives frames with the same
 * content and makes the muxer cut the warm-up segment at the boundary. Off the
 * grid, every frame from the join on is shifted by the remainder (up to 21 ms
 * at 48 kHz), heard as a jump.
 *
 * @param fromSec segment K's start, in seconds of output
 * @param sampleRate the audio's sample rate (its track timescale)
 */
export function audioWarmUpStart(
    fromSec: number,
    sampleRate: number,
    segmentDuration: number
): number {
    const frame = AAC_FRAME_SAMPLES / sampleRate;
    const boundary = Math.round(fromSec / frame);
    const warmUp = Math.ceil(segmentDuration / frame);
    return Math.max(0, boundary - warmUp) * frame;
}

// Lives with the binaries so the quick-trim runner, which this file imports,
// can use it too. Re-exported because callers have imported it from here.
export { hlsOutputPath };

// Defined with the encoder tables it selects between. Re-exported because
// callers have always imported it from here.
export type { AccelMode };

/**
 * Whether an ffmpeg failure is the hardware encoder refusing to start, as
 * opposed to a bad source or a bad configuration that CPU would fail on too.
 *
 * Nothing calls this at the moment. It classified failures for a retry on
 * libx264, and this FFmpeg has no software encoder to retry on; the session cap
 * that the retry mostly caught is kept away by the wave planner instead. Kept
 * because the signatures below are the hard part of the fallback chain that will
 * pick the next hardware encoder rather than a software one — but until then, no
 * fallback is wired to it.
 *
 * Matched on what the encoders actually say. NVENC over its session cap:
 * "Could not open encoder before EOF" with `-22 (Invalid argument)`; NVENC/QSV/
 * VideoToolbox init failures name the encoder in the bracketed tag. Deliberately
 * narrow — a retry that swallowed every error would turn one honest failure into
 * two slow ones.
 */
export function isHardwareEncoderFailure(err: unknown): boolean {
    const text = err instanceof Error ? err.message : String(err);
    if (!/h264_(nvenc|qsv|videotoolbox)/.test(text)) return false;
    return (
        /Could not open encoder/i.test(text) ||
        /OpenEncodeSessionEx failed/i.test(text) ||
        /out of memory/i.test(text) ||
        /session limit|too many concurrent|exceeded/i.test(text) ||
        /Error while opening encoder/i.test(text) ||
        /Invalid argument/.test(text)
    );
}

@Injectable()
export class FfmpegService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(FfmpegService.name);
    // 'none' until detection has run: before that nothing is known, and the
    // old default of 'cpu' asserted a software encoder this build does not have.
    private accelMode: AccelMode = 'none';
    /**
     * Why FFmpeg cannot be used here, or null when it can. Set once by
     * {@link onModuleInit}; null before it runs, which is before Nest serves
     * anything.
     */
    private unusableReason: string | null = null;
    private activeProcess: ChildProcess | null = null;
    /**
     * A quick trim runs several ffmpeg children at once through its own job
     * pool, so it cannot use the single slot above. Membership is what
     * {@link killActiveProcess} and {@link onModuleDestroy} kill, and what
     * {@link killQuickTrimJobs} kills when one job of a run has failed.
     */
    private readonly quickTrimProcesses = new Set<ChildProcess>();
    /**
     * A quick trim in flight has been cancelled — set by
     * {@link killActiveProcess}, which kills the jobs running now; this is what
     * stops the *next* ones from starting. Cleared when a run begins.
     */
    private quickTrimCancelled = false;
    private readonly timeoutMs = process.env.FFMPEG_TIMEOUT_MS
        ? parseInt(process.env.FFMPEG_TIMEOUT_MS, 10)
        : 0;
    private readonly threads = process.env.FFMPEG_THREADS
        ? parseInt(process.env.FFMPEG_THREADS, 10)
        : 8;

    async onModuleInit(): Promise<void> {
        /*
         * Is there a usable FFmpeg at all — is it installed, and is it new
         * enough? Asked before the acceleration probes below, which answer a
         * different question: each wraps `execSync` in `try/catch` and falls
         * through to 'cpu', so on a machine with no ffmpeg they report "No GPU
         * found, using CPU encoding" and nothing more until the first encode,
         * several user decisions later.
         */
        const { availability, reason, detail } = await checkFfmpeg();
        this.unusableReason = reason;
        if (reason) {
            this.logger.error(reason);
            // Which options were missing, for us rather than for the user —
            // "too old" alone is not diagnosable when a build fails this
            // check unexpectedly.
            if (detail) this.logger.error(detail);
            // The probes below would only spawn an absent or too-old binary
            // several more times to reach the same conclusion. 'none' rather
            // than 'cpu': there is no binary to have a software encoder in.
            this.accelMode = 'none';
            return;
        }

        this.logger.log(
            `FFmpeg ${availability.ffmpeg.version ?? '(unknown version)'}, ` +
                `ffprobe ${availability.ffprobe.version ?? '(unknown version)'}`
        );

        this.accelMode = this.detectAcceleration();
        switch (this.accelMode) {
            case 'nvidia':
                this.logger.log(
                    'NVIDIA GPU detected, using NVENC acceleration'
                );
                break;
            case 'apple':
                this.logger.log(
                    'Apple Silicon detected, using VideoToolbox acceleration'
                );
                break;
            case 'intel':
                this.logger.log(
                    'Intel Quick Sync detected, using QSV acceleration'
                );
                break;
            default:
                this.logger.log('No GPU found, using CPU encoding');
        }
        this.logger.log(`FFmpeg threads: ${this.threads}`);
    }

    /**
     * Why this machine cannot encode, or null when it can.
     *
     * Read by the endpoints that would otherwise spawn ffmpeg or ffprobe, so a
     * missing or too-old install is refused with something actionable instead of
     * surfacing as an `ENOENT`, or as a mid-encode failure on an unrecognised
     * option, partway through a session.
     *
     * Decided once at startup rather than per request: the probes spawn several
     * processes, and an install does not change under a running app often enough
     * to pay that on every call.
     */
    unavailableReason(): string | null {
        return this.unusableReason;
    }

    async onModuleDestroy(): Promise<void> {
        // Marked cancelled before anything is killed, as a user cancel is.
        // Killing reaches only the processes alive now, so without the flag a
        // quick trim's queued jobs — and any job between two ffmpeg runs —
        // would start new ones on the way out; and the killed bridges would
        // read as a failed quick cut, whose answer is a full re-encode.
        this.quickTrimCancelled = true;
        if (this.quickTrimProcesses.size > 0) {
            this.logger.log(
                `Shutting down: killing ${this.quickTrimProcesses.size} ` +
                    `quick-trim FFmpeg process(es)...`
            );
            const children = [...this.quickTrimProcesses];
            this.killQuickTrimJobs();
            await Promise.all(
                children.map(
                    (child) =>
                        new Promise<void>((resolve) => {
                            const forceKillTimer = setTimeout(() => {
                                if (!child.killed) child.kill('SIGKILL');
                                resolve();
                            }, 5000);
                            child.once('close', () => {
                                clearTimeout(forceKillTimer);
                                resolve();
                            });
                        })
                )
            );
            this.quickTrimProcesses.clear();
        }

        if (this.activeProcess && !this.activeProcess.killed) {
            this.logger.log('Shutting down: killing active FFmpeg process...');
            this.activeProcess.kill('SIGTERM');

            await new Promise<void>((resolve) => {
                const forceKillTimer = setTimeout(() => {
                    if (this.activeProcess && !this.activeProcess.killed) {
                        this.activeProcess.kill('SIGKILL');
                    }
                    resolve();
                }, 5000);

                this.activeProcess?.once('close', () => {
                    clearTimeout(forceKillTimer);
                    resolve();
                });
            });

            this.activeProcess = null;
        }
    }

    private detectAcceleration(): AccelMode {
        // Ordered by how fast the hardware is, not by how likely it is to be
        // present: a machine with a discrete NVIDIA card and an Intel iGPU has
        // both, and NVENC is the better of the two.
        if (this.detectNvidiaGpu()) return 'nvidia';
        if (this.detectAppleGpu()) return 'apple';
        if (this.detectIntelQsv()) return 'intel';

        // The software path is only offered when the binary actually has it.
        // The ffmpeg we ship is LGPL and carries no libx264, so naming it would
        // fail at ffmpeg with "Unknown encoder" — but a user who has pointed
        // the app at their own GPL build does have it, and there is no reason
        // to refuse theirs. Asked of the binary rather than assumed.
        if (this.ffmpegCapabilityList('-encoders').includes('libx264')) {
            this.logger.warn(
                'No hardware encoder found; falling back to libx264 in the ' +
                    'ffmpeg currently in use.'
            );
            return 'cpu';
        }

        // Neither hardware nor software. Said here, once, rather than left to
        // surface as a codec error several screens into a session.
        this.logger.error(
            'No usable encoder found. This ffmpeg has no software H.264 ' +
                'encoder, and no hardware encoder could be used on this ' +
                `machine. ${USE_YOUR_OWN_FFMPEG}`
        );
        return 'none';
    }

    /**
     * Quick Sync, through the oneVPL dispatcher the Windows build links.
     *
     * Windows only: the encoder ships `h264_qsv` there and nowhere else, and on a
     * Mac an Intel iGPU is reached through VideoToolbox instead.
     *
     * Asked of the binary rather than of the machine — there is no `nvidia-smi`
     * equivalent worth shelling out to, and the dispatcher answers the same
     * question by refusing to initialise. All three capabilities are required:
     * the hwaccel to decode onto the GPU, the encoder to write from it, and
     * `vpp_qsv` to scale in between. A build with the encoder but no scaler would
     * pick this path and then fail on every ladder.
     */
    /**
     * One capability listing from the ffmpeg binary (`-hwaccels`, `-encoders`,
     * `-filters`), or '' when it cannot be asked.
     *
     * argv execution, never a shell string. The shell form composed
     * `'<path>' -hwaccels 2>/dev/null`, which is doubly wrong on Windows: cmd.exe
     * does not treat single quotes as quoting (and the packaged path contains
     * spaces), and `/dev/null` is a literal file path there. Every probe threw,
     * every catch fell through — so the packaged Windows app always reported
     * "No GPU found, using CPU encoding", and Quick Sync, which is gated to
     * win32, could never be detected on the only platform it exists for.
     */
    private ffmpegCapabilityList(flag: string): string {
        try {
            return execFileSync(ffmpegBin(), ['-hide_banner', flag], {
                encoding: 'utf-8',
                timeout: 5000,
                stdio: ['ignore', 'pipe', 'ignore'],
            });
        } catch {
            return '';
        }
    }

    private detectIntelQsv(): boolean {
        if (process.platform !== 'win32') return false;
        if (!this.ffmpegCapabilityList('-hwaccels').includes('qsv'))
            return false;
        if (!this.ffmpegCapabilityList('-encoders').includes('h264_qsv'))
            return false;
        return this.ffmpegCapabilityList('-filters').includes('vpp_qsv');
    }

    private detectNvidiaGpu(): boolean {
        // A machine with an NVIDIA card that does not encode on it can only be
        // diagnosed from its log, so the reason is said there. A Mac never has
        // NVENC, and saying so on every launch would only be noise.
        const notUsed = (reason: string) => {
            if (process.platform !== 'darwin')
                this.logger.log(`NVENC not used: ${reason}`);
            return false;
        };
        try {
            execSync('nvidia-smi', { stdio: 'ignore', timeout: 5000 });
        } catch (err) {
            return notUsed(
                `nvidia-smi did not run (${(err as Error).message})`
            );
        }

        const hwaccels = this.ffmpegCapabilityList('-hwaccels');
        if (hwaccels.includes('cuda')) return true;
        const listed = hwaccels
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line && !line.endsWith(':'));
        return notUsed(
            `this ffmpeg has no CUDA hwaccel (it lists: ${listed.join(', ') || 'none'})`
        );
    }

    private detectAppleGpu(): boolean {
        // Every Mac, not only Apple Silicon. VideoToolbox is a framework rather
        // than a hardware API — on a Mac with no hardware encoder it uses
        // Apple's own software H.264 encoder, which `-allow_sw 1` asks for.
        // Gating on arm64 would leave an Intel Mac with nothing to encode with,
        // the build carrying no libx264.
        if (process.platform !== 'darwin') {
            return false;
        }
        if (!this.ffmpegCapabilityList('-hwaccels').includes('videotoolbox'))
            return false;
        if (
            !this.ffmpegCapabilityList('-encoders').includes(
                'h264_videotoolbox'
            )
        )
            return false;
        return this.ffmpegCapabilityList('-filters').includes('scale_vt');
    }

    /**
     * Every keyframe on one video stream, in seconds, ascending.
     *
     * Asked of the segment muxer rather than of ffprobe: a stream copy through
     * `-f segment` can only cut on a keyframe, so a segment time of
     * effectively zero gives every keyframe a segment of its own and the CSV
     * list becomes the grid. It reads the whole stream, which is what makes it
     * a grid rather than the head sample `ProbeService.probeGopInfo` takes.
     *
     * `-avoid_negative_ts disabled` is load-bearing. Any source with B-frames
     * opens on a negative DTS, and the default shifts the entire output
     * timeline forward by that much on the way out — every timestamp in the
     * list then comes back late by the reorder delay (measured: two frames,
     * 67 ms at 30 fps), which is enough to plan a cut inside the wrong GOP.
     *
     * The segment files are waste; `tmpDir` is created and removed here, so
     * the caller only has to name a directory nothing else is using.
     */
    async scanKeyframeGrid(
        inputPath: string,
        videoTrackIndex: number,
        tmpDir: string
    ): Promise<number[]> {
        await mkdir(tmpDir, { recursive: true });
        const csvPath = join(tmpDir, 'keyframes.csv');
        try {
            await execFileAsync(
                ffmpegBin(),
                [
                    '-i',
                    inputPath,
                    '-map',
                    `0:v:${videoTrackIndex}`,
                    '-c:v',
                    'copy',
                    '-an',
                    // -copyts with -avoid_negative_ts disabled: the grid must
                    // be in the source's own presentation clock — the clock
                    // trim cuts, copy-part seeks and bridge trim filters all
                    // use. Without -copyts the segment muxer reports times
                    // short by the container start time (0.06 s on the
                    // reference source), and every planned cut targets a
                    // non-keyframe; without the avoid_negative_ts override a
                    // B-frame source shifts the whole list by its reorder
                    // delay.
                    '-copyts',
                    '-avoid_negative_ts',
                    'disabled',
                    '-f',
                    'segment',
                    '-segment_time',
                    '0.000001',
                    '-segment_list',
                    csvPath,
                    '-segment_list_type',
                    'csv',
                    '-y',
                    join(tmpDir, 'seg%d.ts'),
                ],
                { timeout: 120_000 }
            );

            const csv = await readFile(csvPath, 'utf8');
            const grid: number[] = [];
            for (const line of csv.trim().split('\n')) {
                if (!line) continue;
                const start = parseFloat(line.split(',')[1]);
                if (Number.isFinite(start)) grid.push(start);
            }

            // The segment muxer reports the FIRST row's start as 0 regardless
            // of the stream's real first keyframe (measured: a 0.62 s-start
            // stream lists 0.000000, 1.62, 2.62, …). A phantom keyframe at 0
            // would let the planner aim a copy part at a time the seek can
            // never land on, and every trim touching the head would fall back
            // to precise mode. So ask ffprobe for the first keyframe and trust
            // that instead. Not the first packet: a recording that starts
            // mid-GOP opens on frames that cannot be decoded, and its first
            // keyframe comes later.
            if (grid.length > 0) {
                const firstPts = await this.probeFirstKeyframePts(
                    inputPath,
                    `v:${videoTrackIndex}`
                );
                if (firstPts !== null) grid[0] = firstPts;
            }
            return grid;
        } finally {
            await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    }

    /**
     * Presentation time of a stream's first keyframe, or null when none shows
     * up in its first packets or the probe fails.
     */
    private async probeFirstKeyframePts(
        inputPath: string,
        streamSpecifier: string
    ): Promise<number | null> {
        try {
            const { stdout } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'error',
                    '-select_streams',
                    streamSpecifier,
                    '-show_entries',
                    'packet=pts_time,flags',
                    '-of',
                    'csv=p=0',
                    // Enough packets for a long GOP at a high frame rate.
                    '-read_intervals',
                    `%+#${FIRST_KEYFRAME_PROBE_PACKETS}`,
                    inputPath,
                ],
                { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }
            );
            for (const line of String(stdout).trim().split('\n')) {
                const [pts, flags] = line.split(',');
                if (!flags?.startsWith('K')) continue;
                const value = parseFloat(pts);
                if (Number.isFinite(value)) return value;
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * Probe per-stream start times grouped by codec type.
     */
    private async probeStreamStartTimes(
        inputPath: string
    ): Promise<{ video: number[]; audio: number[] }> {
        try {
            const { stdout } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'error',
                    '-show_entries',
                    'stream=codec_type,start_time',
                    '-of',
                    'json',
                    inputPath,
                ],
                { timeout: 30000 }
            );
            const data = JSON.parse(stdout);
            const video: number[] = [];
            const audio: number[] = [];
            for (const stream of data.streams ?? []) {
                const st = parseFloat(stream.start_time);
                if (stream.codec_type === 'video')
                    video.push(isNaN(st) ? 0 : st);
                else if (stream.codec_type === 'audio')
                    audio.push(isNaN(st) ? 0 : st);
            }
            return { video, audio };
        } catch {
            this.logger.warn('Could not probe stream start times');
            return { video: [], audio: [] };
        }
    }

    /**
     * How far into the source every stream has to be seeked for them all to
     * begin together — 0 when they already do.
     *
     * A container whose audio starts a tenth of a second after its video used
     * to be encoded to MPEG-TS instead of fMP4, on the reasoning that hls.js
     * resynchronises PTS while transmuxing TS and appends fMP4 as it finds it.
     * That made the output's container format a property of whatever file the
     * user happened to hand over, and left the format every other player
     * prefers unavailable to exactly the sources that most needed a well-formed
     * one.
     *
     * Aligning at the input instead costs the head of the programme — at most
     * the spread, typically tens of milliseconds — and settles the question
     * before a single frame is encoded. Only the streams the config actually
     * maps are considered: a track nobody asked for cannot drag the whole
     * encode forward.
     *
     * A probe that came back with nothing returns 0. Refusing to encode over a
     * question ffprobe would not answer is worse than encoding as we always
     * did.
     */
    async computeAlignmentOffset(
        inputPath: string,
        encodeConfig: EncodeConfigDto
    ): Promise<number> {
        const startTimes = await this.probeStreamStartTimes(inputPath);

        const usedStartTimes: number[] = [];
        if (encodeConfig.type === 'video') {
            for (const r of encodeConfig.videoRenditions ?? []) {
                const idx = r.sourceTrackIndex ?? 0;
                if (idx < startTimes.video.length)
                    usedStartTimes.push(startTimes.video[idx]);
            }
        }
        for (const g of encodeConfig.audioGroups ?? []) {
            const idx = g.sourceTrackIndex;
            if (idx < startTimes.audio.length)
                usedStartTimes.push(startTimes.audio[idx]);
        }

        if (usedStartTimes.length < 2) return 0;

        const maxStart = Math.max(...usedStartTimes);
        const minStart = Math.min(...usedStartTimes);
        const spread = maxStart - minStart;

        if (spread < ALIGNMENT_TOLERANCE_SECONDS) {
            this.logger.log(
                `Stream start times aligned (spread ${(spread * 1000).toFixed(0)}ms)`
            );
            return 0;
        }

        this.logger.log(
            `Stream start times differ by ${(spread * 1000).toFixed(0)}ms ` +
                `(min ${minStart.toFixed(3)}s, max ${maxStart.toFixed(3)}s) — ` +
                `aligning all streams to ${maxStart}s with an input seek`
        );
        return maxStart;
    }

    private async probeDuration(inputPath: string): Promise<number> {
        try {
            const { stdout } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'error',
                    '-show_entries',
                    'format=duration',
                    '-of',
                    'csv=p=0',
                    inputPath,
                ],
                { timeout: 30000 }
            );
            const duration = parseFloat(stdout.trim());
            return isNaN(duration) ? 0 : duration;
        } catch {
            this.logger.warn(
                'Could not probe input duration, progress will be unavailable'
            );
            return 0;
        }
    }

    /**
     * One video track's frame rate. Per track, because the GOP is counted in
     * frames: a 25 fps proxy sitting in front of a 30 fps master once set every
     * rendition's GOP from the proxy, and the master's keyframes stopped landing
     * on segment boundaries.
     */
    private async probeFrameRate(
        inputPath: string,
        videoTrackIndex = 0
    ): Promise<number> {
        try {
            const { stdout } = await execFileAsync(
                ffprobeBin(),
                [
                    '-v',
                    'error',
                    '-select_streams',
                    `v:${videoTrackIndex}`,
                    '-show_entries',
                    'stream=r_frame_rate',
                    '-of',
                    'csv=p=0',
                    inputPath,
                ],
                { timeout: 30000 }
            );
            const raw = stdout.trim();
            const parts = raw.split('/');
            if (parts.length === 2) {
                const num = parseFloat(parts[0]);
                const den = parseFloat(parts[1]);
                if (den > 0 && num > 0) return num / den;
            }
            const parsed = parseFloat(raw);
            return parsed > 0 ? parsed : 30;
        } catch {
            this.logger.warn(
                'Could not probe frame rate, defaulting to 30 fps'
            );
            return 30;
        }
    }

    private async buildConcatFile(
        inputPath: string,
        segments: TrimSegmentDto[],
        outputDir: string,
        alignmentOffset = 0,
        fileName = 'concat.txt'
    ): Promise<string> {
        const lines = ['ffconcat version 1.0'];
        /*
         * Absolute, because the concat demuxer resolves relative entries against
         * the *list file's own directory* — not this process's working directory.
         * A relative source would be looked for inside `outputDir` and the trim
         * would fail on a file that is plainly there.
         *
         * The controller already rejects a non-absolute source at ingest, so this
         * is belt and braces — but the sprite packer had exactly this bug (item
         * 39) and was safe by the same kind of distant guarantee right up until
         * it wasn't.
         */
        const absoluteInput = resolve(inputPath);
        for (const seg of segments) {
            // Escape single quotes in path for ffconcat format
            const escapedPath = absoluteInput.replace(/'/g, "'\\''");
            lines.push(`file '${escapedPath}'`);
            // Trimming and aligning are the same operation here, so the
            // alignment is folded into the in-points rather than added as a
            // second seek in front of the concat demuxer — which would shift
            // every kept range, not just the head.
            //
            // Misalignment exists only at the head of the source: past the
            // latest-starting stream's first frame every stream is present, so
            // a range beginning after that point is left exactly where the user
            // put it. Only a range starting inside the head region moves, and
            // it moves by at most the spread — a fraction of a second off the
            // front of that one range, in exchange for all of its streams
            // actually being there.
            lines.push(`inpoint ${Math.max(seg.inSec, alignmentOffset)}`);
            lines.push(`outpoint ${seg.outSec}`);
        }
        const concatPath = join(outputDir, fileName);
        await writeFile(concatPath, lines.join('\n'), 'utf-8');
        return concatPath;
    }

    private bitrateToVbrQuality(bitrateKbps: number): string {
        const q = Math.max(0.1, Math.min(2.0, bitrateKbps / 128));
        return q.toFixed(1);
    }

    private async buildVideoArgs(
        opts: EncodeOptions,
        alignmentOffset = 0,
        wave?: LadderWave
    ): Promise<string[]> {
        const { inputPath, outputDir, encodeConfig } = opts;
        const allRenditions = encodeConfig.videoRenditions!;
        // What this run encodes, which is the whole ladder unless it was split
        // to stay under the session cap.
        const renditions = wave?.renditions ?? allRenditions;
        const audioGroups =
            wave && !wave.includeAudio ? [] : encodeConfig.audioGroups!;
        const segmentDuration = encodeConfig.segmentDuration ?? 6;
        const sourceFrameRate = await this.probeFrameRate(inputPath);
        const gopFrames = Math.round(segmentDuration * sourceFrameRate);
        // Each re-encoded rendition keeps its own source track's rate, so its
        // GOP has to be counted at that rate. Track 0's is the one logged.
        const frameRateByTrack = new Map<number, number>([
            [0, sourceFrameRate],
        ]);
        for (const r of renditions) {
            const track = r.sourceTrackIndex ?? 0;
            if (!r.copyStream && !frameRateByTrack.has(track))
                frameRateByTrack.set(
                    track,
                    await this.probeFrameRate(inputPath, track)
                );
        }
        const trimming = !!encodeConfig.trimSegments?.length;
        // Never alongside copy streams: `canResume` keeps them apart.
        const resume = opts.resume;

        this.logger.log(
            `Source frame rate: ${sourceFrameRate.toFixed(2)} fps, GOP: ${gopFrames} frames (${segmentDuration}s segments)`
        );
        const args: string[] = [];

        const hasReencode = renditions.some((r) => !r.copyStream);

        args.push(
            ...decodeArgs(
                this.accelMode,
                'ladder',
                hasReencode && !opts.softwareDecode
            )
        );

        if (trimming) {
            const concatPath = await this.buildConcatFile(
                inputPath,
                encodeConfig.trimSegments!,
                outputDir,
                alignmentOffset
            );
            // The concat demuxer's inpoint seek is keyframe-granular, and it
            // lands where the file's *default* stream says by DTS — on a
            // multi-stream source each mapped stream can carry up to a GOP of
            // pre-roll before the cut, a different amount per stream. Left in,
            // the muxer clamps those backwards timestamps at every splice and
            // lip-sync slides by the per-stream difference. So every decoded
            // frame is tagged with its concat window (-segment_time_metadata)
            // and the select/aselect=concatdec_select filters below drop the
            // frames outside it — the cut becomes sample-accurate.
            //
            // -copyts is load-bearing: the window metadata is in the concat
            // demuxer's stitched clock, but without it ffmpeg shifts input
            // timestamps to start at zero — by exactly the pre-roll, since the
            // pre-roll holds the earliest packet — and the select filters then
            // cut a window displaced by up to a GOP (verified by frame
            // comparison, not a theory). The stitched clock already starts at
            // zero, so downstream muxing is unaffected.
            const concatInput = (path: string) => [
                '-f',
                'concat',
                '-safe',
                '0',
                '-segment_time_metadata',
                '1',
                '-i',
                path,
            ];
            if (resume) {
                // The video reads only what is left to encode, from the boundary
                // a millisecond early (see the untrimmed case below); the audio
                // reads every kept range again, as an untrimmed continue does.
                const remaining = await this.buildConcatFile(
                    inputPath,
                    remainingTrimSegments(
                        encodeConfig.trimSegments!,
                        alignmentOffset,
                        resume.fromSec - 0.001
                    ),
                    outputDir,
                    0,
                    'concat-resume.txt'
                );
                args.push(...concatInput(remaining));
                if (audioGroups.length > 0)
                    args.push(...concatInput(concatPath));
            } else {
                args.push(...concatInput(concatPath));
            }
            args.push('-copyts');
        } else if (resume) {
            // The video restarts on the segment boundary at `fromSec`, a
            // millisecond early so rounding cannot seek past the frame on it.
            // No earlier: under constant frame rate the gap before that frame
            // is filled with an extra one, and the run comes out a frame long.
            // The forced GOP then puts every later boundary back on the
            // original grid. The audio is read again from the head by a second
            // input: restarting an AAC encoder mid-stream adds priming at the
            // join, which players hear, and audio is cheap to encode again.
            const seek = Math.max(0, alignmentOffset + resume.fromSec - 0.001);
            args.push('-ss', seek.toFixed(6), '-i', inputPath);
            // A wave after the first carries no audio, and needs no second input.
            if (audioGroups.length > 0) {
                args.push(
                    ...(alignmentOffset > 0
                        ? ['-ss', String(alignmentOffset)]
                        : []),
                    '-i',
                    inputPath
                );
            }
        } else if (alignmentOffset > 0) {
            // Input-level, hence in front of `-i`, and not a `-filter_complex`
            // trim: a copy-mode rendition never passes through the filter graph
            // at all, so a filter-level trim would align the re-encoded streams
            // and leave the copied ones exactly as misaligned as they were. An
            // input seek is the only mechanism that reaches every stream.
            //
            // It follows the hwaccel flags because those are input options too,
            // and every input option has to be stated before the input it
            // applies to.
            args.push('-ss', String(alignmentOffset), '-i', inputPath);
        } else {
            args.push('-i', inputPath);
        }
        args.push('-threads', String(this.threads));
        args.push('-progress', 'pipe:2', '-stats_period', '1');

        const reencodeRenditions = renditions.filter((r) => !r.copyStream);
        const copyRenditions = renditions.filter((r) => r.copyStream);

        if (reencodeRenditions.length > 0) {
            const reencodeByTrack = new Map<
                number,
                { rendition: VideoRenditionDto; globalIndex: number }[]
            >();
            reencodeRenditions.forEach((r, i) => {
                const trackIdx = r.sourceTrackIndex ?? 0;
                if (!reencodeByTrack.has(trackIdx))
                    reencodeByTrack.set(trackIdx, []);
                reencodeByTrack
                    .get(trackIdx)!
                    .push({ rendition: r, globalIndex: i });
            });

            const filterParts: string[] = [];
            for (const [trackIdx, entries] of reencodeByTrack) {
                const splitOutputs = entries
                    .map((e) => `[reencode${e.globalIndex}]`)
                    .join('');
                const trimSelect = trimming ? 'select=concatdec_select,' : '';
                filterParts.push(
                    `[0:v:${trackIdx}]${trimSelect}split=${entries.length}${splitOutputs}`
                );
                for (const e of entries) {
                    // Square pixels, always — the output contract, not an
                    // adjustment. The widths above are *display* widths (see
                    // `aspectWidthForHeight` in encode-config's ladder), so the
                    // frame only has to stop claiming otherwise.
                    //
                    // Unconditional because the scalers disagree and there is
                    // no reason to care which one ran: `scale` and `scale_vt`
                    // rewrite SAR to preserve the input's display aspect
                    // (720x576 SAR 64:45 scaled to 1024x576 comes out SAR 1:1),
                    // while a scaler that inherits its input link's ratio hands
                    // the encoder 1024x576 still tagged 64:45 — a 2.53:1 smear
                    // of a 16:9 picture.
                    //
                    // Metadata only: setsar writes frame->sample_aspect_ratio
                    // and forwards the frame, which is why it is safe on a
                    // CUDA/QSV/VideoToolbox surface and costs no download or
                    // upload. Appended here rather than inside `scalerExpr`
                    // because it is a statement about the frame, not about the
                    // scaler — and it must come after it, since a scale filter
                    // derives its output link's ratio from its input and would
                    // overwrite an earlier one.
                    filterParts.push(
                        `[reencode${e.globalIndex}]${scalerExpr(
                            // Frames decoded on the CPU need its scaler: the
                            // hardware ones take only frames on the device.
                            opts.softwareDecode ? 'cpu' : this.accelMode,
                            e.rendition.width,
                            e.rendition.height
                        )},setsar=1[vout${e.globalIndex}]`
                    );
                }
            }
            args.push('-filter_complex', filterParts.join(';'));
        }

        // Map video streams: re-encoded first, then copy
        let videoOutputIndex = 0;
        const videoIndexMap: {
            rendition: VideoRenditionDto;
            outputIndex: number;
        }[] = [];

        for (let i = 0; i < reencodeRenditions.length; i++) {
            const r = reencodeRenditions[i];
            args.push('-map', `[vout${i}]`);

            const fps =
                frameRateByTrack.get(r.sourceTrackIndex ?? 0) ??
                sourceFrameRate;
            const trackGop = Math.round(segmentDuration * fps);
            args.push(
                ...ladderVideoArgs(this.accelMode, r, videoOutputIndex, fps)
            );
            args.push(
                `-g:v:${videoOutputIndex}`,
                `${trackGop}`,
                `-keyint_min:v:${videoOutputIndex}`,
                `${trackGop}`
            );
            videoIndexMap.push({ rendition: r, outputIndex: videoOutputIndex });
            videoOutputIndex++;
        }

        for (const r of copyRenditions) {
            const srcIdx = r.sourceTrackIndex ?? 0;
            args.push('-map', `0:v:${srcIdx}`);
            args.push(`-c:v:${videoOutputIndex}`, 'copy');
            videoIndexMap.push({ rendition: r, outputIndex: videoOutputIndex });
            videoOutputIndex++;
        }

        // Build unique audio outputs: one per (group, sourceTrack) pair
        const audioOutputs: { group: AudioGroupDto; outputIndex: number }[] =
            [];
        let audioOutputIndex = 0;

        // Trimmed audio takes the filter graph for the same concatdec_select
        // drop as video (a repeated -filter_complex is additive). A filter
        // input can only be consumed once, so a source track feeding several
        // groups is fanned out with asplit. Copy-mode audio cannot pass a
        // filter — the controller refuses copyStream with trimSegments.
        //
        // A wave that carries no audio maps none, so there is nothing for the
        // graph to feed: ffmpeg is given no -filter_complex at all rather than
        // an empty one, which it refuses outright.
        if (trimming && audioGroups.length > 0) {
            const groupsByTrack = new Map<number, number[]>();
            audioGroups.forEach((group, i) => {
                const track = group.sourceTrackIndex;
                if (!groupsByTrack.has(track)) groupsByTrack.set(track, []);
                groupsByTrack.get(track)!.push(i);
            });
            const audioParts: string[] = [];
            for (const [trackIdx, outs] of groupsByTrack) {
                const labels = outs.map((i) => `[aout${i}]`).join('');
                audioParts.push(
                    outs.length === 1
                        ? `[${resume ? 1 : 0}:a:${trackIdx}]aselect=concatdec_select${labels}`
                        : `[${resume ? 1 : 0}:a:${trackIdx}]aselect=concatdec_select,asplit=${outs.length}${labels}`
                );
            }
            args.push('-filter_complex', audioParts.join(';'));
        }

        // Probed by the first copied group, for its bitstream filter.
        let audioCodecs: string[] | undefined;
        for (const group of audioGroups) {
            args.push(
                '-map',
                trimming
                    ? `[aout${audioOutputIndex}]`
                    : `${resume ? 1 : 0}:a:${group.sourceTrackIndex}`
            );
            if (group.copyStream) {
                args.push(
                    `-c:a:${audioOutputIndex}`,
                    'copy',
                    ...audioCopyBitstreamArgs(
                        (audioCodecs ??= await probeAudioCodecs(inputPath))[
                            group.sourceTrackIndex
                        ],
                        audioOutputIndex
                    )
                );
            } else {
                args.push(...aacArgs(audioOutputIndex));
                if (group.vbr) {
                    args.push(
                        `-q:a:${audioOutputIndex}`,
                        this.bitrateToVbrQuality(group.audioBitrateKbps)
                    );
                } else {
                    args.push(
                        `-b:a:${audioOutputIndex}`,
                        `${group.audioBitrateKbps}k`
                    );
                }
                const channels =
                    !group.vbr && group.audioBitrateKbps < 100
                        ? 1
                        : group.channels;
                args.push(`-ac:a:${audioOutputIndex}`, `${channels}`);
            }
            audioOutputs.push({ group, outputIndex: audioOutputIndex });
            audioOutputIndex++;
        }

        // HLS output options. fMP4 unconditionally: CMAF-compatible, lower
        // per-segment overhead, and the format every current player is happiest
        // with. Sources whose streams do not start together are aligned at the
        // input above rather than escaped into MPEG-TS.
        const segExt = 'm4s';
        args.push(
            '-f',
            'hls',
            '-hls_time',
            String(segmentDuration),
            ...(resume ? ['-start_number', String(resume.startNumber)] : []),
            '-hls_playlist_type',
            'vod',
            '-hls_flags',
            'independent_segments',
            '-hls_segment_type',
            'fmp4',
            '-master_pl_name',
            wave?.masterName ?? 'master.m3u8',
            '-hls_fmp4_init_filename',
            'init.mp4',
            '-movflags',
            '+negative_cts_offsets+default_base_moof'
        );

        // The whole ladder, never this wave's share of it: the name decides the
        // output directory, and every other reader of it names the full set.
        // Deciding it per wave would rename a rendition purely because it
        // landed in a run with fewer tracks or no namesake.
        const names = this.videoStreamNames(allRenditions);

        const varParts: string[] = [];
        for (const { rendition, outputIndex } of videoIndexMap) {
            const name = names.get(rendition)!;
            // In a wave without audio the agroup names streams absent from this
            // run. Verified harmless against the shipped ffmpeg: the muxer
            // simply writes no AUDIO attribute, and the merge restores it from
            // the wave that did encode the audio.
            const part = `v:${outputIndex},agroup:${rendition.audioGroupId},name:${name}`;
            varParts.push(part);
        }

        // Audio entries with group, name, and language
        const defaultedGroups = new Set<string>();
        for (const { group, outputIndex } of audioOutputs) {
            const name = this.buildAudioStreamName(group);
            let part = `a:${outputIndex},agroup:${group.id},name:${name}`;
            if (group.language) {
                part += `,language:${group.language.toLowerCase()}`;
            }
            const isDefault = !defaultedGroups.has(group.id);
            if (isDefault) defaultedGroups.add(group.id);
            part += `,default:${isDefault ? 'yes' : 'no'}`;
            varParts.push(part);
        }

        args.push('-var_stream_map', varParts.join(' '));

        args.push(
            '-hls_segment_filename',
            hlsOutputPath(outputDir, 'stream_%v', `segment_%05d.${segExt}`),
            hlsOutputPath(outputDir, 'stream_%v', 'playlist.m3u8')
        );

        return args;
    }

    private async buildAudioArgs(
        opts: EncodeOptions,
        alignmentOffset = 0
    ): Promise<string[]> {
        const { inputPath, outputDir, encodeConfig } = opts;
        const audioGroups = encodeConfig.audioGroups!;
        const segmentDuration = encodeConfig.segmentDuration ?? 6;
        const trimming = !!encodeConfig.trimSegments?.length;
        const resume = trimming ? undefined : opts.resume;
        const args: string[] = [];

        if (trimming) {
            const concatPath = await this.buildConcatFile(
                inputPath,
                encodeConfig.trimSegments!,
                outputDir,
                alignmentOffset
            );
            // See buildVideoArgs: the metadata flag + aselect drop the
            // keyframe-inexact seek pre-roll, and -copyts keeps the frames in
            // the clock the window metadata refers to.
            args.push(
                '-f',
                'concat',
                '-safe',
                '0',
                '-segment_time_metadata',
                '1',
                '-i',
                concatPath,
                '-copyts'
            );
        } else if (resume) {
            // An AAC encoder started at the boundary primes its first frame, which
            // plays as a gap at the join. Started one segment earlier, it is
            // warmed up by the boundary and its output from there is the same
            // as an uninterrupted run's; the segment before is thrown away.
            const warm =
                alignmentOffset +
                audioWarmUpStart(
                    resume.fromSec,
                    resume.timescale,
                    segmentDuration
                );
            args.push('-ss', warm.toFixed(6), '-i', inputPath);
        } else if (alignmentOffset > 0) {
            // See buildVideoArgs: input-level, so it reaches copied streams too.
            args.push('-ss', String(alignmentOffset), '-i', inputPath);
        } else {
            args.push('-i', inputPath);
        }
        args.push('-threads', String(this.threads));

        args.push('-progress', 'pipe:2', '-stats_period', '1');
        args.push('-vn');

        // See buildVideoArgs: no groups, no maps, so no graph to give them.
        if (trimming && audioGroups.length > 0) {
            const groupsByTrack = new Map<number, number[]>();
            audioGroups.forEach((group, i) => {
                const track = group.sourceTrackIndex;
                if (!groupsByTrack.has(track)) groupsByTrack.set(track, []);
                groupsByTrack.get(track)!.push(i);
            });
            const audioParts: string[] = [];
            for (const [trackIdx, outs] of groupsByTrack) {
                const labels = outs.map((i) => `[aout${i}]`).join('');
                audioParts.push(
                    outs.length === 1
                        ? `[0:a:${trackIdx}]aselect=concatdec_select${labels}`
                        : `[0:a:${trackIdx}]aselect=concatdec_select,asplit=${outs.length}${labels}`
                );
            }
            args.push('-filter_complex', audioParts.join(';'));
        }

        // A copied group's bitstream filter depends on its codec.
        const audioCodecs = audioGroups.some((g) => g.copyStream)
            ? await probeAudioCodecs(inputPath)
            : [];
        audioGroups.forEach((group, i) => {
            args.push(
                '-map',
                trimming ? `[aout${i}]` : `0:a:${group.sourceTrackIndex}`
            );
            if (group.copyStream) {
                args.push(
                    `-c:a:${i}`,
                    'copy',
                    ...audioCopyBitstreamArgs(
                        audioCodecs[group.sourceTrackIndex],
                        i
                    )
                );
            } else {
                args.push(...aacArgs(i));
                if (group.vbr) {
                    args.push(
                        `-q:a:${i}`,
                        this.bitrateToVbrQuality(group.audioBitrateKbps)
                    );
                } else {
                    args.push(`-b:a:${i}`, `${group.audioBitrateKbps}k`);
                }
                const channels =
                    !group.vbr && group.audioBitrateKbps < 100
                        ? 1
                        : group.channels;
                args.push(`-ac:a:${i}`, `${channels}`);
            }
        });

        const varParts: string[] = [];
        for (let i = 0; i < audioGroups.length; i++) {
            const group = audioGroups[i];
            const name = this.buildAudioStreamName(group);
            varParts.push(`a:${i},name:${name}`);
        }

        const segExt = 'm4s';
        args.push(
            '-f',
            'hls',
            '-hls_time',
            String(segmentDuration),
            // From the warm-up segment, which the pipeline throws away.
            ...(resume
                ? ['-start_number', String(resume.startNumber - 1)]
                : []),
            '-hls_playlist_type',
            'vod',
            '-hls_flags',
            'independent_segments',
            '-hls_segment_type',
            'fmp4',
            '-master_pl_name',
            'master.m3u8',
            '-hls_fmp4_init_filename',
            'init.mp4',
            '-movflags',
            '+negative_cts_offsets+default_base_moof'
        );

        args.push(
            '-var_stream_map',
            varParts.join(' '),
            '-hls_segment_filename',
            hlsOutputPath(outputDir, 'stream_%v', `segment_%05d.${segExt}`),
            hlsOutputPath(outputDir, 'stream_%v', 'playlist.m3u8')
        );

        return args;
    }

    private parseProgressTime(data: string): number | null {
        const usMatch = data.match(/out_time_us=(\d+)/);
        if (usMatch) {
            return parseInt(usMatch[1], 10) / 1_000_000;
        }

        const timeMatch = data.match(/out_time=(\d{2}):(\d{2}):(\d{2})\.(\d+)/);
        if (timeMatch) {
            const h = parseInt(timeMatch[1], 10);
            const m = parseInt(timeMatch[2], 10);
            const s = parseInt(timeMatch[3], 10);
            const frac = parseFloat(`0.${timeMatch[4]}`);
            return h * 3600 + m * 60 + s + frac;
        }

        return null;
    }

    /**
     * Whether a failed encode of `config` can be continued rather than started
     * over: a video encode in one pass, re-encoding every stream, with no trim.
     * A copied stream cannot be cut on a chosen segment boundary, a trim is a
     * different timeline, and a ladder in waves would have to be continued wave
     * by wave.
     */
    canResume(config: EncodeConfigDto): boolean {
        return this.resumeBlocker(config) === null;
    }

    /** Why a failed encode of `config` would have to start over, or null when it can continue. */
    resumeBlocker(config: EncodeConfigDto): string | null {
        if (config.type !== 'video' && config.trimSegments?.length) {
            return 'a trimmed audio-only encode starts over';
        }
        if (
            (config.videoRenditions ?? []).some((r) => r.copyStream) ||
            (config.audioGroups ?? []).some((g) => g.copyStream)
        ) {
            return 'an encode with copied streams starts over';
        }
        return null;
    }

    /**
     * The runs of ffmpeg a video encode of `config` makes, in order, with the
     * stream directories each writes: one for a ladder within the session cap,
     * one per wave otherwise. The audio rides with the first.
     *
     * `sessionCap` is the session's own (`Session.encoderSessionCap`): the
     * layout has to be the one the encode itself runs, and a continued encode
     * the one the run before it ran.
     */
    waveLayout(
        config: EncodeConfigDto,
        sessionCap: number = MAX_HARDWARE_SESSIONS
    ): WaveLayout[] {
        const names = this.videoStreamNames(config.videoRenditions ?? []);
        const audio = (config.audioGroups ?? []).map(
            (g) => `stream_${this.buildAudioStreamName(g)}`
        );
        const waves = planLadderWaves(
            config.videoRenditions ?? [],
            sessionCap
        );
        if (waves.length <= 1) {
            return [
                {
                    masterName: 'master.m3u8',
                    videoStreams: [...names.values()].map((n) => `stream_${n}`),
                    audioStreams: audio,
                },
            ];
        }
        return waves.map((wave) => ({
            masterName: wave.masterName,
            videoStreams: wave.renditions.map((r) => `stream_${names.get(r)!}`),
            audioStreams: wave.includeAudio ? audio : [],
        }));
    }

    /** The video stream directories `config` writes, as the stream map names them. */
    videoStreamDirs(config: EncodeConfigDto): string[] {
        return Object.entries(this.buildStreamChainMap(config))
            .filter(([, chain]) => chain !== 'a')
            .map(([dir]) => dir);
    }

    async encode(opts: EncodeOptions): Promise<EncodeResult> {
        const { outputDir, encodeConfig, onProgress } = opts;
        const type = encodeConfig.type;

        if (!existsSync(outputDir)) {
            mkdirSync(outputDir, { recursive: true });
        }

        // The stream directories FFmpeg writes into, by the names it gives
        // them. Any other directory here is one the segment pipeline finds
        // with no chunk chain and nothing in it.
        const streamDirs = Object.keys(this.buildStreamChainMap(encodeConfig));
        for (const name of streamDirs) {
            const dir = join(outputDir, name);
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        }

        // Settled before anything is built: a source whose streams do not start
        // together is seeked past the head so that they do, and the output is
        // fMP4 either way.
        const alignmentOffset = await this.computeAlignmentOffset(
            opts.inputPath,
            encodeConfig
        );

        // What the output will be, not what the input is. Progress is FFmpeg's
        // out_time over this figure, and an aligned encode never reaches the
        // source's full duration — the head it seeked past is duration it will
        // never write — so leaving the offset in would park the bar short of
        // 100% on precisely the sources this change exists for. A trimmed
        // encode already measures its kept ranges, and the alignment is folded
        // into those in-points rather than added to them.
        const totalDuration = encodeConfig.trimSegments?.length
            ? encodeConfig.trimSegments.reduce(
                  (sum, s) => sum + (s.outSec - s.inSec),
                  0
              )
            : Math.max(
                  0,
                  (await this.probeDuration(opts.inputPath)) - alignmentOffset
              );
        // A source the hardware cannot decode (MPEG-2 on VideoToolbox) hands
        // the hardware scaler frames in system memory, which it refuses, so
        // every rung would fail. Such a source decodes on the CPU instead.
        if (
            type === 'video' &&
            !opts.softwareDecode &&
            !(await this.decodesOnDevice(opts.inputPath, encodeConfig))
        ) {
            this.logger.warn(
                `${this.accelMode} cannot decode ${opts.inputPath}: decoding in software, encoding on the hardware`
            );
            opts = { ...opts, softwareDecode: true };
        }

        // A ladder that would open more encoder sessions than the driver allows
        // is encoded in waves instead. One that already fits stays a single
        // invocation writing master.m3u8 directly, with no merge step.
        const waves =
            type === 'video'
                ? planLadderWaves(
                      encodeConfig.videoRenditions!,
                      opts.sessionCap ?? MAX_HARDWARE_SESSIONS
                  )
                : [];

        if (opts.resume && waves.length > 1) {
            throw new Error(
                'A continued encode of a ladder in waves is continued wave by wave'
            );
        }

        if (waves.length > 1) {
            return await this.runLadderWaves(
                waves,
                opts,
                totalDuration,
                alignmentOffset
            );
        }

        const args =
            type === 'video'
                ? await this.buildVideoArgs(opts, alignmentOffset, waves[0])
                : await this.buildAudioArgs(opts, alignmentOffset);

        // Held across the whole run: the sessions belong to the ffmpeg process,
        // so a preview must not open one beside them.
        const release = await acquireEncoderSessions(
            waves[0]?.sessionCount ?? 0
        );
        try {
            return await this.runEncode(
                args,
                opts.resume
                    ? {
                          ...opts,
                          onProgress: continuedProgress(
                              opts.onProgress,
                              opts.resume.fromSec / (totalDuration || 1)
                          ),
                      }
                    : opts,
                totalDuration,
                alignmentOffset
            );
        } finally {
            release();
        }
    }

    /**
     * Whether the hardware path decodes every re-encoded track of this source
     * and scales it on the device: one frame of each, decoded, scaled and
     * encoded as the ladder would. A codec the decoder does not take comes
     * back as frames in system memory, and the device scaler refuses them.
     *
     * True when nothing decodes on the device: the CPU path, the paths that
     * scale with plain `scale`, and a ladder that only copies.
     */
    async decodesOnDevice(
        inputPath: string,
        encodeConfig: EncodeConfigDto
    ): Promise<boolean> {
        const tracks = new Set(
            (encodeConfig.videoRenditions ?? [])
                .filter((r) => !r.copyStream)
                .map((r) => r.sourceTrackIndex ?? 0)
        );
        const decode = decodeArgs(this.accelMode, 'preview', tracks.size > 0);
        if (decode.length === 0) return true;

        for (const track of tracks) {
            try {
                await execFileAsync(
                    ffmpegBin(),
                    [
                        '-hide_banner',
                        '-loglevel',
                        'error',
                        '-nostdin',
                        ...decode,
                        '-i',
                        inputPath,
                        '-map',
                        `0:v:${track}`,
                        '-frames:v',
                        '1',
                        '-vf',
                        scalerExpr(this.accelMode, 64, 64),
                        ...previewVideoArgs(this.accelMode, true),
                        '-an',
                        '-f',
                        'null',
                        '-',
                    ],
                    { timeout: 30_000 }
                );
            } catch {
                return false;
            }
        }
        return true;
    }

    /**
     * Encode a ladder in waves, each staying within the session cap.
     *
     * Every wave decodes the source again, which is the price of not exceeding
     * the cap — six rungs in waves of three cost two decodes rather than six.
     * Stream directories are named after the rendition, so each wave writes
     * straight to its final output and only the master playlists are merged.
     */
    private async runLadderWaves(
        waves: LadderWave[],
        opts: EncodeOptions,
        totalDuration: number,
        alignmentOffset: number
    ): Promise<EncodeResult> {
        const { outputDir, encodeConfig, onProgress } = opts;

        this.logger.log(
            `Ladder of ${waves.reduce((n, w) => n + w.sessionCount, 0)} encoded ` +
                `renditions split into ${waves.length} waves of at most ` +
                `${opts.sessionCap ?? MAX_HARDWARE_SESSIONS}: ` +
                waves
                    .map((w) =>
                        w.renditions
                            .map((r) => r.label ?? `${r.height}p`)
                            .join('+')
                    )
                    .join(', ')
        );

        // Each wave reports 0-100 for its own run, and the job's bar advances
        // through that wave's share of it.
        const shares = waveProgressShares(
            waves,
            encodeConfig.audioGroups?.length ?? 0
        );
        let base = 0;
        const skip = opts.waveResume?.skip ?? 0;
        for (const [index, wave] of waves.entries()) {
            const span = shares[index]! * 100;
            const waveBase = base;
            base += span;
            // Already in storage, from the run this continues.
            if (index < skip) {
                onProgress(Math.min(99.9, base));
                continue;
            }
            const args = await this.buildVideoArgs(
                index === skip && opts.waveResume?.resume
                    ? { ...opts, resume: opts.waveResume.resume }
                    : opts,
                alignmentOffset,
                wave
            );

            const resumed =
                index === skip && opts.waveResume?.resume
                    ? opts.waveResume.resume.fromSec / (totalDuration || 1)
                    : 0;
            const waveOpts: EncodeOptions = {
                ...opts,
                onProgress: continuedProgress(
                    (percent) =>
                        onProgress(
                            Math.min(99.9, waveBase + (percent * span) / 100)
                        ),
                    resumed
                ),
            };

            const release = await acquireEncoderSessions(wave.sessionCount);
            try {
                await this.runEncode(
                    args,
                    waveOpts,
                    totalDuration,
                    alignmentOffset,
                    false
                );
            } finally {
                release();
            }
            await opts.onWaveDone?.(index);
        }

        await this.mergeWaveMasterPlaylists(outputDir, waves, encodeConfig);
        await this.fixMasterPlaylist(outputDir, encodeConfig);
        onProgress(100);

        return {
            outputDir,
            masterPlaylist: 'master.m3u8',
            segmentFormat: 'fmp4',
            alignmentOffset,
        };
    }

    /**
     * The codec attribute each audio group's variants must declare, keyed by
     * the config's group id — what the merge falls back on for a group that no
     * first-wave variant names.
     *
     * A re-encoded group is AAC-LC because `aacArgs` says so; nothing has to be
     * read. A copy-mode group carries whatever the source did, so its answer is
     * read from the init segment ffmpeg wrote for it — the same bytes ffmpeg's
     * own `CODECS` came from. A group whose init cannot be read is left out
     * with a warning: its later-wave variants then declare no audio codec, as
     * they did before, which degrades the master rather than failing the encode.
     */
    private async audioGroupCodecAttributes(
        outputDir: string,
        groups: AudioGroupDto[]
    ): Promise<Map<string, string[]>> {
        const attributes = new Map<string, string[]>();
        for (const group of groups) {
            if (!group.copyStream) {
                attributes.set(group.id, [AAC_LC_CODEC_ATTRIBUTE]);
                continue;
            }
            const dir = join(
                outputDir,
                `stream_${this.buildAudioStreamName(group)}`
            );
            try {
                const playlist = await readFile(
                    join(dir, 'playlist.m3u8'),
                    'utf8'
                );
                const initUri = playlist.match(
                    /^#EXT-X-MAP:.*?URI="([^"]+)"/m
                )?.[1];
                if (!initUri) {
                    throw new Error('its playlist declares no #EXT-X-MAP');
                }
                const attribute = aacCodecAttribute(
                    await readFile(join(dir, initUri))
                );
                if (!attribute) {
                    throw new Error(
                        `${initUri} carries no readable AAC decoder configuration`
                    );
                }
                attributes.set(group.id, [attribute]);
            } catch (error) {
                const reason =
                    error instanceof Error ? error.message : String(error);
                this.logger.warn(
                    `Audio group "${group.id}" (copy-stream): cannot read its ` +
                        `codec from the init segment — ${reason}. Variants ` +
                        `encoded in a later wave will declare no audio codec.`
                );
            }
        }
        return attributes;
    }

    /**
     * Fold the waves' master playlists into the single master.m3u8 the rest of
     * the pipeline expects, then delete them.
     */
    private async mergeWaveMasterPlaylists(
        outputDir: string,
        waves: LadderWave[],
        encodeConfig: EncodeConfigDto
    ): Promise<void> {
        const contents = await Promise.all(
            waves.map((wave) =>
                readFile(join(outputDir, wave.masterName), 'utf8')
            )
        );

        // A variant's URI names its stream directory, the directory is named
        // after the rendition, and the rendition carries the audio group that
        // every wave after the first had to omit.
        const names = this.videoStreamNames(encodeConfig.videoRenditions ?? []);
        const groupByDir = new Map<string, string>();
        for (const [rendition, name] of names) {
            groupByDir.set(`stream_${name}`, rendition.audioGroupId);
        }

        const audioCodecs = await this.audioGroupCodecAttributes(
            outputDir,
            encodeConfig.audioGroups ?? []
        );

        await writeFile(
            join(outputDir, 'master.m3u8'),
            mergeWaveMasters(
                contents,
                (uri) => groupByDir.get(uri.split('/')[0]),
                (groupId) => audioCodecs.get(groupId)
            ),
            'utf8'
        );

        await Promise.all(
            waves.map((wave) =>
                rm(join(outputDir, wave.masterName), { force: true })
            )
        );
    }

    /**
     * Spawn one ffmpeg run for {@link encode} and wait for it.
     *
     * `postProcess` is false for a wave that is not the last: master.m3u8 does
     * not exist yet — each wave writes its own — so there is nothing to rewrite
     * until they have been merged.
     */
    private runEncode(
        args: string[],
        opts: EncodeOptions,
        totalDuration: number,
        alignmentOffset: number,
        postProcess = true
    ): Promise<EncodeResult> {
        const { outputDir, encodeConfig, onProgress } = opts;
        const type = encodeConfig.type;

        this.logger.debug(`FFmpeg args: ffmpeg ${args.join(' ')}`);

        return new Promise<EncodeResult>((resolve, reject) => {
            const proc = spawn(ffmpegBin(), args, {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            this.activeProcess = proc;

            const output = new FfmpegOutput();
            let lastProgress = 0;

            proc.stderr?.on('data', (chunk: Buffer) => {
                try {
                    const text = chunk.toString();
                    output.push(text);

                    if (totalDuration > 0) {
                        const currentTime = this.parseProgressTime(text);
                        if (currentTime !== null) {
                            const percent = Math.min(
                                99.9,
                                (currentTime / totalDuration) * 100
                            );
                            if (percent - lastProgress >= 0.5) {
                                lastProgress = percent;
                                onProgress(Math.round(percent * 10) / 10);
                            }
                        }
                    }
                } catch {
                    // Never let stderr parsing crash the process
                }
            });

            proc.stdout?.resume();

            let settled = false;
            const settle = (err?: Error) => {
                if (settled) return;
                settled = true;
                this.activeProcess = null;
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (err) {
                    reject(err);
                    return;
                }

                (async () => {
                    // One spec-correct master, angles and all. Splitting it per
                    // angle is the player's job now (see the hls package's
                    // extractAnglePlaylist / extractAudioOnlyPlaylist).
                    if (!postProcess) {
                        // A wave: its caller merges the masters and rewrites the
                        // result once every wave has run.
                    } else if (type === 'video') {
                        await this.fixMasterPlaylist(outputDir, encodeConfig);
                    } else {
                        await this.fixAudioOnlyMasterPlaylist(
                            outputDir,
                            encodeConfig
                        );
                    }
                    resolve({
                        outputDir,
                        masterPlaylist: 'master.m3u8',
                        segmentFormat: 'fmp4',
                        alignmentOffset,
                    });
                })().catch(reject);
            };

            proc.on('error', (err) => {
                settle(new Error(`FFmpeg spawn error: ${err.message}`));
            });

            proc.on('close', (code, signal) => {
                if (code === 0) {
                    onProgress(100);
                    settle();
                } else {
                    settle(
                        new Error(
                            `FFmpeg exited with code ${code}${signal ? ` (signal: ${signal})` : ''}. stderr:\n${output.report()}`
                        )
                    );
                }
            });

            let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
            if (this.timeoutMs > 0) {
                timeoutTimer = setTimeout(() => {
                    if (!settled) {
                        this.logger.warn(
                            `FFmpeg timeout (${this.timeoutMs}ms) for session ${opts.sessionId}, killing process`
                        );
                        proc.kill('SIGKILL');
                        settle(
                            new Error(
                                `FFmpeg timed out after ${this.timeoutMs}ms`
                            )
                        );
                    }
                }, this.timeoutMs);
            }
        });
    }

    /**
     * Encode a trim by copying whole GOPs and re-encoding only the cut points.
     *
     * The plan says what to produce; {@link runQuickTrim} produces it, through
     * a pool of this service's children — a quick trim is dominated by
     * per-process overhead, so it runs several jobs at once. They are killed by
     * the same `killActiveProcess`, which reaches all of them.
     *
     * Throws `QuickTrimRunError` when the source will not cut where the plan
     * says (the caller's answer is the precise path) and
     * `QuickTrimCancelledError` when the run was cancelled (the caller's answer
     * is nothing at all).
     */
    async encodeQuickTrim(
        opts: EncodeOptions,
        plan: QuickTrimPlan
    ): Promise<EncodeResult> {
        this.quickTrimCancelled = false;
        return runQuickTrim(
            {
                accelMode: this.accelMode,
                targets: this.quickTrimStreamTargets(opts.encodeConfig),
                isCancelled: () => this.quickTrimCancelled,
                killRunningJobs: () => this.killQuickTrimJobs(),
                logger: {
                    log: (m) => this.logger.log(m),
                    warn: (m) => this.logger.warn(m),
                    debug: (m) => this.logger.debug(m),
                    error: (m) => this.logger.error(m),
                },
                runJob: (args, onTime, label) =>
                    this.runFfmpegJob(args, onTime, label),
            },
            opts,
            plan
        );
    }

    /**
     * The output streams a config produces, named the way this service names
     * them everywhere else.
     *
     * Public because the plan is built somewhere else: whoever scans keyframe
     * grids and calls `planQuickTrim` has to key its streams by the same
     * directory names the runner will write, and deriving them twice is how
     * they drift apart.
     */
    quickTrimStreamTargets(config: EncodeConfigDto): QuickTrimStreamTarget[] {
        const targets: QuickTrimStreamTarget[] = [];

        if (config.type === 'video') {
            const names = this.videoStreamNames(config.videoRenditions ?? []);
            for (const [rendition, name] of names) {
                targets.push({
                    streamDir: `stream_${name}`,
                    kind: 'video',
                    sourceTrackIndex: rendition.sourceTrackIndex ?? 0,
                    rendition,
                });
            }
        }

        for (const group of config.audioGroups ?? []) {
            targets.push({
                streamDir: `stream_${this.buildAudioStreamName(group)}`,
                kind: 'audio',
                sourceTrackIndex: group.sourceTrackIndex,
                group,
            });
        }

        return targets;
    }

    /**
     * One ffmpeg job of a quick trim, run to completion.
     *
     * The same spawn/settle/kill shape {@link encode} uses, minus the encode's
     * own progress arithmetic — a quick trim's caller knows which part of the
     * whole plan this job covers and scales the reported time itself. It tracks
     * its child in {@link quickTrimProcesses} rather than the single
     * {@link activeProcess} slot, because a quick trim runs several at once;
     * the slot stays the ordinary encode's alone.
     */
    private runFfmpegJob(
        args: string[],
        onTime: (seconds: number) => void,
        label: string
    ): Promise<void> {
        this.logger.debug(`FFmpeg (${label}): ffmpeg ${args.join(' ')}`);

        return new Promise<void>((resolve, reject) => {
            const proc = spawn(ffmpegBin(), args, {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            this.quickTrimProcesses.add(proc);

            const output = new FfmpegOutput();
            proc.stderr?.on('data', (chunk: Buffer) => {
                try {
                    const text = chunk.toString();
                    output.push(text);
                    const currentTime = this.parseProgressTime(text);
                    if (currentTime !== null) onTime(currentTime);
                } catch {
                    // Never let stderr parsing crash the process
                }
            });

            proc.stdout?.resume();

            let settled = false;
            let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
            const settle = (err?: Error) => {
                if (settled) return;
                settled = true;
                this.quickTrimProcesses.delete(proc);
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (err) reject(err);
                else resolve();
            };

            proc.on('error', (err) => {
                settle(new Error(`FFmpeg spawn error: ${err.message}`));
            });

            proc.on('close', (code, signal) => {
                if (code === 0) {
                    settle();
                    return;
                }
                settle(
                    new Error(
                        `FFmpeg (${label}) exited with code ${code}` +
                            `${signal ? ` (signal: ${signal})` : ''}. ` +
                            `stderr:\n${output.report()}`
                    )
                );
            });

            if (this.timeoutMs > 0) {
                timeoutTimer = setTimeout(() => {
                    if (settled) return;
                    this.logger.warn(
                        `FFmpeg timeout (${this.timeoutMs}ms) for ${label}, killing process`
                    );
                    proc.kill('SIGKILL');
                    settle(
                        new Error(`FFmpeg timed out after ${this.timeoutMs}ms`)
                    );
                }, this.timeoutMs);
            }
        });
    }

    private async fixMasterPlaylist(
        outputDir: string,
        config: EncodeConfigDto
    ): Promise<void> {
        const masterPath = join(outputDir, 'master.m3u8');
        let content: string;
        try {
            content = await readFile(masterPath, 'utf-8');
        } catch {
            return;
        }
        content = this.fixMasterPlaylistAudioNames(content, config);
        content = this.fixMasterPlaylistVideoGroups(content, config);
        content = content.replace(
            /LANGUAGE="([^"]+)"/g,
            (_, code: string) => `LANGUAGE="${code.toLowerCase()}"`
        );
        await writeFile(masterPath, content, 'utf-8');
    }

    /**
     * Rewrite the FFmpeg-generated audio-only master.m3u8 to add proper
     * EXT-X-MEDIA entries with language tags and GROUP-IDs per quality tier.
     */
    private async fixAudioOnlyMasterPlaylist(
        outputDir: string,
        config: EncodeConfigDto
    ): Promise<void> {
        const audioGroups = config.audioGroups ?? [];
        if (audioGroups.length === 0) return;

        const masterPath = join(outputDir, 'master.m3u8');
        let raw: string;
        try {
            raw = await readFile(masterPath, 'utf-8');
        } catch {
            return;
        }
        const versionMatch = raw.match(/#EXT-X-VERSION:\d+/);
        const extVersion = versionMatch?.[0] ?? '#EXT-X-VERSION:7';

        const content = this.buildAudioOnlyMasterContent(
            extVersion,
            audioGroups
        );
        await writeFile(masterPath, content, 'utf-8');

        this.logger.debug(
            `fixAudioOnlyMasterPlaylist: rewrote master.m3u8 with ${audioGroups.length} audio group(s)`
        );
    }

    private fixMasterPlaylistAudioNames(
        content: string,
        config: EncodeConfigDto
    ): string {
        const audioGroups = config.audioGroups ?? [];
        if (audioGroups.length === 0) return content;

        // Determine if all audio groups share the same language.
        // When they do, they represent quality tiers (not language alternatives),
        // so they must share the same NAME to prevent HLS players from showing
        // them as separate selectable audio tracks.
        const uniqueLanguages = new Set(
            audioGroups.map((g) => g.language ?? '')
        );
        const isSingleLanguage = uniqueLanguages.size <= 1;

        const nameByUri = new Map<string, string>();
        for (const group of audioGroups) {
            const streamName = this.buildAudioStreamName(group);
            const uri = `stream_${streamName}/playlist.m3u8`;
            const name = isSingleLanguage
                ? (group.language ?? 'Audio')
                : (group.label ?? group.language ?? 'Audio');
            nameByUri.set(uri, name);
        }

        return content
            .split('\n')
            .map((line) => {
                if (
                    !line.startsWith('#EXT-X-MEDIA:') ||
                    !line.includes('TYPE=AUDIO')
                ) {
                    return line;
                }
                const uriMatch = line.match(/URI="([^"]+)"/);
                if (!uriMatch) return line;

                const name = nameByUri.get(uriMatch[1]);
                if (!name) return line;
                return line.replace(/NAME="[^"]*"/, `NAME="${name}"`);
            })
            .join('\n');
    }

    /**
     * Build a proper audio-only master playlist with per-tier GROUP-IDs,
     * language-based EXT-X-MEDIA entries, and one EXT-X-STREAM-INF per tier.
     */
    private buildAudioOnlyMasterContent(
        extVersion: string,
        audioGroups: AudioGroupDto[]
    ): string {
        const parts: string[] = ['#EXTM3U', extVersion];

        // Group by tier ID (e.g. "hd", "mid", "low")
        const tierMap = new Map<string, AudioGroupDto[]>();
        for (const group of audioGroups) {
            const tierId = group.id;
            if (!tierMap.has(tierId)) tierMap.set(tierId, []);
            tierMap.get(tierId)!.push(group);
        }

        const tiers = [...tierMap.entries()];

        // When all audio groups share one language, use a uniform NAME
        // so HLS players treat them as quality tiers, not separate tracks.
        const allLanguages = new Set(audioGroups.map((g) => g.language ?? ''));
        const singleLang = allLanguages.size <= 1;

        // EXT-X-MEDIA entries per tier
        for (const [tierId, groups] of tiers) {
            let isFirstInTier = true;
            for (const group of groups) {
                const streamName = this.buildAudioStreamName(group);
                const uri = `stream_${streamName}/playlist.m3u8`;
                const name = singleLang
                    ? (group.language ?? 'Audio')
                    : (group.label ?? group.language ?? 'Audio');
                const lang = group.language
                    ? `,LANGUAGE="${group.language.toLowerCase()}"`
                    : '';

                parts.push(
                    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${tierId}",NAME="${name}",DEFAULT=${isFirstInTier ? 'YES' : 'NO'}${lang},URI="${uri}"`
                );
                isFirstInTier = false;
            }
        }

        // One EXT-X-STREAM-INF per tier (highest bandwidth in tier)
        parts.push('');
        for (const [tierId, groups] of tiers) {
            const maxBitrate = Math.max(
                ...groups.map((g) => g.audioBitrateKbps)
            );
            const bandwidth = maxBitrate * 1000;
            const defaultGroup = groups[0];
            const defaultStreamName = this.buildAudioStreamName(defaultGroup);

            parts.push(
                `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="mp4a.40.2",AUDIO="${tierId}"`,
                `stream_${defaultStreamName}/playlist.m3u8`
            );
        }

        return parts.join('\n') + '\n';
    }

    /**
     * Add VIDEO attribute to each EXT-X-STREAM-INF identifying the angle.
     *
     * Each variant is matched to its rendition by the stream directory its URI
     * names — the same key `mergeWaveMasterPlaylists` restores audio groups by —
     * never by position. Position assumed the muxer's order (re-encoded, then
     * copied), which a wave-merged master does not keep: it lists wave one's
     * re-encodes, then the copies that ride with it, then wave two's re-encodes,
     * and a multi-angle ladder split that way had variants filed under the
     * wrong camera.
     */
    private fixMasterPlaylistVideoGroups(
        content: string,
        config: EncodeConfigDto
    ): string {
        const angles = outputAngles(config);
        if (angles.length === 0) return content;

        const groupByAngle = new Map(angles.map((a) => [a.id, a.groupId]));
        const groupByDir = new Map<string, string>();
        for (const [rendition, name] of this.videoStreamNames(
            config.videoRenditions ?? []
        )) {
            const groupId = groupByAngle.get(angleOf(rendition));
            if (groupId) groupByDir.set(`stream_${name}`, groupId);
        }

        const lines = content.split('\n');
        const result: string[] = [];
        let insertedVideoMedia = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];

            if (
                !insertedVideoMedia &&
                (line.startsWith('#EXT-X-MEDIA:') ||
                    line.startsWith('#EXT-X-STREAM-INF:'))
            ) {
                angles.forEach((angle, n) =>
                    result.push(videoMediaLine(angle, n === 0))
                );
                insertedVideoMedia = true;
            }

            if (line.startsWith('#EXT-X-STREAM-INF:')) {
                // The URI is the next line that is neither blank nor a tag.
                let uri = '';
                for (let j = i + 1; j < lines.length; j++) {
                    const next = lines[j].trim();
                    if (!next || next.startsWith('#')) continue;
                    uri = next;
                    break;
                }
                const groupId = groupByDir.get(uri.split('/')[0]);
                if (!groupId) {
                    this.logger.warn(
                        `Master playlist variant ${uri || '(no URI)'} matches no rendition; left without an angle`
                    );
                    result.push(line);
                    continue;
                }
                result.push(
                    line.includes('AUDIO=')
                        ? line.replace(
                              /AUDIO="([^"]+)"/,
                              `VIDEO="${groupId}",AUDIO="$1"`
                          )
                        : `${line},VIDEO="${groupId}"`
                );
                continue;
            }

            result.push(line);
        }

        return result.join('\n');
    }

    /**
     * Which byte-range chunk chain each stream directory's segments belong to.
     *
     * Packing shares one chain across several streams, and this is where the
     * grouping is decided — from the config that named the directories, never
     * by reading a name back apart. The names are built below out of labels the
     * user typed; a reader that re-derived the angle from a `_t1_` infix would
     * be one label containing an underscore away from packing an angle into the
     * wrong chain, and would say nothing about it.
     *
     * One chain per video angle, holding every rendition of that angle: the
     * target CDN class pulls the whole object on a ranged request and serves
     * the range once that pull reaches it, so one chunk pull warms every
     * rendition of the angle at the edge and an ABR step-up never lands on a
     * cold object. Audio gets a single chain of its own instead of riding along
     * — it is needed *concurrently* with video rather than swapped for it, so
     * merging would duplicate it into every angle's chunks, and keeping it
     * apart is what lets audio-only playback pull no video bytes at all.
     */
    buildStreamChainMap(encodeConfig: EncodeConfigDto): Record<string, string> {
        const chains: Record<string, string> = {};

        if (encodeConfig.type === 'video') {
            // Named the same way buildVideoArgs names the stream directories:
            // a different answer here maps chains onto directories that do not exist.
            const names = this.videoStreamNames(
                encodeConfig.videoRenditions ?? []
            );
            for (const [rendition, name] of names) {
                chains[`stream_${name}`] = `v${angleOf(rendition)}`;
            }
        }

        // Audio-only encodes fall through to exactly this and nothing else,
        // which is the whole special case they need.
        for (const group of encodeConfig.audioGroups ?? []) {
            chains[`stream_${this.buildAudioStreamName(group)}`] = 'a';
        }

        return chains;
    }

    /**
     * Every rendition's stream name, which is also its output directory. Two
     * renditions sharing one write the same playlist and segments, and the last
     * writer wins without an error, so a repeat takes its bitrate, then a
     * counter; the first keeps the plain name. Worked out over the whole ladder,
     * never per wave, so a rendition is named the same in every run.
     */
    private videoStreamNames(
        renditions: VideoRenditionDto[]
    ): Map<VideoRenditionDto, string> {
        const multiTrack =
            new Set(renditions.map((r) => r.sourceTrackIndex ?? 0)).size > 1;
        const names = new Map<VideoRenditionDto, string>();
        const taken = new Set<string>();
        for (const rendition of renditions) {
            const base = this.buildVideoStreamName(rendition, multiTrack);
            let name = base;
            if (taken.has(name))
                name = `${base}_${rendition.videoBitrateKbps}k`;
            for (let n = 2; taken.has(name); n++) {
                name = `${base}_${rendition.videoBitrateKbps}k_${n}`;
            }
            taken.add(name);
            names.set(rendition, name);
        }
        return names;
    }

    private buildVideoStreamName(
        rendition: VideoRenditionDto,
        multiTrack: boolean
    ): string {
        const base = (rendition.label ?? `${rendition.height}p`).replace(
            /\s+/g,
            '_'
        );
        if (multiTrack) {
            return `${base}_t${rendition.sourceTrackIndex ?? 0}_${rendition.width}x${rendition.height}`;
        }
        return `${base}_${rendition.width}x${rendition.height}`;
    }

    /**
     * Build a unique stream name for an audio group by combining tier ID and
     * label. Ensures each tier×language combination gets its own stream
     * directory so that different quality tiers don't collide.
     */
    /**
     * The audio stream's directory name, also its `name:` in the stream map.
     *
     * The label can be a title read from the source file, so only letters,
     * digits, `_` and `-` are kept: the stream map takes `,` and `:` as
     * separators, and the name is a folder and a URL. Accents are folded first,
     * so "Français" stays readable.
     */
    private buildAudioStreamName(group: AudioGroupDto): string {
        const raw = group.label ?? `${group.audioBitrateKbps}kbps`;
        const label = raw
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^A-Za-z0-9_-]+/g, '_')
            .replace(/^_+|_+$/g, '');
        return `${group.id}_${label || `${group.audioBitrateKbps}kbps`}`;
    }

    killActiveProcess(): void {
        // Killing the children ends the jobs running now; a quick trim is a
        // poolful of them, so the flag is what keeps the queued ones from
        // starting. Harmless for an ordinary encode, which reads it never.
        this.quickTrimCancelled = true;
        if (this.activeProcess && !this.activeProcess.killed) {
            this.logger.log('Killing active FFmpeg process (user cancel)');
            this.activeProcess.kill('SIGTERM');
        }
        if (this.quickTrimProcesses.size > 0) {
            this.logger.log(
                `Killing ${this.quickTrimProcesses.size} quick-trim FFmpeg ` +
                    `process(es) (user cancel)`
            );
            this.killQuickTrimJobs();
        }
    }

    /**
     * SIGTERM every quick-trim child, without marking the run cancelled.
     *
     * This is how a *failed* run stops the jobs still running beside the one
     * that failed: their output is already being discarded, and the answer to a
     * failure is the precise path, not a cancelled session — which is exactly
     * what setting {@link quickTrimCancelled} here would produce.
     */
    private killQuickTrimJobs(): void {
        for (const child of this.quickTrimProcesses) {
            if (!child.killed) child.kill('SIGTERM');
        }
    }

    isGpuAvailable(): boolean {
        return this.accelMode !== 'cpu' && this.accelMode !== 'none';
    }

    getAccelMode(): AccelMode {
        return this.accelMode;
    }
}
