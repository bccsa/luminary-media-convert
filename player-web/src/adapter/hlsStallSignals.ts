import { Hls } from '@videojs/hlsjs-video';
import type { HlsEngine, HlsErrorData } from './hlsTypes';

/** hls.js error details that mean playback stopped moving and the engine intervened. */
const STALL_DETAILS = new Set<string>([
    Hls.ErrorDetails.BUFFER_STALLED_ERROR,
    Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL,
    Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE,
]);

/** A stall still unbroken after this long is taken to be wedged, and again each time this passes. */
export const WEDGED_AFTER_MS = 10_000;

export interface HlsStallSignalHooks {
    /** Stall state changed. */
    onStalled: (stalled: boolean) => void;
    /** The stall has lasted {@link WEDGED_AFTER_MS}; raised again each time it lasts that long more. */
    onWedged?: () => void;
}

/**
 * Stall detection, as hls.js reports it.
 *
 * hls.js's gap controller nudges a stuck playhead and, after `nudgeMaxRetry` nudges, raises a fatal
 * `BUFFER_STALLED_ERROR`, which reaches the recovery ladder as an ordinary fatal error. With nothing
 * buffered ahead there is no gap to nudge over: segments that fail to load only raise non-fatal
 * errors, and the stall never turns fatal. So a stall that lasts is reported as wedged.
 */
export class HlsStallSignals {
    private engine: HlsEngine | null = null;
    private stalled = false;
    private lastTime = 0;
    private wedgeTimer: ReturnType<typeof setInterval> | null = null;

    constructor(private readonly hooks: HlsStallSignalHooks) {}

    /** Listen on this engine; re-subscribes only when it is a different one. */
    attach(engine: HlsEngine | null): void {
        if (engine === this.engine) return;
        this.detach();
        if (!engine) return;
        this.engine = engine;
        engine.on(Hls.Events.ERROR, this.onError);
    }

    detach(): void {
        this.engine?.off(Hls.Events.ERROR, this.onError);
        this.engine = null;
    }

    /** A playhead sample. Forward movement ends the stall. */
    noteTime(seconds: number): void {
        if (seconds <= this.lastTime) return;
        this.lastTime = seconds;
        this.clear();
    }

    /** A seek moved the playhead without playback having progressed. */
    resetBaseline(seconds: number): void {
        this.lastTime = seconds;
    }

    /** Pause, end, a new source: nothing is stalled. */
    clear(): void {
        this.setStalled(false);
    }

    private readonly onError = (_event: string, data: HlsErrorData): void => {
        if (data.fatal || !STALL_DETAILS.has(data.details)) return;
        this.setStalled(true);
    };

    private setStalled(stalled: boolean): void {
        if (this.stalled === stalled) return;
        this.stalled = stalled;
        if (this.wedgeTimer !== null) clearInterval(this.wedgeTimer);
        this.wedgeTimer = stalled
            ? setInterval(() => this.hooks.onWedged?.(), WEDGED_AFTER_MS)
            : null;
        this.hooks.onStalled(stalled);
    }
}
