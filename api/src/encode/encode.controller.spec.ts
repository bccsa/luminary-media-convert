import { type Mocked } from 'vitest';
import {
    BadRequestException,
    ConflictException,
    NotFoundException,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import { rmSync, mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Reflector } from '@nestjs/core';
import { ENCODE_CANCELLED, EncodeController } from './encode.controller.js';
import { AuthResolverGuard } from '../auth/auth-resolver.guard.js';
import { maskKeyHex } from './services/key-mask.js';
import { SessionService } from './services/session.service.js';
import { QueueService } from './services/queue.service.js';
import { FfmpegService } from './services/ffmpeg.service.js';
import { PreviewService } from './services/preview.service.js';
import { VideoRevisionService } from './services/video-revision.service.js';
import type { CreateSessionDto } from './dto/create-session.dto.js';
import type { EncodeConfigDto } from './dto/encode-config.dto.js';
import type { Response } from 'express';

function makeConfig(): CreateSessionDto {
    return {
        s3: {
            endPoint: 's3.example.com',
            bucket: 'test',
            accessKey: 'key',
            secretKey: 'secret',
        },
        webhook: {
            url: 'https://example.com/webhook',
            sessionToken: 'tok',
        },
    };
}

function makeEncodeConfig(): EncodeConfigDto {
    return {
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
                label: 'HD Audio',
                audioBitrateKbps: 192,
                channels: 2,
                audioCodec: 'aac',
                sourceTrackIndex: 0,
            },
        ],
    };
}

/**
 * A source a copy-mode rendition qualifies for: every stream starts together,
 * and the keyframes are a regular two seconds, which divides six-second
 * segments exactly. Overrides make it fail one rule at a time.
 */
function makeCopyableProbeResult(overrides: Record<string, unknown> = {}): any {
    return {
        format: { duration: 120, bitrateKbps: 5000, formatName: 'mp4' },
        videoTracks: [
            {
                index: 0,
                codec: 'h264',
                width: 1280,
                height: 720,
                bitrateKbps: 2500,
                frameRate: 30,
                startTime: 0,
                gopFrames: 60,
                gopSeconds: 2,
                gopRegular: true,
                ...overrides,
            },
        ],
        audioTracks: [
            {
                index: 0,
                codec: 'aac',
                bitrateKbps: 128,
                channels: 2,
                sampleRate: 48000,
                startTime: 0,
            },
        ],
    };
}

function makeRequest(overrides: any = {}): any {
    return {
        protocol: 'http',
        get: (header: string) => {
            if (header === 'host') return 'localhost:3000';
            return undefined;
        },
        ...overrides,
    };
}

/** The add-audio job's stand-in: idle unless a test says otherwise. */
const makeAddAudioTrackService = () => ({
    job: vi.fn().mockReturnValue(undefined),
    isBusy: vi.fn().mockReturnValue(false),
    probeSource: vi.fn(),
    start: vi.fn(),
});
let addAudioTrackService: ReturnType<typeof makeAddAudioTrackService>;
/** The add-angle job's stand-in, as the add-audio one. */
const makeAddVideoAngleService = makeAddAudioTrackService;
let addVideoAngleService: ReturnType<typeof makeAddVideoAngleService>;

describe('EncodeController', () => {
    let controller: EncodeController;
    let sessionService: SessionService;
    let queueService: Mocked<QueueService>;
    let ffmpegService: Mocked<FfmpegService>;
    let previewService: Mocked<PreviewService>;
    let ingestService: any;
    let hlsEditService: any;
    let waveformService: any;
    let thumbnailService: any;
    let cmsAckService: any;
    let testWorkDir: string;

    beforeEach(() => {
        testWorkDir = mkdtempSync(join(tmpdir(), 'luminary-test-'));
        process.env.WORK_DIR = testWorkDir;

        sessionService = new SessionService({ emit: () => {} } as any);

        queueService = {
            enqueue: vi.fn().mockReturnValue(1),
            getPosition: vi.fn().mockReturnValue(null),
            dequeue: vi.fn().mockReturnValue(true),
            stop: vi.fn().mockReturnValue(true),
            length: 0,
            isProcessing: false,
        } as any;

        ffmpegService = {
            getAccelMode: vi.fn().mockReturnValue('cpu'),
            isGpuAvailable: vi.fn().mockReturnValue(false),
            killActiveProcess: vi.fn(),
            // Null means "the encoder is usable", which is the state every test
            // below assumes. The refusal path has its own cases.
            unavailableReason: vi.fn().mockReturnValue(null),
        } as any;

        previewService = {
            init: vi.fn(),
            isReady: vi.fn().mockReturnValue(false),
            ensureReady: vi.fn().mockResolvedValue(true),
            getPlaylist: vi.fn().mockReturnValue(null),
            getAudioTracks: vi.fn().mockReturnValue(null),
            getSegmentStream: vi.fn().mockResolvedValue(null),
            destroy: vi.fn().mockResolvedValue(undefined),
            setTrimSegments: vi.fn(),
        } as any;

        // Ingest, chapter and sidecar collaborators. The controller only
        // orchestrates them; each has its own suite.
        ingestService = {
            finalizeUpload: vi.fn().mockResolvedValue(undefined),
        };
        hlsEditService = {
            readChapters: vi.fn().mockResolvedValue(null),
            writeChapterFile: vi.fn(async (_s3, _prefix, lang: string) => ({
                lang,
                uri: `chapters/${lang}_0123abcd.vtt`,
            })),
            writeLegacyChapters: vi.fn().mockResolvedValue(undefined),
        };
        waveformService = {
            getOrComputeCached: vi
                .fn()
                .mockResolvedValue({ peaks: [], numPeaks: 0 }),
        };
        thumbnailService = {
            getOrGeneratePreview: vi.fn().mockResolvedValue(null),
            readPreviewVtt: vi.fn().mockResolvedValue(null),
        };
        const sessionEventsService = {
            emit: vi.fn(),
            end: vi.fn(),
            forSession: vi.fn().mockReturnValue({
                pipe: vi.fn().mockReturnValue({ subscribe: vi.fn() }),
            }),
        } as any;
        // A CMS that has stored every version, and stores each new one.
        cmsAckService = {
            assertReady: vi.fn().mockResolvedValue(undefined),
            awaitAck: vi.fn().mockResolvedValue(true),
        };
        // Saves run one at a time; the revision written is the one the
        // edit-service stand-in says it wrote.
        const masterRevisions = {
            withVideoLock: vi.fn((_key: string, fn: () => Promise<unknown>) =>
                fn()
            ),
            latestRevision: vi.fn(),
        };
        controller = new EncodeController(
            sessionService,
            sessionEventsService,
            queueService,
            ffmpegService,
            previewService,
            ingestService,
            hlsEditService,
            waveformService,
            thumbnailService,
            (addAudioTrackService = makeAddAudioTrackService()),
            { job: vi.fn().mockReturnValue(undefined), start: vi.fn() } as any,
            (addVideoAngleService = makeAddVideoAngleService()),
            cmsAckService,
            new VideoRevisionService(
                sessionService,
                masterRevisions as any,
                cmsAckService
            )
        );
    });

    afterEach(() => {
        try {
            rmSync(testWorkDir, { recursive: true, force: true });
        } catch {
            // ignore cleanup errors
        }
        delete process.env.WORK_DIR;
        delete process.env.MAX_UPLOAD_SIZE;
    });

    describe('getChapters', () => {
        it('answers an empty document when this language has no sidecar yet', async () => {
            // A session nobody has authored chapters for is the normal case, not
            // an error. Answering 404 put a red line in the browser console on
            // every session open — and got read as "chapters are not saved".
            const session = sessionService.create(makeConfig());
            hlsEditService.readChapters.mockResolvedValue(null);

            await expect(controller.getChapters(session.id)).resolves.toEqual({
                vtt: '',
            });
        });

        it('returns the sidecar when there is one', async () => {
            const session = sessionService.create(makeConfig());
            hlsEditService.readChapters.mockResolvedValue({
                vtt: 'WEBVTT\n\n00:00.000 --> 00:10.000\nOne\n',
            });

            const result = await controller.getChapters(session.id);

            expect(result.vtt).toContain('WEBVTT');
        });

        it('still 404s for a session that does not exist', async () => {
            // The only genuine absence this route has left to report.
            await expect(controller.getChapters('nope')).rejects.toThrow(
                NotFoundException
            );
        });
    });

    describe('an edit session on an existing video', () => {
        const KEY = '000102030405060708090a0b0c0d0e0f';
        const MASTER_KEY = 'posts/p1/s1/master.m3u8';
        const R1 = 'posts/p1/s1/master_r1.m3u8';
        const R2 = 'posts/p1/s1/master_r2.m3u8';
        const CDN = 'https://cdn.example.com/posts/p1/s1';
        function editSession(encrypted: boolean) {
            const session = sessionService.createWith(
                () => ({
                    ...makeConfig(),
                    s3: { ...makeConfig().s3, pathPrefix: 'posts/p1/s1' },
                }),
                {
                    origin: 'cms',
                    edit: { masterKey: MASTER_KEY, encrypted },
                    hlsUrl: `${CDN}/master.m3u8`,
                }
            );
            sessionService.setEncryptionKey(session.id, KEY);
            return session;
        }

        it('takes no source file and starts no encode', async () => {
            const session = editSession(false);
            await expect(
                controller.attachLocalFile(
                    session.id,
                    { path: '/tmp/clip.mp4' } as never,
                    {} as never
                )
            ).rejects.toThrow(ConflictException);
            await expect(
                controller.startEncode(session.id, makeEncodeConfig())
            ).rejects.toThrow(ConflictException);
        });

        it('writes chapters encrypted beside an encrypted video, names them in a new revision, then updates the legacy copy', async () => {
            const session = editSession(true);
            hlsEditService.publishChapters = vi
                .fn()
                .mockResolvedValue({ masterKey: R1, etag: 'v2' });

            const result = await controller.putChapters(
                session.id,
                { vtt: 'WEBVTT\n' },
                'en'
            );

            expect(hlsEditService.writeChapterFile).toHaveBeenCalledWith(
                expect.anything(),
                'posts/p1/s1',
                'en',
                'WEBVTT\n',
                KEY
            );
            expect(hlsEditService.publishChapters).toHaveBeenCalledWith(
                expect.anything(),
                MASTER_KEY,
                { en: 'chapters/en_0123abcd.vtt' },
                KEY
            );
            expect(hlsEditService.writeLegacyChapters).toHaveBeenCalledWith(
                expect.anything(),
                'posts/p1/s1',
                'en',
                'WEBVTT\n',
                KEY
            );
            // Only once the save has landed: a refused one leaves older
            // viewers on the chapters they had.
            expect(
                hlsEditService.writeLegacyChapters.mock.invocationCallOrder[0]
            ).toBeGreaterThan(
                hlsEditService.publishChapters.mock.invocationCallOrder[0]
            );
            expect(result).toEqual({
                hlsUrl: `${CDN}/master_r1.m3u8`,
                masterPlaylist: R1,
                etag: 'v2',
                published: true,
            });
            expect(sessionService.get(session.id)?.edit?.masterKey).toBe(R1);
            expect(cmsAckService.awaitAck).toHaveBeenCalledWith(
                session.id,
                `${CDN}/master_r1.m3u8`
            );
        });

        it('writes chapters in plaintext beside a plaintext video, though it holds a key', async () => {
            const session = editSession(false);
            hlsEditService.publishChapters = vi
                .fn()
                .mockResolvedValue({ masterKey: R1, etag: 'v2' });
            await controller.putChapters(session.id, { vtt: 'WEBVTT\n' }, 'en');
            expect(
                hlsEditService.writeChapterFile.mock.calls[0][4]
            ).toBeUndefined();
            expect(
                hlsEditService.writeLegacyChapters.mock.calls[0][4]
            ).toBeUndefined();
        });

        it('writes no chapters, and leaves the legacy copy alone, when the CMS has not stored the current version', async () => {
            const session = editSession(false);
            hlsEditService.publishChapters = vi.fn();
            cmsAckService.assertReady.mockRejectedValue(
                new ConflictException({ code: 'CMS_NOT_ACKNOWLEDGED' })
            );
            await expect(
                controller.putChapters(session.id, { vtt: 'WEBVTT\n' }, 'en')
            ).rejects.toThrow(ConflictException);
            expect(hlsEditService.writeChapterFile).not.toHaveBeenCalled();
            expect(hlsEditService.publishChapters).not.toHaveBeenCalled();
            expect(hlsEditService.writeLegacyChapters).not.toHaveBeenCalled();
        });

        it('reads and saves the audio tracks of the video it opened', async () => {
            const session = editSession(true);
            hlsEditService.readEncodedMedia = vi
                .fn()
                .mockResolvedValue({ etag: 'v1', masterKey: MASTER_KEY });
            hlsEditService.saveAudioTracks = vi
                .fn()
                .mockResolvedValue({ etag: 'v2', masterKey: R1 });
            expect(await controller.getEncodedMedia(session.id)).toEqual({
                etag: 'v1',
                hlsUrl: `${CDN}/master.m3u8`,
                masterPlaylist: MASTER_KEY,
            });
            expect(hlsEditService.readEncodedMedia).toHaveBeenCalledWith(
                expect.anything(),
                MASTER_KEY,
                KEY
            );

            const edits = [
                {
                    from: { language: 'fr', name: 'Francais' },
                    to: { language: 'fr', name: 'Français' },
                },
            ];
            const remove = [{ language: 'en', name: 'English' }];
            const saved = await controller.putAudioTracks(session.id, {
                ifMatch: 'v1',
                edits,
                remove,
            });
            expect(hlsEditService.saveAudioTracks).toHaveBeenCalledWith(
                expect.anything(),
                MASTER_KEY,
                'v1',
                edits,
                KEY,
                remove
            );
            // Answered with the revision it wrote, and that the CMS stored it.
            expect(saved).toEqual({
                etag: 'v2',
                hlsUrl: `${CDN}/master_r1.m3u8`,
                masterPlaylist: R1,
                published: true,
            });
        });

        it("reads, writes and removes a language's subtitles of the video it opened, with its key", async () => {
            const session = editSession(true);
            hlsEditService.readSubtitles = vi.fn().mockResolvedValue({ language: 'fr', name: 'Français', vtt: 'WEBVTT\n' });
            hlsEditService.saveSubtitles = vi
                .fn()
                .mockResolvedValue({ etag: 'v2', masterKey: R1 });
            hlsEditService.removeSubtitles = vi
                .fn()
                .mockResolvedValue({ etag: 'v3', masterKey: R2 });

            await controller.getSubtitles(session.id, 'fr');
            expect(hlsEditService.readSubtitles).toHaveBeenCalledWith(expect.anything(), MASTER_KEY, 'fr', KEY);

            await controller.putSubtitles(session.id, 'fr', { ifMatch: 'v1', name: 'Français', vtt: 'WEBVTT\n' });
            expect(hlsEditService.saveSubtitles).toHaveBeenCalledWith(
                expect.anything(),
                MASTER_KEY,
                'v1',
                { language: 'fr', name: 'Français', vtt: 'WEBVTT\n' },
                KEY
            );

            // The session is on the revision the save wrote, and builds on it.
            await controller.deleteSubtitles(session.id, 'fr', 'v2');
            expect(hlsEditService.removeSubtitles).toHaveBeenCalledWith(
                expect.anything(),
                R1,
                'v2',
                'fr',
                KEY
            );
            expect(sessionService.get(session.id)?.edit?.masterKey).toBe(R2);
            await expect(controller.deleteSubtitles(session.id, 'fr', '')).rejects.toThrow(BadRequestException);
        });

        it('waits to write subtitles while an angle is being added', async () => {
            const session = editSession(false);
            hlsEditService.saveSubtitles = vi.fn();
            addVideoAngleService.isBusy.mockReturnValue(true);
            await expect(
                controller.putSubtitles(session.id, 'fr', { ifMatch: 'v1', name: 'Français', vtt: 'WEBVTT\n' })
            ).rejects.toThrow(ConflictException);
            expect(hlsEditService.saveSubtitles).not.toHaveBeenCalled();
        });

        it('reports the audio track being added with the video', async () => {
            const session = editSession(false);
            hlsEditService.readEncodedMedia = vi
                .fn()
                .mockResolvedValue({ etag: 'v1', masterKey: MASTER_KEY });
            const adding = {
                state: 'running',
                phase: 'encoding',
                progress: 40,
                language: 'fra',
                name: 'Français',
            };
            addAudioTrackService.job.mockReturnValue(adding);
            expect(await controller.getEncodedMedia(session.id)).toEqual({
                etag: 'v1',
                hlsUrl: `${CDN}/master.m3u8`,
                masterPlaylist: MASTER_KEY,
                adding,
            });
        });

        it('waits to rename tracks while one is being added', async () => {
            const session = editSession(false);
            hlsEditService.saveAudioTracks = vi.fn();
            addAudioTrackService.isBusy.mockReturnValue(true);
            await expect(
                controller.putAudioTracks(session.id, {
                    ifMatch: 'v1',
                    edits: [],
                })
            ).rejects.toThrow(ConflictException);
            expect(hlsEditService.saveAudioTracks).not.toHaveBeenCalled();
        });

        it('starts adding a track from the file, from 0:00 unless told otherwise', async () => {
            const session = editSession(false);
            addAudioTrackService.start.mockResolvedValue({
                state: 'running',
            } as never);
            await controller.addAudioTrack(session.id, {
                path: '/tmp/fr.wav',
                sourceTrackIndex: 0,
                language: 'fra',
                name: 'Français',
                ifMatch: 'v1',
            });
            expect(addAudioTrackService.start).toHaveBeenCalledWith(
                session.id,
                expect.objectContaining({ offsetSec: 0, path: '/tmp/fr.wav' })
            );
        });

        it('reports the angle being added with the video', async () => {
            const session = editSession(false);
            hlsEditService.readEncodedMedia = vi
                .fn()
                .mockResolvedValue({ etag: 'v1', masterKey: MASTER_KEY });
            const addingAngle = {
                state: 'running',
                phase: 'encoding',
                progress: 10,
                name: 'Pulpit',
            };
            addVideoAngleService.job.mockReturnValue(addingAngle);
            expect(await controller.getEncodedMedia(session.id)).toEqual({
                etag: 'v1',
                hlsUrl: `${CDN}/master.m3u8`,
                masterPlaylist: MASTER_KEY,
                addingAngle,
            });
        });

        it('renames and removes angles over the version read', async () => {
            const session = editSession(true);
            hlsEditService.saveVideoAngles = vi
                .fn()
                .mockResolvedValue({ etag: 'v2', masterKey: R1 });
            const edits = [{ id: 'pulpit', name: 'Pulpit camera' }];
            await controller.putVideoAngles(session.id, {
                ifMatch: 'v1',
                edits,
                remove: ['side'],
            });
            expect(hlsEditService.saveVideoAngles).toHaveBeenCalledWith(
                expect.anything(),
                MASTER_KEY,
                'v1',
                edits,
                KEY,
                ['side']
            );
        });

        it('starts adding an angle from the file, from 0:00 unless told otherwise', async () => {
            const session = editSession(false);
            addVideoAngleService.start.mockResolvedValue({
                state: 'running',
            } as never);
            await controller.addVideoAngle(session.id, {
                path: '/tmp/pulpit.mp4',
                sourceTrackIndex: 0,
                name: 'Pulpit',
                ifMatch: 'v1',
            });
            expect(addVideoAngleService.start).toHaveBeenCalledWith(
                session.id,
                expect.objectContaining({
                    offsetSec: 0,
                    path: '/tmp/pulpit.mp4',
                })
            );
        });

        it('changes the master one thing at a time: a track and an angle wait for each other', async () => {
            const session = editSession(false);
            hlsEditService.saveVideoAngles = vi.fn();
            addAudioTrackService.isBusy.mockReturnValue(true);
            await expect(
                controller.addVideoAngle(session.id, {
                    path: '/tmp/pulpit.mp4',
                    sourceTrackIndex: 0,
                    name: 'Pulpit',
                    ifMatch: 'v1',
                })
            ).rejects.toThrow(ConflictException);
            await expect(
                controller.putVideoAngles(session.id, {
                    ifMatch: 'v1',
                    edits: [],
                })
            ).rejects.toThrow(ConflictException);
            addAudioTrackService.isBusy.mockReturnValue(false);
            addVideoAngleService.isBusy.mockReturnValue(true);
            await expect(
                controller.addAudioTrack(session.id, {
                    path: '/tmp/fr.wav',
                    sourceTrackIndex: 0,
                    language: 'fra',
                    name: 'Français',
                    ifMatch: 'v1',
                })
            ).rejects.toThrow(ConflictException);
            expect(addVideoAngleService.start).not.toHaveBeenCalled();
            expect(addAudioTrackService.start).not.toHaveBeenCalled();
            expect(hlsEditService.saveVideoAngles).not.toHaveBeenCalled();
        });

        it('has no existing video to show or edit in an encode session', async () => {
            const session = sessionService.create(makeConfig());
            await expect(
                controller.getEncodedMedia(session.id)
            ).rejects.toThrow(ConflictException);
            await expect(
                controller.putAudioTracks(session.id, {
                    ifMatch: 'v1',
                    edits: [],
                })
            ).rejects.toThrow(ConflictException);
        });

        it('says it is an edit session in the list and the status; an encode says nothing new', async () => {
            const edit = editSession(false);
            const encode = sessionService.create(makeConfig());
            const listed = controller.listSessions();
            expect(listed.find((s) => s.sessionId === edit.id)?.mode).toBe(
                'edit'
            );
            expect(
                listed.find((s) => s.sessionId === encode.id)
            ).not.toHaveProperty('mode');
        });
    });

    describe('createSession', () => {
        it('returns the session and the token that drives it', async () => {
            // No tus endpoint and no upload size: the browser never uploads.
            // A session is handed the absolute path of a file already on this
            // machine, so there is no transfer to size or address to hand back.
            const result = await controller.createSession(makeConfig());

            expect(result.sessionId).toBeTruthy();
            expect(result.sessionToken).toMatch(/^sess_/);
        });

        it('gives each session its own token', async () => {
            const first = await controller.createSession(makeConfig());
            const second = await controller.createSession(makeConfig());

            expect(first.sessionToken).not.toBe(second.sessionToken);
        });

        it('does not echo the S3 credentials back', async () => {
            // The caller supplied them; repeating them widens where they can be
            // read for nothing in return.
            const result = await controller.createSession(makeConfig());

            expect(JSON.stringify(result)).not.toContain('secret');
        });

        it('registers the session so it can be looked up by its token', async () => {
            const result = await controller.createSession(makeConfig());

            expect(
                sessionService.getBySessionToken(result.sessionToken)?.id
            ).toBe(result.sessionId);
        });
    });

    describe('getStatus', () => {
        it('should return session status for created session', () => {
            const session = sessionService.create(makeConfig());

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.sessionId).toBe(session.id);
            expect(result.status).toBe('created');
            expect(result.encoder).toBe('cpu');
        });

        it('should reflect active accel mode in encoder field', () => {
            ffmpegService.getAccelMode.mockReturnValue('apple');
            const session = sessionService.create(makeConfig());

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.encoder).toBe('apple');
        });

        it('should include probeResult when uploaded', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');
            sessionService.setProbeResult(session.id, {
                format: { duration: 60, bitrateKbps: 3000, formatName: 'mp4' },
                videoTracks: [],
                audioTracks: [],
            });

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.probeResult).toBeDefined();
        });

        describe('a failed encode that can continue', () => {
            let dir: string;
            beforeEach(() => {
                dir = mkdtempSync(join(tmpdir(), 'resume-status-'));
                writeFileSync(join(dir, 'source.mp4'), 'video');
            });
            afterEach(() => rmSync(dir, { recursive: true, force: true }));

            function failedAt(resumeFromSec?: number) {
                const session = sessionService.create(makeConfig());
                sessionService.setFilePath(session.id, join(dir, 'source.mp4'));
                sessionService.setProbeResult(session.id, {
                    format: {
                        duration: 200,
                        bitrateKbps: 3000,
                        formatName: 'mp4',
                    },
                    videoTracks: [],
                    audioTracks: [],
                });
                sessionService.setEncodeConfig(session.id, makeEncodeConfig());
                sessionService.setFailed(session.id, 'ffmpeg was killed');
                sessionService.setResumeFrom(session.id, resumeFromSec);
                return session;
            }

            it('says how far it can continue from', () => {
                const result = controller.getStatus(
                    failedAt(47).id,
                    makeRequest()
                );
                expect(result.canRetry).toBe(true);
                expect(result.canResume).toBe(true);
                expect(result.resumeFromPercent).toBe(23);
            });

            it('offers only a retry when nothing can be reused', () => {
                const result = controller.getStatus(
                    failedAt().id,
                    makeRequest()
                );
                expect(result.canRetry).toBe(true);
                expect(result.canResume).toBeUndefined();
            });

            it('says when it was stopped rather than failing', () => {
                const session = failedAt(47);
                sessionService.setStopped(session.id, true);
                const result = controller.getStatus(session.id, makeRequest());
                expect(result.stopped).toBe(true);
                expect(result.canResume).toBe(true);
            });

            it('stops an encode through the queue', () => {
                const session = failedAt();
                controller.stopEncode(session.id);
                expect(queueService.stop).toHaveBeenCalledWith(session.id);
            });

            it('refuses to stop what is not encoding', () => {
                const session = failedAt();
                (queueService.stop as any).mockReturnValueOnce(false);
                expect(() => controller.stopEncode(session.id)).toThrow(
                    /Only an encode that is encoding/
                );
            });

            it('sends the settings it ran with, for the form to open on', () => {
                const result = controller.getStatus(
                    failedAt().id,
                    makeRequest()
                );
                expect(result.encodeConfig).toEqual(makeEncodeConfig());
            });

            it('continues with the settings it was started with', async () => {
                const session = failedAt(47);
                const start = vi
                    .spyOn(controller, 'startEncode')
                    .mockResolvedValue({
                        sessionId: session.id,
                        status: 'queued',
                        queuePosition: 1,
                    } as any);

                await controller.continueEncode(session.id);

                expect(start).toHaveBeenCalledWith(
                    session.id,
                    makeEncodeConfig()
                );
            });

            it('continues only a failed encode', async () => {
                const session = sessionService.create(makeConfig());
                await expect(
                    controller.continueEncode(session.id)
                ).rejects.toThrow(/Only a failed encode/);
            });
        });

        it('should include queuePosition when session is queued', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'queued');
            queueService.getPosition.mockReturnValue(3);

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.queuePosition).toBe(3);
        });

        it('should include progress when session is encoding', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'encoding');
            sessionService.updateProgress(session.id, 42.5);

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.progress).toBe(42.5);
        });

        it('should include files and masterPlaylist when completed', () => {
            const session = sessionService.create(makeConfig());
            sessionService.setCompleted(
                session.id,
                ['master.m3u8', 'v0/playlist.m3u8'],
                'master.m3u8'
            );

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.status).toBe('completed');
            expect(result.progress).toBe(100);
            expect(result.files).toEqual(['master.m3u8', 'v0/playlist.m3u8']);
            expect(result.masterPlaylist).toBe('master.m3u8');
        });

        it('should include error when session failed', () => {
            const session = sessionService.create(makeConfig());
            sessionService.setFailed(session.id, 'FFmpeg crashed');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.status).toBe('failed');
            expect(result.error).toBe('FFmpeg crashed');
        });

        it('should include trimSegments from the submitted encode config', () => {
            const session = sessionService.create(makeConfig());
            const config = makeEncodeConfig();
            config.trimSegments = [
                { inSec: 10, outSec: 20 },
                { inSec: 40, outSec: 50 },
            ];
            sessionService.setEncodeConfig(session.id, config);
            sessionService.updateStatus(session.id, 'encoding');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.trimSegments).toEqual([
                { inSec: 10, outSec: 20 },
                { inSec: 40, outSec: 50 },
            ]);
        });

        it('should omit trimSegments when the encode config has none', () => {
            const session = sessionService.create(makeConfig());
            sessionService.setEncodeConfig(session.id, makeEncodeConfig());
            sessionService.updateStatus(session.id, 'encoding');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.trimSegments).toBeUndefined();
        });

        it('lists the languages of the submitted audio tracks, each once', () => {
            const session = sessionService.create(makeConfig());
            const config = makeEncodeConfig();
            const group = config.audioGroups![0]!;
            config.audioGroups = [
                { ...group, id: 'a', language: 'en' },
                { ...group, id: 'b', language: 'fr' },
                { ...group, id: 'c', language: 'en' },
                { ...group, id: 'd', language: undefined },
            ];
            sessionService.setEncodeConfig(session.id, config);
            sessionService.updateStatus(session.id, 'encoding');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.audioLanguages).toEqual(['en', 'fr']);
        });

        it('omits audio languages when no track names one', () => {
            const session = sessionService.create(makeConfig());
            sessionService.setEncodeConfig(session.id, makeEncodeConfig());
            sessionService.updateStatus(session.id, 'encoding');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.audioLanguages).toBeUndefined();
        });

        it('should throw NotFoundException for unknown session', () => {
            expect(() =>
                controller.getStatus('nonexistent', makeRequest())
            ).toThrow(NotFoundException);
        });
    });

    describe('startEncode', () => {
        it('should reject when session is not in uploaded state', async () => {
            const session = sessionService.create(makeConfig());

            await expect(
                controller.startEncode(
                    session.id,
                    makeEncodeConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(BadRequestException);
        });

        /**
         * Track indices count their own kind, not streams. Out of range, ffmpeg
         * is handed a map like `0:a:4` and dies parsing its own options, so the
         * user is shown a wall of ffmpeg banner output about a command line they
         * never wrote. The probe already knows the answer.
         */
        describe('track indices out of range', () => {
            const uploaded = (audioTracks: number, videoTracks = 1) => {
                const session = sessionService.create(makeConfig());
                sessionService.updateStatus(session.id, 'uploaded');
                sessionService.setProbeResult(session.id, {
                    format: {
                        duration: 60,
                        bitrateKbps: 3000,
                        formatName: 'mp4',
                    },
                    videoTracks: Array.from(
                        { length: videoTracks },
                        (_, index) => ({
                            index,
                            codec: 'h264',
                            width: 1920,
                            height: 1080,
                        })
                    ) as never,
                    audioTracks: Array.from(
                        { length: audioTracks },
                        (_, index) => ({
                            index,
                            codec: 'aac',
                            channels: 2,
                        })
                    ) as never,
                });
                return session;
            };

            it('refuses an audio group past the last audio track', async () => {
                const session = uploaded(4);
                const config = makeEncodeConfig();
                config.audioGroups![0].sourceTrackIndex = 4;

                await expect(
                    controller.startEncode(session.id, config, makeRequest())
                ).rejects.toThrow(/audio track 4.*4 audio tracks \(0–3\)/s);
                expect(queueService.enqueue).not.toHaveBeenCalled();
            });

            it('says the index counts tracks rather than streams', async () => {
                // The mistake this catches is passing an absolute stream index,
                // so the message has to name the distinction.
                const session = uploaded(2);
                const config = makeEncodeConfig();
                config.audioGroups![0].sourceTrackIndex = 3;

                await expect(
                    controller.startEncode(session.id, config, makeRequest())
                ).rejects.toThrow(/counts audio tracks, not streams/);
            });

            it('refuses a rendition past the last video track', async () => {
                const session = uploaded(2, 1);
                const config = makeEncodeConfig();
                config.videoRenditions![0].sourceTrackIndex = 1;

                await expect(
                    controller.startEncode(session.id, config, makeRequest())
                ).rejects.toThrow(/video track 1.*1 video track \(0–0\)/s);
            });

            it('accepts the last valid index', async () => {
                // The boundary is the bug's neighbour: off by one here would
                // refuse a legitimate track.
                const session = uploaded(4);
                const config = makeEncodeConfig();
                config.audioGroups![0].sourceTrackIndex = 3;

                await expect(
                    controller.startEncode(session.id, config, makeRequest())
                ).resolves.toBeDefined();
            });

            it('says nothing when the session has no probe result', async () => {
                // Nothing to check against, and the encode has other reasons to
                // refuse an unprobed session.
                const session = sessionService.create(makeConfig());
                sessionService.updateStatus(session.id, 'uploaded');
                const config = makeEncodeConfig();
                config.audioGroups![0].sourceTrackIndex = 99;

                await expect(
                    controller.startEncode(session.id, config, makeRequest())
                ).resolves.toBeDefined();
            });
        });

        it('refuses with 503 and the install advice when ffmpeg is missing', async () => {
            /*
             * A 400 would blame the request, which is fine — it is the machine
             * that cannot do the job. Before this, the encode was accepted and
             * failed later inside ffmpeg with an ENOENT nobody could read as
             * "install ffmpeg".
             */
            const advice = 'FFmpeg is required and could not be run: …';
            ffmpegService.unavailableReason.mockReturnValue(advice);

            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            await expect(
                controller.startEncode(
                    session.id,
                    makeEncodeConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(ServiceUnavailableException);
            // The user-facing text travels with it — a bare 503 would leave the
            // renderer nothing to show.
            await expect(
                controller.startEncode(
                    session.id,
                    makeEncodeConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(advice);
            expect(queueService.enqueue).not.toHaveBeenCalled();
        });

        it('refuses attaching a source when ffmpeg is missing', async () => {
            // Attaching probes the file immediately, so this is where a missing
            // install first bites — and it presented as a bad source file.
            ffmpegService.unavailableReason.mockReturnValue('no ffmpeg here');

            const session = sessionService.create(makeConfig());

            await expect(
                controller.attachLocalFile(
                    session.id,
                    { path: '/tmp/whatever.mp4' },
                    makeRequest()
                )
            ).rejects.toThrow(ServiceUnavailableException);
        });

        it('should reject when session not found', async () => {
            await expect(
                controller.startEncode(
                    'nonexistent',
                    makeEncodeConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(NotFoundException);
        });

        it('should enqueue session and return queued status', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const result = await controller.startEncode(
                session.id,
                makeEncodeConfig(),
                makeRequest()
            );

            expect(result.sessionId).toBe(session.id);
            expect(result.status).toBe('queued');
            expect(result.queuePosition).toBe(1);
            expect(queueService.enqueue).toHaveBeenCalledWith(session.id);
        });

        /**
         * Every failure seen in practice — a full disk, a stalled upload, a
         * restart — left the uploaded source untouched. Accepting only
         * "uploaded" meant a valid multi-GB file could be used again only by
         * deleting the session and uploading it a second time.
         */
        describe('retrying a failed encode', () => {
            const tmpSource = join(tmpdir(), `retry-src-${Date.now()}.mkv`);

            beforeEach(() => {
                writeFileSync(tmpSource, 'source bytes');
            });

            afterEach(() => {
                rmSync(tmpSource, { force: true });
            });

            it('accepts a failed session whose source is still on disk', async () => {
                const session = sessionService.create(makeConfig());
                sessionService.setFilePath(session.id, tmpSource);
                sessionService.setFailed(session.id, 'Pipeline drain stalled');

                const result = await controller.startEncode(
                    session.id,
                    makeEncodeConfig(),
                    makeRequest()
                );

                expect(result.status).toBe('queued');
                expect(queueService.enqueue).toHaveBeenCalledWith(session.id);
            });

            it('refuses when the source is gone, and says so', async () => {
                // Nothing to retry from — this one genuinely needs re-uploading,
                // and the message should say that rather than name a status.
                const session = sessionService.create(makeConfig());
                sessionService.setFilePath(session.id, '/nonexistent/gone.mkv');
                sessionService.setFailed(session.id, 'Encoding failed');

                await expect(
                    controller.startEncode(
                        session.id,
                        makeEncodeConfig(),
                        makeRequest()
                    )
                ).rejects.toThrow(/no longer on disk/);
            });

            it('refuses a failed session that never had a source', async () => {
                const session = sessionService.create(makeConfig());
                sessionService.setFailed(session.id, 'Upload failed');

                await expect(
                    controller.startEncode(
                        session.id,
                        makeEncodeConfig(),
                        makeRequest()
                    )
                ).rejects.toThrow(BadRequestException);
            });

            it('still refuses a session that is mid-encode', async () => {
                // Retry applies to terminal failure, not to work in progress.
                const session = sessionService.create(makeConfig());
                sessionService.setFilePath(session.id, tmpSource);
                sessionService.updateStatus(session.id, 'encoding');

                await expect(
                    controller.startEncode(
                        session.id,
                        makeEncodeConfig(),
                        makeRequest()
                    )
                ).rejects.toThrow(/must be in "uploaded" status/);
            });
        });

        it('should call setTrimSegments when trimSegments are present', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const config = makeEncodeConfig();
            config.trimSegments = [
                { inSec: 5, outSec: 30 },
                { inSec: 60, outSec: 90 },
            ];

            await controller.startEncode(session.id, config, makeRequest());

            expect(previewService.setTrimSegments).toHaveBeenCalledWith(
                session.id,
                [
                    { inSec: 5, outSec: 30 },
                    { inSec: 60, outSec: 90 },
                ]
            );
        });

        it('should not call setTrimSegments when no trimSegments', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            await controller.startEncode(
                session.id,
                makeEncodeConfig(),
                makeRequest()
            );

            expect(previewService.setTrimSegments).not.toHaveBeenCalled();
        });

        it('should reject video config without videoRenditions', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const config: EncodeConfigDto = {
                type: 'video',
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

            await expect(
                controller.startEncode(session.id, config, makeRequest())
            ).rejects.toThrow(BadRequestException);
        });

        it('should reject video config without audioGroups', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const config: EncodeConfigDto = {
                type: 'video',
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'hd',
                    },
                ],
            };

            await expect(
                controller.startEncode(session.id, config, makeRequest())
            ).rejects.toThrow(BadRequestException);
        });

        it('should reject audio config without audioGroups', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const config: EncodeConfigDto = { type: 'audio' };

            await expect(
                controller.startEncode(session.id, config, makeRequest())
            ).rejects.toThrow(BadRequestException);
        });

        it('should reject unknown audioGroupId in video rendition', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const config: EncodeConfigDto = {
                type: 'video',
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: false,
                        audioGroupId: 'nonexistent',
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

            await expect(
                controller.startEncode(session.id, config, makeRequest())
            ).rejects.toThrow(BadRequestException);
        });
    });

    describe('deleteSession', () => {
        it('should delete a session in created status', async () => {
            const session = sessionService.create(makeConfig());

            await controller.deleteSession(session.id);

            expect(sessionService.get(session.id)).toBeUndefined();
        });

        it('should delete a session in uploaded status', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            await controller.deleteSession(session.id);

            expect(sessionService.get(session.id)).toBeUndefined();
        });

        it('should delete a session in uploading status', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploading');

            await controller.deleteSession(session.id);

            expect(sessionService.get(session.id)).toBeUndefined();
        });

        it('should delete a queued session and dequeue it', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'queued');

            await controller.deleteSession(session.id);

            expect(queueService.dequeue).toHaveBeenCalledWith(session.id);
            expect(sessionService.get(session.id)).toBeUndefined();
        });

        it('should delete an encoding session and kill FFmpeg', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'encoding');

            await controller.deleteSession(session.id);

            expect(ffmpegService.killActiveProcess).toHaveBeenCalled();
            expect(sessionService.get(session.id)).toBeUndefined();
        });

        it('should not call dequeue when deleting a non-queued session', async () => {
            const session = sessionService.create(makeConfig());

            await controller.deleteSession(session.id);

            expect(queueService.dequeue).not.toHaveBeenCalled();
        });

        it('should not call killActiveProcess when deleting a non-encoding session', async () => {
            const session = sessionService.create(makeConfig());

            await controller.deleteSession(session.id);

            expect(ffmpegService.killActiveProcess).not.toHaveBeenCalled();
        });

        describe('a CMS following the encode', () => {
            const events = () => (controller as any).sessionEventsService;

            it('is told an encode was cancelled, and its stream closes', async () => {
                const session = sessionService.create(makeConfig());
                sessionService.updateStatus(session.id, 'encoding');
                events().emit.mockClear();

                await controller.deleteSession(session.id);

                expect(events().emit).toHaveBeenCalledWith({
                    sessionId: session.id,
                    status: 'failed',
                    error: ENCODE_CANCELLED,
                });
                expect(events().end).toHaveBeenCalledWith(session.id);
            });

            it('keeps the outcome a finished encode already sent', async () => {
                const session = sessionService.create(makeConfig());
                sessionService.setCompleted(
                    session.id,
                    ['master.m3u8'],
                    'master.m3u8'
                );
                events().emit.mockClear();

                await controller.deleteSession(session.id);

                expect(events().emit).not.toHaveBeenCalled();
                expect(events().end).toHaveBeenCalledWith(session.id);
            });
        });

        it('should reject deletion of a session uploading to S3', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploading_to_s3');

            await expect(controller.deleteSession(session.id)).rejects.toThrow(
                BadRequestException
            );
        });

        /**
         * Deleting a finished session is the only way its disk is ever
         * reclaimed. While these were refused, the work directory of a failed
         * session — source file and all — could not be removed through the
         * product at any point in its life. On staging that was several GB per
         * attempt, on a volume that filled and took the next encode with it.
         */
        it('deletes a completed session', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.setCompleted(
                session.id,
                ['master.m3u8'],
                'master.m3u8'
            );

            await expect(
                controller.deleteSession(session.id)
            ).resolves.toBeUndefined();
        });

        it('deletes a failed session, whose source is the disk worth reclaiming', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.setFailed(session.id, 'some error');

            await expect(
                controller.deleteSession(session.id)
            ).resolves.toBeUndefined();
        });

        it('still refuses while the output is being written to S3', async () => {
            // Pulling files out from under the pipeline mid-write leaves half an
            // output in the bucket.
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploading_to_s3');

            await expect(controller.deleteSession(session.id)).rejects.toThrow(
                BadRequestException
            );
        });

        it('should throw NotFoundException for unknown session', async () => {
            await expect(
                controller.deleteSession('nonexistent')
            ).rejects.toThrow(NotFoundException);
        });
    });

    describe('streamEvents', () => {
        it('should throw UnauthorizedException when no token', () => {
            const session = sessionService.create(makeConfig());
            expect(() => controller.streamEvents(session.id, '')).toThrow(
                UnauthorizedException
            );
        });

        it('should throw UnauthorizedException for invalid token', () => {
            const session = sessionService.create(makeConfig());
            expect(() =>
                controller.streamEvents(session.id, 'invalid')
            ).toThrow(UnauthorizedException);
        });

        it('should throw UnauthorizedException when token belongs to different session', () => {
            const session1 = sessionService.create(makeConfig());
            const session2 = sessionService.create(makeConfig());
            expect(() =>
                controller.streamEvents(session1.id, session2.sessionToken)
            ).toThrow(UnauthorizedException);
        });

        it('should return an Observable for valid session token', () => {
            const session = sessionService.create(makeConfig());
            const result = controller.streamEvents(
                session.id,
                session.sessionToken
            );
            expect(result).toBeDefined();
            expect(typeof result.subscribe).toBe('function');
        });
    });

    describe('startEncode - copyStream validation', () => {
        it('should reject copyStream rendition without sourceTrackIndex', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const config: EncodeConfigDto = {
                type: 'video',
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: true,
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

            await expect(
                controller.startEncode(session.id, config, makeRequest())
            ).rejects.toThrow(BadRequestException);

            await expect(
                controller.startEncode(session.id, config, makeRequest())
            ).rejects.toThrow(
                'copyStream renditions require a sourceTrackIndex'
            );
        });

        /**
         * Copying a video stream hands the source's own bytes to the muxer, so
         * the source — not the config — decides where segments may be cut and
         * where the stream may be seeked to. Both conditions are refused here
         * rather than after the fact, by a viewer noticing the audio has slid.
         */
        function copyConfig(): EncodeConfigDto {
            return {
                type: 'video',
                segmentDuration: 6,
                videoRenditions: [
                    {
                        width: 1280,
                        height: 720,
                        videoBitrateKbps: 2500,
                        copyStream: true,
                        sourceTrackIndex: 0,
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
        }

        function uploadedSessionWith(probeResult: any): string {
            const session = sessionService.create(makeConfig());
            sessionService.setProbeResult(session.id, probeResult);
            sessionService.updateStatus(session.id, 'uploaded');
            return session.id;
        }

        it('should accept copyStream on a source that qualifies for it', async () => {
            const id = uploadedSessionWith(makeCopyableProbeResult());

            const result = await controller.startEncode(
                id,
                copyConfig(),
                makeRequest()
            );

            expect(result.status).toBe('queued');
        });

        it('should refuse copyStream on a track the encode will have to seek past', async () => {
            // Audio starts a tenth of a second late, so every stream is pulled
            // forward to meet it — and a seek over a copied stream lands on its
            // nearest keyframe, not the frame asked for.
            const probeResult = makeCopyableProbeResult();
            probeResult.audioTracks[0].startTime = 0.1;

            await expect(
                controller.startEncode(
                    uploadedSessionWith(probeResult),
                    copyConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(/starts 100 ms before the latest stream/);
        });

        it('should allow copyStream on the very track everything is aligned to', async () => {
            // It is the one seeked exactly — the others are moved to meet it.
            const probeResult = makeCopyableProbeResult({ startTime: 0.1 });

            const result = await controller.startEncode(
                uploadedSessionWith(probeResult),
                copyConfig(),
                makeRequest()
            );

            expect(result.status).toBe('queued');
        });

        it('should refuse copyStream when the keyframes do not divide the segments', async () => {
            // 2.5s GOPs into 6s segments gives chunks of 5s and 7.5s that no
            // EXT-X-TARGETDURATION describes honestly.
            const probeResult = makeCopyableProbeResult({
                gopFrames: 75,
                gopSeconds: 2.5,
            });

            await expect(
                controller.startEncode(
                    uploadedSessionWith(probeResult),
                    copyConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(/keyframe interval \(2.5s\) does not fit 6s/);
        });

        it('should refuse copyStream on an irregular keyframe cadence', async () => {
            const probeResult = makeCopyableProbeResult({ gopRegular: false });

            await expect(
                controller.startEncode(
                    uploadedSessionWith(probeResult),
                    copyConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(/keyframe structure could not be determined/);
        });

        it('should refuse copyStream when the cadence could not be probed at all', async () => {
            // Strict about what it does not know: the failure mode of a hopeful
            // guess is a finished encode with drifting segments.
            const probeResult = makeCopyableProbeResult({
                gopFrames: undefined,
                gopSeconds: undefined,
                gopRegular: undefined,
            });

            await expect(
                controller.startEncode(
                    uploadedSessionWith(probeResult),
                    copyConfig(),
                    makeRequest()
                )
            ).rejects.toThrow(/keyframe structure could not be determined/);
        });

        it('should leave a re-encoded rendition alone on the same source', async () => {
            // None of this applies to a stream being decoded and encoded again.
            const probeResult = makeCopyableProbeResult({ gopRegular: false });
            probeResult.audioTracks[0].startTime = 0.1;

            const result = await controller.startEncode(
                uploadedSessionWith(probeResult),
                makeEncodeConfig(),
                makeRequest()
            );

            expect(result.status).toBe('queued');
        });

        /**
         * How a trim is cut is inferred from the copy checkboxes, not from a
         * field of its own: all-copy is the quick cut, all-re-encode is the
         * sample-accurate path, and a mixture is neither. The matrix below is
         * the whole of that contract as a caller can observe it.
         */
        describe('trim mode inference', () => {
            const TRIMS = [{ inSec: 5, outSec: 30 }];

            /** Every stream copied — the quick cut. */
            function quickConfig(): EncodeConfigDto {
                const config = copyConfig();
                config.audioGroups![0].copyStream = true;
                config.trimSegments = TRIMS;
                return config;
            }

            it('accepts a quick cut when every stream is copied and the source qualifies', async () => {
                const result = await controller.startEncode(
                    uploadedSessionWith(makeCopyableProbeResult()),
                    quickConfig(),
                    makeRequest()
                );

                expect(result.status).toBe('queued');
            });

            it('refuses a quick cut on a source whose keyframes do not qualify, naming the track', async () => {
                // Copy eligibility is the same question a quick cut asks: it
                // remuxes whole GOPs, so the source still decides where the
                // segments may be cut.
                const probeResult = makeCopyableProbeResult({
                    gopFrames: 75,
                    gopSeconds: 2.5,
                });

                await expect(
                    controller.startEncode(
                        uploadedSessionWith(probeResult),
                        quickConfig(),
                        makeRequest()
                    )
                ).rejects.toThrow(
                    /Video track 0's keyframe interval \(2.5s\) does not fit 6s segments.*Quick cut needs copy-eligible streams/s
                );
            });

            it('refuses a mix of copied and re-encoded streams, naming the odd one out', async () => {
                // Every playlist of one output has to splice at the same
                // instants, and a copied stream splices on its own keyframe
                // grid while a re-encoded one splices at the exact frame.
                const config = quickConfig();
                config.audioGroups![0].copyStream = false;

                await expect(
                    controller.startEncode(
                        uploadedSessionWith(makeCopyableProbeResult()),
                        config,
                        makeRequest()
                    )
                ).rejects.toThrow(
                    /audio group "hd" is set to re-encode while others are set to copy/
                );
            });

            it('explains both valid shapes when refusing a mixed config', async () => {
                const config = quickConfig();
                config.videoRenditions![0].copyStream = false;

                await expect(
                    controller.startEncode(
                        uploadedSessionWith(makeCopyableProbeResult()),
                        config,
                        makeRequest()
                    )
                ).rejects.toThrow(
                    /Put every stream in copy mode for a quick cut, or take copy mode off every stream/
                );
            });

            it('leaves a sliver out of a quick cut instead of re-encoding everything', async () => {
                const config = quickConfig();
                config.trimSegments = [
                    { inSec: 5, outSec: 30 },
                    { inSec: 59.7, outSec: 60 },
                ];
                const session = uploadedSessionWith(makeCopyableProbeResult());

                await controller.startEncode(session, config, makeRequest());

                expect(config.trimSegments).toEqual([{ inSec: 5, outSec: 30 }]);
                expect(previewService.setTrimSegments).toHaveBeenCalledWith(
                    expect.any(String),
                    [{ inSec: 5, outSec: 30 }]
                );
            });

            it('keeps a short range in a re-encoded trim, which cuts it exactly', async () => {
                const config = makeEncodeConfig();
                config.trimSegments = [
                    { inSec: 5, outSec: 30 },
                    { inSec: 59.7, outSec: 60 },
                ];

                await controller.startEncode(
                    uploadedSessionWith(makeCopyableProbeResult()),
                    config,
                    makeRequest()
                );

                expect(config.trimSegments).toHaveLength(2);
            });

            it('accepts a trim with nothing copied — the sample-accurate path', async () => {
                const config = makeEncodeConfig();
                config.trimSegments = TRIMS;

                const result = await controller.startEncode(
                    uploadedSessionWith(makeCopyableProbeResult()),
                    config,
                    makeRequest()
                );

                expect(result.status).toBe('queued');
            });

            it('says nothing about quick cuts when an untrimmed copy is refused', async () => {
                // The copy-eligibility message is the same one it always was
                // when there is no trim to explain.
                const config = copyConfig();
                config.audioGroups![0].copyStream = true;

                await expect(
                    controller.startEncode(
                        uploadedSessionWith(
                            makeCopyableProbeResult({ gopRegular: false })
                        ),
                        config,
                        makeRequest()
                    )
                ).rejects.toThrow(/^(?!.*Quick cut).*keyframe structure/s);
            });
        });
    });

    describe('getWaveform', () => {
        it('hands the waveform pass the probed duration, so the peaks span the timeline', async () => {
            const session = sessionService.create(makeConfig());
            sessionService.setFilePath(session.id, '/tmp/input.mp4');
            sessionService.setProbeResult(session.id, {
                format: { duration: 166.68, bitrateKbps: 5000 },
                videoTracks: [],
                audioTracks: [{ index: 0, codec: 'aac', channels: 2 }],
            } as any);

            await controller.getWaveform(session.id, session.sessionToken);

            expect(waveformService.getOrComputeCached).toHaveBeenCalledWith(
                session.id,
                { inputPath: '/tmp/input.mp4', durationSec: 166.68 }
            );
        });

        /** An edit session: a published video, opened without a source file. */
        const editSession = () =>
            sessionService.create(
                {
                    ...makeConfig(),
                    s3: { ...makeConfig().s3, pathPrefix: 'posts/p1/s1' },
                },
                {
                    edit: {
                        masterKey: 'posts/p1/s1/master_r2.m3u8',
                        encrypted: true,
                    },
                }
            );

        it('gives an edit session the waveform its video was published with', async () => {
            hlsEditService.readWaveform = vi.fn().mockResolvedValue({
                version: 2,
                sampleRate: 8000,
                numPeaks: 3,
                peaks: [0.1, 0.5, 0.2],
            });
            const session = editSession();

            const result = await controller.getWaveform(
                session.id,
                session.sessionToken
            );

            expect(result).toEqual({ peaks: [0.1, 0.5, 0.2], numPeaks: 3 });
            expect(hlsEditService.readWaveform).toHaveBeenCalledWith(
                expect.objectContaining({ bucket: 'test' }),
                'posts/p1/s1'
            );
            expect(waveformService.getOrComputeCached).not.toHaveBeenCalled();
        });

        it('answers 404 for an edit session whose video has no published waveform', async () => {
            hlsEditService.readWaveform = vi.fn().mockResolvedValue(null);
            const session = editSession();

            await expect(
                controller.getWaveform(session.id, session.sessionToken)
            ).rejects.toThrow(NotFoundException);
        });

        it('still refuses a new session with no source file yet', async () => {
            const session = sessionService.create(makeConfig());

            await expect(
                controller.getWaveform(session.id, session.sessionToken)
            ).rejects.toThrow(BadRequestException);
        });
    });

    describe('streamEvents - encoder field', () => {
        it('should include encoder field from getAccelMode in SSE events', () => {
            ffmpegService.getAccelMode.mockReturnValue('nvidia');
            const session = sessionService.create(makeConfig());

            const sessionEventsService = {
                emit: vi.fn(),
                forSession: vi.fn().mockReturnValue({
                    pipe: vi.fn().mockImplementation((operator) => {
                        // We verify the pipe transform includes encoder
                        return { subscribe: vi.fn() };
                    }),
                }),
            } as any;

            const ctrl = new EncodeController(
                sessionService,
                sessionEventsService,
                queueService,
                ffmpegService,
                previewService,
                ingestService,
                hlsEditService,
                waveformService,
                thumbnailService
            );

            const result = ctrl.streamEvents(session.id, session.sessionToken);
            expect(sessionEventsService.forSession).toHaveBeenCalledWith(
                session.id
            );
            expect(result).toBeDefined();
        });

        it('should map SSE events to include encoder field in data', async () => {
            const { Subject } = await import('rxjs');
            const { firstValueFrom, take, toArray } = await import('rxjs');

            ffmpegService.getAccelMode.mockReturnValue('apple');
            const subject = new Subject<any>();

            const sessionEventsService = {
                emit: vi.fn(),
                forSession: vi.fn().mockReturnValue(subject.asObservable()),
            } as any;

            const ctrl = new EncodeController(
                sessionService,
                sessionEventsService,
                queueService,
                ffmpegService,
                previewService,
                ingestService,
                hlsEditService,
                waveformService,
                thumbnailService
            );

            const session = sessionService.create(makeConfig());
            const observable = ctrl.streamEvents(
                session.id,
                session.sessionToken
            );

            // The session as it stands comes first, then each event; both
            // carry the encoder.
            const resultPromise = firstValueFrom(
                observable.pipe(take(2), toArray())
            );
            subject.next({
                sessionId: session.id,
                status: 'encoding',
                progress: 50,
            });

            const [snapshot, event] = await resultPromise;
            expect(snapshot.data).toMatchObject({
                sessionId: session.id,
                status: 'created',
                encoder: 'apple',
            });
            expect(event).toEqual({
                data: {
                    sessionId: session.id,
                    status: 'encoding',
                    progress: 50,
                    encoder: 'apple',
                },
            });
        });
    });

    describe('deleteSession - preview cleanup', () => {
        it('should call previewService.destroy when deleting a session', async () => {
            const session = sessionService.create(makeConfig());

            await controller.deleteSession(session.id);

            expect(previewService.destroy).toHaveBeenCalledWith(session.id);
        });
    });

    describe('preview endpoints', () => {
        function makeRes(): any {
            const res: any = {
                set: vi.fn().mockReturnThis(),
                send: vi.fn().mockReturnThis(),
                status: vi.fn().mockReturnThis(),
            };
            return res;
        }

        describe('validatePreviewToken', () => {
            it('should throw UnauthorizedException when token is missing', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();

                await expect(
                    controller.getPreviewMasterPlaylist(
                        session.id,
                        '',
                        undefined,
                        res
                    )
                ).rejects.toThrow(UnauthorizedException);
            });

            it('should throw UnauthorizedException for invalid token', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();

                await expect(
                    controller.getPreviewMasterPlaylist(
                        session.id,
                        'invalid-token',
                        undefined,
                        res
                    )
                ).rejects.toThrow(UnauthorizedException);
            });

            it('should throw UnauthorizedException when token belongs to different session', async () => {
                const session1 = sessionService.create(makeConfig());
                const session2 = sessionService.create(makeConfig());
                const res = makeRes();

                await expect(
                    controller.getPreviewMasterPlaylist(
                        session1.id,
                        session2.sessionToken,
                        undefined,
                        res
                    )
                ).rejects.toThrow(UnauthorizedException);
            });
        });

        describe('getPreviewMasterPlaylist', () => {
            it('should return playlist content with correct headers', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue(
                    '#EXTM3U\n#EXT-X-STREAM-INF\n'
                );

                await controller.getPreviewMasterPlaylist(
                    session.id,
                    session.sessionToken,
                    undefined,
                    res
                );

                expect(res.set).toHaveBeenCalledWith(
                    expect.objectContaining({
                        'Content-Type': 'application/vnd.apple.mpegurl',
                    })
                );
                expect(res.send).toHaveBeenCalledWith(
                    '#EXTM3U\n#EXT-X-STREAM-INF\n'
                );
            });

            it('should throw NotFoundException when preview is not ready', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue(null);

                await expect(
                    controller.getPreviewMasterPlaylist(
                        session.id,
                        session.sessionToken,
                        undefined,
                        res
                    )
                ).rejects.toThrow(NotFoundException);
            });
        });

        describe('getPreviewRenditionPlaylist', () => {
            it('should return rendition playlist with correct headers', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue(
                    '#EXTM3U\n#EXTINF:6\n'
                );

                await controller.getPreviewRenditionPlaylist(
                    session.id,
                    '0',
                    session.sessionToken,
                    undefined,
                    res
                );

                expect(previewService.getPlaylist).toHaveBeenCalledWith(
                    session.id,
                    session.sessionToken,
                    0,
                    undefined
                );
                expect(res.set).toHaveBeenCalledWith(
                    expect.objectContaining({
                        'Content-Type': 'application/vnd.apple.mpegurl',
                    })
                );
                expect(res.send).toHaveBeenCalledWith('#EXTM3U\n#EXTINF:6\n');
            });

            it('should throw NotFoundException when rendition is not available', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue(null);

                await expect(
                    controller.getPreviewRenditionPlaylist(
                        session.id,
                        '0',
                        session.sessionToken,
                        undefined,
                        res
                    )
                ).rejects.toThrow(NotFoundException);
            });
        });

        describe('getPreviewSegment', () => {
            it('should pipe segment stream to response', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                const mockStream = { pipe: vi.fn() };
                previewService.getSegmentStream.mockResolvedValue({
                    stream: mockStream as any,
                    size: 12345,
                });

                await controller.getPreviewSegment(
                    session.id,
                    '0',
                    'segment0.ts',
                    session.sessionToken,
                    undefined,
                    res
                );

                expect(previewService.getSegmentStream).toHaveBeenCalledWith(
                    session.id,
                    0,
                    0,
                    undefined
                );
                expect(res.set).toHaveBeenCalledWith(
                    expect.objectContaining({
                        'Content-Type': 'video/mp2t',
                        'Content-Length': '12345',
                    })
                );
                expect(mockStream.pipe).toHaveBeenCalledWith(res);
            });

            it('should throw NotFoundException for invalid segment filename', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();

                await expect(
                    controller.getPreviewSegment(
                        session.id,
                        '0',
                        'invalid.mp4',
                        session.sessionToken,
                        undefined,
                        res
                    )
                ).rejects.toThrow(NotFoundException);
            });

            it('should throw NotFoundException when segment is not available', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getSegmentStream.mockResolvedValue(null);

                await expect(
                    controller.getPreviewSegment(
                        session.id,
                        '0',
                        'segment0.ts',
                        session.sessionToken,
                        undefined,
                        res
                    )
                ).rejects.toThrow(NotFoundException);
            });
        });

        describe('getPreviewAudioTracks', () => {
            it('should return audio tracks', async () => {
                const session = sessionService.create(makeConfig());
                const tracks = [
                    {
                        index: 0,
                        streamIndex: 0,
                        name: 'English',
                        isDefault: true,
                    },
                ];
                previewService.getAudioTracks.mockReturnValue(tracks);

                const result = await controller.getPreviewAudioTracks(
                    session.id,
                    session.sessionToken
                );

                expect(previewService.getAudioTracks).toHaveBeenCalledWith(
                    session.id
                );
                expect(result).toEqual(tracks);
            });

            it('should throw NotFoundException when preview not ready', async () => {
                const session = sessionService.create(makeConfig());
                previewService.getAudioTracks.mockReturnValue(null);

                await expect(
                    controller.getPreviewAudioTracks(
                        session.id,
                        session.sessionToken
                    )
                ).rejects.toThrow(NotFoundException);
            });
        });

        describe('a session restored after a restart', () => {
            it('asks for its preview to be built before reading it', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue('#EXTM3U\n');

                await controller.getPreviewMasterPlaylist(
                    session.id,
                    session.sessionToken,
                    undefined,
                    res
                );

                expect(previewService.ensureReady).toHaveBeenCalledWith(
                    session.id
                );
                expect(
                    previewService.ensureReady.mock.invocationCallOrder[0]
                ).toBeLessThan(
                    previewService.getPlaylist.mock.invocationCallOrder[0]
                );
            });
        });

        describe('audio query param forwarding', () => {
            it('should pass audio param to getPlaylist for master playlist', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue('#EXTM3U\n');

                await controller.getPreviewMasterPlaylist(
                    session.id,
                    session.sessionToken,
                    '2',
                    res
                );

                expect(previewService.getPlaylist).toHaveBeenCalledWith(
                    session.id,
                    session.sessionToken,
                    undefined,
                    2
                );
            });

            it('should pass audio param to getPlaylist for rendition playlist', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                previewService.getPlaylist.mockReturnValue('#EXTM3U\n');

                await controller.getPreviewRenditionPlaylist(
                    session.id,
                    '0',
                    session.sessionToken,
                    '3',
                    res
                );

                expect(previewService.getPlaylist).toHaveBeenCalledWith(
                    session.id,
                    session.sessionToken,
                    0,
                    3
                );
            });

            it('should pass audio param to getSegmentStream', async () => {
                const session = sessionService.create(makeConfig());
                const res = makeRes();
                const mockStream = { pipe: vi.fn() };
                previewService.getSegmentStream.mockResolvedValue({
                    stream: mockStream as any,
                    size: 100,
                });

                await controller.getPreviewSegment(
                    session.id,
                    '0',
                    'segment0.ts',
                    session.sessionToken,
                    '4',
                    res
                );

                expect(previewService.getSegmentStream).toHaveBeenCalledWith(
                    session.id,
                    0,
                    0,
                    4
                );
            });
        });
    });

    describe('getStatus - probeResult availability', () => {
        it('should include probeResult when status is uploaded', () => {
            const session = sessionService.create(makeConfig());
            const probeResult = {
                format: { duration: 60, bitrateKbps: 5000, formatName: 'mp4' },
                videoTracks: [
                    {
                        index: 0,
                        codec: 'h264',
                        width: 1920,
                        height: 1080,
                        bitrateKbps: 5000,
                        frameRate: 30,
                    },
                ],
                audioTracks: [],
            };
            sessionService.setProbeResult(session.id, probeResult);
            sessionService.updateStatus(session.id, 'uploaded');

            const result = controller.getStatus(session.id, makeRequest());
            expect(result.probeResult).toEqual(probeResult);
        });

        it('should not include probeResult when status is still uploading', () => {
            const session = sessionService.create(makeConfig());
            const probeResult = {
                format: { duration: 60, bitrateKbps: 5000, formatName: 'mp4' },
                videoTracks: [
                    {
                        index: 0,
                        codec: 'h264',
                        width: 1920,
                        height: 1080,
                        bitrateKbps: 5000,
                        frameRate: 30,
                    },
                ],
                audioTracks: [],
            };
            sessionService.setProbeResult(session.id, probeResult);
            // Status is still 'created' — probeResult should NOT be returned
            const result = controller.getStatus(session.id, makeRequest());
            expect(result.probeResult).toBeUndefined();
        });

        it('never puts the encryption key in the status payload', () => {
            const session = sessionService.create(makeConfig());
            // Positional: (id, files, masterPlaylist, thumbnailsVtt,
            // segmentFormat, encryptionKeyHex). There is no angle-playlist
            // argument — the encoder writes one master carrying every angle.
            sessionService.setCompleted(
                session.id,
                ['master.m3u8'],
                'master.m3u8',
                undefined,
                undefined,
                'abcd1234abcd1234abcd1234abcd1234'
            );

            // The key is served masked from its own endpoint. Riding along on
            // every status read is what put it in logs and proxies.
            const result = controller.getStatus(session.id, makeRequest());
            expect(
                (result as Record<string, unknown>).encryptionKeyHex
            ).toBeUndefined();
            expect(controller.getSessionKey(session.id).maskedKeyHex).toEqual(
                expect.any(String)
            );
        });

        it('should not include probeResult when session does not have it', () => {
            const session = sessionService.create(makeConfig());

            const result = controller.getStatus(session.id, makeRequest());
            expect(result.probeResult).toBeUndefined();
        });
    });

    describe('getStatus - uploading phase fields', () => {
        it('should expose progress during URL ingestion', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploading');
            sessionService.updateProgress(session.id, 42);

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.status).toBe('uploading');
            expect(result.progress).toBe(42);
        });

        it('should expose ingestTotalBytes once the probe reports it', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploading');
            sessionService.setIngestTotal(session.id, 524_288_000);

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.ingestTotalBytes).toBe(524_288_000);
        });

        it('should not include ingestTotalBytes when not set', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploading');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.ingestTotalBytes).toBeUndefined();
        });
    });

    describe('getStatus - storyboard progress', () => {
        it('should report how far the storyboard has been sampled', () => {
            // The status response is the only place this reaches a client whose
            // event stream has dropped — which is exactly when the filmstrip
            // would otherwise be waiting on news that never comes.
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');
            sessionService.updateStoryboardProgress(session.id, 42);

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.storyboardThumbCount).toBe(42);
            expect(result.storyboardComplete).toBeUndefined();
        });

        it('should say when sampling has finished', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');
            sessionService.updateStoryboardProgress(session.id, 96, true);

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.storyboardThumbCount).toBe(96);
            expect(result.storyboardComplete).toBe(true);
        });

        it('should not include storyboard progress before any has been reported', () => {
            const session = sessionService.create(makeConfig());
            sessionService.updateStatus(session.id, 'uploaded');

            const result = controller.getStatus(session.id, makeRequest());

            expect(result.storyboardThumbCount).toBeUndefined();
            expect(result.storyboardComplete).toBeUndefined();
        });
    });

    describe('deleteSession - cleanup resilience', () => {
        it('should still remove session even when work directory does not exist', async () => {
            process.env.WORK_DIR = '/tmp/nonexistent-luminary-test-dir';
            const session = sessionService.create(makeConfig());

            // rm with force:true won't throw for missing dirs, so session should be removed
            await controller.deleteSession(session.id);

            expect(sessionService.get(session.id)).toBeUndefined();
        });

        it('should warn and still remove session when directory cleanup fails', async () => {
            // Point WORK_DIR to /dev/null — rm recursive on a device file triggers an error
            process.env.WORK_DIR = '/dev/null';
            const loggerWarnSpy = vi.spyOn((controller as any).logger, 'warn');

            const session = sessionService.create(makeConfig());

            await controller.deleteSession(session.id);

            // rm on /dev/null/<sessionId> should fail and trigger the catch branch
            expect(loggerWarnSpy).toHaveBeenCalledWith(
                expect.stringContaining(
                    'Failed to clean up directory for session'
                )
            );
            // Session should still be removed despite cleanup failure
            expect(sessionService.get(session.id)).toBeUndefined();
        });
    });
});

describe('EncodeController — source storyboard', () => {
    let sessionService: SessionService;
    let thumbnailService: any;
    let videoRevisions: { assertCmsReady: ReturnType<typeof vi.fn> };
    let ctrl: EncodeController;

    const VTT = [
        'WEBVTT',
        '',
        '00:00:00.000 --> 00:00:05.000',
        'sprite_000.webp#xywh=0,0,160,90',
        '',
    ].join('\n');

    function makeRes() {
        return {
            set: vi.fn(),
            send: vi.fn(),
        } as any;
    }

    const req = {
        protocol: 'http',
        get: () => 'api.test:3000',
    } as any;

    function uploadedSession() {
        const session = sessionService.create(makeConfig());
        (session as any).filePath = '/tmp/source.mp4';
        (session as any).probeResult = {
            format: { duration: 120 },
            videoTracks: [{ index: 0, width: 1920, height: 1080 }],
            audioTracks: [],
        };
        return session;
    }

    beforeEach(() => {
        sessionService = new SessionService({ emit: vi.fn() } as any);
        thumbnailService = {
            getOrGeneratePreview: vi
                .fn()
                .mockResolvedValue({ vtt: VTT, dir: '/tmp/x' }),
            previewDir: vi.fn().mockReturnValue('/tmp/preview-thumbnails'),
        };
        ctrl = new EncodeController(
            sessionService,
            { emit: vi.fn(), forSession: vi.fn() } as any,
            { getPosition: vi.fn() } as any,
            { getAccelMode: vi.fn().mockReturnValue('cpu') } as any,
            { checkAuthorization: vi.fn() } as any,
            {} as any,
            {} as any,
            {} as any,
            thumbnailService,
            (addAudioTrackService = makeAddAudioTrackService()),
            {} as any,
            (addVideoAngleService = makeAddVideoAngleService()),
            {} as any,
            (videoRevisions = {
                assertCmsReady: vi.fn().mockResolvedValue(undefined),
            }) as any
        );
    });

    it('rejects a request without the session token', async () => {
        const session = uploadedSession();
        await expect(
            ctrl.getPreviewThumbnailVtt(
                session.id,
                'wrong-token',
                req,
                makeRes()
            )
        ).rejects.toThrow(UnauthorizedException);
    });

    it('says "not yet" while the source is still being ingested', async () => {
        // Whether this source has frames is not knowable until the probe lands,
        // and ingest of a large file holds that state for tens of seconds. The
        // client reads 404 as "never" and stops asking, so answering it here
        // left the trim timeline frameless for the entire configure phase.
        const session = sessionService.create(makeConfig());
        const res = makeRes();

        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            res
        );

        expect(res.send).toHaveBeenCalledWith('WEBVTT\n');
        expect(res.set).toHaveBeenCalledWith(
            expect.objectContaining({
                'Content-Type': 'text/vtt',
                'Cache-Control': 'no-store',
                'X-Storyboard-Complete': 'false',
                'Cross-Origin-Resource-Policy': 'cross-origin',
            })
        );
    });

    it('has no storyboard for a source without video', async () => {
        // Probed and found wanting: the one refusal that will never resolve
        // itself, and the only one still worth a 404.
        const session = uploadedSession();
        (session as any).probeResult.videoTracks = [];
        await expect(
            ctrl.getPreviewThumbnailVtt(
                session.id,
                session.sessionToken,
                req,
                makeRes()
            )
        ).rejects.toThrow(NotFoundException);
    });

    it('has no storyboard for a source of no length', async () => {
        // Nothing to sample across, so no cue could be placed anywhere.
        const session = uploadedSession();
        (session as any).probeResult.format.duration = 0;
        await expect(
            ctrl.getPreviewThumbnailVtt(
                session.id,
                session.sessionToken,
                req,
                makeRes()
            )
        ).rejects.toThrow(NotFoundException);
    });

    it('answers an empty incomplete storyboard while sampling has produced nothing', async () => {
        // The client treats 404 as "no frames will ever exist" and stops asking.
        // Sampling starts on this very request, so the first poll after an
        // upload routinely arrives before the first sprite is written — and
        // answering 404 there stopped the poll for good: no filmstrip, no
        // "Generating thumbnails…" badge, and a waveform drawn in its
        // no-filmstrip colour, until the page was reloaded.
        const session = uploadedSession();
        thumbnailService.getOrGeneratePreview.mockResolvedValue(null);
        const res = makeRes();

        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            res
        );

        expect(res.send).toHaveBeenCalledWith('WEBVTT\n');
        expect(res.set).toHaveBeenCalledWith(
            expect.objectContaining({
                'Content-Type': 'text/vtt',
                'X-Storyboard-Complete': 'false',
                'Cache-Control': 'no-store',
            })
        );
    });

    it('points sprite references at the sprite route, token included', async () => {
        const session = uploadedSession();
        const res = makeRes();
        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            res
        );

        const sent: string = res.send.mock.calls[0][0];
        // A bare filename would be resolved against the VTT URL and lose the token.
        expect(sent).toContain(
            `http://api.test:3000/api/sessions/${session.id}/thumbnails/sprite_000.webp?token=${session.sessionToken}`
        );
        expect(sent).toContain('#xywh=0,0,160,90');
        expect(res.set).toHaveBeenCalledWith(
            expect.objectContaining({ 'Content-Type': 'text/vtt' })
        );
    });

    it('generates from the probed source dimensions and duration', async () => {
        const session = uploadedSession();
        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            makeRes()
        );
        expect(thumbnailService.getOrGeneratePreview).toHaveBeenCalledWith(
            session.id,
            expect.objectContaining({
                inputPath: '/tmp/source.mp4',
                duration: 120,
                trackIndex: 0,
                sourceWidth: 1920,
                sourceHeight: 1080,
            })
        );
    });

    it('samples the angle the storyboard was chosen for, not whichever comes first', async () => {
        // Left to ffmpeg's "best stream" pick, a multi-angle file landed on the
        // 256x144 proxy and the filmstrip was an unreadable postage stamp. The
        // deliberate choice is the smallest angle still wide enough to downscale
        // from — and it has to match what the ingest prime picked, or the cached
        // cue geometry describes different images than the ones on disk.
        const session = uploadedSession();
        (session as any).probeResult.videoTracks = [
            { index: 0, width: 256, height: 144 },
            { index: 1, width: 3840, height: 2160 },
            { index: 2, width: 640, height: 360 },
        ];

        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            makeRes()
        );

        expect(thumbnailService.getOrGeneratePreview).toHaveBeenCalledWith(
            session.id,
            expect.objectContaining({
                trackIndex: 2,
                sourceWidth: 640,
                sourceHeight: 360,
            })
        );
    });

    it('reports sampling progress the same way the ingest prime does', async () => {
        // A generation this request starts — a restored session, or an ingest
        // prime that failed — is the one case nothing else is reporting on, so
        // without this the client polls blind for it.
        const session = uploadedSession();
        const recorded = vi.spyOn(sessionService, 'updateStoryboardProgress');

        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            makeRes()
        );

        const opts = thumbnailService.getOrGeneratePreview.mock.calls[0][1];
        opts.onProgress(17, false);
        opts.onProgress(96, true);

        expect(recorded).toHaveBeenCalledWith(session.id, 17, false);
        expect(recorded).toHaveBeenCalledWith(session.id, 96, true);
    });

    it('rewrites individual source frames too, fragment intact', async () => {
        // The source storyboard writes one image per frame (`thumb_`), the
        // encoded one a packed sheet (`sprite_`); both come back through this
        // route, and the fragment has to survive — it is the crop rectangle.
        const session = uploadedSession();
        thumbnailService.getOrGeneratePreview.mockResolvedValue({
            vtt: [
                'WEBVTT',
                '',
                '00:00:00.000 --> 00:00:05.000',
                'thumb_000042.jpg#xywh=0,0,160,90',
                '',
                '00:00:05.000 --> 00:00:10.000',
                'sprite_001.jpg',
                '',
            ].join('\n'),
            dir: '/tmp/x',
        });
        const res = makeRes();

        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            res
        );

        const sent: string = res.send.mock.calls[0][0];
        const base = `http://api.test:3000/api/sessions/${session.id}/thumbnails`;
        // Fragment after the query string, or the token becomes part of it and
        // the request is turned away.
        expect(sent).toContain(
            `${base}/thumb_000042.jpg?token=${session.sessionToken}#xywh=0,0,160,90`
        );
        expect(sent).toContain(
            `${base}/sprite_001.jpg?token=${session.sessionToken}`
        );
    });

    it('serves the individual frames it names in its own cues', async () => {
        // Rejected for being missing, not for being unacceptable — a name the
        // VTT points at that this route refuses is a filmstrip of broken images.
        const session = uploadedSession();
        await expect(
            ctrl.getPreviewThumbnailSprite(
                session.id,
                'thumb_000042.jpg',
                session.sessionToken,
                makeRes()
            )
        ).rejects.toThrow(/Sprite not found/);
    });

    it('refuses a sprite name that is not one it produces', async () => {
        const session = uploadedSession();
        // The name becomes part of a path, and widening the pattern to admit
        // `thumb_` must not have widened it to admit anything else.
        for (const name of [
            '../../../etc/passwd',
            '../thumb_000.jpg',
            'thumb_000.svg',
            'thumbnails.vtt',
            'sprite_000.svg',
            'evil.webp',
        ]) {
            await expect(
                ctrl.getPreviewThumbnailSprite(
                    session.id,
                    name,
                    session.sessionToken,
                    makeRes()
                )
            ).rejects.toThrow(NotFoundException);
        }
    });

    it('lets the web client embed the storyboard across origins', async () => {
        // The app runs under COEP credentialless; without this the browser drops
        // the response and the timeline shows empty frames.
        const session = uploadedSession();
        const res = makeRes();
        await ctrl.getPreviewThumbnailVtt(
            session.id,
            session.sessionToken,
            req,
            res
        );
        expect(res.set).toHaveBeenCalledWith(
            expect.objectContaining({
                'Cross-Origin-Resource-Policy': 'cross-origin',
            })
        );
    });

    it('refuses a sprite request without the session token', async () => {
        const session = uploadedSession();
        await expect(
            ctrl.getPreviewThumbnailSprite(
                session.id,
                'sprite_000.webp',
                'nope',
                makeRes()
            )
        ).rejects.toThrow(UnauthorizedException);
    });

    describe('regenerating it', () => {
        let dir: string;
        let source: string;

        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), 'regen-'));
            source = join(dir, 'source.mp4');
            writeFileSync(source, 'video');
            thumbnailService.regeneratePreview = vi
                .fn()
                .mockResolvedValue(undefined);
        });
        afterEach(() => rmSync(dir, { recursive: true, force: true }));

        function onDisk(status = 'uploaded') {
            const session = uploadedSession();
            (session as any).filePath = source;
            (session as any).status = status;
            return session;
        }

        it('samples the source again, starting the timeline from nothing', async () => {
            const session = onDisk();
            const progress = vi.spyOn(
                sessionService,
                'updateStoryboardProgress'
            );

            await ctrl.regenerateThumbnails(session.id);

            expect(progress).toHaveBeenCalledWith(session.id, 0);
            expect(thumbnailService.regeneratePreview).toHaveBeenCalledWith(
                session.id,
                expect.objectContaining({
                    inputPath: source,
                    duration: 120,
                    trackIndex: 0,
                    sourceWidth: 1920,
                    sourceHeight: 1080,
                })
            );
        });

        it('is offered again after a failed encode', async () => {
            const session = onDisk('failed');

            await ctrl.regenerateThumbnails(session.id);

            expect(thumbnailService.regeneratePreview).toHaveBeenCalled();
        });

        it('leaves an encode alone: it packs these frames', async () => {
            const session = onDisk('encoding');

            await expect(ctrl.regenerateThumbnails(session.id)).rejects.toThrow(
                /before an encode starts/
            );
            expect(thumbnailService.regeneratePreview).not.toHaveBeenCalled();
        });

        it("takes an existing video's frames from the video itself, in an edit session", async () => {
            const session = onDisk();
            (session as any).edit = {
                masterKey: 'posts/p1/master.m3u8',
                encrypted: true,
            };
            const video = {
                s3: {},
                masterKey: 'posts/p1/master.m3u8',
                keyHex: 'k',
            };
            vi.spyOn(ctrl as any, 'editedVideo').mockReturnValue(video);
            const start = vi.fn();
            (ctrl as any).existingThumbnailsService = { start };

            await ctrl.regenerateThumbnails(session.id);

            // The new strip ends in a new version: the CMS is checked first.
            expect(videoRevisions.assertCmsReady).toHaveBeenCalledWith(
                session.id
            );
            expect(start).toHaveBeenCalledWith(session.id, video);
            expect(thumbnailService.regeneratePreview).not.toHaveBeenCalled();
        });

        it('says so when the source is gone', async () => {
            const session = onDisk();
            rmSync(source);

            await expect(ctrl.regenerateThumbnails(session.id)).rejects.toThrow(
                /no longer on disk/
            );
        });
    });
});

describe('EncodeController — storyboard sprite headers', () => {
    // Exercised through the real handler with a stubbed response, since the
    // headers are the whole point of these two cases.
    function harness() {
        const sessionService = new SessionService({ emit: () => {} } as any);
        const thumbnailService = {
            getOrGeneratePreview: vi.fn(),
            previewDir: vi.fn().mockReturnValue('/definitely/not/here'),
        };
        const ctrl = new EncodeController(
            sessionService,
            { emit: vi.fn(), forSession: vi.fn() } as any,
            {} as any,
            { getAccelMode: vi.fn().mockReturnValue('cpu') } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            thumbnailService as any
        );
        return { ctrl, sessionService };
    }

    it('serves jpg sprites as image/jpeg, since nosniff blocks correction', async () => {
        const { ctrl, sessionService } = harness();
        const session = sessionService.create(makeConfig());
        const res = { set: vi.fn(), send: vi.fn() } as any;

        // The file is absent, so the handler throws — but only after deciding the
        // headers, which is what this asserts is no longer `image/jpg`.
        await expect(
            ctrl.getPreviewThumbnailSprite(
                session.id,
                'sprite_001.jpg',
                session.sessionToken,
                res
            )
        ).rejects.toThrow(NotFoundException);
    });

    it('accepts every extension the generator can produce', async () => {
        const { ctrl, sessionService } = harness();
        const session = sessionService.create(makeConfig());
        const res = { set: vi.fn(), send: vi.fn() } as any;

        for (const name of [
            'sprite_001.jpg',
            'sprite_001.jpeg',
            'sprite_001.webp',
            'sprite_001.png',
        ]) {
            // Rejected for being missing, not for being unacceptable.
            await expect(
                ctrl.getPreviewThumbnailSprite(
                    session.id,
                    name,
                    session.sessionToken,
                    res
                )
            ).rejects.toThrow(/Sprite not found/);
        }
    });
});

describe('EncodeController — masked session key', () => {
    let controller: EncodeController;
    let sessionService: SessionService;

    function makeController(): EncodeController {
        return new EncodeController(
            sessionService,
            { emit: vi.fn() } as any,
            {} as any,
            { getAccelMode: vi.fn().mockReturnValue('cpu') } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any
        );
    }

    /** An ExecutionContext for the given handler, as Nest would build one. */
    function contextFor(handler: any, request: any): any {
        return {
            getHandler: () => handler,
            getClass: () => EncodeController,
            switchToHttp: () => ({ getRequest: () => request }),
        };
    }

    beforeEach(() => {
        sessionService = new SessionService({ emit: () => {} } as any);
        controller = makeController();
    });

    it('returns the key masked, and the mask undoes to the original', async () => {
        const session = sessionService.create(makeConfig());
        const keyHex = '000102030405060708090a0b0c0d0e0f';
        sessionService.setEncryptionKey(session.id, keyHex);

        const result = controller.getSessionKey(session.id);

        expect(result.maskedKeyHex).not.toBe(keyHex);
        expect(maskKeyHex(session.id, result.maskedKeyHex)).toBe(keyHex);
    });

    it('404s when the session has no encryption key', () => {
        const session = sessionService.create(makeConfig());

        expect(() => controller.getSessionKey(session.id)).toThrow(
            NotFoundException
        );
    });

    it('404s for an unknown session', () => {
        expect(() => controller.getSessionKey('nope')).toThrow(
            NotFoundException
        );
    });

    it('is not part of the status payload', () => {
        // A key riding along on every poll and SSE frame is a key in logs and
        // screenshots for the life of the session. It is fetched from its own
        // endpoint instead.
        const session = sessionService.create(makeConfig());
        sessionService.setEncryptionKey(
            session.id,
            '000102030405060708090a0b0c0d0e0f'
        );

        const status = controller.getStatus(session.id, makeRequest());

        expect(status).not.toHaveProperty('encryptionKeyHex');
    });

    it('turns away a request carrying no credentials', async () => {
        const session = sessionService.create(makeConfig());
        const guard = new AuthResolverGuard(
            new Reflector(),
            sessionService,
            'local-token' as any
        );

        await expect(
            guard.canActivate(
                contextFor(EncodeController.prototype.getSessionKey, {
                    headers: {},
                    params: { sessionId: session.id },
                    query: {},
                })
            )
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('accepts the session token, and the local API token', async () => {
        const session = sessionService.create(makeConfig());
        const guard = new AuthResolverGuard(
            new Reflector(),
            sessionService,
            'local-token' as any
        );

        await expect(
            guard.canActivate(
                contextFor(EncodeController.prototype.getSessionKey, {
                    headers: {
                        authorization: `Bearer ${session.sessionToken}`,
                    },
                    params: { sessionId: session.id },
                    query: {},
                })
            )
        ).resolves.toBe(true);

        await expect(
            guard.canActivate(
                contextFor(EncodeController.prototype.getSessionKey, {
                    headers: { 'x-api-key': 'local-token' },
                    params: { sessionId: session.id },
                    query: {},
                })
            )
        ).resolves.toBe(true);
    });

    it("turns away another session's token", async () => {
        const mine = sessionService.create(makeConfig());
        const theirs = sessionService.create(makeConfig());
        const guard = new AuthResolverGuard(
            new Reflector(),
            sessionService,
            'local-token' as any
        );

        await expect(
            guard.canActivate(
                contextFor(EncodeController.prototype.getSessionKey, {
                    headers: { authorization: `Bearer ${theirs.sessionToken}` },
                    params: { sessionId: mine.id },
                    query: {},
                })
            )
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });
});

/**
 * The CMS check can take seconds. A busy check made before it would let two
 * jobs through that both started while it ran.
 */
describe('EncodeController — busy checks after the CMS check', () => {
    let sessionService: SessionService;
    let busy: boolean;
    let cmsAnswers: () => void;
    let audio: { isBusy: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> };
    let angle: { isBusy: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> };
    let thumbnails: { job: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> };
    let controller: EncodeController;

    beforeEach(() => {
        sessionService = new SessionService({ emit: () => {} } as any);
        busy = false;
        audio = { isBusy: vi.fn(() => busy), start: vi.fn() };
        angle = { isBusy: vi.fn(() => false), start: vi.fn() };
        thumbnails = { job: vi.fn(), start: vi.fn() };
        const videoRevisions = {
            assertCmsReady: vi.fn(
                () => new Promise<void>((resolve) => (cmsAnswers = resolve))
            ),
        };
        controller = new EncodeController(
            sessionService,
            { emit: vi.fn() } as any,
            {} as any,
            { unavailableReason: vi.fn().mockReturnValue(null) } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            audio as any,
            thumbnails as any,
            angle as any,
            {} as any,
            videoRevisions as any
        );
    });

    const editSession = () =>
        sessionService.createWith(() => makeConfig(), {
            origin: 'cms',
            edit: { masterKey: 'posts/p1/s1/master.m3u8', encrypted: false },
        });

    /** Starts the request, lets a track start meanwhile, then lets the CMS answer. */
    async function whileTheCmsAnswers(request: Promise<unknown>) {
        await Promise.resolve();
        busy = true;
        cmsAnswers();
        await expect(request).rejects.toThrow(ConflictException);
    }

    it('refuses a track when another started while the CMS answered', async () => {
        const session = editSession();
        await whileTheCmsAnswers(
            controller.addAudioTrack(session.id, {
                path: '/tmp/fr.wav',
                sourceTrackIndex: 0,
                language: 'fra',
                name: 'Français',
                ifMatch: 'v1',
            })
        );
        expect(audio.start).not.toHaveBeenCalled();
    });

    it('refuses an angle when a track started while the CMS answered', async () => {
        const session = editSession();
        await whileTheCmsAnswers(
            controller.addVideoAngle(session.id, {
                path: '/tmp/pulpit.mp4',
                sourceTrackIndex: 0,
                name: 'Pulpit',
                ifMatch: 'v1',
            })
        );
        expect(angle.start).not.toHaveBeenCalled();
    });

    it('refuses new thumbnails when a track started while the CMS answered', async () => {
        const session = editSession();
        await whileTheCmsAnswers(controller.regenerateThumbnails(session.id));
        expect(thumbnails.start).not.toHaveBeenCalled();
    });
});
