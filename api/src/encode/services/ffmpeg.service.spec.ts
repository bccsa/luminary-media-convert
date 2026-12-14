import { type MockInstance } from 'vitest';
import type {
    AudioGroupDto,
    EncodeConfigDto,
    VideoRenditionDto,
} from '../dto/encode-config.dto.js';
import { planLadderWaves } from './ladder-waves.js';
import { MAX_HARDWARE_SESSIONS } from './encoder-sessions.js';
import {
    mkdtempSync,
    rmSync,
    writeFileSync,
    readFileSync,
    existsSync,
    mkdirSync,
} from 'fs';
import { isAbsolute, join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';

const {
    mockSpawn,
    mockExecSync,
    mockExecFileSync,
    mockExecFile,
    MockWorker,
    useRealWorker,
} = vi.hoisted(() => ({
    mockSpawn: vi.fn(),
    mockExecSync: vi.fn(),
    mockExecFileSync: vi.fn(),
    mockExecFile: vi.fn(),
    MockWorker: vi.fn(),
    useRealWorker: { value: true },
}));

vi.mock('child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('child_process')>();
    return {
        ...actual,
        spawn: mockSpawn,
        execSync: mockExecSync,
        execFileSync: mockExecFileSync,
        execFile: mockExecFile,
    };
});

vi.mock('worker_threads', async (importOriginal) => {
    const actual = await importOriginal<typeof import('worker_threads')>();
    const RealWorker = actual.Worker;
    class ProxiedWorker extends RealWorker {
        constructor(...args: any[]) {
            if (useRealWorker.value) {
                super(args[0], args[1]);
            } else {
                super(new URL('data:text/javascript,'), { eval: false } as any);
                this.terminate();
                const fake = MockWorker(...args);
                (this as any).on = (event: string, handler: any) => {
                    fake.on(event, handler);
                    return this;
                };
            }
        }
    }
    return { ...actual, Worker: ProxiedWorker };
});

import {
    FfmpegService,
    audioWarmUpStart,
    hlsOutputPath,
    isHardwareEncoderFailure,
    type AccelMode,
    type EncodeOptions,
    remainingTrimSegments,
} from './ffmpeg.service.js';

const flushPromises = async () => {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
};

function createMockProcess(): ChildProcess & {
    emitStderr: (data: string) => void;
    emitClose: (code: number, signal?: string) => void;
    emitError: (err: Error) => void;
} {
    const proc = new EventEmitter() as any;
    proc.stderr = new EventEmitter();
    proc.stdout = { resume: vi.fn() };
    proc.kill = vi.fn();
    proc.killed = false;
    proc.pid = 12345;
    proc.emitStderr = (data: string) =>
        proc.stderr.emit('data', Buffer.from(data));
    proc.emitClose = (code: number, signal?: string) =>
        proc.emit('close', code, signal ?? null);
    proc.emitError = (err: Error) => proc.emit('error', err);
    return proc;
}

describe('FfmpegService', () => {
    let service: FfmpegService;

    /**
     * The variant URI the muxer writes for rendition `i`: its stream
     * directory, named as the encode names it. Variants are matched to
     * renditions by that directory.
     */
    const variantUri = (renditions: unknown[], i: number) =>
        `stream_${(service as any).videoStreamNames(renditions).get(renditions[i])}/playlist.m3u8`;

    // These assertions expect the binaries to be resolved off PATH — a bare
    // `ffmpeg`. `ffbin.ts` prefers FFMPEG_PATH / FFPROBE_PATH when they are set,
    // and `bootstrap.ts` sets both into `process.env` for the process it is
    // hosting. A spec that calls `createServer()` therefore leaves them behind
    // for whatever shares its worker, and this file failed or passed depending
    // on the order it was scheduled in. Pin the environment it asserts against,
    // and put back what was there so this spec is not the next polluter.
    const savedBinPaths: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const key of ['FFMPEG_PATH', 'FFPROBE_PATH']) {
            savedBinPaths[key] = process.env[key];
            delete process.env[key];
        }

        mockExecSync.mockReset();
        mockExecFile.mockReset();

        // Default: GPU detection falls through to CPU
        mockExecSync.mockImplementation(() => {
            throw new Error('not available');
        });

        // Default: execFile (used via promisify) accepts callback-style calls
        mockExecFile.mockImplementation((...args: any[]) => {
            const cb = args[args.length - 1];
            if (typeof cb === 'function') {
                cb(null, { stdout: '', stderr: '' });
            }
        });

        service = new FfmpegService();
        // Argument-building tests need a mode, and the field defaults to 'none'
        // — before detection runs nothing is known, and the shipped LGPL ffmpeg
        // has no software encoder to assume. The detection tests below set their
        // own.
        (service as any).accelMode = 'cpu';
    });

    afterEach(() => {
        for (const [key, value] of Object.entries(savedBinPaths)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    describe('GPU detection', () => {
        it('reports no encoder until detection has run', () => {
            // A fresh instance: the suite's setup assigns a mode so the
            // argument-building tests have one, and this is about the state
            // before anything has been detected.
            const fresh = new FfmpegService();
            expect(fresh.isGpuAvailable()).toBe(false);
            expect(fresh.getAccelMode()).toBe('none');
        });

        it('should report GPU available for nvidia mode', () => {
            (service as any).accelMode = 'nvidia';
            expect(service.isGpuAvailable()).toBe(true);
            expect(service.getAccelMode()).toBe('nvidia');
        });

        it('should report GPU available for apple mode', () => {
            (service as any).accelMode = 'apple';
            expect(service.isGpuAvailable()).toBe(true);
            expect(service.getAccelMode()).toBe('apple');
        });

        it('should report GPU available for intel mode', () => {
            (service as any).accelMode = 'intel';
            expect(service.isGpuAvailable()).toBe(true);
            expect(service.getAccelMode()).toBe('intel');
        });
    });

    describe('Quick Sync detection', () => {
        const realPlatform = process.platform;

        /** What ffmpeg answers for each capability query, per test. */
        const capabilities = (opts: {
            hwaccels?: string;
            encoders?: string;
            filters?: string;
        }) => {
            mockExecFileSync.mockImplementation(
                (_bin: string, args: string[]) => {
                    if (args.includes('-hwaccels'))
                        return opts.hwaccels ?? 'qsv\ncuda\n';
                    if (args.includes('-encoders'))
                        return opts.encoders ?? 'h264_qsv libx264\n';
                    if (args.includes('-filters'))
                        return opts.filters ?? 'vpp_qsv scale\n';
                    throw new Error(`unexpected args: ${args.join(' ')}`);
                }
            );
            // nvidia-smi (and anything else still on the shell path) is absent
            // unless a test says otherwise.
            mockExecSync.mockImplementation((cmd: string) => {
                throw new Error(`unexpected command: ${cmd}`);
            });
        };

        const setPlatform = (value: string) => {
            Object.defineProperty(process, 'platform', {
                value,
                configurable: true,
            });
        };

        afterEach(() => {
            setPlatform(realPlatform);
        });

        const detect = () => (service as any).detectIntelQsv() as boolean;

        it('does not look for Quick Sync off Windows', () => {
            setPlatform('darwin');
            capabilities({});
            expect(detect()).toBe(false);
            // An Intel Mac reaches its iGPU through VideoToolbox, and the encoder
            // is not in the macOS build at all, so asking would be wasted work.
            expect(mockExecSync).not.toHaveBeenCalled();
        });

        it('accepts a build with the hwaccel, the encoder and the scaler', () => {
            setPlatform('win32');
            capabilities({});
            expect(detect()).toBe(true);
        });

        it('refuses a build with no qsv hwaccel', () => {
            setPlatform('win32');
            capabilities({ hwaccels: 'cuda\ndxva2\n' });
            expect(detect()).toBe(false);
        });

        it('refuses a build with no h264_qsv encoder', () => {
            setPlatform('win32');
            capabilities({ encoders: 'libx264 h264_nvenc\n' });
            expect(detect()).toBe(false);
        });

        it('refuses a build with the encoder but no vpp_qsv scaler', () => {
            setPlatform('win32');
            // The case worth having a test for: this build could encode a single
            // rendition and would fail on every ladder, because the scaler that
            // keeps frames in QSV memory is missing.
            capabilities({ filters: 'scale scale_cuda\n' });
            expect(detect()).toBe(false);
        });

        it('treats an ffmpeg that cannot be run as no Quick Sync', () => {
            setPlatform('win32');
            mockExecSync.mockImplementation(() => {
                throw new Error('ENOENT');
            });
            expect(detect()).toBe(false);
        });

        it('prefers NVIDIA when the machine has both', () => {
            setPlatform('win32');
            // nvidia-smi answers, and the build has cuda as well as qsv.
            mockExecSync.mockImplementation((cmd: string) => {
                if (cmd.includes('nvidia-smi')) return '';
                throw new Error(`unexpected command: ${cmd}`);
            });
            mockExecFileSync.mockImplementation(
                (_bin: string, args: string[]) => {
                    if (args.includes('-hwaccels')) return 'cuda\nqsv\n';
                    if (args.includes('-encoders'))
                        return 'h264_nvenc h264_qsv libx264\n';
                    if (args.includes('-filters'))
                        return 'scale_cuda vpp_qsv scale\n';
                    throw new Error(`unexpected args: ${args.join(' ')}`);
                }
            );
            expect((service as any).detectAcceleration()).toBe('nvidia');
        });

        const nvencLines = (spy: ReturnType<typeof vi.spyOn>) =>
            spy.mock.calls
                .map((c) => String(c[0]))
                .filter((m) => m.includes('NVENC not used'));

        it('says in the log why NVENC is not used when nvidia-smi cannot run', () => {
            setPlatform('win32');
            capabilities({});
            mockExecSync.mockImplementation(() => {
                throw new Error('spawn nvidia-smi ENOENT');
            });
            const log = vi.spyOn((service as any).logger, 'log');
            expect((service as any).detectNvidiaGpu()).toBe(false);
            expect(nvencLines(log)).toEqual([
                expect.stringContaining(
                    'nvidia-smi did not run (spawn nvidia-smi ENOENT)'
                ),
            ]);
        });

        it('says in the log why NVENC is not used when this ffmpeg has no CUDA', () => {
            setPlatform('win32');
            capabilities({
                hwaccels: 'Hardware acceleration methods:\nqsv\ndxva2\n',
            });
            mockExecSync.mockImplementation(() => '');
            const log = vi.spyOn((service as any).logger, 'log');
            expect((service as any).detectNvidiaGpu()).toBe(false);
            expect(nvencLines(log)).toEqual([
                expect.stringContaining(
                    'this ffmpeg has no CUDA hwaccel (it lists: qsv, dxva2)'
                ),
            ]);
        });

        it('says nothing about NVENC on a Mac, which never has it', () => {
            setPlatform('darwin');
            capabilities({});
            mockExecSync.mockImplementation(() => {
                throw new Error('spawn nvidia-smi ENOENT');
            });
            const log = vi.spyOn((service as any).logger, 'log');
            expect((service as any).detectNvidiaGpu()).toBe(false);
            expect(nvencLines(log)).toEqual([]);
        });
    });

    describe('parseProgressTime (private, tested via reflection)', () => {
        const parseProgressTime = (data: string): number | null => {
            return (service as any).parseProgressTime(data);
        };

        it('should parse out_time_us format', () => {
            const result = parseProgressTime('out_time_us=5000000\n');
            expect(result).toBe(5);
        });

        it('should parse out_time_us for fractional seconds', () => {
            const result = parseProgressTime('out_time_us=1500000\n');
            expect(result).toBe(1.5);
        });

        it('should parse out_time HH:MM:SS format', () => {
            const result = parseProgressTime('out_time=01:02:03.500000\n');
            expect(result).toBe(3723.5);
        });

        it('should parse out_time with zero hours', () => {
            const result = parseProgressTime('out_time=00:00:30.000000\n');
            expect(result).toBe(30);
        });

        it('should return null for unrelated data', () => {
            const result = parseProgressTime('frame=100\nfps=30\n');
            expect(result).toBeNull();
        });

        it('should return null for empty string', () => {
            expect(parseProgressTime('')).toBeNull();
        });

        it('should prefer out_time_us when both are present', () => {
            const result = parseProgressTime(
                'out_time_us=10000000\nout_time=00:00:10.000000\n'
            );
            expect(result).toBe(10);
        });
    });

    describe('buildVideoArgs (private, tested via reflection)', () => {
        const buildVideoArgs = (opts: any): Promise<string[]> => {
            return (service as any).buildVideoArgs(opts);
        };

        describe('continuing a failed encode', () => {
            const config = (
                over: Partial<EncodeConfigDto> = {}
            ): EncodeConfigDto => ({
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
                ...over,
            });

            it('restarts the video at the segment boundary and reads the audio again from the head', async () => {
                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: config(),
                    resume: { fromSec: 36, startNumber: 6, timescale: 90000 },
                });

                const inputs = args.flatMap((a, i) => (a === '-i' ? [i] : []));
                expect(inputs).toHaveLength(2);
                // A millisecond early, so the frame on the boundary is kept and no
                // extra one is made to fill a gap before it.
                expect(args[inputs[0] - 2]).toBe('-ss');
                expect(Number(args[inputs[0] - 1])).toBeCloseTo(35.999, 6);
                expect(args[inputs[1] - 2]).not.toBe('-ss');
                expect(args).toContain('1:a:0');
                expect(args).not.toContain('0:a:0');
                expect(args[args.indexOf('-start_number') + 1]).toBe('6');
            });

            it('starts an audio-only encode one segment early, to warm the encoder up', async () => {
                const args = await (service as any).buildAudioArgs({
                    inputPath: '/tmp/input.mp3',
                    outputDir: '/tmp/output',
                    encodeConfig: {
                        ...config(),
                        type: 'audio',
                        videoRenditions: [],
                    },
                    // Segment 10 of a 48 kHz encode starts at sample 2880512.
                    resume: {
                        fromSec: 2880512 / 48000,
                        startNumber: 10,
                        timescale: 48000,
                    },
                });

                expect(args[args.indexOf('-i') - 2]).toBe('-ss');
                // 282 frames before the boundary, on the frame grid.
                expect(args[args.indexOf('-i') - 1]).toBe('53.994667');
                expect(args[args.indexOf('-start_number') + 1]).toBe('9');
            });

            describe('audioWarmUpStart', () => {
                // Measured against an uninterrupted encode: these starts give
                // joins that match it sample for sample.
                it('starts a whole number of AAC frames before the boundary', () => {
                    expect(
                        audioWarmUpStart(2880512 / 48000, 48000, 6)
                    ).toBeCloseTo(2531 * (1024 / 48000), 9);
                    expect(
                        audioWarmUpStart(6048768 / 48000, 48000, 6)
                    ).toBeCloseTo(120, 9);
                });

                it('stays on the grid at other sample rates', () => {
                    const frame = 1024 / 44100;
                    const start = audioWarmUpStart(2600 * frame, 44100, 6);
                    expect(start / frame).toBeCloseTo(2600 - 259, 9);
                });

                it('never starts before the source', () => {
                    expect(audioWarmUpStart(2, 48000, 6)).toBe(0);
                });
            });

            it('continues a trimmed encode from a range list of what is left, the audio from the whole', async () => {
                const dir = mkdtempSync(join(tmpdir(), 'resume-trim-'));
                try {
                    const args = await buildVideoArgs({
                        inputPath: '/tmp/input.mp4',
                        outputDir: dir,
                        encodeConfig: config({
                            trimSegments: [
                                { inSec: 10, outSec: 50 },
                                { inSec: 70, outSec: 100 },
                            ],
                        } as any),
                        resume: {
                            fromSec: 48,
                            startNumber: 8,
                            timescale: 90000,
                        },
                    });

                    const inputs = args.flatMap((a, i) =>
                        a === '-i' ? [args[i + 1]] : []
                    );
                    expect(inputs).toEqual([
                        join(dir, 'concat-resume.txt'),
                        join(dir, 'concat.txt'),
                    ]);
                    expect(
                        readFileSync(join(dir, 'concat-resume.txt'), 'utf8')
                    ).toContain('inpoint 77.999');
                    expect(args.join(' ')).toContain(
                        '[1:a:0]aselect=concatdec_select'
                    );
                    expect(args.filter((a) => a === '-copyts')).toHaveLength(1);
                    expect(args[args.indexOf('-start_number') + 1]).toBe('8');
                } finally {
                    rmSync(dir, { recursive: true, force: true });
                }
            });

            it('changes nothing when not continuing', async () => {
                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: config(),
                });
                expect(args.filter((a) => a === '-i')).toHaveLength(1);
                expect(args).toContain('0:a:0');
                expect(args).not.toContain('-start_number');
            });

            it('continues an encode that re-encodes every stream, trimmed or not', () => {
                expect(service.canResume(config())).toBe(true);
                expect(
                    service.canResume(config({ type: 'audio' } as any))
                ).toBe(true);
                expect(
                    service.canResume(
                        config({
                            trimSegments: [{ inSec: 0, outSec: 10 }],
                        } as any)
                    )
                ).toBe(true);
                const copied = config();
                copied.videoRenditions![0].copyStream = true;
                expect(service.canResume(copied)).toBe(false);
                expect(
                    service.canResume(
                        config({
                            type: 'audio',
                            trimSegments: [{ inSec: 0, outSec: 10 }],
                        } as any)
                    )
                ).toBe(false);
            });

            it('lays a ladder over the session cap out in waves, the audio with the first', () => {
                const sizes = [1080, 720, 480, 360, 240];
                const ladder = config({
                    videoRenditions: sizes.map((h) => ({
                        width: Math.round((h * 16) / 9 / 2) * 2,
                        height: h,
                        videoBitrateKbps: h * 4,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: `${h}p`,
                    })),
                });

                const layout = service.waveLayout(ladder);

                expect(layout.map((w) => w.videoStreams.length)).toEqual([
                    3, 2,
                ]);
                expect(layout.map((w) => w.masterName)).toEqual([
                    'master_w0.m3u8',
                    'master_w1.m3u8',
                ]);
                expect(layout[0].audioStreams).toEqual(['stream_hd_HD']);
                expect(layout[1].audioStreams).toEqual([]);
                expect(service.canResume(ladder)).toBe(true);
            });

            it('names the video stream directories it would check', () => {
                expect(service.videoStreamDirs(config())).toEqual([
                    'stream_720p_1280x720',
                ]);
            });
        });

        it('keeps two renditions of the same name and size in separate directories', async () => {
            // The form's Add rendition adds a 480p row at 854x480 beside the
            // ladder's own: named alike, both wrote stream_480p_854x480/.
            const rendition = (videoBitrateKbps: number) => ({
                width: 854,
                height: 480,
                videoBitrateKbps,
                copyStream: false,
                audioGroupId: 'hd',
                label: '480p',
            });
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    rendition(1000),
                    rendition(400),
                    rendition(400),
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });
            const varMap = args[args.indexOf('-var_stream_map') + 1];

            expect(varMap).toContain('name:480p_854x480 ');
            expect(varMap).toContain('name:480p_854x480_400k ');
            expect(varMap).toContain('name:480p_854x480_400k_2 ');
            // Every reader of the directories names them the same way.
            expect(
                Object.keys(service.buildStreamChainMap(encodeConfig))
            ).toEqual([
                'stream_480p_854x480',
                'stream_480p_854x480_400k',
                'stream_480p_854x480_400k_2',
                'stream_hd_HD',
            ]);
            expect(
                service
                    .quickTrimStreamTargets(encodeConfig)
                    .filter((t) => t.kind === 'video')
                    .map((t) => t.streamDir)
            ).toEqual([
                'stream_480p_854x480',
                'stream_480p_854x480_400k',
                'stream_480p_854x480_400k_2',
            ]);
        });

        it('should build CPU video args with correct structure', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                    {
                        width: 854,
                        height: 480,
                        videoBitrateKbps: 1000,
                        copyStream: false,
                        audioGroupId: 'mid',
                        label: '480p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                    {
                        id: 'mid',
                        label: 'Standard Audio',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-i');
            expect(args).toContain('/tmp/input.mp4');
            expect(args).toContain('-filter_complex');
            expect(args).toContain('-f');
            expect(args).toContain('hls');
            expect(args).toContain('-master_pl_name');
            expect(args).toContain('master.m3u8');
            expect(args).toContain('-var_stream_map');

            expect(args).toContain('libx264');
            expect(args).not.toContain('h264_nvenc');
            expect(args).not.toContain('h264_videotoolbox');
            expect(args).not.toContain('-hwaccel');

            const filterIdx = args.indexOf('-filter_complex');
            const filterVal = args[filterIdx + 1];
            expect(filterVal).toContain('scale=');
            expect(filterVal).not.toContain('scale_cuda');
            expect(filterVal).not.toContain('scale_vt');
            expect(filterVal).toContain('split=2');

            // 720p -> faster, 480p -> fast
            const preset0Idx = args.indexOf('-preset:v:0');
            expect(args[preset0Idx + 1]).toBe('faster');
            const preset1Idx = args.indexOf('-preset:v:1');
            expect(args[preset1Idx + 1]).toBe('fast');
        });

        /**
         * Square pixels are the output contract, so the tag is on every scaled
         * rendition whichever scaler produced it. Unconditional deliberately:
         * `scale` and `scale_vt` rewrite SAR to preserve the input's display
         * aspect, while `scale_cuda`/`vpp_qsv` inherit their input link's ratio
         * — which, once the ladder widths are display widths, would hand the
         * encoder a 1024x576 frame still tagged 64:45.
         */
        describe('square-pixel output', () => {
            const oneRendition: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1024,
                        height: 576,
                        videoBitrateKbps: 1439,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '576p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            it.each([
                ['cpu', 'scale=1024:576,setsar=1'],
                ['nvidia', 'scale_cuda=1024:576,setsar=1'],
                ['apple', 'scale_vt=w=1024:h=576,setsar=1'],
                ['intel', 'vpp_qsv=w=1024:h=576,setsar=1'],
            ])('tags the %s scaler output square', async (mode, expected) => {
                (service as any).accelMode = mode;

                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: oneRendition,
                });

                const filterVal = args[args.indexOf('-filter_complex') + 1];
                expect(filterVal).toContain(expected);
            });

            it('puts setsar after the scaler, never before it', async () => {
                // A scale filter derives its output link's ratio from its input,
                // so an earlier setsar would simply be overwritten.
                (service as any).accelMode = 'cpu';

                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: oneRendition,
                });

                const filterVal = args[args.indexOf('-filter_complex') + 1];
                expect(filterVal).not.toMatch(/setsar=1,\s*scale/);
                expect(filterVal).toMatch(/scale=1024:576,setsar=1\[vout0\]/);
            });

            it('tags every rendition of a multi-rung ladder', async () => {
                (service as any).accelMode = 'cpu';

                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: {
                        ...oneRendition,
                        videoRenditions: [
                            ...oneRendition.videoRenditions!,
                            {
                                width: 854,
                                height: 480,
                                videoBitrateKbps: 1000,
                                copyStream: false,
                                audioGroupId: 'hd',
                                label: '480p',
                            },
                        ],
                    },
                });

                const filterVal = args[args.indexOf('-filter_complex') + 1];
                expect(filterVal).toContain('scale=1024:576,setsar=1[vout0]');
                expect(filterVal).toContain('scale=854:480,setsar=1[vout1]');
            });

            it('leaves a copy rendition out of the filter graph entirely', async () => {
                // Nothing to tag: a copy never passes through a filter. The
                // shape of a copied stream is settled by refusing it at submit
                // when the source is anamorphic, not here.
                (service as any).accelMode = 'cpu';

                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: {
                        ...oneRendition,
                        videoRenditions: [
                            {
                                ...oneRendition.videoRenditions![0],
                                copyStream: true,
                                sourceTrackIndex: 0,
                            },
                        ],
                    },
                });

                expect(args).not.toContain('-filter_complex');
                expect(args.join(' ')).not.toContain('setsar');
            });
        });

        it('should include -hwaccel cuda when NVIDIA GPU is available', async () => {
            (service as any).accelMode = 'nvidia';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-hwaccel');
            expect(args).toContain('cuda');
            expect(args).toContain('h264_nvenc');
            expect(args).not.toContain('h264_videotoolbox');
            expect(args).not.toContain('videotoolbox');
            expect(args).not.toContain('libx264');

            const filterIdx = args.indexOf('-filter_complex');
            const filterVal = args[filterIdx + 1];
            expect(filterVal).toContain('scale_cuda');
            expect(filterVal).not.toContain('scale_vt');
            expect(filterVal).not.toMatch(/(?<![_a-z])scale=/);

            // 720p -> p5
            const presetIdx = args.indexOf('-preset:v:0');
            expect(args[presetIdx + 1]).toBe('p5');
        });

        it('should use h264_qsv and vpp_qsv when Intel Quick Sync is available', async () => {
            (service as any).accelMode = 'intel';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            // Decode, scale and encode all stay on the GPU: the hwaccel output
            // format has to be qsv for vpp_qsv to accept the frames at all.
            expect(args).toContain('-hwaccel');
            expect(args).toContain('qsv');
            const hwFmtIdx = args.indexOf('-hwaccel_output_format');
            expect(args[hwFmtIdx + 1]).toBe('qsv');

            expect(args).toContain('h264_qsv');
            expect(args).not.toContain('h264_nvenc');
            expect(args).not.toContain('h264_videotoolbox');
            expect(args).not.toContain('libx264');

            const filterIdx = args.indexOf('-filter_complex');
            const filterVal = args[filterIdx + 1];
            expect(filterVal).toContain('vpp_qsv=w=1280:h=720');
            expect(filterVal).not.toContain('scale_cuda');
            expect(filterVal).not.toContain('scale_vt');
            expect(filterVal).not.toMatch(/(?<![_a-z])scale=/);
        });

        it('should use constant quality for a VBR rendition on Quick Sync', async () => {
            (service as any).accelMode = 'intel';

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'video',
                    segmentDuration: 6,
                    videoRenditions: [
                        {
                            width: 1280,
                            height: 720,
                            videoBitrateKbps: 2500,
                            copyStream: false,
                            vbr: true,
                            audioGroupId: 'hd',
                            label: '720p',
                        },
                    ],
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 192,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                } as EncodeConfigDto,
            });

            // QSV's constant-quality mode. look_ahead must be off, or
            // global_quality is ignored and the bitrate cap takes over.
            expect(args).toContain('-global_quality:v:0');
            const laIdx = args.indexOf('-look_ahead:v:0');
            expect(args[laIdx + 1]).toBe('0');
            expect(args).toContain('-maxrate:v:0');
        });

        it('should use h264_videotoolbox when Apple GPU is available', async () => {
            (service as any).accelMode = 'apple';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-hwaccel');
            expect(args).toContain('videotoolbox');
            expect(args).toContain('-hwaccel_output_format');
            expect(args).toContain('videotoolbox_vld');
            expect(args).toContain('h264_videotoolbox');
            expect(args).not.toContain('cuda');
            expect(args).not.toContain('h264_nvenc');
            expect(args).not.toContain('scale_cuda');
            expect(args).not.toContain('libx264');

            const filterIdx = args.indexOf('-filter_complex');
            const filterVal = args[filterIdx + 1];
            expect(filterVal).toContain('scale_vt=');
            expect(filterVal).not.toContain('scale_cuda');
            expect(filterVal).not.toContain('scale=');

            expect(args).toContain('-allow_sw:v:0');
            expect(args).toContain('-realtime:v:0');
            expect(args).toContain('-profile:v:0');
            expect(args).toContain('high');
            expect(args).toContain('2500k');
        });

        it('should use scale_vt with split for multiple Apple GPU renditions', async () => {
            (service as any).accelMode = 'apple';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                    {
                        width: 854,
                        height: 480,
                        videoBitrateKbps: 1000,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '480p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const filterIdx = args.indexOf('-filter_complex');
            const filterVal = args[filterIdx + 1];
            expect(filterVal).toContain('split=2');
            expect(filterVal).toContain('scale_vt=w=1280:h=720');
            expect(filterVal).toContain('scale_vt=w=854:h=480');
            expect(filterVal).not.toContain('scale_cuda');
            expect(filterVal).not.toMatch(/(?<![_a-z])scale=/);

            expect(args).toContain('h264_videotoolbox');
            expect(args).toContain('-allow_sw:v:0');
            expect(args).toContain('-allow_sw:v:1');
        });

        it('decodes a turned source on the CPU and still encodes on VideoToolbox', async () => {
            (service as any).accelMode = 'apple';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                    {
                        width: 854,
                        height: 480,
                        videoBitrateKbps: 1000,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '480p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
                softwareDecode: true,
            });

            // The decode turns the picture; one kept on the device would not.
            expect(args).not.toContain('-hwaccel');
            expect(args).toContain('h264_videotoolbox');

            const filterIdx = args.indexOf('-filter_complex');
            const filterVal = args[filterIdx + 1];
            expect(filterVal).toContain('split=2');
            expect(filterVal).toContain('scale=1280:720');
            expect(filterVal).toContain('scale=854:480');
            expect(filterVal).not.toContain('scale_vt');

            expect(args).toContain('h264_videotoolbox');
            expect(args).toContain('-allow_sw:v:0');
            expect(args).toContain('-allow_sw:v:1');
        });

        it('should use wider bufsize/maxrate multipliers for Apple VBR', async () => {
            (service as any).accelMode = 'apple';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2000,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                        vbr: true,
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            // VBR: maxrate = 2000 * 1.5 = 3000k, bufsize = 2000 * 2 = 4000k
            expect(args).toContain(`${Math.round(2000 * 1.5)}k`);
            expect(args).toContain(`${Math.round(2000 * 2)}k`);
        });

        it('should use standard bufsize/maxrate multipliers for Apple CBR', async () => {
            (service as any).accelMode = 'apple';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2000,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                        vbr: false,
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            // CBR: maxrate = 2000 * 1.07 = 2140k, bufsize = 2000 * 1.5 = 3000k
            expect(args).toContain(`${Math.round(2000 * 1.07)}k`);
            expect(args).toContain(`${Math.round(2000 * 1.5)}k`);
        });

        it('should include -threads in Apple GPU mode', async () => {
            (service as any).accelMode = 'apple';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const threadsIdx = args.indexOf('-threads');
            expect(threadsIdx).toBeGreaterThan(-1);
            expect(args[threadsIdx + 1]).toBe('8');
        });

        it('should include -threads in NVIDIA GPU mode', async () => {
            (service as any).accelMode = 'nvidia';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const threadsIdx = args.indexOf('-threads');
            expect(threadsIdx).toBeGreaterThan(-1);
            expect(args[threadsIdx + 1]).toBe('8');
        });

        it('should set correct audio codec and bitrate', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('aac');
            expect(args).toContain('192k');
        });

        it('should use copy codec for copyStream renditions', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: true,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                        label: '1080p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('copy');
            expect(args).not.toContain('-filter_complex');
        });

        it('should set segment duration', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 10,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const hlsTimeIdx = args.indexOf('-hls_time');
            expect(args[hlsTimeIdx + 1]).toBe('10');
        });

        it('should include audio group and language in var_stream_map', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'English',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const vsmIdx = args.indexOf('-var_stream_map');
            const vsmVal = args[vsmIdx + 1];
            expect(vsmVal).toContain('agroup:hd');
            expect(vsmVal).toContain('language:eng');
        });

        it('should include -threads with default value', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const threadsIdx = args.indexOf('-threads');
            expect(threadsIdx).toBeGreaterThan(-1);
            expect(args[threadsIdx + 1]).toBe('8');
        });

        it('should always use segmentDuration for -hls_time', async () => {
            // The chunk chain is the encoder's decision, not the source's.
            // Overriding -hls_time with the detected source GOP under byte-range
            // output would make segment length a property of whatever file was
            // handed over.
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 10,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const hlsTimeIdx = args.indexOf('-hls_time');
            expect(args[hlsTimeIdx + 1]).toBe('10');
        });

        it('should pin the keyframe cadence for CPU re-encodes', async () => {
            // libx264 would otherwise cut a keyframe at every scene change,
            // which lands off the -g cadence and drags the segment boundary
            // with it. NVENC and VideoToolbox do not scene-cut by default.
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                    {
                        width: 854,
                        height: 480,
                        videoBitrateKbps: 1000,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '480p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('libx264');
            for (const i of [0, 1]) {
                const idx = args.indexOf(`-sc_threshold:v:${i}`);
                expect(idx).toBeGreaterThan(-1);
                expect(args[idx + 1]).toBe('0');
            }
        });

        it('should use -ac:a:N to target audio streams correctly', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                    {
                        width: 640,
                        height: 360,
                        videoBitrateKbps: 600,
                        copyStream: false,
                        audioGroupId: 'low',
                        label: '360p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                    {
                        id: 'low',
                        audioBitrateKbps: 64,
                        channels: 1,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-ac:a:0');
            expect(args).toContain('-ac:a:1');
            expect(args).not.toContain('-ac:0');
            expect(args).not.toContain('-ac:1');
        });
    });

    describe('buildVideoArgs with trimSegments', () => {
        const buildVideoArgs = (opts: any): Promise<string[]> => {
            return (service as any).buildVideoArgs(opts);
        };

        let tmpDir: string;
        beforeEach(() => {
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-trim-'));
        });
        afterEach(() => {
            rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should use concat demuxer when trimSegments present', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
                trimSegments: [
                    { inSec: 10, outSec: 30 },
                    { inSec: 60, outSec: 90 },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: tmpDir,
                encodeConfig,
            });

            expect(args).toContain('-f');
            expect(args).toContain('concat');
            expect(args).toContain('-safe');
            expect(args).toContain('0');
            expect(args).not.toContain('/tmp/input.mp4');

            // Verify concat file was written
            const concatPath = join(tmpDir, 'concat.txt');
            expect(existsSync(concatPath)).toBe(true);
            const content = readFileSync(concatPath, 'utf-8');
            expect(content).toContain('ffconcat version 1.0');
            expect(content).toContain('inpoint 10');
            expect(content).toContain('outpoint 30');
            expect(content).toContain('inpoint 60');
            expect(content).toContain('outpoint 90');
        });

        it('names the source by absolute path, whatever it was given', async () => {
            /*
             * The concat demuxer resolves relative entries against the list
             * file's own directory, so a relative source would be looked for
             * inside outputDir and the trim would fail on a file plainly there.
             *
             * The controller rejects a non-absolute source at ingest, so this
             * cannot happen today — but the sprite packer had exactly this bug
             * and was also safe by a guarantee made in another file,
             * right up until it was not.
             */
            const args = await buildVideoArgs({
                inputPath: 'relative/input.mp4',
                outputDir: tmpDir,
                encodeConfig: {
                    type: 'video',
                    videoRenditions: [
                        {
                            width: 1280,
                            height: 720,
                            videoBitrateKbps: 2500,
                            audioGroupId: 'hd',
                        },
                    ],
                    audioGroups: [
                        { id: 'hd', audioBitrateKbps: 192, channels: 2 },
                    ],
                    trimSegments: [{ inSec: 10, outSec: 30 }],
                },
            });

            expect(args).toContain('concat');
            const content = readFileSync(join(tmpDir, 'concat.txt'), 'utf-8');
            const fileLine = content
                .split('\n')
                .find((line) => line.startsWith("file '"))!;
            const named = fileLine.replace(/^file '(.*)'$/, '$1');
            expect(isAbsolute(named)).toBe(true);
            expect(named.endsWith('relative/input.mp4')).toBe(true);
        });

        it('should use direct input when no trimSegments', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: tmpDir,
                encodeConfig,
            });

            expect(args).toContain('-i');
            expect(args).toContain('/tmp/input.mp4');
            expect(args).not.toContain('concat');
        });

        /*
         * A trimmed ladder longer than the session cap runs in waves, and audio
         * rides with the first one. The later waves map no audio, so the audio
         * filter graph has nothing to feed — and built from no groups it came
         * out empty, which ffmpeg refuses with "No filters specified in the
         * graph description" (exit 234). Every trimmed encode of more than
         * MAX_HARDWARE_SESSIONS re-encoded rungs died on its second wave.
         */
        describe('a wave that carries no audio', () => {
            const ladder = (): EncodeConfigDto => ({
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [1080, 720, 540, 480, 360, 240].map((h) => ({
                    width: Math.round((h * 16) / 9),
                    height: h,
                    videoBitrateKbps: h * 3,
                    copyStream: false,
                    audioGroupId: 'hd',
                })),
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
                trimSegments: [{ inSec: 10, outSec: 30 }],
            });

            const argsForWave = async (
                encodeConfig: EncodeConfigDto,
                waveIndex: number
            ): Promise<string[]> => {
                const waves = planLadderWaves(
                    encodeConfig.videoRenditions!,
                    MAX_HARDWARE_SESSIONS
                );
                // The planner has to have split it, or the case under test is
                // not the case being run.
                expect(waves.length).toBeGreaterThan(1);
                return (service as any).buildVideoArgs(
                    {
                        inputPath: '/tmp/input.mp4',
                        outputDir: tmpDir,
                        encodeConfig,
                    },
                    0,
                    waves[waveIndex]
                );
            };

            it('is given no empty argument, which is what ffmpeg refused', async () => {
                const args = await argsForWave(ladder(), 1);

                expect(args).not.toContain('');
            });

            it('gets the video graph and no audio graph', async () => {
                const args = await argsForWave(ladder(), 1);

                const graphs = args.filter((a) => a === '-filter_complex');
                expect(graphs).toHaveLength(1);

                const graph = args[args.indexOf('-filter_complex') + 1];
                expect(graph).toContain('select=concatdec_select');
                expect(graph).toContain('split=');
                expect(graph).not.toContain('aselect');
                expect(args.join(' ')).not.toContain('[aout');
            });

            it('leaves the first wave, which does carry the audio, alone', async () => {
                const args = await argsForWave(ladder(), 0);

                expect(
                    args.filter((a) => a === '-filter_complex')
                ).toHaveLength(2);
                expect(args.join(' ')).toContain('aselect=concatdec_select');
                expect(args).toContain('[aout0]');
            });
        });
    });

    describe('buildAudioArgs with trimSegments', () => {
        const buildAudioArgs = async (opts: any): Promise<string[]> => {
            return (service as any).buildAudioArgs(opts);
        };

        let tmpDir: string;
        beforeEach(() => {
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-trim-audio-'));
        });
        afterEach(() => {
            rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should use concat demuxer when trimSegments present', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
                trimSegments: [{ inSec: 5, outSec: 15 }],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: tmpDir,
                encodeConfig,
            });

            expect(args).toContain('-f');
            expect(args).toContain('concat');
            expect(args).toContain('-safe');
            expect(args).toContain('0');

            const concatPath = join(tmpDir, 'concat.txt');
            expect(existsSync(concatPath)).toBe(true);
            const content = readFileSync(concatPath, 'utf-8');
            expect(content).toContain('inpoint 5');
            expect(content).toContain('outpoint 15');
        });
    });

    describe('fixMasterPlaylist (private, tested via reflection)', () => {
        const fixMasterPlaylist = (
            outputDir: string,
            config: EncodeConfigDto
        ): Promise<void> => {
            return (service as any).fixMasterPlaylist(outputDir, config);
        };

        let tmpDir: string;

        beforeEach(() => {
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-test-'));
        });

        afterEach(() => {
            rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should use uniform NAME for single-language audio quality tiers', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-VERSION:6',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_6",DEFAULT=YES,LANGUAGE="eng",CHANNELS="2",URI="stream_hd_HD_Audio/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_mid",NAME="audio_7",DEFAULT=NO,LANGUAGE="eng",CHANNELS="2",URI="stream_mid_Standard_Audio/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_low",NAME="audio_8",DEFAULT=NO,LANGUAGE="eng",CHANNELS="1",URI="stream_low_Low_Audio/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'mid',
                        label: 'Standard Audio',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'low',
                        label: 'Low Audio',
                        audioBitrateKbps: 64,
                        channels: 1,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            // All single-language quality tiers share the same NAME so HLS
            // players treat them as one logical audio track (not separate selectable tracks)
            const nameMatches = result.match(/NAME="([^"]+)"/g);
            expect(nameMatches).toEqual([
                'NAME="eng"',
                'NAME="eng"',
                'NAME="eng"',
            ]);
        });

        it('should normalize uppercase LANGUAGE attributes from FFmpeg output', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-VERSION:6',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_6",DEFAULT=YES,LANGUAGE="ENG",CHANNELS="2",URI="stream_hd_English/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_7",DEFAULT=NO,LANGUAGE="FRA",CHANNELS="2",URI="stream_hd_French/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'English',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'hd',
                        label: 'French',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 1,
                        language: 'fra',
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            expect(result).toContain('LANGUAGE="eng"');
            expect(result).toContain('LANGUAGE="fra"');
            expect(result).not.toMatch(/LANGUAGE="[A-Z]/);
        });

        it('should use label for NAME when multiple languages are present', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-VERSION:6',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_6",DEFAULT=YES,LANGUAGE="eng",CHANNELS="2",URI="stream_hd_English/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_7",DEFAULT=NO,LANGUAGE="spa",CHANNELS="2",URI="stream_hd_Spanish/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'English',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'hd',
                        label: 'Spanish',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 1,
                        language: 'spa',
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            const nameMatches = result.match(/NAME="([^"]+)"/g);
            expect(nameMatches).toEqual(['NAME="English"', 'NAME="Spanish"']);
        });

        it('should also work with GROUP-IDs without the group_ prefix', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="audio_2",DEFAULT=YES,LANGUAGE="eng",URI="stream_hd_HD_Audio/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            // Single language → uses language code as NAME, not label
            expect(result).toContain('NAME="eng"');
        });

        it('should set different NAMEs for audio groups from different source tracks', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_eng",NAME="audio_2",DEFAULT=YES,LANGUAGE="eng",URI="stream_eng_English/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_spa",NAME="audio_3",DEFAULT=NO,LANGUAGE="spa",URI="stream_spa_Spanish/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'eng',
                        label: 'English',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'spa',
                        label: 'Spanish',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 1,
                        language: 'spa',
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            expect(result).toContain('NAME="English"');
            expect(result).toContain('NAME="Spanish"');
        });

        it('should fall back to "Audio" when no label or language is set', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_2",DEFAULT=YES,URI="stream_hd_192kbps/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            expect(result).toContain('NAME="Audio"');
        });

        it('should not modify non-audio EXT-X-MEDIA lines', async () => {
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_hd",NAME="audio_2",DEFAULT=YES,URI="stream_hd_HD_Audio/playlist.m3u8"',
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, {
                type: 'video',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            });

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            expect(result).toContain(
                'TYPE=SUBTITLES,GROUP-ID="subs",NAME="English"'
            );
            // Single language → uses language code as NAME
            expect(result).toContain(
                'TYPE=AUDIO,GROUP-ID="group_hd",NAME="eng"'
            );
        });

        it('should add VIDEO groups and VIDEO attribute for multi-angle streams', async () => {
            const config: EncodeConfigDto = {
                type: 'video',
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'tier_0',
                        label: 'main',
                        sourceTrackIndex: 0,
                    },
                    {
                        width: 854,
                        height: 480,
                        videoBitrateKbps: 1000,
                        copyStream: false,
                        audioGroupId: 'tier_0',
                        label: 'pulpit',
                        sourceTrackIndex: 1,
                    },
                ],
                videoTrackNames: [
                    { index: 0, name: 'main' },
                    { index: 1, name: 'pulpit' },
                ],
                audioGroups: [
                    {
                        id: 'tier_0',
                        label: 'English',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            };
            // Each variant names its rendition's stream directory, as the muxer writes it.
            const uri = (i: number) =>
                `stream_${(service as any).videoStreamNames(config.videoRenditions).get(config.videoRenditions![i])}/playlist.m3u8`;
            const masterContent = [
                '#EXTM3U',
                '#EXT-X-VERSION:6',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_tier_0",NAME="eng",URI="stream_English/playlist.m3u8"',
                '#EXT-X-STREAM-INF:BANDWIDTH=4177777,AVERAGE-BANDWIDTH=3822202,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2",AUDIO="group_tier_0"',
                uri(0),
                '',
                '#EXT-X-STREAM-INF:BANDWIDTH=1868063,AVERAGE-BANDWIDTH=1724450,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="group_tier_0"',
                uri(1),
            ].join('\n');
            writeFileSync(join(tmpDir, 'master.m3u8'), masterContent, 'utf-8');

            await fixMasterPlaylist(tmpDir, config);

            const result = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            expect(result).toContain(
                '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="main",NAME="main",DEFAULT=YES'
            );
            expect(result).toContain(
                '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="pulpit",NAME="pulpit",DEFAULT=NO'
            );
            expect(result).toContain('VIDEO="main",AUDIO="group_tier_0"');
            expect(result).toContain('VIDEO="pulpit",AUDIO="group_tier_0"');
        });
    });

    // The `generateAudioOnlyPlaylist` and `generateAnglePlaylists` suites lived
    // here. Both methods are gone: the encoder writes a single spec-correct
    // master and the player narrows it, so that behaviour and its tests belong
    // to the hls package (listVideoAngles / extractAnglePlaylist /
    // extractAudioOnlyPlaylist), against real multi-angle masters rather than
    // against a mocked filesystem.

    describe('fixAudioOnlyMasterPlaylist (private, tested via reflection)', () => {
        const fixAudioOnlyMasterPlaylist = (
            outputDir: string,
            config: EncodeConfigDto
        ): Promise<void> => {
            return (service as any).fixAudioOnlyMasterPlaylist(
                outputDir,
                config
            );
        };

        let tmpDir: string;

        beforeEach(() => {
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-fix-audio-'));
        });

        afterEach(() => {
            rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should do nothing when no audio groups', async () => {
            writeFileSync(
                join(tmpDir, 'master.m3u8'),
                '#EXTM3U\n#EXT-X-VERSION:7\n',
                'utf-8'
            );

            await fixAudioOnlyMasterPlaylist(tmpDir, { type: 'audio' });

            const content = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');
            expect(content).toBe('#EXTM3U\n#EXT-X-VERSION:7\n');
        });

        it('should do nothing when master.m3u8 does not exist', async () => {
            // Should not throw
            await fixAudioOnlyMasterPlaylist(tmpDir, {
                type: 'audio',
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            });
        });

        it('should rewrite master.m3u8 with proper EXT-X-MEDIA and STREAM-INF structure', async () => {
            // Simulate FFmpeg's raw output for audio-only encode
            writeFileSync(
                join(tmpDir, 'master.m3u8'),
                [
                    '#EXTM3U',
                    '#EXT-X-VERSION:7',
                    '#EXT-X-STREAM-INF:BANDWIDTH=192000,CODECS="mp4a.40.2"',
                    'stream_hd_HD_Audio/playlist.m3u8',
                    '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"',
                    'stream_low_Low_Audio/playlist.m3u8',
                    '',
                ].join('\n'),
                'utf-8'
            );

            await fixAudioOnlyMasterPlaylist(tmpDir, {
                type: 'audio',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'low',
                        label: 'Low Audio',
                        audioBitrateKbps: 64,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            });

            const content = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');

            // Single language → all quality tiers share the same NAME
            expect(content).toContain(
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="eng",DEFAULT=YES,LANGUAGE="eng"'
            );
            expect(content).toContain(
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="low",NAME="eng",DEFAULT=YES,LANGUAGE="eng"'
            );

            // Should have STREAM-INF per tier
            expect(content).toContain(
                '#EXT-X-STREAM-INF:BANDWIDTH=192000,CODECS="mp4a.40.2",AUDIO="hd"'
            );
            expect(content).toContain(
                '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2",AUDIO="low"'
            );

            // Should preserve version from original
            expect(content).toContain('#EXT-X-VERSION:7');
        });

        it('should rewrite multi-language audio-only master playlist', async () => {
            writeFileSync(
                join(tmpDir, 'master.m3u8'),
                '#EXTM3U\n#EXT-X-VERSION:7\n',
                'utf-8'
            );

            await fixAudioOnlyMasterPlaylist(tmpDir, {
                type: 'audio',
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'English',
                        audioBitrateKbps: 256,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'hd',
                        label: 'French',
                        audioBitrateKbps: 256,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 1,
                        language: 'fra',
                    },
                    {
                        id: 'low',
                        label: 'English',
                        audioBitrateKbps: 64,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'low',
                        label: 'French',
                        audioBitrateKbps: 64,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 1,
                        language: 'fra',
                    },
                ],
            });

            const content = readFileSync(join(tmpDir, 'master.m3u8'), 'utf-8');

            // EXT-X-MEDIA entries with correct DEFAULT flags
            expect(content).toContain(
                'GROUP-ID="hd",NAME="English",DEFAULT=YES,LANGUAGE="eng"'
            );
            expect(content).toContain(
                'GROUP-ID="hd",NAME="French",DEFAULT=NO,LANGUAGE="fra"'
            );
            expect(content).toContain(
                'GROUP-ID="low",NAME="English",DEFAULT=YES,LANGUAGE="eng"'
            );
            expect(content).toContain(
                'GROUP-ID="low",NAME="French",DEFAULT=NO,LANGUAGE="fra"'
            );

            // Two STREAM-INFs
            expect(content).toContain(
                'BANDWIDTH=256000,CODECS="mp4a.40.2",AUDIO="hd"'
            );
            expect(content).toContain(
                'BANDWIDTH=64000,CODECS="mp4a.40.2",AUDIO="low"'
            );
        });
    });

    describe('buildAudioArgs (private, tested via reflection)', () => {
        const buildAudioArgs = async (opts: any): Promise<string[]> => {
            return (service as any).buildAudioArgs(opts);
        };

        it('should build single-group audio args with master playlist', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'HD',
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-vn');
            expect(args).toContain('-i');
            expect(args).toContain('/tmp/audio.flac');
            expect(args).toContain('-f');
            expect(args).toContain('hls');
            expect(args).toContain('aac');
            expect(args).toContain('-master_pl_name');
            expect(args).toContain('master.m3u8');
            expect(args).toContain('-var_stream_map');
            const varMap = args[args.indexOf('-var_stream_map') + 1];
            expect(varMap).toContain('a:0,name:hd_HD');
            expect(varMap).not.toContain('agroup');
        });

        it('should build multi-group audio args as direct variants without agroup', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 4,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 256,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'HD',
                    },
                    {
                        id: 'mid',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'Standard',
                    },
                    {
                        id: 'low',
                        audioBitrateKbps: 64,
                        channels: 1,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'Mono',
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-master_pl_name');
            expect(args).toContain('master.m3u8');
            expect(args).toContain('-var_stream_map');
            const varMap = args[args.indexOf('-var_stream_map') + 1];
            expect(varMap).toContain('a:0,name:hd_HD');
            expect(varMap).toContain('a:1,name:mid_Standard');
            expect(varMap).toContain('a:2,name:low_Mono');
            expect(varMap).not.toContain('agroup');
        });

        it('should include -threads with default value', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const threadsIdx = args.indexOf('-threads');
            expect(threadsIdx).toBeGreaterThan(-1);
            expect(args[threadsIdx + 1]).toBe('8');
        });

        it('should use copy codec for copyStream audio groups', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        copyStream: true,
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('copy');
            expect(args).not.toContain('aac');
        });

        it('should use the configured segment duration for audio', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'HD',
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const hlsTimeIdx = args.indexOf('-hls_time');
            expect(args[hlsTimeIdx + 1]).toBe('6');
        });

        it('should use default segment duration when none configured', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'HD',
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const hlsTimeIdx = args.indexOf('-hls_time');
            expect(args[hlsTimeIdx + 1]).toBe('6');
        });

        it('should use custom segment duration when configured', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 4,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        label: 'HD',
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const hlsTimeIdx = args.indexOf('-hls_time');
            expect(args[hlsTimeIdx + 1]).toBe('4');
        });

        it('should create direct variants for multi-language audio groups', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 256,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        language: 'eng',
                        label: 'English HD',
                    },
                    {
                        id: 'hd',
                        audioBitrateKbps: 256,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 1,
                        language: 'fra',
                        label: 'French HD',
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            const varMap = args[args.indexOf('-var_stream_map') + 1];
            expect(varMap).toContain('a:0,name:hd_English_HD');
            expect(varMap).toContain('a:1,name:hd_French_HD');
            expect(varMap).not.toContain('agroup');
        });
    });

    /**
     * MPEG-2 on Apple Silicon: VideoToolbox does not decode it, FFmpeg hands
     * `scale_vt` frames in system memory, and every rung fails. One frame tried
     * on the hardware path says so before the encode starts.
     */
    describe('decodesOnDevice', () => {
        const config = (
            renditions: Partial<EncodeConfigDto['videoRenditions'][number]>[]
        ) =>
            ({
                type: 'video',
                videoRenditions: renditions.map((r) => ({
                    width: 1280,
                    height: 720,
                    videoBitrateKbps: 2500,
                    copyStream: false,
                    ...r,
                })),
            }) as EncodeConfigDto;
        const ffmpegCalls = () =>
            mockExecFile.mock.calls.map((c) => c[1] as string[]);

        it('asks nothing on a path that decodes on the CPU', async () => {
            (service as any).accelMode = 'cpu';
            expect(await service.decodesOnDevice('/in.mpg', config([{}]))).toBe(
                true
            );
            expect(mockExecFile).not.toHaveBeenCalled();
        });

        it('asks nothing of a ladder that only copies', async () => {
            (service as any).accelMode = 'apple';
            expect(
                await service.decodesOnDevice(
                    '/in.mp4',
                    config([{ copyStream: true }])
                )
            ).toBe(true);
            expect(mockExecFile).not.toHaveBeenCalled();
        });

        it('tries one frame of each re-encoded track as the ladder would', async () => {
            (service as any).accelMode = 'apple';
            expect(
                await service.decodesOnDevice(
                    '/in.mp4',
                    config([
                        { sourceTrackIndex: 0 },
                        { sourceTrackIndex: 1 },
                        { sourceTrackIndex: 1 },
                    ])
                )
            ).toBe(true);
            const calls = ffmpegCalls();
            expect(calls).toHaveLength(2);
            for (const args of calls) {
                expect(args).toContain('videotoolbox_vld');
                expect(args.join(' ')).toContain('scale_vt=');
                expect(args).toContain('h264_videotoolbox');
                expect(args).toEqual(
                    expect.arrayContaining(['-frames:v', '1'])
                );
            }
            expect(calls.map((a) => a[a.indexOf('-map') + 1])).toEqual([
                '0:v:0',
                '0:v:1',
            ]);
        });

        it('is false when FFmpeg refuses the frame', async () => {
            (service as any).accelMode = 'apple';
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function')
                    cb(
                        Object.assign(new Error('Function not implemented'), {
                            code: 178,
                        }),
                        {
                            stdout: '',
                            stderr: '',
                        }
                    );
            });
            expect(await service.decodesOnDevice('/in.mpg', config([{}]))).toBe(
                false
            );
        });
    });

    describe('encode', () => {
        let tmpDir: string;
        let alignmentOffsetSpy: MockInstance;
        let probeDurationSpy: MockInstance;
        let fixMasterPlaylistSpy: MockInstance;
        let fixAudioOnlyMasterPlaylistSpy: MockInstance;
        let probeFrameRateSpy: MockInstance;

        const baseEncodeConfig: EncodeConfigDto = {
            type: 'video',
            segmentDuration: 6,
            videoRenditions: [
                {
                    width: 1280,
                    height: 720,
                    videoBitrateKbps: 2500,
                    copyStream: false,
                    audioGroupId: 'hd',
                    label: '720p',
                },
            ],
            audioGroups: [
                {
                    id: 'hd',
                    audioBitrateKbps: 192,
                    channels: 2,
                    audioCodec: 'aac',
                    sourceTrackIndex: 0,
                },
            ],
        };

        function makeEncodeOpts(
            overrides: Partial<EncodeOptions> = {}
        ): EncodeOptions {
            return {
                sessionId: 'test-session',
                inputPath: '/tmp/input.mp4',
                outputDir: join(tmpDir, 'output'),
                encodeConfig: baseEncodeConfig,
                onProgress: vi.fn(),
                ...overrides,
            };
        }

        beforeEach(() => {
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-encode-'));
            mockSpawn.mockReset();
            alignmentOffsetSpy = vi
                .spyOn(service as any, 'computeAlignmentOffset')
                .mockResolvedValue(0);
            probeDurationSpy = vi
                .spyOn(service as any, 'probeDuration')
                .mockResolvedValue(100);
            fixMasterPlaylistSpy = vi
                .spyOn(service as any, 'fixMasterPlaylist')
                .mockResolvedValue(undefined);
            fixAudioOnlyMasterPlaylistSpy = vi
                .spyOn(service as any, 'fixAudioOnlyMasterPlaylist')
                .mockResolvedValue(undefined);
            probeFrameRateSpy = vi
                .spyOn(service as any, 'probeFrameRate')
                .mockResolvedValue(30);
        });

        afterEach(() => {
            rmSync(tmpDir, { recursive: true, force: true });
            alignmentOffsetSpy.mockRestore();
            probeDurationSpy.mockRestore();
            fixMasterPlaylistSpy.mockRestore();
            fixAudioOnlyMasterPlaylistSpy.mockRestore();
            probeFrameRateSpy.mockRestore();
        });

        it('decodes in software when the hardware cannot decode the source', async () => {
            (service as any).accelMode = 'apple';
            vi.spyOn(service, 'decodesOnDevice').mockResolvedValue(false);
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();
            mockProc.emitClose(0);
            await promise;

            const args = mockSpawn.mock.calls[0][1] as string[];
            expect(args).not.toContain('-hwaccel');
            expect(args.join(' ')).toContain('scale=1280:720');
            expect(args).toContain('h264_videotoolbox');
        });

        it('keeps the hardware decode when the hardware decodes the source', async () => {
            (service as any).accelMode = 'apple';
            vi.spyOn(service, 'decodesOnDevice').mockResolvedValue(true);
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();
            mockProc.emitClose(0);
            await promise;

            const args = mockSpawn.mock.calls[0][1] as string[];
            expect(args).toContain('-hwaccel');
            expect(args.join(' ')).toContain('scale_vt=w=1280:h=720');
        });

        it('should resolve with outputDir and masterPlaylist on success', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts();
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitClose(0);

            const result = await promise;
            expect(result.outputDir).toBe(opts.outputDir);
            expect(result.masterPlaylist).toBe('master.m3u8');
            expect(result.segmentFormat).toBe('fmp4');
        });

        it('should always report fmp4, aligned or not', async () => {
            // The container is not a property of the input: a source whose
            // streams do not start together is seeked into alignment rather than
            // escaped into MPEG-TS.
            for (const offset of [0, 0.1]) {
                alignmentOffsetSpy.mockResolvedValue(offset);
                const mockProc = createMockProcess();
                mockSpawn.mockReturnValue(mockProc);

                const promise = service.encode(makeEncodeOpts());
                await flushPromises();
                mockProc.emitClose(0);

                const result = await promise;
                expect(result.segmentFormat).toBe('fmp4');

                const args: string[] = mockSpawn.mock.calls.at(-1)![1];
                expect(args).toContain('-hls_segment_type');
                expect(args[args.indexOf('-hls_segment_type') + 1]).toBe(
                    'fmp4'
                );
                expect(args).toContain('-hls_fmp4_init_filename');
            }
        });

        it('should seek the input, before -i, on a misaligned source', async () => {
            alignmentOffsetSpy.mockResolvedValue(0.1);
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();
            mockProc.emitClose(0);
            await promise;

            const args: string[] = mockSpawn.mock.calls[0][1];
            const ssIdx = args.indexOf('-ss');
            expect(ssIdx).toBeGreaterThan(-1);
            expect(args[ssIdx + 1]).toBe('0.1');
            // Input-level, so it reaches copy-mode streams too — which means
            // it has to be stated before the input it applies to.
            expect(ssIdx).toBeLessThan(args.indexOf('-i'));
        });

        it('should not seek an aligned source', async () => {
            alignmentOffsetSpy.mockResolvedValue(0);
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();
            mockProc.emitClose(0);
            await promise;

            const args: string[] = mockSpawn.mock.calls[0][1];
            expect(args).not.toContain('-ss');
        });

        it('should fold the alignment into the trim in-points rather than seeking twice', async () => {
            alignmentOffsetSpy.mockResolvedValue(0.5);
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts({
                encodeConfig: {
                    ...baseEncodeConfig,
                    trimSegments: [
                        { inSec: 0, outSec: 30 },
                        { inSec: 60, outSec: 90 },
                    ],
                },
            });
            const promise = service.encode(opts);
            // The trim path writes concat.txt with real fs I/O before it
            // spawns, and under a loaded event loop ten setImmediate turns are
            // not always enough to cross it — a close emitted before the
            // process exists is a close nobody hears, and the encode hangs to
            // the test timeout. Wait for the spawn itself instead.
            await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
            mockProc.emitClose(0);
            await promise;

            const args: string[] = mockSpawn.mock.calls[0][1];
            expect(args).not.toContain('-ss');

            const concat = readFileSync(
                join(opts.outputDir, 'concat.txt'),
                'utf-8'
            );
            // Only the range starting inside the misaligned head moves.
            expect(concat).toContain('inpoint 0.5');
            expect(concat).toContain('inpoint 60');
        });

        it('should measure progress against the duration it will write', async () => {
            // FFmpeg never reaches the source's full duration on an aligned
            // encode — the head it seeked past is duration it will not write —
            // so leaving the offset in would park the bar short of 100%.
            alignmentOffsetSpy.mockResolvedValue(10);
            probeDurationSpy.mockResolvedValue(100);
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const onProgress = vi.fn();
            const promise = service.encode(makeEncodeOpts({ onProgress }));
            await flushPromises();

            mockProc.emitStderr('out_time_us=45000000\n');
            mockProc.emitClose(0);
            await promise;

            // 45s of a 90s output, not 45% of the source's 100s.
            expect(onProgress).toHaveBeenCalledWith(50);
        });

        it('should call spawn with "ffmpeg" and correct args', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts();
            const promise = service.encode(opts);
            await flushPromises();

            expect(mockSpawn).toHaveBeenCalledWith(
                'ffmpeg',
                expect.any(Array),
                {
                    stdio: ['ignore', 'pipe', 'pipe'],
                }
            );

            const args: string[] = mockSpawn.mock.calls[0][1];
            expect(args).toContain('-i');
            expect(args).toContain(opts.inputPath);
            expect(args).toContain('-f');
            expect(args).toContain('hls');

            mockProc.emitClose(0);
            await promise;
        });

        it('should reject when FFmpeg exits with non-zero code', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts();
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitStderr('Error: something went wrong\n');
            mockProc.emitClose(1);

            await expect(promise).rejects.toThrow('FFmpeg exited with code 1');
        });

        it('should include signal in error message when killed', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();

            mockProc.emitClose(null as any, 'SIGKILL');

            await expect(promise).rejects.toThrow('signal: SIGKILL');
        });

        it('should reject when FFmpeg process emits an error event', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();

            mockProc.emitError(new Error('ENOENT: ffmpeg not found'));

            await expect(promise).rejects.toThrow(
                'FFmpeg spawn error: ENOENT: ffmpeg not found'
            );
        });

        it('should report progress via onProgress callback', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);
            probeDurationSpy.mockResolvedValue(100);

            const onProgress = vi.fn();
            const opts = makeEncodeOpts({ onProgress });
            const promise = service.encode(opts);
            await flushPromises();

            // 50% progress (50s out of 100s)
            mockProc.emitStderr('out_time_us=50000000\n');
            // 75% progress
            mockProc.emitStderr('out_time_us=75000000\n');

            mockProc.emitClose(0);
            await promise;

            expect(onProgress).toHaveBeenCalled();
            const calls = onProgress.mock.calls.map((c: any[]) => c[0]);
            expect(calls).toContain(50);
            expect(calls).toContain(75);
        });

        it('reports only the finish when duration is unknown', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);
            probeDurationSpy.mockResolvedValue(0);

            const onProgress = vi.fn();
            const promise = service.encode(makeEncodeOpts({ onProgress }));
            await flushPromises();

            mockProc.emitStderr('out_time_us=50000000\n');
            mockProc.emitClose(0);
            await promise;

            // Nothing can be said about how far along it is, but finishing is
            // still worth reporting — the bar otherwise sits empty at the end.
            expect(onProgress.mock.calls.map((c: any[]) => c[0])).toEqual([
                100,
            ]);
        });

        it('caps running progress at 99.9% and reports 100 once finished', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);
            probeDurationSpy.mockResolvedValue(100);

            const onProgress = vi.fn();
            const promise = service.encode(makeEncodeOpts({ onProgress }));
            await flushPromises();

            // 150% worth of time (150s out of 100s)
            mockProc.emitStderr('out_time_us=150000000\n');
            mockProc.emitClose(0);
            await promise;

            const calls = onProgress.mock.calls.map((c: any[]) => c[0]);
            // Capped while running, so a rounded 100 never claims a finish that
            // has not happened — and lifted at the end, or a finished encode
            // sits at 99.9% through the whole upload phase.
            expect(calls.slice(0, -1).every((v: number) => v <= 99.9)).toBe(
                true
            );
            expect(calls.at(-1)).toBe(100);
        });

        it('should fix the single master playlist for video type', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts();
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitClose(0);
            await promise;

            expect(fixMasterPlaylistSpy).toHaveBeenCalledWith(
                opts.outputDir,
                opts.encodeConfig
            );
            // One spec-correct master carries every angle as an EXT-X-MEDIA
            // rendition group; nothing writes a file per angle any more.
            expect(fixAudioOnlyMasterPlaylistSpy).not.toHaveBeenCalled();
        });

        it('should not call fixMasterPlaylist for audio type', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts({
                encodeConfig: {
                    type: 'audio',
                    segmentDuration: 6,
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 128,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                },
            });
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitClose(0);
            await promise;

            expect(fixMasterPlaylistSpy).not.toHaveBeenCalled();
        });

        it('always resolves to master.m3u8, whatever the angles', async () => {
            // The encoder writes one spec-correct master carrying every camera
            // angle as an EXT-X-MEDIA rendition group, so there is one name and
            // it never varies. Narrowing to an angle or to audio is the player's
            // job (extractAnglePlaylist / extractAudioOnlyPlaylist in the hls
            // package).
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();

            mockProc.emitClose(0);
            const result = await promise;

            expect(result.masterPlaylist).toBe('master.m3u8');
        });

        it('should call fixAudioOnlyMasterPlaylist for audio type', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts({
                encodeConfig: {
                    type: 'audio',
                    segmentDuration: 6,
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 192,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                        {
                            id: 'low',
                            audioBitrateKbps: 64,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                },
            });
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitClose(0);
            await promise;

            expect(fixAudioOnlyMasterPlaylistSpy).toHaveBeenCalledWith(
                opts.outputDir,
                opts.encodeConfig
            );
        });

        it('should not call fixAudioOnlyMasterPlaylist for video type', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts();
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitClose(0);
            await promise;

            expect(fixAudioOnlyMasterPlaylistSpy).not.toHaveBeenCalled();
        });

        it('creates the stream directories the encode writes, and no others', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const opts = makeEncodeOpts();
            const promise = service.encode(opts);
            await flushPromises();

            mockProc.emitClose(0);
            await promise;

            // 1 video rendition + 1 audio group = 2 stream dirs, each with a
            // chunk chain: an unnamed stream_0 would be found by the segment
            // pipeline with neither.
            const dirs = Object.keys(
                service.buildStreamChainMap(opts.encodeConfig)
            );
            expect(dirs).toHaveLength(2);
            for (const dir of dirs) {
                expect(existsSync(join(opts.outputDir, dir))).toBe(true);
            }
            expect(existsSync(join(opts.outputDir, 'stream_0'))).toBe(false);
        });

        it('should clear activeProcess after completion', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();

            expect((service as any).activeProcess).toBe(mockProc);

            mockProc.emitClose(0);
            await promise;

            expect((service as any).activeProcess).toBeNull();
        });

        it('should clear activeProcess after error', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();

            mockProc.emitClose(1);

            await expect(promise).rejects.toThrow();
            expect((service as any).activeProcess).toBeNull();
        });

        it('should include stderr tail in error message on failure', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const promise = service.encode(makeEncodeOpts());
            await flushPromises();

            mockProc.emitStderr('Processing frames...\n');
            mockProc.emitStderr('Error: codec not found\n');
            mockProc.emitClose(1);

            await expect(promise).rejects.toThrow('codec not found');
        });
    });

    describe('killActiveProcess', () => {
        it('should send SIGTERM to the active process', () => {
            const mockProc = createMockProcess();
            (service as any).activeProcess = mockProc;

            service.killActiveProcess();

            expect(mockProc.kill).toHaveBeenCalledWith('SIGTERM');
        });

        it('should be a no-op when no active process', () => {
            (service as any).activeProcess = null;

            expect(() => service.killActiveProcess()).not.toThrow();
        });

        it('should not kill an already-killed process', () => {
            const mockProc = createMockProcess();
            mockProc.killed = true;
            (service as any).activeProcess = mockProc;

            service.killActiveProcess();

            expect(mockProc.kill).not.toHaveBeenCalled();
        });
    });

    describe('onModuleDestroy', () => {
        it('should kill active FFmpeg process', async () => {
            const mockProc = createMockProcess();
            (service as any).activeProcess = mockProc;

            const destroyPromise = service.onModuleDestroy();

            // Simulate process exit after SIGTERM
            mockProc.emit('close', 0, 'SIGTERM');
            await destroyPromise;

            expect(mockProc.kill).toHaveBeenCalledWith('SIGTERM');
            expect((service as any).activeProcess).toBeNull();
        });

        it('should be a no-op when no active process', async () => {
            (service as any).activeProcess = null;
            await expect(service.onModuleDestroy()).resolves.toBeUndefined();
        });

        it('should not kill already-killed process', async () => {
            const mockProc = createMockProcess();
            mockProc.killed = true;
            (service as any).activeProcess = mockProc;

            await service.onModuleDestroy();

            expect(mockProc.kill).not.toHaveBeenCalled();
        });
    });

    describe('fixMasterPlaylistAudioNames', () => {
        it('should fix NAME attributes for multi-language groups using label ?? language ?? Audio', () => {
            const config = {
                type: 'video' as const,
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'English HD',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'hd',
                        label: 'Spanish HD',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 1,
                        language: 'spa',
                    },
                ],
            };

            const content = [
                '#EXTM3U',
                '#EXT-X-VERSION:7',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",DEFAULT=YES,URI="stream_hd_English_HD/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",DEFAULT=NO,URI="stream_hd_Spanish_HD/playlist.m3u8"',
            ].join('\n');

            const result = (service as any).fixMasterPlaylistAudioNames(
                content,
                config
            );
            const lines = result.split('\n');

            expect(lines[2]).toContain('NAME="English HD"');
            expect(lines[3]).toContain('NAME="Spanish HD"');
        });

        it('should fix NAME attributes for single-language groups using language ?? Audio', () => {
            const config = {
                type: 'video' as const,
                audioGroups: [
                    {
                        id: 'hd',
                        label: 'HD Audio',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                    {
                        id: 'low',
                        label: 'Low Audio',
                        audioBitrateKbps: 96,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            };

            const content = [
                '#EXTM3U',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",DEFAULT=YES,URI="stream_hd_HD_Audio/playlist.m3u8"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="low",NAME="old",DEFAULT=YES,URI="stream_low_Low_Audio/playlist.m3u8"',
            ].join('\n');

            const result = (service as any).fixMasterPlaylistAudioNames(
                content,
                config
            );
            const lines = result.split('\n');

            // Single language: both should use language name "eng"
            expect(lines[1]).toContain('NAME="eng"');
            expect(lines[2]).toContain('NAME="eng"');
        });

        it('should use "Audio" as NAME fallback when no language is set (single-language)', () => {
            const config = {
                type: 'video' as const,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const content =
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",DEFAULT=YES,URI="stream_hd_192kbps/playlist.m3u8"';

            const result = (service as any).fixMasterPlaylistAudioNames(
                content,
                config
            );
            expect(result).toContain('NAME="Audio"');
        });

        it('should return content unchanged when audioGroups is empty', () => {
            const config = { type: 'video' as const, audioGroups: [] };
            const content =
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",URI="stream_hd_foo/playlist.m3u8"';
            expect(
                (service as any).fixMasterPlaylistAudioNames(content, config)
            ).toBe(content);
        });

        it('should return content unchanged when audioGroups is undefined', () => {
            const config = { type: 'video' as const };
            const content =
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",URI="stream_hd_foo/playlist.m3u8"';
            expect(
                (service as any).fixMasterPlaylistAudioNames(content, config)
            ).toBe(content);
        });

        it('should leave lines without a matching URI unchanged', () => {
            const config = {
                type: 'video' as const,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            };

            const content = [
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",URI="stream_NOMATCH/playlist.m3u8"',
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000',
                'stream_hd_192kbps/playlist.m3u8',
            ].join('\n');

            const result = (service as any).fixMasterPlaylistAudioNames(
                content,
                config
            );
            const lines = result.split('\n');

            // The audio line URI doesn't match any built URI, so NAME stays "old"
            expect(lines[0]).toContain('NAME="old"');
            // Non-audio lines are untouched
            expect(lines[1]).toBe('#EXT-X-STREAM-INF:BANDWIDTH=5000000');
            expect(lines[2]).toBe('stream_hd_192kbps/playlist.m3u8');
        });
    });

    describe('fixMasterPlaylistVideoGroups', () => {
        it('should return content unchanged when there is a single source track', () => {
            const config = {
                type: 'video' as const,
                videoRenditions: [
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 3000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                ],
            };

            const content =
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000\nstream_0/playlist.m3u8';
            expect(
                (service as any).fixMasterPlaylistVideoGroups(content, config)
            ).toBe(content);
        });

        it('should return content unchanged when videoRenditions is empty', () => {
            const config = { type: 'video' as const, videoRenditions: [] };
            const content = '#EXTM3U\n#EXT-X-VERSION:7';
            expect(
                (service as any).fixMasterPlaylistVideoGroups(content, config)
            ).toBe(content);
        });

        it('should add VIDEO attributes and EXT-X-MEDIA VIDEO entries for multiple tracks', () => {
            const config = {
                type: 'video' as const,
                videoRenditions: [
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 1,
                        audioGroupId: 'hd',
                    },
                ],
            };

            const content = [
                '#EXTM3U',
                '#EXT-X-VERSION:7',
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000',
                variantUri(config.videoRenditions, 0),
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000',
                variantUri(config.videoRenditions, 1),
            ].join('\n');

            const result = (service as any).fixMasterPlaylistVideoGroups(
                content,
                config
            );

            // Should contain EXT-X-MEDIA VIDEO entries
            expect(result).toContain(
                '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="Angle_0",NAME="Angle 0",DEFAULT=YES'
            );
            expect(result).toContain(
                '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="Angle_1",NAME="Angle 1",DEFAULT=NO'
            );
            // Should add VIDEO= to STREAM-INF lines
            expect(result).toContain('VIDEO="Angle_0"');
            expect(result).toContain('VIDEO="Angle_1"');
        });

        it('should use custom videoTrackNames when provided', () => {
            const config = {
                type: 'video' as const,
                videoRenditions: [
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 1,
                        audioGroupId: 'hd',
                    },
                ],
                videoTrackNames: [
                    { index: 0, name: 'Main Camera' },
                    { index: 1, name: 'Side Camera' },
                ],
            };

            const content = [
                '#EXTM3U',
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000',
                variantUri(config.videoRenditions, 0),
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000',
                variantUri(config.videoRenditions, 1),
            ].join('\n');

            const result = (service as any).fixMasterPlaylistVideoGroups(
                content,
                config
            );

            expect(result).toContain('NAME="Main Camera"');
            expect(result).toContain('NAME="Side Camera"');
            expect(result).toContain('VIDEO="Main_Camera"');
            expect(result).toContain('VIDEO="Side_Camera"');
        });

        it('should insert VIDEO before AUDIO when AUDIO= is already present', () => {
            const config = {
                type: 'video' as const,
                videoRenditions: [
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 1,
                        audioGroupId: 'hd',
                    },
                ],
            };

            const content = [
                '#EXTM3U',
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="hd"',
                variantUri(config.videoRenditions, 0),
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="hd"',
                variantUri(config.videoRenditions, 1),
            ].join('\n');

            const result = (service as any).fixMasterPlaylistVideoGroups(
                content,
                config
            );
            const lines = result.split('\n');

            // Find the STREAM-INF lines and check VIDEO is placed before AUDIO
            const streamInfLines = lines.filter((l) =>
                l.startsWith('#EXT-X-STREAM-INF:')
            );
            for (const line of streamInfLines) {
                expect(line).toMatch(/VIDEO="[^"]+",AUDIO="hd"/);
            }
        });
    });

    describe('buildVideoStreamName', () => {
        it('should use label and track index when multiTrack is true', () => {
            const rendition = {
                width: 1920,
                height: 1080,
                videoBitrateKbps: 5000,
                copyStream: false,
                audioGroupId: 'hd',
                label: '1080p',
                sourceTrackIndex: 2,
            };
            const result = (service as any).buildVideoStreamName(
                rendition,
                true
            );
            expect(result).toBe('1080p_t2_1920x1080');
        });

        it('should use label without track index when multiTrack is false', () => {
            const rendition = {
                width: 1920,
                height: 1080,
                videoBitrateKbps: 5000,
                copyStream: false,
                audioGroupId: 'hd',
                label: '1080p',
            };
            const result = (service as any).buildVideoStreamName(
                rendition,
                false
            );
            expect(result).toBe('1080p_1920x1080');
        });

        it('should fall back to heightp when label is not set', () => {
            const rendition = {
                width: 1280,
                height: 720,
                videoBitrateKbps: 3000,
                copyStream: false,
                audioGroupId: 'hd',
            };
            const result = (service as any).buildVideoStreamName(
                rendition,
                false
            );
            expect(result).toBe('720p_1280x720');
        });

        it('should fall back to heightp with track index when label is not set and multiTrack is true', () => {
            const rendition = {
                width: 1280,
                height: 720,
                videoBitrateKbps: 3000,
                copyStream: false,
                audioGroupId: 'hd',
                sourceTrackIndex: 1,
            };
            const result = (service as any).buildVideoStreamName(
                rendition,
                true
            );
            expect(result).toBe('720p_t1_1280x720');
        });

        it('should replace spaces in label with underscores', () => {
            const rendition = {
                width: 1920,
                height: 1080,
                videoBitrateKbps: 5000,
                copyStream: false,
                audioGroupId: 'hd',
                label: 'Full HD',
            };
            const result = (service as any).buildVideoStreamName(
                rendition,
                false
            );
            expect(result).toBe('Full_HD_1920x1080');
        });

        it('should default sourceTrackIndex to 0 when not set and multiTrack is true', () => {
            const rendition = {
                width: 1920,
                height: 1080,
                videoBitrateKbps: 5000,
                copyStream: false,
                audioGroupId: 'hd',
                label: '1080p',
            };
            const result = (service as any).buildVideoStreamName(
                rendition,
                true
            );
            expect(result).toBe('1080p_t0_1920x1080');
        });
    });

    /**
     * Which stream directories share a byte-range chunk chain. The names have to
     * come out of the same builders `buildVideoArgs` names the directories with
     * — a chain keyed on a name nothing writes packs nothing.
     */
    describe('buildStreamChainMap', () => {
        const rendition = (over: Record<string, unknown> = {}) => ({
            width: 1920,
            height: 1080,
            videoBitrateKbps: 5000,
            copyStream: false,
            audioGroupId: 'hd',
            ...over,
        });

        const audioGroup = (over: Record<string, unknown> = {}) => ({
            id: 'hd',
            label: 'HD_Audio',
            audioBitrateKbps: 192,
            channels: 2,
            audioCodec: 'aac' as const,
            sourceTrackIndex: 0,
            ...over,
        });

        it('gives each angle its own chain, and all audio one', () => {
            const config = {
                type: 'video',
                videoRenditions: [
                    rendition({ label: '1080p', sourceTrackIndex: 0 }),
                    rendition({
                        label: '720p',
                        width: 1280,
                        height: 720,
                        sourceTrackIndex: 0,
                    }),
                    rendition({ label: 'Side', sourceTrackIndex: 1 }),
                ],
                audioGroups: [
                    audioGroup(),
                    audioGroup({ id: 'sd', label: 'SD_Audio' }),
                ],
            } as unknown as EncodeConfigDto;

            expect(service.buildStreamChainMap(config)).toEqual({
                // Two tracks in play, so the directory names carry `_t<n>` —
                // the same multiTrack test buildVideoArgs applies.
                stream_1080p_t0_1920x1080: 'v0',
                stream_720p_t0_1280x720: 'v0',
                stream_Side_t1_1920x1080: 'v1',
                stream_hd_HD_Audio: 'a',
                stream_sd_SD_Audio: 'a',
            });
        });

        it('needs no special case for a single angle', () => {
            const config = {
                type: 'video',
                videoRenditions: [
                    rendition({ label: '1080p' }),
                    rendition({ label: '720p', width: 1280, height: 720 }),
                ],
                audioGroups: [audioGroup()],
            } as unknown as EncodeConfigDto;

            expect(service.buildStreamChainMap(config)).toEqual({
                stream_1080p_1920x1080: 'v0',
                stream_720p_1280x720: 'v0',
                stream_hd_HD_Audio: 'a',
            });
        });

        it('maps an audio-only encode to the audio chain alone', () => {
            const config = {
                type: 'audio',
                audioGroups: [
                    audioGroup(),
                    audioGroup({ id: 'low', label: '64kbps' }),
                ],
            } as unknown as EncodeConfigDto;

            expect(service.buildStreamChainMap(config)).toEqual({
                stream_hd_HD_Audio: 'a',
                stream_low_64kbps: 'a',
            });
        });
    });

    describe('FFmpeg timeout', () => {
        let tmpDir: string;
        let alignmentOffsetSpy: MockInstance;
        let probeDurationSpy: MockInstance;
        let fixMasterPlaylistSpy: MockInstance;
        let fixAudioOnlyMasterPlaylistSpy: MockInstance;
        let probeFrameRateSpy: MockInstance;

        const baseEncodeConfig: EncodeConfigDto = {
            type: 'video',
            segmentDuration: 6,
            videoRenditions: [
                {
                    width: 1280,
                    height: 720,
                    videoBitrateKbps: 2500,
                    copyStream: false,
                    audioGroupId: 'hd',
                    label: '720p',
                },
            ],
            audioGroups: [
                {
                    id: 'hd',
                    audioBitrateKbps: 192,
                    channels: 2,
                    audioCodec: 'aac',
                    sourceTrackIndex: 0,
                },
            ],
        };

        beforeEach(() => {
            vi.useFakeTimers();
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-timeout-'));
            mockSpawn.mockReset();
            alignmentOffsetSpy = vi
                .spyOn(service as any, 'computeAlignmentOffset')
                .mockResolvedValue(0);
            probeDurationSpy = vi
                .spyOn(service as any, 'probeDuration')
                .mockResolvedValue(100);
            fixMasterPlaylistSpy = vi
                .spyOn(service as any, 'fixMasterPlaylist')
                .mockResolvedValue(undefined);
            fixAudioOnlyMasterPlaylistSpy = vi
                .spyOn(service as any, 'fixAudioOnlyMasterPlaylist')
                .mockResolvedValue(undefined);
            probeFrameRateSpy = vi
                .spyOn(service as any, 'probeFrameRate')
                .mockResolvedValue(30);
        });

        afterEach(() => {
            vi.useRealTimers();
            rmSync(tmpDir, { recursive: true, force: true });
            alignmentOffsetSpy.mockRestore();
            probeDurationSpy.mockRestore();
            fixMasterPlaylistSpy.mockRestore();
            fixAudioOnlyMasterPlaylistSpy.mockRestore();
            probeFrameRateSpy.mockRestore();
        });

        it('should reject when FFmpeg times out', async () => {
            (service as any).timeoutMs = 500;
            const proc = createMockProcess();
            mockSpawn.mockReturnValue(proc);

            const promise = service.encode({
                sessionId: 'timeout-test',
                inputPath: '/tmp/input.mp4',
                outputDir: join(tmpDir, 'output'),
                encodeConfig: baseEncodeConfig,
                onProgress: vi.fn(),
            });

            // Let microtasks settle (buildVideoArgs is async)
            await vi.advanceTimersByTimeAsync(0);

            // Advance past the timeout threshold
            vi.advanceTimersByTime(600);

            await expect(promise).rejects.toThrow(
                'FFmpeg timed out after 500ms'
            );
            expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
        });

        it('should not time out when timeoutMs is 0 (disabled)', async () => {
            (service as any).timeoutMs = 0;
            const proc = createMockProcess();
            mockSpawn.mockReturnValue(proc);

            const promise = service.encode({
                sessionId: 'no-timeout-test',
                inputPath: '/tmp/input.mp4',
                outputDir: join(tmpDir, 'output'),
                encodeConfig: baseEncodeConfig,
                onProgress: vi.fn(),
            });

            // Let microtasks settle
            await vi.advanceTimersByTimeAsync(0);

            // Advance a long time — should not reject
            vi.advanceTimersByTime(60_000);

            // Process completes normally
            proc.emitClose(0);
            const result = await promise;
            expect(result.masterPlaylist).toBe('master.m3u8');
            expect(proc.kill).not.toHaveBeenCalled();
        });

        it('should not fire timeout when process completes before timeout', async () => {
            (service as any).timeoutMs = 5000;
            const proc = createMockProcess();
            mockSpawn.mockReturnValue(proc);

            const promise = service.encode({
                sessionId: 'fast-complete-test',
                inputPath: '/tmp/input.mp4',
                outputDir: join(tmpDir, 'output'),
                encodeConfig: baseEncodeConfig,
                onProgress: vi.fn(),
            });

            // Let microtasks settle
            await vi.advanceTimersByTimeAsync(0);

            // Process completes before timeout
            proc.emitClose(0);
            const result = await promise;
            expect(result.masterPlaylist).toBe('master.m3u8');

            // Advance past the timeout — should not cause any issues
            vi.advanceTimersByTime(10_000);
            expect(proc.kill).not.toHaveBeenCalled();
        });
    });

    describe('fixMasterPlaylist read error path', () => {
        it('should return silently when master.m3u8 does not exist', async () => {
            const nonExistentDir = join(
                tmpdir(),
                'non-existent-dir-' + Date.now()
            );
            // Should not throw — the method catches readFile errors and returns
            await expect(
                (service as any).fixMasterPlaylist(nonExistentDir, {
                    type: 'video',
                    audioGroups: [
                        {
                            id: 'hd',
                            label: 'HD Audio',
                            audioBitrateKbps: 192,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                })
            ).resolves.toBeUndefined();
        });
    });

    describe('fixAudioOnlyMasterPlaylist read error path', () => {
        it('should return silently when master.m3u8 does not exist', async () => {
            const nonExistentDir = join(
                tmpdir(),
                'non-existent-dir-' + Date.now()
            );
            await expect(
                (service as any).fixAudioOnlyMasterPlaylist(nonExistentDir, {
                    type: 'audio',
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 192,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                })
            ).resolves.toBeUndefined();
        });
    });

    describe('GPU detection via onModuleInit', () => {
        it('should detect NVIDIA GPU when nvidia-smi succeeds and hwaccels includes cuda', async () => {
            mockExecSync.mockImplementation((cmd: string) => {
                if (cmd === 'nvidia-smi') return '';
                throw new Error('not available');
            });
            mockExecFileSync.mockImplementation(
                (_bin: string, args: string[]) => {
                    if (args.includes('-hwaccels'))
                        return 'Hardware acceleration methods:\ncuda\n';
                    throw new Error('not available');
                }
            );

            await service.onModuleInit();
            expect(service.getAccelMode()).toBe('nvidia');
            expect(service.isGpuAvailable()).toBe(true);
        });

        it('reports no encoder when nvidia-smi fails and ffmpeg has no libx264', async () => {
            mockExecSync.mockImplementation(() => {
                throw new Error('not available');
            });
            mockExecFileSync.mockImplementation(() => {
                throw new Error('not available');
            });

            await service.onModuleInit();
            expect(service.getAccelMode()).toBe('none');
        });

        it('should detect Apple GPU on darwin/arm64 with correct ffmpeg capabilities', async () => {
            const origPlatform = process.platform;
            const origArch = process.arch;
            Object.defineProperty(process, 'platform', {
                value: 'darwin',
                configurable: true,
            });
            Object.defineProperty(process, 'arch', {
                value: 'arm64',
                configurable: true,
            });

            try {
                mockExecSync.mockImplementation(() => {
                    throw new Error('not available');
                });
                mockExecFileSync.mockImplementation(
                    (_bin: string, args: string[]) => {
                        if (args.includes('-hwaccels'))
                            return 'Hardware acceleration methods:\nvideotoolbox\n';
                        if (args.includes('-encoders'))
                            return 'h264_videotoolbox';
                        if (args.includes('-filters')) return 'scale_vt';
                        throw new Error('not available');
                    }
                );

                await service.onModuleInit();
                expect(service.getAccelMode()).toBe('apple');
                expect(service.isGpuAvailable()).toBe(true);
            } finally {
                Object.defineProperty(process, 'platform', {
                    value: origPlatform,
                    configurable: true,
                });
                Object.defineProperty(process, 'arch', {
                    value: origArch,
                    configurable: true,
                });
            }
        });

        it('reports no encoder when neither GPU nor libx264 is available', async () => {
            mockExecSync.mockImplementation(() => {
                throw new Error('not available');
            });
            mockExecFileSync.mockImplementation(() => {
                throw new Error('not available');
            });

            await service.onModuleInit();
            expect(service.getAccelMode()).toBe('none');
            expect(service.isGpuAvailable()).toBe(false);
        });

        it('reports no encoder on a Mac without videotoolbox or libx264', async () => {
            const origPlatform = process.platform;
            const origArch = process.arch;
            Object.defineProperty(process, 'platform', {
                value: 'darwin',
                configurable: true,
            });
            Object.defineProperty(process, 'arch', {
                value: 'arm64',
                configurable: true,
            });

            try {
                mockExecSync.mockImplementation(() => {
                    throw new Error('not available');
                });
                mockExecFileSync.mockImplementation(
                    (_bin: string, args: string[]) => {
                        if (args.includes('-hwaccels'))
                            return 'Hardware acceleration methods:\nvideotoolbox\n';
                        if (args.includes('-encoders'))
                            return 'some_other_encoder';
                        throw new Error('not available');
                    }
                );

                await service.onModuleInit();
                expect(service.getAccelMode()).toBe('none');
            } finally {
                Object.defineProperty(process, 'platform', {
                    value: origPlatform,
                    configurable: true,
                });
                Object.defineProperty(process, 'arch', {
                    value: origArch,
                    configurable: true,
                });
            }
        });
    });

    describe('probeStreamStartTimes (private, tested via reflection)', () => {
        it('should return parsed video/audio start times from ffprobe JSON output', async () => {
            const ffprobeOutput = JSON.stringify({
                streams: [
                    { codec_type: 'video', start_time: '0.000000' },
                    { codec_type: 'audio', start_time: '0.023220' },
                    { codec_type: 'video', start_time: '0.100000' },
                ],
            });

            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: ffprobeOutput, stderr: '' });
                }
            });

            const result = await (service as any).probeStreamStartTimes(
                '/test.mp4'
            );
            expect(result.video).toEqual([0, 0.1]);
            expect(result.audio).toEqual([0.02322]);
        });

        it('should return empty arrays when ffprobe fails', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(new Error('ffprobe not found'), {
                        stdout: '',
                        stderr: '',
                    });
                }
            });

            const result = await (service as any).probeStreamStartTimes(
                '/test.mp4'
            );
            expect(result).toEqual({ video: [], audio: [] });
        });

        it('should default NaN start_time to 0', async () => {
            const ffprobeOutput = JSON.stringify({
                streams: [{ codec_type: 'video', start_time: 'N/A' }],
            });

            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: ffprobeOutput, stderr: '' });
                }
            });

            const result = await (service as any).probeStreamStartTimes(
                '/test.mp4'
            );
            expect(result.video).toEqual([0]);
        });
    });

    describe('computeAlignmentOffset (private, tested via reflection)', () => {
        function mockStartTimes(streams: Record<string, string>[]) {
            const ffprobeOutput = JSON.stringify({ streams });
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: ffprobeOutput, stderr: '' });
                }
            });
        }

        const videoAndAudio: EncodeConfigDto = {
            type: 'video',
            segmentDuration: 6,
            videoRenditions: [
                {
                    width: 1280,
                    height: 720,
                    videoBitrateKbps: 2500,
                    copyStream: false,
                    audioGroupId: 'a1',
                    label: '720p',
                    sourceTrackIndex: 0,
                },
            ],
            audioGroups: [
                {
                    id: 'a1',
                    label: 'Audio',
                    audioBitrateKbps: 128,
                    channels: 2,
                    audioCodec: 'aac',
                    sourceTrackIndex: 0,
                },
            ],
        };

        const computeAlignmentOffset = (
            config: EncodeConfigDto
        ): Promise<number> =>
            (service as any).computeAlignmentOffset('/test.mp4', config);

        it('should return 0 when the streams already start together', async () => {
            mockStartTimes([
                { codec_type: 'video', start_time: '0.000000' },
                { codec_type: 'audio', start_time: '0.010000' },
            ]);

            expect(await computeAlignmentOffset(videoAndAudio)).toBe(0);
        });

        it('should return the latest start time when they do not', async () => {
            mockStartTimes([
                { codec_type: 'video', start_time: '0.000000' },
                { codec_type: 'audio', start_time: '0.100000' },
            ]);

            expect(await computeAlignmentOffset(videoAndAudio)).toBeCloseTo(
                0.1
            );
        });

        it('should treat exactly 20ms as needing alignment, and a hair under as not', async () => {
            // The gate is the tolerance itself: under it the spread is inside
            // one frame at any frame rate anyone ships.
            mockStartTimes([
                { codec_type: 'video', start_time: '0.000000' },
                { codec_type: 'audio', start_time: '0.020000' },
            ]);
            expect(await computeAlignmentOffset(videoAndAudio)).toBeCloseTo(
                0.02
            );

            mockStartTimes([
                { codec_type: 'video', start_time: '0.000000' },
                { codec_type: 'audio', start_time: '0.019000' },
            ]);
            expect(await computeAlignmentOffset(videoAndAudio)).toBe(0);
        });

        it('should return 0 when fewer than two used streams have a start time', async () => {
            // A lone stream cannot be misaligned with anything.
            mockStartTimes([{ codec_type: 'audio', start_time: '0.500000' }]);

            const config: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'a1',
                        label: 'Audio',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            expect(await computeAlignmentOffset(config)).toBe(0);
        });

        it('should return 0 when the probe fails', async () => {
            // Refusing to encode over a question ffprobe would not answer is
            // worse than encoding as we always did.
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(new Error('ffprobe failed'), { stdout: '', stderr: '' });
                }
            });

            expect(await computeAlignmentOffset(videoAndAudio)).toBe(0);
        });
    });

    describe('probeDuration (private, tested via reflection)', () => {
        it('should return duration from ffprobe output', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: '125.340000\n', stderr: '' });
                }
            });

            const result = await (service as any).probeDuration('/test.mp4');
            expect(result).toBeCloseTo(125.34);
        });

        it('should return 0 when ffprobe fails', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(new Error('ffprobe failed'), { stdout: '', stderr: '' });
                }
            });

            const result = await (service as any).probeDuration('/test.mp4');
            expect(result).toBe(0);
        });

        it('should return 0 when output is not a number', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: 'N/A\n', stderr: '' });
                }
            });

            const result = await (service as any).probeDuration('/test.mp4');
            expect(result).toBe(0);
        });
    });

    describe('probeFrameRate (private, tested via reflection)', () => {
        it('should return fps from fraction format (e.g., 30000/1001)', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: '30000/1001\n', stderr: '' });
                }
            });

            const result = await (service as any).probeFrameRate('/test.mp4');
            expect(result).toBeCloseTo(29.97, 1);
        });

        it('should return fps from plain number', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: '25\n', stderr: '' });
                }
            });

            const result = await (service as any).probeFrameRate('/test.mp4');
            expect(result).toBe(25);
        });

        it('should return 30 as default when ffprobe fails', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(new Error('ffprobe failed'), { stdout: '', stderr: '' });
                }
            });

            const result = await (service as any).probeFrameRate('/test.mp4');
            expect(result).toBe(30);
        });

        it('should return 30 when output is not a valid number', async () => {
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') {
                    cb(null, { stdout: 'N/A\n', stderr: '' });
                }
            });

            const result = await (service as any).probeFrameRate('/test.mp4');
            expect(result).toBe(30);
        });
    });

    describe('probeFirstKeyframePts (private, tested via reflection)', () => {
        const answer = (stdout: string) =>
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                if (typeof cb === 'function') cb(null, { stdout, stderr: '' });
            });

        it('skips the frames before the first keyframe of a recording that starts mid-GOP', async () => {
            answer('0.003000,___\n0.043000,___\n1.131000,K__\n1.171000,___\n');

            const result = await (service as any).probeFirstKeyframePts(
                '/rec.mkv',
                'v:0'
            );
            expect(result).toBe(1.131);
        });

        it('returns the first packet when it is a keyframe', async () => {
            answer('0.062000,K__\n0.102000,___\n');

            const result = await (service as any).probeFirstKeyframePts(
                '/test.mp4',
                'v:0'
            );
            expect(result).toBe(0.062);
        });

        it('returns null when no keyframe shows up', async () => {
            answer('0.003000,___\n0.043000,___\n');

            const result = await (service as any).probeFirstKeyframePts(
                '/rec.mkv',
                'v:0'
            );
            expect(result).toBeNull();
        });
    });

    describe('onModuleDestroy force kill', () => {
        it('should send SIGKILL after 5s if process does not exit after SIGTERM', async () => {
            vi.useFakeTimers();
            try {
                const mockProc = createMockProcess();
                (service as any).activeProcess = mockProc;

                const destroyPromise = service.onModuleDestroy();

                expect(mockProc.kill).toHaveBeenCalledWith('SIGTERM');

                // Process does NOT emit 'close' — advance past the 5s force kill timer
                vi.advanceTimersByTime(5000);

                await destroyPromise;

                expect(mockProc.kill).toHaveBeenCalledWith('SIGKILL');
                expect((service as any).activeProcess).toBeNull();
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('bitrateToVbrQuality (private, tested via reflection)', () => {
        const bitrateToVbrQuality = (bitrateKbps: number): string => {
            return (service as any).bitrateToVbrQuality(bitrateKbps);
        };

        it('should return quality value based on bitrate', () => {
            expect(bitrateToVbrQuality(128)).toBe('1.0');
            expect(bitrateToVbrQuality(192)).toBe('1.5');
        });

        it('should clamp to minimum 0.1', () => {
            expect(bitrateToVbrQuality(1)).toBe('0.1');
        });

        it('should clamp to maximum 2.0', () => {
            expect(bitrateToVbrQuality(512)).toBe('2.0');
        });
    });

    describe('buildVideoArgs VBR modes', () => {
        const buildVideoArgs = (opts: any): Promise<string[]> => {
            return (service as any).buildVideoArgs(opts);
        };

        it('should use CRF-based VBR args for NVIDIA with vbr=true', async () => {
            (service as any).accelMode = 'nvidia';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                        vbr: true,
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            // NVIDIA VBR should use -cq and -b:v 0
            expect(args).toContain('h264_nvenc');
            const cqIdx = args.indexOf('-cq:v:0');
            expect(cqIdx).toBeGreaterThan(-1);
            const bvIdx = args.indexOf('-b:v:0');
            expect(args[bvIdx + 1]).toBe('0');
            expect(args).toContain('-maxrate:v:0');
            expect(args).toContain('-bufsize:v:0');
        });

        it('reserves NVDEC surfaces before the input, scaled to the ladder', async () => {
            // A six-rendition ladder drained the decoder pool: "No decoder
            // surfaces left" → "Invalid data found when processing input" →
            // either a dead encode or valid H.264 full of undecoded frames (#93).
            // Reproduced on the box: fails without this, clean with it.
            (service as any).accelMode = 'nvidia';

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'video',
                    segmentDuration: 6,
                    videoRenditions: [
                        {
                            width: 1920,
                            height: 1080,
                            videoBitrateKbps: 5000,
                            copyStream: false,
                            audioGroupId: 'hd',
                            vbr: true,
                        },
                        {
                            width: 1280,
                            height: 720,
                            videoBitrateKbps: 2500,
                            copyStream: false,
                            audioGroupId: 'hd',
                            vbr: true,
                        },
                        {
                            width: 640,
                            height: 360,
                            videoBitrateKbps: 600,
                            copyStream: false,
                            audioGroupId: 'hd',
                            vbr: true,
                        },
                    ],
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 128,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                } as EncodeConfigDto,
            });

            const idx = args.indexOf('-extra_hw_frames');
            expect(idx).toBeGreaterThan(-1);
            // Inside the measured window: below it the pool exhausts mid-decode,
            // above it cuvidCreateDecoder refuses to initialise.
            expect(args[idx + 1]).toBe('8');
            // A decoder option: after -i it configures nothing.
            expect(idx).toBeLessThan(args.indexOf('-i'));
        });

        it('keeps the same budget however long the ladder is', async () => {
            // The ceiling is the decoder's, not the ladder's: scaling this per
            // rendition reached 20 on six rungs and broke every encode.
            (service as any).accelMode = 'nvidia';
            const many = Array.from({ length: 20 }, (_, i) => ({
                width: 640,
                height: 360 + i,
                videoBitrateKbps: 600,
                copyStream: false,
                audioGroupId: 'hd',
                vbr: true,
            }));

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'video',
                    segmentDuration: 6,
                    videoRenditions: many,
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 128,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                } as EncodeConfigDto,
            });

            expect(args[args.indexOf('-extra_hw_frames') + 1]).toBe('8');
        });

        it('asks NVENC for high profile, matching the other encoders', async () => {
            // Unset, NVENC emits Main — no CABAC, no 8x8 transforms — while the
            // VideoToolbox branch has always requested high. Roughly 10% of
            // quality at the same bitrate, given away silently (#93).
            (service as any).accelMode = 'nvidia';

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'video',
                    segmentDuration: 6,
                    videoRenditions: [
                        {
                            width: 1920,
                            height: 1080,
                            videoBitrateKbps: 5000,
                            copyStream: false,
                            audioGroupId: 'hd',
                            vbr: true,
                        },
                    ],
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 128,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                } as EncodeConfigDto,
            });

            const pIdx = args.indexOf('-profile:v:0');
            expect(pIdx).toBeGreaterThan(-1);
            expect(args[pIdx + 1]).toBe('high');
        });

        it('demands less per frame from a 60 fps source than a 30 fps one', async () => {
            // The cq target divided by a hardcoded 30 fps, so high-frame-rate
            // sources were asked for more quality than their rate cap could pay
            // for — the encoder rode the cap and motion fell apart (#93).
            (service as any).accelMode = 'nvidia';
            const cfg = () =>
                ({
                    type: 'video',
                    segmentDuration: 6,
                    videoRenditions: [
                        {
                            width: 1920,
                            height: 1080,
                            videoBitrateKbps: 5000,
                            copyStream: false,
                            audioGroupId: 'hd',
                            vbr: true,
                        },
                    ],
                    audioGroups: [
                        {
                            id: 'hd',
                            audioBitrateKbps: 128,
                            channels: 2,
                            audioCodec: 'aac',
                            sourceTrackIndex: 0,
                        },
                    ],
                }) as EncodeConfigDto;

            const cqAt = async (fps: number) => {
                const spy = vi
                    .spyOn(service as any, 'probeFrameRate')
                    .mockResolvedValue(fps);
                const args = await buildVideoArgs({
                    inputPath: '/tmp/input.mp4',
                    outputDir: '/tmp/output',
                    encodeConfig: cfg(),
                });
                spy.mockRestore();
                return parseInt(args[args.indexOf('-cq:v:0') + 1], 10);
            };

            const at30 = await cqAt(30);
            const at60 = await cqAt(60);
            expect(at60).toBeGreaterThan(at30);
        });

        it('should use CRF-based VBR args for CPU with vbr=true', async () => {
            (service as any).accelMode = 'cpu';

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                        vbr: true,
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 128,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('libx264');
            const crfIdx = args.indexOf('-crf:v:0');
            expect(crfIdx).toBeGreaterThan(-1);
            expect(args).toContain('-maxrate:v:0');
            expect(args).toContain('-bufsize:v:0');
            // Should NOT have -b:v:0 (CPU VBR uses CRF, not bitrate)
            const bvIdx = args.indexOf('-b:v:0');
            expect(bvIdx).toBe(-1);
        });
    });

    describe('buildVideoArgs audio copy and VBR in video mode', () => {
        const buildVideoArgs = (opts: any): Promise<string[]> => {
            return (service as any).buildVideoArgs(opts);
        };

        it('should use copy codec for audio groups with copyStream=true', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        copyStream: true,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-c:a:0');
            const caIdx = args.indexOf('-c:a:0');
            expect(args[caIdx + 1]).toBe('copy');
            // Should not contain aac audio codec or bitrate for this group
            expect(args).not.toContain('-b:a:0');
            expect(args).not.toContain('-q:a:0');
        });

        it('should use VBR quality for audio groups with vbr=true in video mode', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        vbr: true,
                    },
                ],
            };

            const args = await buildVideoArgs({
                inputPath: '/tmp/input.mp4',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-q:a:0');
            expect(args).not.toContain('-b:a:0');
        });
    });

    describe('audio copy from a source whose AAC is ADTS-framed', () => {
        /** The probe answers with these audio codecs, track by track. */
        const codecs = (names: string[]) =>
            mockExecFile.mockImplementation((...args: any[]) => {
                const cb = args[args.length - 1];
                const argv: string[] = Array.isArray(args[1]) ? args[1] : [];
                const stdout = argv.includes('stream=codec_name')
                    ? names.join('\n') + '\n'
                    : '';
                if (typeof cb === 'function') cb(null, { stdout, stderr: '' });
            });

        const group = (sourceTrackIndex: number) => ({
            id: `a${sourceTrackIndex}`,
            audioBitrateKbps: 128,
            channels: 2,
            audioCodec: 'aac' as const,
            sourceTrackIndex,
            copyStream: true,
        });

        it('adds aac_adtstoasc to a copied AAC track, and only to that one', async () => {
            codecs(['ac3', 'aac']);

            const args: string[] = await (service as any).buildVideoArgs({
                inputPath: '/tmp/recording.ts',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'video',
                    segmentDuration: 6,
                    videoRenditions: [
                        {
                            width: 1280,
                            height: 720,
                            videoBitrateKbps: 2500,
                            copyStream: false,
                            audioGroupId: 'a0',
                            label: '720p',
                        },
                    ],
                    audioGroups: [group(0), group(1)],
                },
            });

            // AC-3 would be refused by the filter, so it gets none.
            expect(args).not.toContain('-bsf:a:0');
            expect(args[args.indexOf('-bsf:a:1') + 1]).toBe('aac_adtstoasc');
        });

        it('adds it in an audio-only encode too', async () => {
            codecs(['aac']);

            const args: string[] = await (service as any).buildAudioArgs({
                inputPath: '/tmp/recording.ts',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'audio',
                    segmentDuration: 6,
                    audioGroups: [group(0)],
                },
            });

            expect(args[args.indexOf('-bsf:a:0') + 1]).toBe('aac_adtstoasc');
        });

        it('adds nothing when the codec cannot be probed', async () => {
            codecs([]);

            const args: string[] = await (service as any).buildAudioArgs({
                inputPath: '/tmp/recording.ts',
                outputDir: '/tmp/output',
                encodeConfig: {
                    type: 'audio',
                    segmentDuration: 6,
                    audioGroups: [group(0)],
                },
            });

            expect(args.some((a) => a.startsWith('-bsf'))).toBe(false);
        });
    });

    describe('buildAudioArgs VBR in audio-only mode', () => {
        const buildAudioArgs = async (opts: any): Promise<string[]> => {
            return (service as any).buildAudioArgs(opts);
        };

        it('should use VBR quality for audio groups with vbr=true', async () => {
            const encodeConfig: EncodeConfigDto = {
                type: 'audio',
                segmentDuration: 6,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                        vbr: true,
                    },
                ],
            };

            const args = await buildAudioArgs({
                inputPath: '/tmp/audio.flac',
                outputDir: '/tmp/output',
                encodeConfig,
            });

            expect(args).toContain('-q:a:0');
            expect(args).not.toContain('-b:a:0');
        });
    });

    describe('encode stderr buffer truncation', () => {
        let tmpDir: string;
        let alignmentOffsetSpy: MockInstance;
        let probeDurationSpy: MockInstance;
        let fixMasterPlaylistSpy: MockInstance;
        let fixAudioOnlyMasterPlaylistSpy: MockInstance;
        let probeFrameRateSpy: MockInstance;

        beforeEach(() => {
            tmpDir = mkdtempSync(join(tmpdir(), 'ffmpeg-stderr-'));
            mockSpawn.mockReset();
            alignmentOffsetSpy = vi
                .spyOn(service as any, 'computeAlignmentOffset')
                .mockResolvedValue(0);
            probeDurationSpy = vi
                .spyOn(service as any, 'probeDuration')
                .mockResolvedValue(100);
            fixMasterPlaylistSpy = vi
                .spyOn(service as any, 'fixMasterPlaylist')
                .mockResolvedValue(undefined);
            fixAudioOnlyMasterPlaylistSpy = vi
                .spyOn(service as any, 'fixAudioOnlyMasterPlaylist')
                .mockResolvedValue(undefined);
            probeFrameRateSpy = vi
                .spyOn(service as any, 'probeFrameRate')
                .mockResolvedValue(30);
        });

        afterEach(() => {
            rmSync(tmpDir, { recursive: true, force: true });
            alignmentOffsetSpy.mockRestore();
            probeDurationSpy.mockRestore();
            fixMasterPlaylistSpy.mockRestore();
            fixAudioOnlyMasterPlaylistSpy.mockRestore();
            probeFrameRateSpy.mockRestore();
        });

        it('should truncate stderr buffer when it exceeds 8192 bytes', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const promise = service.encode({
                sessionId: 'stderr-test',
                inputPath: '/tmp/input.mp4',
                outputDir: join(tmpDir, 'output'),
                encodeConfig,
                onProgress: vi.fn(),
            });
            await flushPromises();

            // Emit > 8192 bytes of stderr data
            const largeChunk = 'x'.repeat(10000);
            mockProc.emitStderr(largeChunk);
            // Then emit an identifiable tail
            mockProc.emitStderr('FINAL_ERROR_MESSAGE\n');

            mockProc.emitClose(1);

            // The error should contain the tail (truncated buffer keeps last 8192 bytes)
            await expect(promise).rejects.toThrow('FINAL_ERROR_MESSAGE');
        });

        it('should call settle only once when both close and error fire', async () => {
            const mockProc = createMockProcess();
            mockSpawn.mockReturnValue(mockProc);

            const encodeConfig: EncodeConfigDto = {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                        label: '720p',
                    },
                ],
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac',
                        sourceTrackIndex: 0,
                    },
                ],
            };

            const promise = service.encode({
                sessionId: 'settle-test',
                inputPath: '/tmp/input.mp4',
                outputDir: join(tmpDir, 'output'),
                encodeConfig,
                onProgress: vi.fn(),
            });
            await flushPromises();

            // Emit error first — this calls settle()
            mockProc.emitError(new Error('spawn failed'));

            // Then emit close — settle() guard should prevent double-settle
            mockProc.emitClose(1);

            await expect(promise).rejects.toThrow('spawn failed');
        });
    });

    describe('fixMasterPlaylistAudioNames edge cases', () => {
        it('should return audio line unchanged when it has no URI attribute', () => {
            const config = {
                type: 'video' as const,
                audioGroups: [
                    {
                        id: 'hd',
                        audioBitrateKbps: 192,
                        channels: 2,
                        audioCodec: 'aac' as const,
                        sourceTrackIndex: 0,
                        language: 'eng',
                    },
                ],
            };

            const content =
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="old",DEFAULT=YES';

            const result = (service as any).fixMasterPlaylistAudioNames(
                content,
                config
            );
            expect(result).toContain('NAME="old"');
        });
    });

    describe('fixMasterPlaylistVideoGroups edge cases', () => {
        it('keeps two angles with the same name apart, each variant under its own', () => {
            // Two cameras both called "Main": one group would play either
            // camera's rungs as one angle's qualities.
            const config = {
                type: 'video' as const,
                videoRenditions: [
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 3000,
                        copyStream: false,
                        sourceTrackIndex: 0,
                        audioGroupId: 'hd',
                    },
                    {
                        width: 1920,
                        height: 1080,
                        videoBitrateKbps: 5000,
                        copyStream: false,
                        sourceTrackIndex: 1,
                        audioGroupId: 'hd',
                    },
                ],
                videoTrackNames: [
                    { index: 0, name: 'Main' },
                    { index: 1, name: 'Main' },
                ],
            };
            const uri = (i: number) => variantUri(config.videoRenditions, i);

            const content = [
                '#EXTM3U',
                '#EXT-X-VERSION:7',
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="hd"',
                uri(0),
                '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="hd"',
                uri(1),
                '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="hd"',
                uri(2),
            ].join('\n');

            const lines: string[] = (service as any)
                .fixMasterPlaylistVideoGroups(content, config)
                .split('\n');

            expect(
                lines.filter((l) => l.startsWith('#EXT-X-MEDIA:TYPE=VIDEO'))
            ).toEqual([
                '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="Main",NAME="Main",DEFAULT=YES',
                '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="Main_2",NAME="Main",DEFAULT=NO',
            ]);
            const angleOf = (i: number) =>
                /VIDEO="([^"]+)"/.exec(lines[lines.indexOf(uri(i)) - 1])?.[1];
            expect([angleOf(0), angleOf(1), angleOf(2)]).toEqual([
                'Main',
                'Main',
                'Main_2',
            ]);
        });
    });
});

describe('hlsOutputPath', () => {
    /*
     * These strings become URIs. FFmpeg's HLS muxer derives the variant URIs it
     * writes into master.m3u8 from the playlist path it is handed, so a Windows
     * separator reaches the playlist verbatim:
     *
     *     stream_720p_1280x720\playlist.m3u8
     *
     * A backslash is not a separator in a URL. The player resolves that whole
     * string as one filename, so every relative reference inside — the
     * #EXT-X-MAP init above all — is fetched against the wrong base and 404s.
     * The collection uploads completely and cannot be played, on Windows only,
     * which is why it survived every macOS and Linux run.
     */
    it('joins with forward slashes', () => {
        expect(hlsOutputPath('/work/out', 'stream_%v', 'playlist.m3u8')).toBe(
            '/work/out/stream_%v/playlist.m3u8'
        );
    });

    it('leaves no backslash anywhere in the result', () => {
        // Stands in for a Windows outputDir, which arrives already separated.
        const windowsish = 'C:\\Users\\SCC\\work\\session\\output';
        const result = hlsOutputPath(windowsish, 'stream_%v', 'playlist.m3u8');

        expect(result).not.toContain('\\');
        expect(result.endsWith('/stream_%v/playlist.m3u8')).toBe(true);
    });

    it('keeps the FFmpeg pattern tokens intact', () => {
        // %v and %05d are muxer placeholders — normalising must not touch them.
        expect(hlsOutputPath('/out', 'stream_%v', 'segment_%05d.m4s')).toBe(
            '/out/stream_%v/segment_%05d.m4s'
        );
    });
});

describe('isHardwareEncoderFailure', () => {
    // Verbatim from a GeForce machine whose driver caps concurrent NVENC
    // sessions: a ladder opening more encoders than the cap allows fails like
    // this for every one past it. Nothing retries on this today — the wave
    // planner keeps the ladder under the cap instead — so what is asserted is
    // the matcher, against the string a real driver produces.
    const nvencOverCap =
        'FFmpeg exited with code 4294967274. stderr tail:\n' +
        '[vost#0:1/h264_nvenc @ 0000022801fabac0] Terminating thread with return code -22 (Invalid argument)\n' +
        '[enc:h264_nvenc @ 0000022801bc9440] Could not open encoder before EOF\n' +
        '[vost#0:4/h264_nvenc @ 0000022801bce640] Task finished with error code: -22 (Invalid argument)\n' +
        '[out#0/hls @ 00000228019ce780] Nothing was written into output file, because at least one of its streams received no packets.\n' +
        'Conversion failed!';

    it('recognises NVENC refusing to open', () => {
        expect(isHardwareEncoderFailure(new Error(nvencOverCap))).toBe(true);
    });

    it('recognises the other hardware encoders too', () => {
        expect(
            isHardwareEncoderFailure(
                new Error(
                    '[enc:h264_qsv @ 0x1] Error while opening encoder - maybe incorrect parameters'
                )
            )
        ).toBe(true);
        expect(
            isHardwareEncoderFailure(
                new Error(
                    '[h264_videotoolbox @ 0x1] Error: cannot create compression session: -12903 Invalid argument'
                )
            )
        ).toBe(true);
    });

    it('does not retry a failure CPU would share', () => {
        // A bad source is a bad source; encoding it twice helps nobody.
        expect(
            isHardwareEncoderFailure(
                new Error(
                    '[mov @ 0x1] moov atom not found\n/in.mp4: Invalid data found when processing input'
                )
            )
        ).toBe(false);
        // libx264 is the CPU path — nothing to fall back to.
        expect(
            isHardwareEncoderFailure(
                new Error('[libx264 @ 0x1] Invalid argument')
            )
        ).toBe(false);
        expect(
            isHardwareEncoderFailure(
                new Error('FFmpeg timed out after 60000ms')
            )
        ).toBe(false);
    });
});

describe('FfmpegService — audio codecs for the merged master', () => {
    // The wave split leaves every wave but the first without audio, and the
    // merge restores AUDIO= from the encode config. The audio CODEC it also
    // has to restore is learnt from first-wave variants where it can be — and
    // vouched for by the service where it cannot: a re-encoded group is
    // AAC-LC by construction, a copied group is whatever the init segment
    // ffmpeg wrote says it is.

    /**
     * `init_4.mp4` of a real copy-mode audio group (AAC-LC, 48 kHz, mono).
     * The same bytes as the fixture in `aac-codec-attribute.spec.ts`.
     */
    const REAL_INIT = Buffer.from(
        'AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAAAtltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAAAAAA' +
            'AAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAB23Ry' +
            'YWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAA' +
            'AAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAAAAAAAAAAEAAAAAAVNtZGlhAAAAIG1kaGQAAAAA' +
            'AAAAAAAAAAAAALuAAAAAAFXEAAAAAAAlaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAE1vbm8AAAABBm1pbmYAAAAQc21oZAAA' +
            'AAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAAynN0YmwAAAB+c3RzZAAAAAAAAAABAAAAbm1wNGEA' +
            'AAAAAAAAAQAAAAAAAAAAAAEAEAAAAAC7gAAAAAAANmVzZHMAAAAAA4CAgCUAAQAEgICAF0AVAAAAAAENiAABDYgFgICABRGIVuUA' +
            'BoCAgAECAAAAFGJ0cnQAAAAAAAENiAABDYgAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAA' +
            'AAAAAAAAEHN0Y28AAAAAAAAAAAAAAChtdmV4AAAAIHRyZXgAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAAAAAABidWR0YQAAAFptZXRh' +
            'AAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYy' +
            'LjEyLjEwMA==',
        'base64'
    );

    let service: FfmpegService;
    let outputDir: string;
    let warn: MockInstance;

    beforeEach(() => {
        service = new FfmpegService();
        (service as any).accelMode = 'cpu';
        outputDir = mkdtempSync(join(tmpdir(), 'ffmpeg-codecs-'));
        warn = vi
            .spyOn((service as any).logger, 'warn')
            .mockImplementation(() => undefined);
    });

    afterEach(() => {
        warn.mockRestore();
        rmSync(outputDir, { recursive: true, force: true });
    });

    const audioGroup = (
        id: string,
        label: string,
        copyStream: boolean
    ): AudioGroupDto =>
        ({
            id,
            label,
            audioCodec: 'aac',
            copyStream,
            channels: 1,
            audioBitrateKbps: 32,
            sourceTrackIndex: 0,
        }) as AudioGroupDto;

    /** Lay down what ffmpeg leaves behind for one audio group. */
    function writeAudioStream(
        group: AudioGroupDto,
        options: { init?: Buffer | null; map?: boolean } = {}
    ): void {
        const { init = REAL_INIT, map = true } = options;
        const dir = join(
            outputDir,
            `stream_${(service as any).buildAudioStreamName(group)}`
        );
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, 'playlist.m3u8'),
            [
                '#EXTM3U',
                '#EXT-X-VERSION:7',
                '#EXT-X-TARGETDURATION:6',
                ...(map ? ['#EXT-X-MAP:URI="init_4.mp4"'] : []),
                '#EXTINF:6.000000,',
                'segment_0.m4s',
                '#EXT-X-ENDLIST',
                '',
            ].join('\n')
        );
        if (init) writeFileSync(join(dir, 'init_4.mp4'), init);
    }

    describe('audioGroupCodecAttributes (private, tested via reflection)', () => {
        it('vouches for AAC-LC on a re-encoded group without reading anything', async () => {
            const codecs = await (service as any).audioGroupCodecAttributes(
                join(outputDir, 'nothing-was-written-here'),
                [audioGroup('mid', 'Standard', false)]
            );

            expect(codecs.get('mid')).toEqual(['mp4a.40.2']);
            expect(warn).not.toHaveBeenCalled();
        });

        it("reads a copied group's codec off the init segment ffmpeg wrote", async () => {
            const low = audioGroup('low', 'Bandwidth Saving', true);
            writeAudioStream(low);

            const codecs = await (service as any).audioGroupCodecAttributes(
                outputDir,
                [low]
            );

            expect(codecs.get('low')).toEqual(['mp4a.40.2']);
            expect(warn).not.toHaveBeenCalled();
        });

        it('answers for every group in one pass', async () => {
            const low = audioGroup('low', 'Bandwidth Saving', true);
            writeAudioStream(low);

            const codecs = await (service as any).audioGroupCodecAttributes(
                outputDir,
                [audioGroup('mid', 'Standard', false), low]
            );

            expect([...codecs.keys()].sort()).toEqual(['low', 'mid']);
        });

        it('leaves out a copied group whose playlist is missing, and says so', async () => {
            const low = audioGroup('low', 'Bandwidth Saving', true);

            const codecs = await (service as any).audioGroupCodecAttributes(
                outputDir,
                [low]
            );

            expect(codecs.has('low')).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0][0])).toContain('low');
        });

        it('leaves out a copied group whose playlist names no init segment', async () => {
            const low = audioGroup('low', 'Bandwidth Saving', true);
            writeAudioStream(low, { map: false });

            const codecs = await (service as any).audioGroupCodecAttributes(
                outputDir,
                [low]
            );

            expect(codecs.has('low')).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it('leaves out a copied group whose init segment is not AAC', async () => {
            // Nothing is invented for a stream that cannot be read: a wrong
            // codec would have the player refuse the variant just as surely as
            // a missing one, and with less to go on.
            const low = audioGroup('low', 'Bandwidth Saving', true);
            writeAudioStream(low, { init: Buffer.from('not an init segment') });

            const codecs = await (service as any).audioGroupCodecAttributes(
                outputDir,
                [low]
            );

            expect(codecs.has('low')).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
        });
    });

    describe('mergeWaveMasterPlaylists (private, tested via reflection)', () => {
        // The ladder that surfaced the gap: five renditions on two groups,
        // split into waves of three, so the second wave — the one without
        // audio — is the only wave that references the copied group.
        const rendition = (
            height: number,
            width: number,
            audioGroupId: string
        ): VideoRenditionDto =>
            ({
                width,
                height,
                videoBitrateKbps: height * 4,
                copyStream: false,
                audioGroupId,
            }) as VideoRenditionDto;

        const renditions = [
            rendition(1080, 1920, 'mid'),
            rendition(720, 1280, 'mid'),
            rendition(360, 640, 'mid'),
            rendition(240, 426, 'low'),
            rendition(144, 256, 'low'),
        ];
        const mid = audioGroup('mid', 'Standard', false);
        const low = audioGroup('low', 'Bandwidth Saving', true);
        const encodeConfig = {
            type: 'video',
            videoRenditions: renditions,
            audioGroups: [mid, low],
        } as EncodeConfigDto;

        const dirOf = (r: VideoRenditionDto) =>
            `stream_${(service as any).buildVideoStreamName(r, false)}`;
        const variant = (
            r: VideoRenditionDto,
            codecs: string,
            audio?: string
        ) => [
            `#EXT-X-STREAM-INF:BANDWIDTH=${r.videoBitrateKbps * 1000},RESOLUTION=${r.width}x${r.height},CODECS="${codecs}"` +
                (audio ? `,AUDIO="${audio}"` : ''),
            `${dirOf(r)}/playlist.m3u8`,
        ];

        async function merge(): Promise<string> {
            const waves = planLadderWaves(renditions, MAX_HARDWARE_SESSIONS);
            expect(waves).toHaveLength(2);

            writeFileSync(
                join(outputDir, waves[0].masterName),
                [
                    '#EXTM3U',
                    '#EXT-X-VERSION:7',
                    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_mid",NAME="Standard",DEFAULT=YES,URI="stream_${(service as any).buildAudioStreamName(mid)}/playlist.m3u8"`,
                    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_low",NAME="Bandwidth Saving",DEFAULT=YES,URI="stream_${(service as any).buildAudioStreamName(low)}/playlist.m3u8"`,
                    ...variant(
                        renditions[0],
                        'avc1.640028,mp4a.40.2',
                        'group_mid'
                    ),
                    ...variant(
                        renditions[1],
                        'avc1.64001f,mp4a.40.2',
                        'group_mid'
                    ),
                    ...variant(
                        renditions[2],
                        'avc1.64001e,mp4a.40.2',
                        'group_mid'
                    ),
                    '',
                ].join('\n')
            );
            writeFileSync(
                join(outputDir, waves[1].masterName),
                [
                    '#EXTM3U',
                    '#EXT-X-VERSION:7',
                    ...variant(renditions[3], 'avc1.640015'),
                    ...variant(renditions[4], 'avc1.64000c'),
                    '',
                ].join('\n')
            );

            await (service as any).mergeWaveMasterPlaylists(
                outputDir,
                waves,
                encodeConfig
            );
            return readFileSync(join(outputDir, 'master.m3u8'), 'utf8');
        }

        const lineFor = (master: string, r: VideoRenditionDto) =>
            master
                .split('\n')
                .find((l) => l.includes(`RESOLUTION=${r.width}x${r.height}`))!;

        it("declares the copied group's codec, read from its init, on the later wave", async () => {
            writeAudioStream(low);

            const master = await merge();

            expect(lineFor(master, renditions[3])).toContain(
                'CODECS="avc1.640015,mp4a.40.2",AUDIO="group_low"'
            );
            expect(lineFor(master, renditions[4])).toContain(
                'CODECS="avc1.64000c,mp4a.40.2",AUDIO="group_low"'
            );
        });

        it('leaves the first wave as ffmpeg wrote it', async () => {
            writeAudioStream(low);

            const master = await merge();

            expect(lineFor(master, renditions[0])).toBe(
                variant(renditions[0], 'avc1.640028,mp4a.40.2', 'group_mid')[0]
            );
        });

        it('restores the group but not a codec it could not read', async () => {
            // No init to read: the variant is degraded rather than wrong.
            const master = await merge();

            expect(lineFor(master, renditions[3])).toContain(
                'CODECS="avc1.640015",AUDIO="group_low"'
            );
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it('removes the wave masters once merged', async () => {
            writeAudioStream(low);
            const waves = planLadderWaves(renditions, MAX_HARDWARE_SESSIONS);

            await merge();

            for (const wave of waves) {
                expect(existsSync(join(outputDir, wave.masterName))).toBe(
                    false
                );
            }
        });
    });
});

describe('audio stream names', () => {
    const service = new FfmpegService();
    const name = (label?: string) =>
        (service as any).buildAudioStreamName({
            id: 'hd',
            label,
            audioBitrateKbps: 128,
        });

    it('keeps the name a plain label always had', () => {
        expect(name('ENG HD')).toBe('hd_ENG_HD');
        expect(name('Bandwidth Saving')).toBe('hd_Bandwidth_Saving');
        expect(name(undefined)).toBe('hd_128kbps');
    });

    it('makes a title from a file safe for a folder, a URL and the stream map', () => {
        expect(name('Français')).toBe('hd_Francais');
        expect(name("English, director's cut")).toBe(
            'hd_English_director_s_cut'
        );
        expect(name('EN/FR: mixed')).toBe('hd_EN_FR_mixed');
    });

    it('still names a label made only of other scripts', () => {
        expect(name('日本語')).toMatch(/^hd_[A-Za-z0-9_-]+$/);
    });
});

describe('remainingTrimSegments', () => {
    const trims = [
        { inSec: 10, outSec: 50 },
        { inSec: 70, outSec: 100 },
    ];

    it('starts inside the range the output time falls in, and keeps the rest whole', () => {
        expect(remainingTrimSegments(trims, 0, 30)).toEqual([
            { inSec: 40, outSec: 50 },
            { inSec: 70, outSec: 100 },
        ]);
        expect(remainingTrimSegments(trims, 0, 48)).toEqual([
            { inSec: 78, outSec: 100 },
        ]);
    });

    it('counts a range as clamped to the alignment, as the concat file writes it', () => {
        // The first range keeps 12..50 once the head up to 12 s is seeked past.
        expect(remainingTrimSegments(trims, 12, 38)).toEqual([
            { inSec: 70, outSec: 100 },
        ]);
    });

    it('leaves nothing once the output time is past the end', () => {
        expect(remainingTrimSegments(trims, 0, 70)).toEqual([]);
    });
});
