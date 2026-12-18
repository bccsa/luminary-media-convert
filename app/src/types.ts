// Re-export probe and encode config types from shared package
export type {
    FormatInfo,
    VideoTrackInfo,
    AudioTrackInfo,
    EncodeConfig,
    VideoRendition,
    AudioGroup,
} from '@luminary-media-converter/encode-config';

// Import + re-export ProbeResult and TrimSegment (both used by SessionStatusResponse below)
import type {
    EncodeConfig,
    ProbeResult,
    TrimSegment,
} from '@luminary-media-converter/encode-config';
export type {
    ProbeResult,
    TrimSegment,
} from '@luminary-media-converter/encode-config';
import type { AngleAccessibility } from '@luminary-media-converter/hls-core';
export type { AngleAccessibility } from '@luminary-media-converter/hls-core';

// --- Session Request/Response Types ---

export interface EncodeStartResponse {
    sessionId: string;
    status: string;
    queuePosition?: number;
}

export type SessionStatus =
    | 'created'
    | 'uploaded'
    | 'uploading'
    | 'queued'
    | 'encoding'
    | 'encrypting'
    | 'uploading_to_s3'
    | 'completed'
    | 'failed';

export type AccelMode = 'cpu' | 'nvidia' | 'apple';
export type SegmentFormat = 'fmp4' | 'mpegts';

/** Mirrors `PipelinePhase` in the API's segment pipeline. */
export type PipelinePhase =
    | 'preparing-cut'
    | 'encoding'
    | 'draining'
    | 'finalising-playlists'
    | 'thumbnails'
    | 'waveform'
    | 'encrypting-playlists'
    | 'uploading-playlists'
    | 'uploading-kept';

export interface PipelineProgress {
    encoding: number;
    encrypting?: number;
    uploading?: number;
    /**
     * The step now running, from the drain onwards. Present only while those
     * steps are, and absent for everything before and after them.
     */
    phase?: PipelinePhase;
}

/**
 * One row of `GET /api/sessions`. Carries the session token, which the status
 * response never does — the list is the only place the UI can pick one up.
 */
export interface SessionSummary {
    sessionId: string;
    title?: string;
    status: SessionStatus;
    progress: number;
    /** Epoch milliseconds. */
    createdAt: number;
    sessionToken: string;
    hlsUrl?: string;
    error?: string;
    /** `edit` for a session on a video already encoded; absent for an encode. */
    mode?: 'edit';
    /** A failed session that was stopped by hand, to continue later. */
    stopped?: boolean;
}

/** An audio track of an existing video: one language and name, in however many groups. */
export interface AudioTrack {
    language: string;
    name: string;
    groups: string[];
    default: boolean;
}

export interface AudioTrackEdit {
    from: { language: string; name: string };
    to: { language: string; name: string };
}

/** Where an audio track being added to an existing video has got to. */
/** Making an existing video's thumbnails again, in an edit session. */
export interface ThumbnailsRegenerateJob {
    state: 'running' | 'done' | 'failed';
    error?: string;
}

export interface AddAudioTrackJob {
    state: 'running' | 'done' | 'failed';
    phase: 'reading' | 'encoding' | 'uploading' | 'saving' | 'done';
    /** 0–100 within the phase. */
    progress: number;
    language: string;
    name: string;
    error?: string;
}

/** A camera angle of an existing video; `id` is empty for a video with a single picture. */
export interface VideoAngle {
    id: string;
    name: string;
    /** The audio language its picture belongs to; empty when it has none. */
    language: string;
    /** The hearing-impaired kind of view it is, when it is one. */
    accessibility?: AngleAccessibility;
    default: boolean;
    /** How many sizes it has. */
    renditions: number;
}

/**
 * A change to one angle: only the fields sent change. An empty `language`
 * takes the angle's language off, and `accessibility: 'none'` its kind.
 */
export interface VideoAngleEdit {
    id: string;
    name?: string;
    language?: string;
    accessibility?: AngleAccessibility | 'none';
}

/** A camera angle being added to the existing video, and how far it has got. */
export interface AddVideoAngleJob {
    state: 'running' | 'done' | 'failed';
    phase: 'reading' | 'encoding' | 'uploading' | 'saving' | 'done';
    /** 0–100 within the phase. */
    progress: number;
    name: string;
    error?: string;
}

/** A file picked to take a new angle from: its video streams. */
export interface VideoSource {
    durationSec: number;
    videoTracks: {
        index: number;
        codec?: string;
        width?: number;
        height?: number;
        frameRate?: number;
        name?: string;
    }[];
}

/** What an edit session's video offers to edit, and the version read. */
/** One language's subtitles in the video's master. */
export interface SubtitleTrack {
    language: string;
    name: string;
    /** Its media playlist, relative to the master. */
    uri: string;
    default: boolean;
}

export interface EncodedMedia {
    tracks: AudioTrack[];
    angles: VideoAngle[];
    subtitles: SubtitleTrack[];
    chapterLanguages: string[];
    etag: string;
    encrypted: boolean;
    /**
     * Public URL of the master revision read or just written. Every save
     * writes a new revision under a new name, so this moves with each one.
     */
    hlsUrl: string;
    /** Its object key. */
    masterPlaylist: string;
    /**
     * On a save's answer only, for a session opened from Luminary CMS: whether
     * the CMS confirmed it stored the new version. `false` means the save
     * landed but the CMS has not caught up yet.
     */
    published?: boolean;
    /** The audio track being added, or the last one. */
    adding?: AddAudioTrackJob;
    /** The angle being added, or the last one. */
    addingAngle?: AddVideoAngleJob;
}

/**
 * What `PUT /api/sessions/:id/chapters` answers. Empty while the video has no
 * published master (chapters saved during the encode); afterwards, the new
 * master revision that names the chapters, as {@link EncodedMedia} has it.
 */
export interface ChaptersSaveResult {
    hlsUrl?: string;
    masterPlaylist?: string;
    etag?: string;
    published?: boolean;
}

/** A file picked to take a new audio track from: its audio streams. */
export interface AudioSource {
    durationSec: number;
    audioTracks: {
        index: number;
        codec?: string;
        channels?: number;
        sampleRate?: number;
        language?: string;
        name?: string;
    }[];
}

export interface SessionStatusResponse {
    sessionId: string;
    status: SessionStatus;
    progress?: number;
    pipelineProgress?: PipelineProgress;
    queuePosition?: number;
    canRetry?: boolean;
    /** A failed encode can continue from what reached storage (POST …/continue). */
    canResume?: boolean;
    /** With canResume: how far into the output it continues from, 0–100. */
    resumeFromPercent?: number;
    /** With canRetry: the settings the failed encode was started with. */
    encodeConfig?: EncodeConfig;
    /** With canRetry: it was stopped by hand, to continue later. */
    stopped?: boolean;
    byteRange?: boolean;
    probeResult?: ProbeResult;
    files?: string[];
    masterPlaylist?: string;
    thumbnailsVtt?: string;
    /** Public URL of the master playlist, known from the moment encoding starts. */
    hlsUrl?: string;
    /** Title supplied by the CMS that opened the session. */
    title?: string;
    /** The CMS document this session's output belongs to. */
    documentId?: string;
    /** `edit` for a session on a video already encoded; absent for an encode. */
    mode?: 'edit';
    error?: string;
    /**
     * Something the encode did differently from what was submitted, on a
     * session that is otherwise fine — today, that a quick cut was not possible
     * for this source and the streams were re-encoded instead.
     */
    fallbackNote?: string;
    encoder?: AccelMode;
    segmentFormat?: SegmentFormat;
    ingestTotalBytes?: number;
    /** Source-storyboard thumbnails sampled so far; grows during ingest-time generation. */
    storyboardThumbCount?: number;
    /** True once the source storyboard is fully sampled and its VTT is final. */
    storyboardComplete?: boolean;
    /** Trim ranges submitted with the encode config, in source-timeline seconds. */
    trimSegments?: TrimSegment[];
    /** Languages of the audio tracks the encode was submitted with. */
    audioLanguages?: string[];
    /**
     * Luminary CMS has not yet stored the version `hlsUrl` names. Saves to the
     * video are refused while it is, after a short wait for the CMS.
     */
    cmsPending?: boolean;
}
