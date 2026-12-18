import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';
import { ProbeResultDto } from './probe-result.dto.js';
import { EncodeConfigDto } from './encode-config.dto.js';
import type { PipelinePhase } from '../services/segment-pipeline.service.js';

export class SessionResponseDto {
    @ApiProperty({
        description: 'Unique session identifier.',
        example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    })
    @Expose()
    sessionId: string;

    @ApiProperty({
        description:
            'Bearer token to authenticate session requests (ingestion, polling, preview). Send as "Authorization: Bearer <token>".',
        example: 'sess_f8e7d6c5b4a3291087654321',
    })
    @Expose()
    sessionToken: string;
}

export class EncodeStartResponseDto {
    @ApiProperty({
        description: 'Session identifier.',
        example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    })
    @Expose()
    sessionId: string;

    @ApiProperty({
        description: 'Current session status.',
        example: 'queued',
    })
    @Expose()
    status: string;

    @ApiPropertyOptional({
        description: 'Position in the encoding queue (1-based).',
        example: 1,
    })
    @Expose()
    queuePosition?: number;
}

/**
 * One row of the local session list.
 *
 * Carries the session token, which the status response never does: this
 * endpoint is master-key-only and exists for the local UI, which needs a
 * per-session credential for the preview and waveform routes without having to
 * remember one from whenever the session was created.
 */
export class SessionSummaryDto {
    @ApiProperty({ description: 'Session identifier.' })
    @Expose()
    sessionId: string;

    @ApiPropertyOptional({
        description: 'Title supplied when the session was created.',
    })
    @Expose()
    title?: string;

    @ApiProperty({
        description: 'Current session status.',
        example: 'encoding',
    })
    @Expose()
    status: string;

    @ApiProperty({ description: 'Progress percentage (0-100).', example: 42 })
    @Expose()
    progress: number;

    @ApiProperty({
        description: 'Creation time, epoch milliseconds.',
        example: 1770000000000,
    })
    @Expose()
    createdAt: number;

    @ApiProperty({
        description: 'Bearer token for the session-scoped endpoints.',
        example: 'sess_f8e7d6c5b4a3291087654321',
    })
    @Expose()
    sessionToken: string;

    @ApiPropertyOptional({
        description: 'Public playback URL, once encoding has started.',
    })
    @Expose()
    hlsUrl?: string;

    @ApiPropertyOptional({
        description: 'Failure message, when status is "failed".',
    })
    @Expose()
    error?: string;

    @ApiPropertyOptional({
        description:
            "'edit' for a session that edits an existing video; absent for an encode.",
        enum: ['edit'],
    })
    @Expose()
    mode?: 'edit';

    @ApiPropertyOptional({
        description:
            'A failed session that was stopped by hand, to continue later.',
        example: true,
    })
    @Expose()
    stopped?: boolean;
}

export class SessionStatusDto {
    @ApiProperty({
        description: 'Session identifier.',
        example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    })
    @Expose()
    sessionId: string;

    @ApiProperty({
        description: 'Current session status.',
        enum: [
            'created',
            'uploaded',
            'uploading',
            'queued',
            'encoding',
            'encrypting',
            'uploading_to_s3',
            'completed',
            'failed',
        ],
        example: 'encoding',
    })
    @Expose()
    status: string;

    @ApiPropertyOptional({
        description:
            'Encoding progress as a percentage (0-100). Present when status is "encoding".',
        example: 45.5,
    })
    @Expose()
    progress?: number;

    @ApiPropertyOptional({
        description:
            'Detailed pipeline progress with separate encoding, encrypting, and uploading indicators. ' +
            'Present when status is "encoding" or "uploading_to_s3". ' +
            '"phase" identifies a step the encoding bar cannot show: preparing-cut ' +
            '(a quick cut scanning keyframes before its first job), or one running after ' +
            'the segment pipeline drains — draining, finalising-playlists, thumbnails, waveform, encrypting-playlists, ' +
            'uploading-playlists — most of which report no percentage of their own. ' +
            'It is an identifier, not a sentence: the client owns the wording, and one it ' +
            'does not recognise renders nothing.',
        example: {
            encoding: 100,
            encrypting: 100,
            uploading: 40,
            phase: 'uploading-playlists',
        },
    })
    @Expose()
    pipelineProgress?: {
        encoding: number;
        encrypting?: number;
        uploading?: number;
        phase?: PipelinePhase;
    };

    @ApiPropertyOptional({
        description:
            'Position in the encoding queue (1-based). Present when status is "queued".',
        example: 2,
    })
    @Expose()
    queuePosition?: number;

    @ApiPropertyOptional({
        description:
            'The encode can be run again without re-uploading. Present when status is ' +
            '"failed" and the uploaded source is still on the encoder. A failure is ' +
            'usually transient — a full disk, a stalled upload, a restart — and leaves ' +
            'the source untouched.',
        example: true,
    })
    @Expose()
    canRetry?: boolean;

    @ApiPropertyOptional({
        description:
            'Present and true when a failed encode can continue from what already ' +
            'reached storage, with the settings it was started with ' +
            '(POST /api/sessions/{id}/continue), rather than start over.',
        example: true,
    })
    @Expose()
    canResume?: boolean;

    @ApiPropertyOptional({
        description:
            'With canRetry: the encode was stopped by hand rather than failing.',
        example: true,
    })
    @Expose()
    stopped?: boolean;

    @ApiPropertyOptional({
        description:
            'With canResume: how far into the output the encode continues from, 0–100.',
        example: 47,
    })
    @Expose()
    resumeFromPercent?: number;

    @ApiPropertyOptional({
        description:
            'With canRetry: the settings the failed encode was started with, so a ' +
            'client can offer to run the same encode again.',
        type: EncodeConfigDto,
    })
    @Type(() => EncodeConfigDto)
    @Expose()
    encodeConfig?: EncodeConfigDto;

    @ApiPropertyOptional({
        description:
            'Whether the output will use byte-range HLS. Set at session creation ' +
            'and not editable afterwards, so this response is the only way for the ' +
            'client to learn it rather than assuming the API default.',
        example: true,
    })
    @Expose()
    byteRange?: boolean;

    @ApiPropertyOptional({
        description:
            'Probe results from the uploaded file. Present when status is "uploaded".',
        type: ProbeResultDto,
    })
    @Type(() => ProbeResultDto)
    @Expose()
    probeResult?: ProbeResultDto;

    @ApiPropertyOptional({
        description:
            'List of S3 object keys for all uploaded files. Present when status is "completed".',
        example: [
            'videos/project-1/master.m3u8',
            'videos/project-1/stream_1080p_1920x1080/playlist.m3u8',
            'videos/project-1/stream_1080p_1920x1080/init.mp4',
            'videos/project-1/stream_1080p_1920x1080/segment_000.m4s',
        ],
    })
    @Expose()
    files?: string[];

    @ApiPropertyOptional({
        description:
            'S3 object key of the master HLS playlist. Present when status is "completed".',
        example: 'videos/project-1/master.m3u8',
    })
    @Expose()
    masterPlaylist?: string;

    @ApiPropertyOptional({
        description:
            'S3 object key of the WebVTT thumbnails file. Present when status is "completed" and thumbnails were generated.',
        example: 'videos/project-1/thumbnails/thumbnails.vtt',
    })
    @Expose()
    thumbnailsVtt?: string;

    // The AES-128 key is deliberately absent here. Carrying it on every status read
    // and SSE frame would put it in logs, proxies and screenshots for the life of the
    // session. Fetch it from GET /api/sessions/:sessionId/key — see
    // SessionKeyResponseDto.

    @ApiPropertyOptional({
        description:
            'Public URL of the master playlist, built from the caller-supplied ' +
            "publicBaseUrl and the session's object key. Present from the moment " +
            'encoding starts, for sessions created with a publicBaseUrl.',
        example: 'https://cdn.example.com/media/a1b2c3d4/master.m3u8',
    })
    @Expose()
    hlsUrl?: string;

    @ApiPropertyOptional({
        description: 'Title supplied by the caller that opened the session.',
        example: 'Episode 12 — The Long Way Round',
    })
    @Expose()
    title?: string;

    @ApiPropertyOptional({
        description: "The CMS document this session's output belongs to.",
        example: 'post_01HTZ8Y0J4',
    })
    @Expose()
    documentId?: string;

    @ApiPropertyOptional({
        description: 'Error message. Present when status is "failed".',
        example: 'FFmpeg exited with code 1: Invalid input file',
    })
    @Expose()
    error?: string;

    @ApiPropertyOptional({
        description:
            'Something the encode had to do differently from what was submitted, ' +
            'on a session that is otherwise fine. Today only the quick-cut fallback: ' +
            'a source whose keyframe geometry does not support a smart cut is ' +
            're-encoded rather than failed.',
        example:
            'Quick cut was not possible for this source (Kept range 1.000–1.040s ' +
            'is only 40 ms long, too short to cut on stream stream_720p_1280x720 ' +
            '(at least 500 ms is needed)); the streams were re-encoded instead.',
    })
    @Expose()
    fallbackNote?: string;

    @ApiPropertyOptional({
        description:
            'Hardware acceleration mode used by the server for video encoding.',
        enum: ['cpu', 'nvidia', 'apple', 'intel'],
        example: 'cpu',
    })
    @Expose()
    encoder?: string;

    @ApiPropertyOptional({
        description:
            'HLS segment format of the output. Always "fmp4" for a new encode: a source ' +
            'whose streams do not start together is aligned with an input seek rather ' +
            'than escaped into MPEG-TS, so the output container is no longer a property ' +
            'of the input. "mpegts" appears only on a session restored from before that ' +
            'change, which has to report what it actually produced.',
        enum: ['fmp4', 'mpegts'],
        example: 'fmp4',
    })
    @Expose()
    segmentFormat?: string;

    @ApiPropertyOptional({
        description:
            'Total bytes for the source being ingested. Present during URL ingestion ' +
            'when the source server reported a Content-Length.',
        example: 524288000,
    })
    @Expose()
    ingestTotalBytes?: number;

    @ApiPropertyOptional({
        description:
            'Thumbnails sampled so far for the source storyboard. Grows while the ' +
            'ingest-time sampling pass runs; the client refetches the storyboard VTT ' +
            'when this grows, rather than polling blindly for more frames.',
        example: 120,
    })
    @Expose()
    storyboardThumbCount?: number;

    @ApiPropertyOptional({
        description:
            'True once the source storyboard is fully sampled and its VTT is final. ' +
            'A separate flag because the last in-progress report usually already ' +
            'carries the full thumbnail count.',
        example: true,
    })
    @Expose()
    storyboardComplete?: boolean;

    @ApiPropertyOptional({
        description:
            'Trim ranges submitted with the encode config, in source-timeline seconds. ' +
            'Present once encoding has been requested and the config specified trimming. ' +
            'Clients use these to render the output timeline (duration, waveform) rather ' +
            'than the source timeline, including after a page reload.',
        example: [
            { inSec: 10, outSec: 20 },
            { inSec: 40, outSec: 50 },
        ],
    })
    @Expose()
    trimSegments?: { inSec: number; outSec: number }[];

    @ApiPropertyOptional({
        description:
            'Languages of the audio tracks the encode was submitted with, each once, in ' +
            'config order. Present once encoding has been requested with languages set.',
        example: ['en', 'fr'],
        type: [String],
    })
    @Expose()
    audioLanguages?: string[];

    @ApiPropertyOptional({
        description:
            "'edit' for a session that edits an existing video; absent for an encode.",
        enum: ['edit'],
    })
    @Expose()
    mode?: 'edit';

    @ApiPropertyOptional({
        description:
            'True while the CMS has not confirmed it stored hlsUrl: the post still names an ' +
            'older master, and edits are refused (CMS_NOT_ACKNOWLEDGED) until it does.',
    })
    @Expose()
    cmsPending?: boolean;
}

/**
 * The session's AES-128 key, masked.
 *
 * Masking is an obscurity measure, not a security one, and the formula is
 * published here on purpose — see {@link maskKeyHex}. Its whole job is to keep
 * raw keys out of status payloads and the logs that copy them.
 */
export class SessionKeyResponseDto {
    @ApiProperty({
        description:
            'Hex-encoded AES-128 session key, XOR-masked. Unmask with:\n\n' +
            '    mask = SHA-256(sessionId)[0..15]\n' +
            '    key  = maskedKey XOR mask\n\n' +
            'XOR is its own inverse, so the same operation masks and unmasks. ' +
            'This is obscurity, not DRM: it keeps the raw key out of status ' +
            'responses, SSE frames and the logs that copy them, and nothing ' +
            'more — any client able to play the media can recover the key.',
        example: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
    })
    @Expose()
    maskedKeyHex: string;
}
