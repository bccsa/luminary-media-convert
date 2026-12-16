import {
    Body,
    ConflictException,
    Controller,
    Delete,
    Get,
    Header,
    HttpCode,
    HttpStatus,
    NotFoundException,
    Param,
    Post,
    Put,
    Query,
    Req,
    Res,
    ServiceUnavailableException,
    Sse,
    StreamableFile,
    UnauthorizedException,
    UnprocessableEntityException,
    UseGuards,
    BadRequestException,
    Logger,
} from '@nestjs/common';
import type { Response } from 'express';

import {
    ApiOperation,
    ApiParam,
    ApiResponse,
    ApiSecurity,
    ApiTags,
} from '@nestjs/swagger';
import { SkipAllThrottles } from '../throttle.js';
import type { Request } from 'express';
import { Observable, concat, defer, finalize, map, of } from 'rxjs';
import { createReadStream, existsSync } from 'fs';
import { rm, stat } from 'fs/promises';
import { isAbsolute, join } from 'path';
import { AuthResolverGuard } from '../auth/auth-resolver.guard.js';
import { AuthTypes } from '../auth/auth-types.decorator.js';
import {
    SessionService,
    isCmsPending,
    type Session,
} from './services/session.service.js';
import { CmsAckService } from './services/cms-ack.service.js';
import { VideoRevisionService } from './services/video-revision.service.js';
import {
    SessionEventsService,
    type SessionEvent,
} from './services/session-events.service.js';
import { QueueService } from './services/queue.service.js';
import { FfmpegService } from './services/ffmpeg.service.js';
import { PreviewService } from './services/preview.service.js';
import { CreateSessionDto } from './dto/create-session.dto.js';
import { EncodeConfigDto } from './dto/encode-config.dto.js';
import { LocalFileDto } from './dto/local-file.dto.js';
import {
    ChaptersSaveResultDto,
    ChaptersWriteDto,
} from './dto/chapters.dto.js';
import { CmsAckDto } from './dto/cms-ack.dto.js';
import {
    AddAudioTrackDto,
    AddAudioTrackJobDto,
    AddVideoAngleDto,
    AddVideoAngleJobDto,
    VideoAnglesWriteDto,
    AudioSourceRequestDto,
    AudioTracksWriteDto,
    EncodedMediaDto,
    SubtitlesDto,
    SubtitlesWriteDto,
} from './dto/encoded-media.dto.js';
import {
    AddAudioTrackService,
    type AudioSource,
} from './services/add-audio-track.service.js';
import {
    AddVideoAngleService,
    type VideoSource,
} from './services/add-video-angle.service.js';
import {
    ExistingThumbnailsService,
    type ExistingThumbnailsJob,
} from './services/existing-thumbnails.service.js';
import { hasAllowedExtension } from './services/media-extensions.js';
import {
    copiedLadderRejection,
    copyModeRejection,
    quickTrimGateRejection,
} from './services/copy-mode-eligibility.js';
import { trimCopyMode } from './services/quick-trim-plan.js';
import { IngestService } from './services/ingest.service.js';
import { S3Service } from './services/s3.service.js';
import {
    HlsEditService,
    type EncodedMedia,
} from '../hls-edit/hls-edit.service.js';
import { WaveformService } from './services/waveform.service.js';
import {
    selectStoryboardTrack,
    ThumbnailService,
} from './services/thumbnail.service.js';
import { defaultAngleTracks } from './services/picture-groups.js';
import {
    SessionResponseDto,
    EncodeStartResponseDto,
    SessionKeyResponseDto,
    SessionStatusDto,
    SessionSummaryDto,
} from './dto/session-response.dto.js';
import { maskKeyHex } from './services/key-mask.js';

interface MessageEvent {
    data: string | object;
    type?: string;
    id?: string;
    retry?: number;
}

/**
 * The first stream of a mixed config that is *not* being copied, named the way
 * the form names it — the person reading the refusal is looking at a row with a
 * Copy tick box on it, and "a video rendition" is not enough to find which.
 */
function firstReEncodedStreamLabel(config: EncodeConfigDto): string {
    if (config.type === 'video') {
        const rendition = (config.videoRenditions ?? []).find(
            (r) => !r.copyStream
        );
        if (rendition) {
            return `video rendition "${rendition.label ?? `${rendition.height}p`}"`;
        }
    }
    const group = (config.audioGroups ?? []).find((g) => !g.copyStream);
    if (group) return `audio group "${group.label ?? group.id}"`;
    return 'a stream';
}

@ApiTags('Encoding Sessions')
@Controller('api/sessions')
@SkipAllThrottles()
export class EncodeController {
    private readonly logger = new Logger(EncodeController.name);

    constructor(
        private readonly sessionService: SessionService,
        private readonly sessionEventsService: SessionEventsService,
        private readonly queueService: QueueService,
        private readonly ffmpegService: FfmpegService,
        private readonly previewService: PreviewService,
        private readonly ingestService: IngestService,
        private readonly hlsEditService: HlsEditService,
        private readonly waveformService: WaveformService,
        private readonly thumbnailService: ThumbnailService,
        private readonly addAudioTrackService: AddAudioTrackService,
        private readonly existingThumbnailsService: ExistingThumbnailsService,
        private readonly addVideoAngleService: AddVideoAngleService,
        private readonly cmsAckService: CmsAckService,
        private readonly videoRevisions: VideoRevisionService
    ) {}

    /**
     * Refuse work that needs ffmpeg when ffmpeg is not there.
     *
     * `503`, not `400`: the request is well formed and the session is fine — the
     * machine cannot do the job. The message is the one meant for the person
     * sitting there, naming what is missing and where to get it, because the
     * alternative was an `ENOENT` from a child process surfacing as a failed
     * probe, which reads as a problem with their file.
     */
    private assertEncoderAvailable(): void {
        const reason = this.ffmpegService.unavailableReason();
        if (reason) throw new ServiceUnavailableException(reason);
    }

    @Post()
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Create an encoding session',
        description:
            'Creates a new encoding session and returns a session token. ' +
            'The client uses that token as a Bearer credential for the ' +
            'session-scoped endpoints that follow.',
    })
    @ApiResponse({
        status: 201,
        description:
            'Session created. Use the returned sessionToken to authenticate the session-scoped endpoints.',
        type: SessionResponseDto,
    })
    @ApiResponse({ status: 400, description: 'Invalid request body.' })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    async createSession(
        @Body() dto: CreateSessionDto
    ): Promise<SessionResponseDto> {
        const session = this.sessionService.create(dto);

        return {
            sessionId: session.id,
            sessionToken: session.sessionToken,
        };
    }

    @Get()
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'List every session on this instance',
        description:
            'For the local UI, which is the only thing holding the instance token. ' +
            'Includes each session token so the UI can reach the session-scoped ' +
            'source, preview and waveform routes without having kept one from creation. ' +
            'Newest first.',
    })
    @ApiResponse({ status: 200, type: SessionSummaryDto, isArray: true })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    listSessions(): SessionSummaryDto[] {
        return this.sessionService.list().map((session) => ({
            sessionId: session.id,
            title: session.title,
            status: session.status,
            progress: session.progress,
            createdAt: session.createdAt,
            sessionToken: session.sessionToken,
            hlsUrl: session.hlsUrl,
            error: session.error,
            ...(session.edit ? { mode: 'edit' as const } : {}),
            ...(session.status === 'failed' && session.stopped
                ? { stopped: true }
                : {}),
        }));
    }

    @Post(':sessionId/local-file')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Attach a file already on this machine to the session',
        description:
            'The source is used where it is — never copied and never moved, so a ' +
            'multi-gigabyte pick costs no disk and no wait. The file belongs to ' +
            'the user throughout: nothing here writes to it or removes it, ' +
            'including on failure. Returns once the file has been probed.',
    })
    @ApiParam({
        name: 'sessionId',
        description: 'Session ID returned from POST /api/sessions',
    })
    @ApiResponse({
        status: 201,
        description: 'Source attached and probed.',
        type: SessionStatusDto,
    })
    @ApiResponse({
        status: 400,
        description:
            'Path is missing, not a file, not a media file, or the session is past "created".',
    })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    async attachLocalFile(
        @Param('sessionId') sessionId: string,
        @Body() dto: LocalFileDto,
        @Req() req: Request
    ): Promise<SessionStatusDto> {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        this.assertEncodes(session);

        if (session.status !== 'created') {
            throw new BadRequestException(
                `Session is not accepting a source file (current status: ${session.status})`
            );
        }

        // Refused here rather than at the encode, because attaching a file
        // immediately probes it with ffprobe. Without the binaries that surfaced
        // as an ENOENT from a child process, reported as a failed probe — which
        // reads as a problem with the user's file.
        this.assertEncoderAvailable();

        // A relative path would resolve against the encoder's working directory,
        // which is not where the user was standing when they picked the file.
        if (!isAbsolute(dto.path)) {
            throw new BadRequestException('path must be absolute');
        }

        let stats;
        try {
            stats = await stat(dto.path);
        } catch {
            throw new BadRequestException(`No file at ${dto.path}`);
        }
        if (!stats.isFile()) {
            throw new BadRequestException(`${dto.path} is not a regular file`);
        }

        if (!hasAllowedExtension(dto.path)) {
            throw new BadRequestException(
                'Unsupported file type — pick an audio or video file'
            );
        }

        this.sessionService.updateStatus(sessionId, 'uploading');

        try {
            await this.ingestService.finalizeUpload(sessionId, dto.path);
        } catch (err) {
            const message = (err as Error).message || 'Could not read the file';
            this.logger.error(
                `Local file ingest failed for session ${sessionId}: ${message}`
            );
            // Only the session is marked failed. The user's file is theirs; a
            // probe that could not read it is no reason to touch it.
            this.sessionService.setFailed(sessionId, message);
            throw new BadRequestException(message);
        }

        return this.getStatus(sessionId, req);
    }

    @Post(':sessionId/encode')
    @HttpCode(HttpStatus.ACCEPTED)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Start encoding with the given configuration',
        description:
            'Submit the encoding configuration for a previously uploaded file. ' +
            'The session must be in "uploaded" status. The session is queued for encoding.',
    })
    @ApiParam({
        name: 'sessionId',
        description: 'Session ID returned from POST /api/sessions',
    })
    @ApiResponse({
        status: 202,
        description: 'Encoding config accepted and session queued.',
        type: EncodeStartResponseDto,
    })
    @ApiResponse({
        status: 400,
        description: 'Invalid config or session not in uploaded state.',
    })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    async startEncode(
        @Param('sessionId') sessionId: string,
        @Body() dto: EncodeConfigDto
    ): Promise<EncodeStartResponseDto> {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        this.assertEncodes(session);

        // A session restored without its credentials kept its destination but
        // not the keys to write there; its config holds placeholders. Encoding
        // it would burn the whole encode and fail at the upload with an S3
        // authentication error nobody could trace back to a restart.
        if (!this.sessionService.hasUsableCredentials(session)) {
            throw new BadRequestException(
                'The storage credentials for this session are no longer available — ' +
                    'create the session again from the CMS'
            );
        }

        // Checked again here, not only at ingest: the binaries are probed once
        // at startup, but a session can sit in `uploaded` across an uninstall
        // that took them with it.
        this.assertEncoderAvailable();

        // A failed encode is worth retrying when its source survived. Every
        // failure seen in practice — a full disk, a stalled upload, a restart —
        // left the uploaded file untouched, and refusing anything but "uploaded"
        // meant a valid multi-GB source could only be used by deleting the
        // session and uploading it again.
        const canRetry =
            session.status === 'failed' &&
            !!session.filePath &&
            existsSync(session.filePath);

        if (session.status !== 'uploaded' && !canRetry) {
            const reason =
                session.status === 'failed'
                    ? `the source file for session ${sessionId} is no longer on disk, so it must be uploaded again`
                    : `Session must be in "uploaded" status to start encoding (current: "${session.status}")`;
            throw new BadRequestException(reason);
        }

        if (dto.type === 'video') {
            if (!dto.videoRenditions?.length) {
                throw new BadRequestException(
                    'Video type requires at least one videoRendition'
                );
            }
            if (!dto.audioGroups?.length) {
                throw new BadRequestException(
                    'Video type requires at least one audioGroup'
                );
            }
            const groupIds = new Set(dto.audioGroups.map((g) => g.id));
            for (const vr of dto.videoRenditions) {
                if (!groupIds.has(vr.audioGroupId)) {
                    throw new BadRequestException(
                        `Video rendition references unknown audioGroupId "${vr.audioGroupId}"`
                    );
                }
                if (vr.copyStream && vr.sourceTrackIndex == null) {
                    throw new BadRequestException(
                        'copyStream renditions require a sourceTrackIndex'
                    );
                }
            }
        } else {
            if (!dto.audioGroups?.length) {
                throw new BadRequestException(
                    'Audio type requires at least one audioGroup'
                );
            }
        }

        // Track indices are relative to their own kind — `sourceTrackIndex: 2` on
        // an audio group means the third *audio* track, not the third stream. Out
        // of range, ffmpeg is handed a map like `0:a:4` for a file with four
        // audio tracks and fails while parsing its options, so what reaches the
        // user is a wall of ffmpeg banner output ending in "Stream map '' matches
        // no streams" — an error about the encoder's command line, for a mistake
        // in their request. The probe already knows how many tracks there are.
        const probe = session.probeResult;
        if (probe) {
            const audioCount = probe.audioTracks?.length ?? 0;
            const videoCount = probe.videoTracks?.length ?? 0;

            for (const group of dto.audioGroups ?? []) {
                if (group.sourceTrackIndex >= audioCount) {
                    throw new BadRequestException(
                        `Audio group "${group.id}" asks for audio track ` +
                            `${group.sourceTrackIndex}, but the source has ` +
                            `${audioCount} audio track${audioCount === 1 ? '' : 's'} ` +
                            `(0–${Math.max(audioCount - 1, 0)}). The index counts ` +
                            'audio tracks, not streams.'
                    );
                }
            }

            for (const rendition of dto.videoRenditions ?? []) {
                if (
                    rendition.sourceTrackIndex != null &&
                    rendition.sourceTrackIndex >= videoCount
                ) {
                    throw new BadRequestException(
                        `Video rendition asks for video track ` +
                            `${rendition.sourceTrackIndex}, but the source has ` +
                            `${videoCount} video track${videoCount === 1 ? '' : 's'} ` +
                            `(0–${Math.max(videoCount - 1, 0)}). The index counts ` +
                            'video tracks, not streams.'
                    );
                }
                // An angle id is a track index too — its lowest track's — so the
                // same bound applies, and an id past it names no picture at all.
                if (rendition.angle != null && rendition.angle >= videoCount) {
                    throw new BadRequestException(
                        `Video rendition names angle ${rendition.angle}, but ` +
                            `the source has ${videoCount} video ` +
                            `track${videoCount === 1 ? '' : 's'}; an angle is ` +
                            'named by one of its track indices.'
                    );
                }
            }
        }

        // How a trim is cut is inferred from the copy checkboxes, not asked for
        // by a field of its own — the two are the same decision said twice.
        //
        //  - Every stream copied: the quick cut. Whole GOPs are remuxed and only
        //    the partial GOP at each cut point is re-encoded as a bridge, so the
        //    result is frame-exact at near-remux speed. It needs the source's
        //    keyframe cadence to qualify, but not its streams to start
        //    together — each stream splices on its own grid, which is the whole
        //    reason mutually offset sources quick-cut at all.
        //  - No stream copied: the sample-accurate path, which cuts in the
        //    filter graph (select/aselect=concatdec_select). Always available.
        //  - Some of each: refused. Every playlist of one output has to carry
        //    the same discontinuity structure at the same instants, and a copied
        //    stream splices on its own keyframe grid while a re-encoded one
        //    splices at the exact frame. There is no correct output between the
        //    two, only one that drifts.
        const trimmed = (dto.trimSegments?.length ?? 0) > 0;
        const copyMode = trimCopyMode(dto);

        if (trimmed && copyMode === 'mixed') {
            throw new BadRequestException(
                `Trimming needs every stream in the same mode, but ${firstReEncodedStreamLabel(dto)} ` +
                    'is set to re-encode while others are set to copy. Put every stream in copy ' +
                    'mode for a quick cut, or take copy mode off every stream for a re-encoded ' +
                    'trim with sample-accurate cuts.'
            );
        }

        // Copy mode is not a preference, it is a privilege the source has to
        // qualify for: a copied stream is cut at its own keyframes and seeked at
        // its own keyframes, so the source decides whether the result can be
        // segmented evenly and stay in sync. The form greys the option out for
        // tracks that do not qualify, but the form is one client of an HTTP API
        // — the encode is refused here, where every caller passes, rather than
        // after the fact by a viewer noticing the audio has slid.
        // The quick cut runs the relaxed gate: cadence rules, no alignment
        // rule — a quick cut never seeks streams to a shared offset, so
        // mutually offset start times are not a defect there.
        // A copied ladder — several tracks under one angle — has to be cut on
        // one keyframe grid either way, so that rule is common to both.
        const copyProblem =
            (trimmed && copyMode === 'quick'
                ? quickTrimGateRejection(session.probeResult, dto)
                : copyModeRejection(session.probeResult, dto)) ??
            copiedLadderRejection(session.probeResult, dto);
        if (copyProblem) {
            throw new BadRequestException(
                trimmed && copyMode === 'quick'
                    ? `${copyProblem} Quick cut needs copy-eligible streams; ` +
                          'disable copy mode to re-encode instead.'
                    : copyProblem
            );
        }

        this.sessionService.setEncodeConfig(sessionId, dto);

        const position = this.queueService.enqueue(sessionId);

        this.logger.log(
            `Encoding started for session ${sessionId}, queued at position ${position}`
        );

        return {
            sessionId,
            status: 'queued',
            queuePosition: position,
        };
    }

    @Post(':sessionId/continue')
    @HttpCode(HttpStatus.ACCEPTED)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Continue a failed encode',
        description:
            'Runs a failed encode again with the settings it was started with, ' +
            'continuing from what already reached storage when it can (see ' +
            'canResume) and starting over when it cannot.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 202, type: EncodeStartResponseDto })
    @ApiResponse({
        status: 400,
        description:
            'Not a failed encode with its source and settings still here.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    async continueEncode(
        @Param('sessionId') sessionId: string
    ): Promise<EncodeStartResponseDto> {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        if (session.status !== 'failed' || !session.encodeConfig) {
            throw new BadRequestException(
                'Only a failed encode can be continued'
            );
        }
        // The same checks a start makes, on the settings already stored.
        return this.startEncode(sessionId, session.encodeConfig);
    }

    @Post(':sessionId/stop')
    @HttpCode(HttpStatus.ACCEPTED)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Stop an encode, to continue it later',
        description:
            'Ends a running encode and keeps the session and what it has made. ' +
            'The session becomes "failed" with stopped: true, and continues with ' +
            'POST /api/sessions/{id}/continue like any failed encode.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 202, description: 'Stopping.' })
    @ApiResponse({ status: 400, description: 'The session is not encoding.' })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    stopEncode(@Param('sessionId') sessionId: string): void {
        if (!this.sessionService.get(sessionId)) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        if (!this.queueService.stop(sessionId)) {
            throw new BadRequestException(
                'Only an encode that is encoding can be stopped'
            );
        }
    }

    @SkipAllThrottles()
    @Sse(':sessionId/events')
    @ApiOperation({
        summary: 'Stream session events via SSE',
        description:
            'Server-Sent Events stream for real-time session status updates. ' +
            'Authenticate via the `token` query parameter, with either the session ' +
            'token or the read token — EventSource cannot set headers. The first ' +
            'event is the session as it stands, so a client that reconnects catches up.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    streamEvents(
        @Param('sessionId') sessionId: string,
        @Query('token') token: string
    ): Observable<MessageEvent> {
        if (!token) {
            throw new UnauthorizedException('Missing token query parameter');
        }
        // The read token is watching-only, and watching is all this endpoint
        // does — it is how the CMS follows an encode it opened but does not run.
        const bySessionToken = this.sessionService.getBySessionToken(token);
        const session =
            bySessionToken ?? this.sessionService.getByReadToken(token);
        if (!session || session.id !== sessionId) {
            throw new UnauthorizedException('Invalid session token');
        }

        const accelMode = this.ffmpegService.getAccelMode();
        // The session as it stands, first: a CMS that reconnects after a new
        // version was announced learns of it now rather than at the next event,
        // and can store it and acknowledge.
        const events = concat(
            defer(() => {
                const current = this.sessionService.get(sessionId);
                return current ? of(this.sessionService.snapshotEvent(current)) : of();
            }),
            this.sessionEventsService.forSession(sessionId)
        ).pipe(
            map((event) => ({
                data: { ...event, encoder: accelMode },
            }))
        );
        if (bySessionToken) return events;
        // A read-token stream is the CMS page for the post following the
        // session: while one is open, an edit has somewhere to be announced.
        return defer(() => {
            this.cmsAckService.opened(sessionId);
            return events.pipe(
                finalize(() => this.cmsAckService.closed(sessionId))
            );
        });
    }

    @Post(':sessionId/ack')
    @HttpCode(HttpStatus.NO_CONTENT)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('read')
    @ApiOperation({
        summary: 'The CMS confirms it has stored a version of the video',
        description:
            "Called by the CMS, with the session's read token, once the post's stored media URL " +
            'equals the hlsUrl the encoder announced. Until the current hlsUrl is acknowledged ' +
            'the session is pending (cmsPending) and further edits are refused with ' +
            'CMS_NOT_ACKNOWLEDGED. An ack for any other URL is ignored.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 204, description: 'Acknowledgement recorded (or ignored).' })
    @ApiResponse({ status: 401, description: 'Missing or wrong read token.' })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    ack(
        @Param('sessionId') sessionId: string,
        @Query('token') token: string,
        @Body() dto: CmsAckDto
    ): void {
        // The guard also lets a session token through on read routes; only the
        // CMS's own read token may say the CMS stored something.
        const session = this.sessionService.get(sessionId);
        if (!session?.readToken || token !== session.readToken) {
            throw new UnauthorizedException(
                "Only the CMS's read token can acknowledge a version"
            );
        }
        this.cmsAckService.ack(sessionId, dto.hlsUrl);
    }

    @Get(':sessionId')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session', 'read')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Get session status',
        description:
            'Poll the current status of an encoding session. ' +
            'When status is "uploaded", includes probe results. ' +
            'When status is "encoding", includes progress percentage. ' +
            'When "completed", includes file listing. ' +
            'Accepts the instance token, the session Bearer token, or either the ' +
            'session or read token as a `token` query parameter.',
    })
    @ApiParam({
        name: 'sessionId',
        description: 'Session ID returned from POST /api/sessions',
    })
    @ApiResponse({
        status: 200,
        description: 'Current session status.',
        type: SessionStatusDto,
    })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    getStatus(
        @Param('sessionId') sessionId: string,
        @Req() req: Request
    ): SessionStatusDto {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }

        const result: SessionStatusDto = {
            sessionId: session.id,
            status: session.status,
            encoder: this.ffmpegService.getAccelMode(),
            title: session.title,
            documentId: session.documentId,
        };

        // Known from the moment encoding starts, not from completion: a caller that
        // reconnects mid-encode has to be able to ask for it again. The decryption key
        // is deliberately not part of this payload — it is fetched separately from
        // GET /api/sessions/:sessionId/key.
        if (session.hlsUrl) result.hlsUrl = session.hlsUrl;
        if (session.edit) result.mode = 'edit';
        // The app polls this while a save waits on the CMS: its event stream
        // has stopped by then, an edit session being completed from the start.
        if (isCmsPending(session)) result.cmsPending = true;

        if (
            session.probeResult &&
            session.status !== 'created' &&
            session.status !== 'uploading'
        ) {
            result.probeResult = session.probeResult as any;
        }

        // Decided at session creation and not editable afterwards, so the client
        // has no other way to learn it. The encode config form was assuming the
        // API default, which is right until a CMS asks for anything else.
        result.byteRange = session.config?.byteRange !== false;

        // Not gated on status: the storyboard is sampled from 'uploaded'
        // onwards and the SSE-fallback poller is the only thing that sees this
        // when the event stream has dropped — which is precisely when it is
        // needed.
        if (session.storyboardThumbCount != null) {
            result.storyboardThumbCount = session.storyboardThumbCount;
            result.storyboardComplete = session.storyboardComplete;
        }

        // Trim ranges are part of the submitted encode config, so they outlive the
        // client that sent them. Reporting them lets the UI keep showing the output
        // timeline (duration, waveform) after a reload mid-encode.
        if (session.encodeConfig?.trimSegments?.length) {
            result.trimSegments = session.encodeConfig.trimSegments.map(
                (t) => ({
                    inSec: t.inSec,
                    outSec: t.outSec,
                })
            );
        }

        // A failed encode can be run again while its source is still on disk and
        // the credentials for its destination are still in hand. The client can
        // see neither the encoder's filesystem nor its keychain, so it is told
        // here rather than left to guess from the status alone.
        if (
            session.status === 'failed' &&
            !!session.filePath &&
            existsSync(session.filePath) &&
            this.sessionService.hasUsableCredentials(session)
        ) {
            result.canRetry = true;
            if (session.stopped) result.stopped = true;
            if (session.encodeConfig)
                result.encodeConfig = session.encodeConfig;
            const duration = session.probeResult?.format?.duration ?? 0;
            if ((session.resumeFromSec ?? 0) > 0 && duration > 0) {
                result.canResume = true;
                result.resumeFromPercent = Math.min(
                    99,
                    Math.floor((session.resumeFromSec! / duration) * 100)
                );
            }
        }

        if (session.status === 'queued') {
            result.queuePosition =
                this.queueService.getPosition(sessionId) ?? undefined;
        }

        if (session.status === 'uploading') {
            result.progress = session.progress;
            if (session.ingestTotalBytes != null) {
                result.ingestTotalBytes = session.ingestTotalBytes;
            }
        }

        if (
            session.status === 'encoding' ||
            session.status === 'encrypting' ||
            session.status === 'uploading_to_s3'
        ) {
            result.progress = session.progress;
            result.pipelineProgress = session.pipelineProgress;
        }

        if (session.status === 'completed') {
            result.progress = 100;
            result.files = session.files;
            result.masterPlaylist = session.masterPlaylist;
            result.thumbnailsVtt = session.thumbnailsVtt;
            result.segmentFormat = session.segmentFormat;
        }

        if (session.status === 'failed') {
            result.error = session.error;
        }

        // Not gated on status, unlike `error`: the note explains a session that
        // succeeded, and it is read after the encode has finished.
        if (session.fallbackNote) {
            result.fallbackNote = session.fallbackNote;
        }

        return result;
    }

    @Get(':sessionId/key')
    @UseGuards(AuthResolverGuard)
    // 'read' matches the SSE events endpoint: a viewer holding a read token can
    // already stream the session's status, and it needs the key to play back
    // encrypted output (cms-mock's playback check does exactly this).
    @AuthTypes('instance', 'session', 'read')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Get the masked AES-128 key for this session',
        description:
            'Returns the session key XOR-masked with the first 16 bytes of ' +
            'SHA-256(sessionId). Unmask by repeating the XOR — the operation is ' +
            'its own inverse, and the formula is published deliberately.\n\n' +
            'This is an obscurity measure, not DRM. Carrying the key on every ' +
            'status read and SSE frame would put it in logs, proxies and ' +
            'screenshots; behind its own endpoint and behind the mask, a raw key ' +
            'never appears in a payload that gets copied around. ' +
            'Anyone able to play the media can still recover it — the player ' +
            'needs the key in the clear to decrypt segments.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({
        status: 200,
        description: 'Masked session key.',
        type: SessionKeyResponseDto,
    })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    @ApiResponse({
        status: 404,
        description: 'Session not found, or the session has no encryption key.',
    })
    getSessionKey(
        @Param('sessionId') sessionId: string
    ): SessionKeyResponseDto {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        // A session encoding without encryption has no key at all — that is a
        // missing resource, not an empty one, so the client can tell the two
        // apart without inspecting the body.
        if (!session.encryptionKeyHex) {
            throw new NotFoundException('Session has no encryption key');
        }
        return {
            maskedKeyHex: maskKeyHex(sessionId, session.encryptionKeyHex),
        };
    }

    @Delete(':sessionId')
    @HttpCode(HttpStatus.NO_CONTENT)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Cancel and delete an encoding session',
        description:
            'Deletes a session and cleans up associated resources. Allowed in ' +
            '"created", "uploading", "uploaded", "queued", "encoding", "failed" ' +
            'and "completed" — the terminal two included, which is the only way ' +
            'their disk is ever reclaimed. Queued sessions are removed from the ' +
            'queue; encoding sessions have their FFmpeg process terminated. ' +
            'Refused in "encrypting" and "uploading_to_s3": the pipeline is ' +
            'mid-write, and pulling its files out from under it leaves half an ' +
            'output in the bucket.',
    })
    @ApiParam({
        name: 'sessionId',
        description: 'Session ID returned from POST /api/sessions',
    })
    @ApiResponse({ status: 204, description: 'Session deleted.' })
    @ApiResponse({
        status: 400,
        description: 'Session cannot be deleted in its current state.',
    })
    @ApiResponse({
        status: 401,
        description: 'Unauthorized — invalid or missing credentials.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    async deleteSession(@Param('sessionId') sessionId: string): Promise<void> {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }

        // Finished sessions are deletable too — that is the only way their disk
        // is ever reclaimed. Excluding them meant the work directory of a failed
        // session, source file and all, could not be removed through the product
        // at any point in its life; on staging that was several GB per attempt,
        // on a volume that filled and took the next encode down with it.
        //
        // uploading_to_s3 stays excluded: the pipeline is mid-write, and pulling
        // its files out from under it leaves half an output in the bucket.
        const deletableStatuses = [
            'created',
            'uploading',
            'uploaded',
            'queued',
            'encoding',
            'failed',
            'completed',
        ];
        if (!deletableStatuses.includes(session.status)) {
            throw new BadRequestException(
                `Cannot delete session in "${session.status}" status`
            );
        }

        if (session.status === 'queued') {
            this.queueService.dequeue(sessionId);
        }

        if (session.status === 'encoding') {
            this.ffmpegService.killActiveProcess();
        }

        const workDir = process.env.WORK_DIR || join(process.cwd(), 'work');
        const sessionDir = join(workDir, sessionId);
        try {
            await rm(sessionDir, { recursive: true, force: true });
        } catch (err) {
            this.logger.warn(
                `Failed to clean up directory for session ${sessionId}: ${(err as Error).message}`
            );
        }

        await this.previewService.destroy(sessionId);
        this.sessionService.remove(sessionId);
        this.logger.log(`Session ${sessionId} deleted by client`);
    }

    // -----------------------------------------------------------------------
    // Chapters — the session already knows where its output lives
    // -----------------------------------------------------------------------

    @Get(':sessionId/chapters')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Read the chapters for this session',
        description:
            "Resolves the session's own bucket and prefix, so the caller supplies " +
            'nothing but a language. Reads the file the current master revision names, ' +
            'else a file saved during the encode, else the legacy chapters/<lang>.vtt.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({
        status: 200,
        description:
            'Chapter VTT body, empty when this language has no sidecar yet.',
    })
    @ApiResponse({ status: 400, description: 'Malformed language code.' })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    async getChapters(
        @Param('sessionId') sessionId: string,
        @Query('lang') lang = 'en'
    ): Promise<{ vtt: string }> {
        const { s3, folderPrefix, keyHex } = this.sessionStorage(sessionId);
        const session = this.sessionService.get(sessionId)!;
        const result = await this.hlsEditService.readChapters(
            s3,
            folderPrefix,
            lang,
            session.encryptionKeyHex ?? keyHex,
            session.edit
                ? { masterKey: session.edit.masterKey }
                : { draftUri: session.chapterFiles?.[lang] }
        );
        // No sidecar yet is the normal state of a session nobody has authored
        // chapters for, so it answers with an empty document rather than 404.
        //
        // The editor opens by asking this on every session, and a 404 is
        // written to the browser console whatever the caller then does with it.
        // That put a permanent red line under a screen working correctly, and
        // it cost a bug report: "chapters are not saved" was this read failing
        // to find a file that had never been written. 404 on this route now
        // means the session does not exist, which is the only genuine absence
        // left to report.
        return result ?? { vtt: '' };
    }

    @Put(':sessionId/chapters')
    @HttpCode(HttpStatus.OK)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Write the chapters for this session',
        description:
            "Stores the document under a name of its own (chapters/<lang>_<hex>.vtt) in the session's " +
            'prefix, plus the legacy chapters/<lang>.vtt for older viewers. Once the video is ' +
            'published, a new master revision names the file and the answer says where it is and ' +
            'whether the CMS stored it; during the encode the file waits for the master the encode ' +
            'writes, and the answer is empty.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 200, type: ChaptersSaveResultDto })
    @ApiResponse({
        status: 400,
        description: 'Malformed language code or VTT body.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    @ApiResponse({
        status: 409,
        description:
            'CMS_NOT_ACKNOWLEDGED (the CMS has not stored the current version), CHANGED_ELSEWHERE, or busy.',
    })
    @ApiResponse({ status: 413, description: 'VTT body exceeds 1 MiB.' })
    async putChapters(
        @Param('sessionId') sessionId: string,
        @Body() dto: ChaptersWriteDto,
        @Query('lang') lang = 'en'
    ): Promise<ChaptersSaveResultDto> {
        const { s3, folderPrefix, keyHex } = this.sessionStorage(sessionId);
        const session = this.sessionService.get(sessionId)!;

        if (session.edit) {
            // Checked before the file is written, so a refusal leaves nothing behind.
            await this.videoRevisions.assertCmsReady(sessionId);
            this.assertMasterIdle(sessionId);
            const file = await this.hlsEditService.writeChapterFile(
                s3,
                folderPrefix,
                lang,
                dto.vtt,
                keyHex
            );
            const saved = await this.videoRevisions.save(
                sessionId,
                (masterKey) =>
                    this.hlsEditService.publishChapters(
                        s3,
                        masterKey,
                        { [file.lang]: file.uri },
                        session.encryptionKeyHex
                    ),
                { gate: false, awaitAck: false }
            );
            // Only now that the save has landed: a refused save must leave
            // older viewers on the chapters they had. Before waiting on the
            // CMS, so both generations of viewer change together.
            await this.hlsEditService.writeLegacyChapters(
                s3,
                folderPrefix,
                file.lang,
                dto.vtt,
                keyHex
            );
            const published = await this.cmsAckService.awaitAck(
                sessionId,
                saved.hlsUrl
            );
            return {
                hlsUrl: saved.hlsUrl,
                masterPlaylist: saved.masterPlaylist,
                etag: saved.etag,
                ...(published === undefined ? {} : { published }),
            };
        }

        // During the encode: no master exists yet to name the file, and nobody
        // can have fetched it, so it is recorded as a draft and the one it
        // replaces goes — unless the encode already wrote that one into its
        // master, which is about to be published naming it.
        const file = await this.hlsEditService.writeChapterFile(
            s3,
            folderPrefix,
            lang,
            dto.vtt,
            keyHex
        );
        await this.hlsEditService.writeLegacyChapters(
            s3,
            folderPrefix,
            file.lang,
            dto.vtt,
            keyHex
        );
        const previous = session.chapterFiles?.[file.lang];
        this.sessionService.setChapterFiles(sessionId, {
            ...session.chapterFiles,
            [file.lang]: file.uri,
        });
        const now = this.sessionService.get(sessionId);
        // A draft goes only while nothing can name it. Once the encode has
        // finished, the chapters saved late are being published — or already
        // are — in a revision that names this very file.
        if (
            previous &&
            previous !== file.uri &&
            !now?.edit &&
            session.chapterFilesInjected?.[file.lang] !== previous
        ) {
            await this.hlsEditService.deleteChapterDraft(s3, folderPrefix, previous);
        }
        // The encode finished while this file was being written: its late
        // chapters may already have been published without it, so this one is
        // published now, as any save to a published video is.
        if (now?.edit) {
            const saved = await this.videoRevisions.save(
                sessionId,
                (masterKey) =>
                    this.hlsEditService.publishChapters(
                        s3,
                        masterKey,
                        { [file.lang]: file.uri },
                        now.encryptionKeyHex
                    ),
                { gate: false }
            );
            return {
                hlsUrl: saved.hlsUrl,
                masterPlaylist: saved.masterPlaylist,
                etag: saved.etag,
                ...(saved.published === undefined
                    ? {}
                    : { published: saved.published }),
            };
        }
        return {};
    }

    // -----------------------------------------------------------------------
    // An existing video, opened by an edit session
    // -----------------------------------------------------------------------

    @Get(':sessionId/media')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: "Read the existing video's audio tracks and chapter languages",
        description:
            'Only for an edit session. Returns the etag to send back with a save.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 200, type: EncodedMediaDto })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    @ApiResponse({ status: 409, description: 'Not an edit session.' })
    async getEncodedMedia(
        @Param('sessionId') sessionId: string
    ): Promise<EncodedMediaDto> {
        const { s3, keyHex, masterKey } = this.editedVideo(sessionId);
        const media = await this.hlsEditService.readEncodedMedia(
            s3,
            masterKey,
            keyHex
        );
        const adding = this.addAudioTrackService.job(sessionId);
        const addingAngle = this.addVideoAngleService.job(sessionId);
        return {
            ...this.mediaDto(sessionId, media),
            ...(adding ? { adding } : {}),
            ...(addingAngle ? { addingAngle } : {}),
        };
    }

    /** A read or a save of the video, as the client is answered: where its master is now, and, after a save, whether the CMS stored it. */
    private mediaDto(
        sessionId: string,
        media: EncodedMedia & { published?: boolean }
    ): EncodedMediaDto {
        const { masterKey, ...rest } = media;
        return {
            ...rest,
            hlsUrl: this.sessionService.get(sessionId)?.hlsUrl ?? '',
            masterPlaylist: masterKey,
        };
    }

    @Put(':sessionId/media/audio-tracks')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: "Change the existing video's audio track languages and names",
        description:
            'Only for an edit session. Rewrites LANGUAGE and NAME in every audio ' +
            'group and nothing else, as a new master revision. Refused with 409 once ' +
            'the master has changed since `ifMatch` was read (ETAG_MISMATCH), when the ' +
            'CMS has not stored the current version (CMS_NOT_ACKNOWLEDGED), or when ' +
            'another machine saved first (CHANGED_ELSEWHERE).',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 200, type: EncodedMediaDto })
    @ApiResponse({ status: 400, description: 'An edit is invalid.' })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    @ApiResponse({
        status: 409,
        description:
            'Not an edit session, or the video changed since it was read.',
    })
    async putAudioTracks(
        @Param('sessionId') sessionId: string,
        @Body() dto: AudioTracksWriteDto
    ): Promise<EncodedMediaDto> {
        const { s3, keyHex } = this.editedVideo(sessionId);
        this.assertMasterIdle(sessionId);
        const saved = await this.videoRevisions.save(sessionId, (masterKey) =>
            this.hlsEditService.saveAudioTracks(
                s3,
                masterKey,
                dto.ifMatch,
                dto.edits,
                keyHex,
                dto.remove ?? []
            )
        );
        return this.mediaDto(sessionId, saved);
    }

    @Post(':sessionId/media/audio-sources')
    @HttpCode(HttpStatus.OK)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'List the audio tracks of a file to add one from',
        description:
            'Only for an edit session. The file is read where it is, never copied.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({
        status: 400,
        description: 'No such file, or no audio in it.',
    })
    @ApiResponse({ status: 409, description: 'Not an edit session.' })
    async probeAudioSource(
        @Param('sessionId') sessionId: string,
        @Body() dto: AudioSourceRequestDto
    ): Promise<AudioSource> {
        return this.addAudioTrackService.probeSource(sessionId, dto.path);
    }

    @Post(':sessionId/media/audio-tracks')
    @HttpCode(HttpStatus.ACCEPTED)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Add an audio track to the existing video',
        description:
            "Only for an edit session. Encodes the file's audio track to match each " +
            "of the video's audio groups, uploads it beside the video in folders of " +
            'its own, then adds it to the master over the version `ifMatch` names. ' +
            'Runs in the background: GET /api/sessions/:id/media reports it as `adding`.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 202, type: AddAudioTrackJobDto })
    @ApiResponse({
        status: 400,
        description: 'The file, track, language, name or offset is invalid.',
    })
    @ApiResponse({
        status: 409,
        description: 'Not an edit session, or a track is already being added.',
    })
    async addAudioTrack(
        @Param('sessionId') sessionId: string,
        @Body() dto: AddAudioTrackDto
    ): Promise<AddAudioTrackJobDto> {
        this.assertEncoderAvailable();
        // Checked now rather than when the job publishes minutes later; if the
        // CMS has gone by then, the version is written and waits for it. First,
        // because it can take seconds: a job started meanwhile is caught below.
        await this.videoRevisions.assertCmsReady(sessionId);
        this.assertMasterIdle(sessionId);
        this.assertNoThumbnailsJob(sessionId);
        return this.addAudioTrackService.start(sessionId, {
            ...dto,
            offsetSec: dto.offsetSec ?? 0,
        });
    }

    @Get(':sessionId/media/subtitles/:language')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: "One language of the existing video's subtitles, as WebVTT",
        description: 'Only for an edit session. Decrypted when the video is encrypted.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiParam({ name: 'language', description: 'LANGUAGE of the subtitles, e.g. fr' })
    @ApiResponse({ status: 200, type: SubtitlesDto })
    @ApiResponse({ status: 400, description: 'The video has no subtitles in that language.' })
    @ApiResponse({ status: 409, description: 'Not an edit session.' })
    async getSubtitles(
        @Param('sessionId') sessionId: string,
        @Param('language') language: string
    ): Promise<SubtitlesDto> {
        const { s3, keyHex, masterKey } = this.editedVideo(sessionId);
        return this.hlsEditService.readSubtitles(s3, masterKey, language, keyHex);
    }

    @Put(':sessionId/media/subtitles/:language')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: "Write one language of the existing video's subtitles",
        description:
            'Only for an edit session. Writes the WebVTT under a new name with its media ' +
            'playlist, then a new master revision naming it, adding the language when it ' +
            'is new. Refused with 409 once the master has changed since `ifMatch` was read, ' +
            'or with CMS_NOT_ACKNOWLEDGED / CHANGED_ELSEWHERE.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiParam({ name: 'language', description: 'LANGUAGE of the subtitles, e.g. fr' })
    @ApiResponse({ status: 200, type: EncodedMediaDto })
    @ApiResponse({ status: 400, description: 'The language, name or WebVTT is invalid.' })
    @ApiResponse({ status: 409, description: 'Not an edit session, the video changed, or it is busy.' })
    async putSubtitles(
        @Param('sessionId') sessionId: string,
        @Param('language') language: string,
        @Body() dto: SubtitlesWriteDto
    ): Promise<EncodedMediaDto> {
        const { s3, keyHex } = this.editedVideo(sessionId);
        this.assertMasterIdle(sessionId);
        const saved = await this.videoRevisions.save(sessionId, (masterKey) =>
            this.hlsEditService.saveSubtitles(
                s3,
                masterKey,
                dto.ifMatch,
                { language, name: dto.name, vtt: dto.vtt },
                keyHex
            )
        );
        return this.mediaDto(sessionId, saved);
    }

    @Delete(':sessionId/media/subtitles/:language')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: "Take one language of the existing video's subtitles out",
        description:
            'Only for an edit session. Removes the rendition in a new master revision, ' +
            'written from the version `ifMatch` names. Its files stay: the revision before ' +
            'still names them.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiParam({ name: 'language', description: 'LANGUAGE of the subtitles, e.g. fr' })
    @ApiResponse({ status: 200, type: EncodedMediaDto })
    @ApiResponse({ status: 409, description: 'Not an edit session, the video changed, or it is busy.' })
    async deleteSubtitles(
        @Param('sessionId') sessionId: string,
        @Param('language') language: string,
        @Query('ifMatch') ifMatch: string
    ): Promise<EncodedMediaDto> {
        if (!ifMatch) throw new BadRequestException('ifMatch is required');
        const { s3, keyHex } = this.editedVideo(sessionId);
        this.assertMasterIdle(sessionId);
        const saved = await this.videoRevisions.save(sessionId, (masterKey) =>
            this.hlsEditService.removeSubtitles(s3, masterKey, ifMatch, language, keyHex)
        );
        return this.mediaDto(sessionId, saved);
    }

    @Put(':sessionId/media/video-angles')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary:
            "Rename the existing video's camera angles, set their language and accessibility, or remove some",
        description:
            'Only for an edit session. Rewrites the NAME, LANGUAGE and CHARACTERISTICS ' +
            '(`accessibility`) each edit sends and leaves those it leaves out; an empty ' +
            '`language` takes LANGUAGE off, and `accessibility: none` takes ' +
            'CHARACTERISTICS off when it marks one of the kinds (a value that marks ' +
            'none of them is left as it is). Takes the ' +
            'removed angles (group, variants, I-frame playlists, thumbnail strip) out. ' +
            'All as a new master revision; their files stay in storage. Refused with 409 once ' +
            'the master has changed since `ifMatch` was read, or with ' +
            'CMS_NOT_ACKNOWLEDGED / CHANGED_ELSEWHERE.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 200, type: EncodedMediaDto })
    @ApiResponse({ status: 400, description: 'An edit is invalid.' })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    @ApiResponse({
        status: 409,
        description:
            'Not an edit session, or the video changed since it was read.',
    })
    async putVideoAngles(
        @Param('sessionId') sessionId: string,
        @Body() dto: VideoAnglesWriteDto
    ): Promise<EncodedMediaDto> {
        const { s3, keyHex } = this.editedVideo(sessionId);
        this.assertMasterIdle(sessionId);
        const saved = await this.videoRevisions.save(sessionId, (masterKey) =>
            this.hlsEditService.saveVideoAngles(
                s3,
                masterKey,
                dto.ifMatch,
                dto.edits,
                keyHex,
                dto.remove ?? []
            )
        );
        return this.mediaDto(sessionId, saved);
    }

    @Post(':sessionId/media/video-sources')
    @HttpCode(HttpStatus.OK)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'List the video streams of a file to add an angle from',
        description:
            'Only for an edit session. The file is read where it is, never copied.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({
        status: 400,
        description: 'No such file, or no picture in it.',
    })
    @ApiResponse({ status: 409, description: 'Not an edit session.' })
    async probeVideoSource(
        @Param('sessionId') sessionId: string,
        @Body() dto: AudioSourceRequestDto
    ): Promise<VideoSource> {
        return this.addVideoAngleService.probeSource(sessionId, dto.path);
    }

    @Post(':sessionId/media/video-angles')
    @HttpCode(HttpStatus.ACCEPTED)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Add a camera angle to the existing video',
        description:
            "Only for an edit session. Encodes the file's picture to the sizes, bitrates, " +
            "frame rate and segments of the video's main angle, uploads it beside the " +
            'video in folders of its own, then adds it to the master over the version ' +
            "`ifMatch` names, sharing the video's audio, with its `language` and " +
            '`accessibility` when given. A video with a single picture gains angles: its ' +
            'picture becomes the main one, named `mainName` and given `mainLanguage`. Runs ' +
            'in the background: GET /api/sessions/:id/media reports it as `addingAngle`.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 202, type: AddVideoAngleJobDto })
    @ApiResponse({
        status: 400,
        description: 'The file, stream, name, language or offset is invalid.',
    })
    @ApiResponse({
        status: 409,
        description:
            'Not an edit session, or a track or an angle is already being added.',
    })
    async addVideoAngle(
        @Param('sessionId') sessionId: string,
        @Body() dto: AddVideoAngleDto
    ): Promise<AddVideoAngleJobDto> {
        this.assertEncoderAvailable();
        // The CMS check first: it can take seconds, and a job started
        // meanwhile is caught by the checks after it.
        await this.videoRevisions.assertCmsReady(sessionId);
        this.assertMasterIdle(sessionId);
        this.assertNoThumbnailsJob(sessionId);
        return this.addVideoAngleService.start(sessionId, {
            ...dto,
            offsetSec: dto.offsetSec ?? 0,
        });
    }

    /**
     * A track or an angle is not added while the thumbnails are being made
     * again: the strip would be published first, as the revision the job was
     * going to write, and the job would fail when it got there.
     */
    private assertNoThumbnailsJob(sessionId: string): void {
        if (this.existingThumbnailsService.job(sessionId)?.state === 'running') {
            throw new ConflictException(
                "This video's thumbnails are being made again; try again once that is done"
            );
        }
    }

    /** One change to the master at a time: a track or an angle being added holds it. */
    private assertMasterIdle(sessionId: string): void {
        if (this.addAudioTrackService.isBusy(sessionId)) {
            throw new ConflictException(
                'An audio track is being added to this video; try again once it is done'
            );
        }
        if (this.addVideoAngleService.isBusy(sessionId)) {
            throw new ConflictException(
                'An angle is being added to this video; try again once it is done'
            );
        }
    }

    /** Where an edit session's video is, and its key; refused for an encode. */
    private editedVideo(sessionId: string): {
        s3: CreateSessionDto['s3'];
        keyHex?: string;
        masterKey: string;
    } {
        const { s3 } = this.sessionStorage(sessionId);
        const session = this.sessionService.get(sessionId)!;
        if (!session.edit) {
            throw new ConflictException(
                'This session encodes a new video; it has no existing one to edit'
            );
        }
        return {
            s3,
            keyHex: session.encryptionKeyHex,
            masterKey: session.edit.masterKey,
        };
    }

    /** An edit session opens a video already encoded, and never takes a source or encodes. */
    private assertEncodes(session: Session): void {
        if (session.edit) {
            throw new ConflictException(
                'This session edits an existing video and does not encode'
            );
        }
    }

    /**
     * Where this session's output lives, in the form the HLS-edit service takes.
     *
     * Includes the session key only when the session encrypts its text assets:
     * that is what tells the service to expect LMCENC01 in the bucket, and to
     * put it back the same way. A session with encrypted segments but plaintext
     * playlists must not be handed a key here, or its sidecars would start
     * coming back encrypted halfway through its life.
     */
    /**
     * The peaks the encode published as `waveform.json` beside the master.
     * 404 for a video encoded before the sidecar existed: there is nothing to
     * draw, and the client stops asking.
     */
    private async publishedWaveform(
        sessionId: string
    ): Promise<{ peaks: number[]; numPeaks: number }> {
        const { s3, folderPrefix } = this.sessionStorage(sessionId);
        const sidecar = await this.hlsEditService.readWaveform(
            s3,
            folderPrefix
        );
        if (!Array.isArray(sidecar?.peaks) || sidecar.peaks.length === 0) {
            throw new NotFoundException('This video has no published waveform');
        }
        return { peaks: sidecar.peaks, numPeaks: sidecar.peaks.length };
    }

    private sessionStorage(sessionId: string): {
        s3: CreateSessionDto['s3'];
        folderPrefix: string;
        keyHex?: string;
        /** An edit session: what it writes replaces what players already fetch. */
        editing: boolean;
    } {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        // Restored without its keys: reaching S3 with the placeholders would
        // come back as an opaque authentication failure.
        if (!this.sessionService.hasUsableCredentials(session)) {
            throw new BadRequestException(
                'The storage credentials for this session are no longer available — ' +
                    'create the session again from the CMS'
            );
        }
        // Mirrors the encode: text assets follow `enabled` unless explicitly
        // opted out of. Sidecars written after the encode have to be encrypted
        // exactly when the encode's own were, or the chapter the user just
        // saved becomes the one file in the output nothing can read.
        //
        // An edit session has no encode to mirror: its sidecars follow the
        // video it opened, whose master was read encrypted or not.
        const encryptsText = session.edit
            ? session.edit.encrypted
            : session.config.encryption != null &&
              session.config.encryption.enabled !== false &&
              session.config.encryption.encryptPlaylists !== false;

        return {
            s3: session.config.s3,
            folderPrefix: S3Service.canonicalPrefix(
                session.config.s3.pathPrefix
            ),
            keyHex: encryptsText ? session.encryptionKeyHex : undefined,
            editing: !!session.edit,
        };
    }

    @Get(':sessionId/waveform')
    @ApiOperation({
        summary: 'Get audio waveform peaks',
        description:
            'Returns computed waveform peak data for the uploaded source file. ' +
            'The session must be in "uploaded" or later status. An edit session, ' +
            'which has no source file, gets the waveform.json its video was published with. ' +
            'Peaks are normalized to 0–1 amplitude values sampled at regular intervals.',
    })
    @ApiParam({
        name: 'sessionId',
        description: 'Session ID returned from POST /api/sessions',
    })
    @ApiResponse({
        status: 200,
        description: 'Waveform peaks data.',
        schema: {
            type: 'object',
            properties: {
                peaks: {
                    type: 'array',
                    items: { type: 'number' },
                    description: 'Normalized 0–1 amplitude peaks',
                },
                numPeaks: { type: 'number', description: 'Number of peaks' },
            },
        },
    })
    @ApiResponse({
        status: 400,
        description: 'Session source file not yet uploaded.',
    })
    @ApiResponse({
        status: 404,
        description:
            'Session not found, or an edit session whose video has no published waveform.',
    })
    async getWaveform(
        @Param('sessionId') sessionId: string,
        @Query('token') token: string
    ): Promise<{ peaks: number[]; numPeaks: number }> {
        this.validatePreviewToken(sessionId, token);

        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new BadRequestException('Session not found');
        }

        const filePath = session.filePath;
        // An edit session has no source file. The encode published the
        // video's peaks next to its master, on the timeline the video plays,
        // which is the timeline an edit session shows.
        if (!filePath && session.edit) {
            return this.publishedWaveform(sessionId);
        }
        if (!filePath) {
            throw new BadRequestException('Source file not yet uploaded');
        }

        try {
            const sidecar = await this.waveformService.getOrComputeCached(
                sessionId,
                {
                    inputPath: filePath,
                    durationSec: session.probeResult?.format?.duration,
                }
            );
            return { peaks: sidecar.peaks, numPeaks: sidecar.numPeaks };
        } catch (err) {
            this.logger.error(
                `Failed to generate waveform for session ${sessionId}: ${(err as Error).message}`
            );
            throw new BadRequestException('Failed to generate waveform');
        }
    }

    @Get(':sessionId/source')
    @ApiOperation({
        summary: 'Stream the source file',
        description:
            'Serves the source file as it is on disk, with byte ranges, so the ' +
            'preview can play a browser-playable source directly instead of ' +
            'through the HLS preview. Which sources that is, the client decides.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 200, description: 'The whole file.' })
    @ApiResponse({ status: 206, description: 'The requested byte range.' })
    @ApiResponse({ status: 416, description: 'Range not satisfiable.' })
    @ApiResponse({ status: 401, description: 'Missing or wrong token.' })
    @ApiResponse({
        status: 404,
        description: 'No source file yet, or it is no longer on disk.',
    })
    getSource(
        @Param('sessionId') sessionId: string,
        @Query('token') token: string,
        @Res() res: Response
    ): void {
        this.validatePreviewToken(sessionId, token);

        const session = this.sessionService.get(sessionId);
        const filePath = session?.filePath;
        if (
            !session ||
            !filePath ||
            !isAbsolute(filePath) ||
            session.status === 'created' ||
            session.status === 'uploading'
        ) {
            throw new NotFoundException('Source file not available');
        }

        // `send` answers Range, If-Range and HEAD itself, with 206 and 416 as
        // due. `dotfiles: 'allow'` because the source is wherever the user
        // keeps it, and any dot-folder on the way would otherwise 404.
        res.sendFile(
            filePath,
            {
                acceptRanges: true,
                dotfiles: 'allow',
                headers: {
                    'Cache-Control': 'no-cache',
                    // A `<video src>` request is no-cors, and helmet's default
                    // same-origin policy would refuse it to the Vite dev client.
                    'Cross-Origin-Resource-Policy': 'cross-origin',
                },
            },
            (err?: Error & { status?: number; code?: string }) => {
                if (!err) return;
                // The player abandons ranges whenever it seeks; that is not
                // worth a line in the log.
                if (err.code === 'ECONNABORTED' || err.code === 'ECONNRESET')
                    return;
                if (res.headersSent) {
                    res.destroy();
                    return;
                }
                const status = err.status ?? 500;
                if (status >= 500) {
                    this.logger.warn(
                        `Source for session ${sessionId} could not be served: ${err.message}`
                    );
                }
                res.status(status).end();
            }
        );
    }

    // -----------------------------------------------------------------------
    // Preview HLS endpoints
    // -----------------------------------------------------------------------

    @Get(':sessionId/preview/playlist.m3u8')
    @ApiOperation({
        summary: 'Get the converted preview HLS master playlist',
        description:
            'For sources the browser cannot play directly. The preview is ' +
            'built on the first preview request, playlist or segment.',
    })
    async getPreviewMasterPlaylist(
        @Param('sessionId') sessionId: string,
        @Query('token') token: string,
        @Query('audio') audio: string | undefined,
        @Res() res: Response
    ): Promise<void> {
        this.validatePreviewToken(sessionId, token);
        await this.previewService.ensureReady(sessionId);
        this.refuseFailedPreview(sessionId);

        const audioTrackIndex =
            audio !== undefined ? parseInt(audio, 10) : undefined;
        const playlist = this.previewService.getPlaylist(
            sessionId,
            token,
            undefined,
            audioTrackIndex
        );
        if (!playlist) throw new NotFoundException('Preview not ready');

        res.set({
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache',
        });
        res.send(playlist);
    }

    @Get(':sessionId/preview/r:rendition/playlist.m3u8')
    @ApiOperation({ summary: 'Get the converted preview HLS rendition playlist' })
    async getPreviewRenditionPlaylist(
        @Param('sessionId') sessionId: string,
        @Param('rendition') rendition: string,
        @Query('token') token: string,
        @Query('audio') audio: string | undefined,
        @Res() res: Response
    ): Promise<void> {
        this.validatePreviewToken(sessionId, token);
        await this.previewService.ensureReady(sessionId);
        this.refuseFailedPreview(sessionId);

        const renditionIndex = parseInt(rendition, 10);
        const audioTrackIndex =
            audio !== undefined ? parseInt(audio, 10) : undefined;
        const playlist = this.previewService.getPlaylist(
            sessionId,
            token,
            renditionIndex,
            audioTrackIndex
        );
        if (!playlist) throw new NotFoundException('Rendition not available');

        res.set({
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache',
        });
        res.send(playlist);
    }

    @Get(':sessionId/preview/r:rendition/:filename')
    @ApiOperation({ summary: 'Get a converted preview HLS segment' })
    async getPreviewSegment(
        @Param('sessionId') sessionId: string,
        @Param('rendition') rendition: string,
        @Param('filename') filename: string,
        @Query('token') token: string,
        @Query('audio') audio: string | undefined,
        @Res() res: Response
    ): Promise<void> {
        this.validatePreviewToken(sessionId, token);

        const renditionIndex = parseInt(rendition, 10);
        const segMatch = filename.match(/^segment(\d+)\.ts$/);
        if (!segMatch) throw new NotFoundException('Invalid segment filename');

        const segmentIndex = parseInt(segMatch[1], 10);
        const audioTrackIndex =
            audio !== undefined ? parseInt(audio, 10) : undefined;
        await this.previewService.ensureReady(sessionId);
        this.refuseFailedPreview(sessionId);
        const result = await this.previewService.getSegmentStream(
            sessionId,
            renditionIndex,
            segmentIndex,
            audioTrackIndex
        );

        if (!result) {
            // This may have been the request that found the preview cannot be made.
            this.refuseFailedPreview(sessionId);
            throw new NotFoundException('Segment not available');
        }

        res.set({
            'Content-Type': 'video/mp2t',
            'Content-Length': String(result.size),
            'Cache-Control': 'public, max-age=3600',
        });
        // Unheard, a failed read is an uncaught error that ends the process.
        // The headers are out by then, so all that is left is to cut the
        // response short.
        result.stream.on('error', () => res.destroy());
        result.stream.pipe(res);
    }

    @Post(':sessionId/thumbnails/regenerate')
    @HttpCode(HttpStatus.ACCEPTED)
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: 'Make the storyboard again',
        description:
            'Before an encode, or after one failed: throws the source storyboard ' +
            'away and samples the source again, stopping a pass still running; ' +
            'progress arrives as for the first pass, as storyboardThumbCount. ' +
            "In an edit session: makes the existing video's storyboard again from " +
            'the video itself, under new names, named by a new master revision; GET ' +
            'this route for how far that has got. Refused with CMS_NOT_ACKNOWLEDGED ' +
            'while the CMS has not stored the current version.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    @ApiResponse({ status: 202, description: 'Sampling started.' })
    @ApiResponse({
        status: 400,
        description:
            'The source is no longer on disk, or has no video to sample.',
    })
    @ApiResponse({ status: 404, description: 'Session not found.' })
    @ApiResponse({
        status: 409,
        description:
            'The session is encoding, finished, or edits an existing video.',
    })
    async regenerateThumbnails(
        @Param('sessionId') sessionId: string
    ): Promise<void> {
        const session = this.sessionService.get(sessionId);
        if (!session) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        // The source is gone by now: the frames come from the video itself.
        if (session.edit) {
            // The new strip ends in a new version of the video, so the CMS has
            // to be there to store it; checked now, before minutes of work.
            await this.videoRevisions.assertCmsReady(sessionId);
            // After the CMS check, which can take seconds. A track or an angle
            // being added writes the revision after the one it read: a strip
            // published meanwhile would take that number and fail the job at
            // its very end.
            this.assertMasterIdle(sessionId);
            this.existingThumbnailsService.start(
                sessionId,
                this.editedVideo(sessionId)
            );
            return;
        }
        // An encode packs these frames into the delivered storyboard, so they
        // stay put from the moment it starts.
        if (session.status !== 'uploaded' && session.status !== 'failed') {
            throw new ConflictException(
                'Thumbnails can be made again before an encode starts, or after one fails'
            );
        }
        if (
            !session.filePath ||
            !existsSync(session.filePath) ||
            !session.probeResult
        ) {
            throw new BadRequestException(
                'The source file for this session is no longer on disk'
            );
        }
        const video = selectStoryboardTrack(defaultAngleTracks(session.probeResult));
        const duration = session.probeResult.format?.duration ?? 0;
        if (!video || duration <= 0) {
            throw new BadRequestException('Source has no usable video track');
        }

        // Back to nothing at once, so the timeline lets go of the old frames
        // rather than showing them until the first new one arrives. Answered
        // only once the old frames are gone and the new pass has started, so
        // the client's next read finds the new storyboard, not the old one.
        this.sessionService.updateStoryboardProgress(sessionId, 0);
        await this.thumbnailService
            .regeneratePreview(sessionId, {
                inputPath: session.filePath,
                duration,
                trackIndex: video.index,
                sourceWidth: video.width,
                sourceHeight: video.height,
                onProgress: (count, complete) =>
                    this.sessionService.updateStoryboardProgress(
                        sessionId,
                        count,
                        complete
                    ),
            })
            .catch((err: Error) =>
                this.logger.warn(
                    `Regenerating the storyboard of ${sessionId} failed: ${err.message}`
                )
            );
    }

    @Get(':sessionId/thumbnails/regenerate')
    @UseGuards(AuthResolverGuard)
    @AuthTypes('instance', 'session')
    @ApiSecurity('apikey')
    @ApiOperation({
        summary: "How far making an existing video's storyboard again has got",
        description: '404 until one is started in this edit session.',
    })
    @ApiParam({ name: 'sessionId', description: 'Session ID' })
    getThumbnailsRegenerate(
        @Param('sessionId') sessionId: string
    ): ExistingThumbnailsJob {
        if (!this.sessionService.get(sessionId)) {
            throw new NotFoundException(`Session ${sessionId} not found`);
        }
        const job = this.existingThumbnailsService.job(sessionId);
        if (!job) {
            throw new NotFoundException(
                'No thumbnails are being made again in this session'
            );
        }
        return job;
    }

    @Get(':sessionId/thumbnails/thumbnails.vtt')
    @SkipAllThrottles()
    @ApiOperation({
        summary: 'Get the storyboard for the uploaded source',
        description:
            'WebVTT storyboard generated from the source file before any encode, so ' +
            'the trim timeline can show frames while the user is still choosing what ' +
            'to keep. Generated on first request and cached for the session; sprite ' +
            'references are absolute so they carry the session token.',
    })
    @ApiResponse({
        status: 200,
        description:
            'WebVTT storyboard, possibly partial — `X-Storyboard-Complete` ' +
            'says whether sampling has finished. An empty body means sampling ' +
            'is underway and has produced nothing yet.',
    })
    @ApiResponse({
        status: 404,
        description:
            'This source will never have a storyboard: no file attached, or no ' +
            'usable video track.',
    })
    async getPreviewThumbnailVtt(
        @Param('sessionId') sessionId: string,
        @Query('token') token: string,
        @Req() req: Request,
        @Res() res: Response
    ): Promise<void> {
        this.validatePreviewToken(sessionId, token);

        const session = this.sessionService.get(sessionId);

        // Ingest still running — the file is being attached or probed, so
        // whether this source has frames is not yet knowable. That is "ask
        // again", not "never": ingest of a large multi-track file holds this
        // state for tens of seconds, and a 404 here is read by the client as
        // permanent, which left the timeline frameless for the whole configure
        // phase. The genuinely permanent refusal comes after the probe, below.
        if (!session?.filePath || !session.probeResult) {
            this.sendEmptyStoryboard(res);
            return;
        }

        // The same helper the ingest prime uses — the two have to agree, or a
        // request landing after the prime asks for a storyboard of a different
        // track and the cached cue geometry no longer matches the images.
        const video = selectStoryboardTrack(defaultAngleTracks(session.probeResult));
        const duration = session.probeResult.format?.duration ?? 0;
        if (!video || duration <= 0) {
            // Probed and found wanting: no video track, or no duration. This
            // one is permanent, and 404 is what tells the client to stop asking.
            throw new NotFoundException('Source has no usable video track');
        }

        const result = await this.thumbnailService.getOrGeneratePreview(
            sessionId,
            {
                inputPath: session.filePath,
                duration,
                trackIndex: video.index,
                sourceWidth: video.width,
                sourceHeight: video.height,
                // A generation this request kicks off — a restored session, or
                // an ingest prime that failed — has to report the same way the
                // prime does, or the client is left polling blind for the one
                // case where it started the pass itself.
                onProgress: (count, complete) =>
                    this.sessionService.updateStoryboardProgress(
                        sessionId,
                        count,
                        complete
                    ),
            }
        );

        // No thumbnail written yet. Generation was just started by the call
        // above, so this is "ask again", not "never" — and the difference has
        // to reach the client as something other than 404, which it reads as
        // permanent. The one genuinely permanent case (probed, no usable video
        // track) is already 404 above, before any sampling is attempted.
        //
        // Answering with an empty but explicitly incomplete storyboard is what
        // the polling contract already expects: nought cues means nothing to
        // draw, and `X-Storyboard-Complete: false` means keep asking.
        if (!result) {
            this.sendEmptyStoryboard(res);
            return;
        }

        // Cues carry bare filenames; a client resolving them against the VTT URL
        // would drop the token and be turned away. Point them at the sprite route
        // outright instead. `thumb_` is the source storyboard's individual
        // frames, `sprite_` a packed sheet — this route can serve either.
        const base = `${req.protocol}://${req.get('host')}/api/sessions/${sessionId}/thumbnails`;
        const vtt = result.vtt.replace(
            /^((?:sprite|thumb)_\d+\.\w+)(#.*)?$/gm,
            (_m, file: string, frag = '') =>
                `${base}/${file}?token=${encodeURIComponent(token)}${frag}`
        );

        res.set({
            'Content-Type': 'text/vtt',
            // A partial storyboard must not be cached as though it were final —
            // the client is expected to ask again as more of the source is
            // sampled, and a cached copy would freeze the timeline half-drawn.
            'Cache-Control': result.complete
                ? 'private, max-age=300'
                : 'no-store',
            'X-Storyboard-Complete': String(result.complete),
            // The web client is served under COEP credentialless, which refuses
            // cross-origin subresources unless they say they may be embedded.
            // Helmet's default of same-origin would have the browser drop this.
            'Cross-Origin-Resource-Policy': 'cross-origin',
        });
        res.send(vtt);
    }

    /**
     * The storyboard's "not yet" answer: no cues to draw, and an explicit
     * signal to keep polling. Used both while ingest is still probing the
     * source and while sampling has started but produced nothing.
     */
    private sendEmptyStoryboard(res: Response): void {
        res.set({
            'Content-Type': 'text/vtt',
            'Cache-Control': 'no-store',
            'X-Storyboard-Complete': 'false',
            'Cross-Origin-Resource-Policy': 'cross-origin',
        });
        res.send('WEBVTT\n');
    }

    @Get(':sessionId/thumbnails/:filename')
    @SkipAllThrottles()
    @ApiOperation({ summary: 'Get a storyboard sprite sheet for the source' })
    @ApiResponse({ status: 200, description: 'Sprite sheet image.' })
    @ApiResponse({ status: 404, description: 'Sprite not found.' })
    async getPreviewThumbnailSprite(
        @Param('sessionId') sessionId: string,
        @Param('filename') filename: string,
        @Query('token') token: string,
        @Res() res: Response
    ): Promise<void> {
        this.validatePreviewToken(sessionId, token);

        // Only ever the files this service produces: the name is part of a path,
        // so anything else could walk out of the directory.
        const match = filename.match(
            /^(?:sprite|thumb)_\d+\.(webp|jpg|jpeg|png)$/
        );
        if (!match) throw new NotFoundException('Invalid sprite filename');

        const path = join(
            this.thumbnailService.previewDir(sessionId),
            'thumbnails',
            filename
        );
        if (!existsSync(path)) throw new NotFoundException('Sprite not found');

        // `jpg` is not a media type — and the API sends X-Content-Type-Options:
        // nosniff, so the browser will not correct it for us.
        const mediaType = match[1] === 'jpg' ? 'jpeg' : match[1];

        res.set({
            'Content-Type': `image/${mediaType}`,
            'Cache-Control': 'private, max-age=3600',
            'Cross-Origin-Resource-Policy': 'cross-origin',
        });
        createReadStream(path).pipe(res);
    }

    /**
     * A preview FFmpeg cannot make is answered with why, rather than a miss
     * the player would keep asking again.
     */
    private refuseFailedPreview(sessionId: string): void {
        const failure = this.previewService.previewFailure(sessionId);
        if (failure) throw new UnprocessableEntityException(failure);
    }

    private validatePreviewToken(sessionId: string, token: string): void {
        if (!token) {
            throw new UnauthorizedException('Missing token query parameter');
        }
        const session = this.sessionService.getBySessionToken(token);
        if (!session || session.id !== sessionId) {
            throw new UnauthorizedException('Invalid session token');
        }
    }
}
