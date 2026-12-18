import { Injectable } from '@nestjs/common';
import { Subject, Observable } from 'rxjs';
import { filter, takeUntil } from 'rxjs/operators';
import type { PipelineProgress } from './segment-pipeline.service.js';

export interface SessionEvent {
    sessionId: string;
    status: string;
    progress?: number;
    pipelineProgress?: PipelineProgress;
    queuePosition?: number;
    error?: string;
    /**
     * Something the encode did differently from what was asked — today, that a
     * quick cut fell back to a full re-encode. Travels with every event the way
     * `error` does, so a client that joined the stream late still sees it.
     */
    fallbackNote?: string;
    files?: string[];
    masterPlaylist?: string;
    thumbnailsVtt?: string;
    // No encryptionKeyHex: the key is fetched from
    // GET /api/sessions/:sessionId/key, masked, rather than broadcast on every
    // frame of a stream that ends up in logs and consoles.
    /**
     * Where the output will be playable from. Present from the moment encoding
     * starts — the destination key is settled long before the first segment
     * exists, and the CMS wants to store the URL alongside the key it is handed
     * in the same event.
     */
    hlsUrl?: string;
    /**
     * The CMS has not yet confirmed it stored `hlsUrl`: its document still
     * names an older master. Further edits are refused until it does.
     */
    cmsPending?: boolean;
    segmentFormat?: string;
    encoder?: string;
    probeResult?: unknown;
    ingestTotalBytes?: number;
    /**
     * Count of source-storyboard thumbnails sampled so far. Grows while the
     * ingest-time generation pass runs, and is what tells a client watching the
     * trim timeline that there is more storyboard to fetch.
     */
    storyboardThumbCount?: number;
    /**
     * True once the storyboard's final VTT is written. Its own flag because the
     * last in-progress report usually already carries the full count, and a
     * repeated number is not a change a client watcher can react to.
     */
    storyboardComplete?: boolean;
}

@Injectable()
export class SessionEventsService {
    private readonly subject = new Subject<SessionEvent>();
    private readonly ended = new Subject<string>();

    emit(event: SessionEvent): void {
        this.subject.next(event);
    }

    /**
     * Close every stream following this session. A deleted session sends
     * nothing more, and a stream left open keeps its watcher on the last
     * event it had.
     */
    end(sessionId: string): void {
        this.ended.next(sessionId);
    }

    forSession(sessionId: string): Observable<SessionEvent> {
        return this.subject.asObservable().pipe(
            filter((e) => e.sessionId === sessionId),
            takeUntil(this.ended.pipe(filter((id) => id === sessionId)))
        );
    }
}
