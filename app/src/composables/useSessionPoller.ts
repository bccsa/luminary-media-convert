import { computed, ref, readonly, onUnmounted } from 'vue';
import { getSessionStatus, subscribeSessionEvents } from '../api';
import type { AccelMode, EncodeConfig, PipelineProgress, SegmentFormat, SessionStatus, SessionStatusResponse, TrimSegment } from '../types';
import { errorMessage } from '../utils/errors';

const TERMINAL_STATUSES: SessionStatus[] = ['completed', 'failed'];
const FALLBACK_POLL_INTERVAL_MS = 5000;

// Status ordering for conflict resolution — higher index = later in pipeline
const STATUS_ORDER: Record<string, number> = {
    created: 0,
    uploading: 1,
    uploaded: 2,
    queued: 3,
    encoding: 4,
    encrypting: 5,
    uploading_to_s3: 6,
    completed: 7,
    failed: 7,
};

export function useSessionPoller() {
    const status = ref<SessionStatus | null>(null);
    const progress = ref<number | undefined>();
    const pipelineProgress = ref<PipelineProgress | undefined>();
    const queuePosition = ref<number | undefined>();
    const canRetry = ref<boolean | undefined>();
    const canResume = ref<boolean | undefined>();
    const resumeFromPercent = ref<number | undefined>();
    const retryConfig = ref<EncodeConfig | undefined>();
    const stopped = ref<boolean | undefined>();
    const files = ref<string[] | undefined>();
    const masterPlaylist = ref<string | undefined>();
    const error = ref<string | undefined>();
    /**
     * A note about work the encode did differently from what was asked, on a
     * session that is otherwise fine. Carried through rather than overwritten
     * by the events that follow it: it is set once, mid-encode, and still has
     * to be readable on the finished session.
     */
    const fallbackNote = ref<string | undefined>();
    const encoder = ref<AccelMode | undefined>();
    const segmentFormat = ref<SegmentFormat | undefined>();
    const thumbnailsVtt = ref<string | undefined>();
    const ingestTotalBytes = ref<number | undefined>();
    const storyboardThumbCount = ref<number | undefined>();
    const storyboardComplete = ref<boolean | undefined>();
    const trimSegments = ref<TrimSegment[] | undefined>();
    const audioLanguages = ref<string[] | undefined>();
    const hlsUrl = ref<string | undefined>();
    const polling = ref(false);

    let eventSource: EventSource | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;

    function applyUpdate(data: SessionStatusResponse, force = false) {
        if (
            !force &&
            status.value &&
            (STATUS_ORDER[data.status] ?? 0) < (STATUS_ORDER[status.value] ?? 0)
        ) {
            return;
        }

        status.value = data.status;
        progress.value = data.progress;
        pipelineProgress.value = data.pipelineProgress;
        queuePosition.value = data.queuePosition;
        canRetry.value = data.canRetry;
        canResume.value = data.canResume;
        resumeFromPercent.value = data.resumeFromPercent;
        retryConfig.value = data.encodeConfig;
        stopped.value = data.stopped;
        files.value = data.files;
        masterPlaylist.value = data.masterPlaylist;
        error.value = data.error;
        if (data.fallbackNote != null) fallbackNote.value = data.fallbackNote;
        encoder.value = data.encoder;
        segmentFormat.value = data.segmentFormat;
        thumbnailsVtt.value = data.thumbnailsVtt;
        // Carry through the ingest total — once the URL probe reports it,
        // it remains valid for the duration of the upload phase, so don't
        // clear it on subsequent events that omit the field.
        if (data.ingestTotalBytes != null) {
            ingestTotalBytes.value = data.ingestTotalBytes;
        }
        // Same carry-through for the storyboard count: it only ever grows while
        // the source is sampled, and an encode-progress event that omits it is
        // not saying the frames went away. The completion flag travels with it —
        // it exists because the final report usually repeats the last count,
        // which a watcher on the count alone cannot see.
        if (data.storyboardThumbCount != null) {
            storyboardThumbCount.value = data.storyboardThumbCount;
            storyboardComplete.value = data.storyboardComplete;
        }
        // Submitted trim ranges and audio languages are config, not progress: once reported they hold
        // for the rest of the session, so don't clear them on events that omit them.
        if (data.trimSegments?.length) {
            trimSegments.value = data.trimSegments;
        }
        if (data.audioLanguages?.length) {
            audioLanguages.value = data.audioLanguages;
        }
        // The playback URL is known once encoding starts. It moves only when a
        // save to the finished video writes a new master revision; progress
        // events that omit it are not saying it went away.
        if (data.hlsUrl) {
            hlsUrl.value = data.hlsUrl;
        }
    }

    function stop() {
        eventSource?.close();
        eventSource = null;
        if (fallbackTimer) {
            clearInterval(fallbackTimer);
            fallbackTimer = null;
        }
        polling.value = false;
    }

    function start(sessionId: string, sessionToken: string) {
        stop();

        status.value = null;
        progress.value = undefined;
        pipelineProgress.value = undefined;
        queuePosition.value = undefined;
        canRetry.value = undefined;
        canResume.value = undefined;
        resumeFromPercent.value = undefined;
        retryConfig.value = undefined;
        stopped.value = undefined;
        files.value = undefined;
        masterPlaylist.value = undefined;
        error.value = undefined;
        encoder.value = undefined;
        segmentFormat.value = undefined;
        thumbnailsVtt.value = undefined;
        ingestTotalBytes.value = undefined;
        storyboardThumbCount.value = undefined;
        storyboardComplete.value = undefined;
        trimSegments.value = undefined;
        audioLanguages.value = undefined;
        hlsUrl.value = undefined;

        polling.value = true;

        getSessionStatus(sessionId, sessionToken)
            .then((data) => {
                applyUpdate(data);
                if (TERMINAL_STATUSES.includes(data.status)) {
                    stop();
                }
            })
            .catch((e) => {
                error.value = errorMessage(e);
            });

        eventSource = subscribeSessionEvents(
            sessionId,
            sessionToken,
            (event) => {
                applyUpdate(event);
                if (TERMINAL_STATUSES.includes(event.status)) {
                    getSessionStatus(sessionId, sessionToken)
                        .then(applyUpdate)
                        .catch(() => {})
                        .finally(() => stop());
                }
            },
            () => {
                if (!polling.value) return;
                eventSource?.close();
                eventSource = null;

                if (!fallbackTimer) {
                    fallbackTimer = setInterval(async () => {
                        try {
                            const data = await getSessionStatus(
                                sessionId,
                                sessionToken,
                            );
                            applyUpdate(data);
                            if (TERMINAL_STATUSES.includes(data.status)) {
                                stop();
                            }
                        } catch (e) {
                            error.value = errorMessage(e);
                            stop();
                        }
                    }, FALLBACK_POLL_INTERVAL_MS);
                }
            },
        );
    }

    /**
     * Take in a status read elsewhere. The stream ends at `completed`, but a
     * finished video's master still moves on with every save to it, and the
     * view reads the session again to follow it. Fed through here, the new
     * `hlsUrl`, `masterPlaylist` and `thumbnailsVtt` replace the ones the
     * stream last delivered rather than sitting behind them.
     */
    function apply(data: SessionStatusResponse) {
        applyUpdate(data);
    }

    onUnmounted(stop);

    return {
        status: readonly(status),
        progress: readonly(progress),
        pipelineProgress: readonly(pipelineProgress),
        queuePosition: readonly(queuePosition),
        canRetry: readonly(canRetry),
        canResume: readonly(canResume),
        resumeFromPercent: readonly(resumeFromPercent),
        /** With canRetry: the settings the failed encode was started with. */
        retryConfig: computed(() => retryConfig.value),
        /** With canRetry: it was stopped by hand, not failed. */
        stopped: readonly(stopped),
        files: readonly(files),
        masterPlaylist: readonly(masterPlaylist),
        error: readonly(error),
        fallbackNote: readonly(fallbackNote),
        encoder: readonly(encoder),
        segmentFormat: readonly(segmentFormat),
        thumbnailsVtt: readonly(thumbnailsVtt),
        ingestTotalBytes: readonly(ingestTotalBytes),
        storyboardThumbCount: readonly(storyboardThumbCount),
        storyboardComplete: readonly(storyboardComplete),
        trimSegments: readonly(trimSegments),
        audioLanguages: readonly(audioLanguages),
        hlsUrl: readonly(hlsUrl),
        polling: readonly(polling),
        start,
        stop,
        apply,
    };
}
