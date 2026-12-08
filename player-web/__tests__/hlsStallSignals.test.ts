import { describe, expect, it, vi } from 'vitest';
import { Hls } from '@videojs/hlsjs-video';
import { HlsStallSignals } from '../src/adapter/hlsStallSignals';
import { fakeEngine } from './helpers';
import type { HlsEngine } from '../src/adapter/hlsTypes';

const ERROR = Hls.Events.ERROR;
const asEngine = (e: ReturnType<typeof fakeEngine>) => e as unknown as HlsEngine;

function setup() {
    const onStalled = vi.fn();
    const onWedged = vi.fn();
    const signals = new HlsStallSignals({ onStalled, onWedged });
    const engine = fakeEngine();
    signals.attach(asEngine(engine));
    return { signals, engine, onStalled, onWedged };
}

describe('HlsStallSignals', () => {
    it.each([
        Hls.ErrorDetails.BUFFER_STALLED_ERROR,
        Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL,
        Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE,
    ])('reports a stall on %s', (details) => {
        const { engine, onStalled } = setup();
        engine.emit(ERROR, { fatal: false, details });
        expect(onStalled).toHaveBeenCalledWith(true);
    });

    it('leaves fatal errors to the recovery ladder', () => {
        const { engine, onStalled } = setup();
        engine.emit(ERROR, { fatal: true, details: Hls.ErrorDetails.BUFFER_STALLED_ERROR });
        expect(onStalled).not.toHaveBeenCalled();
    });

    it('ignores errors that are not stalls', () => {
        const { engine, onStalled } = setup();
        engine.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.FRAG_LOAD_ERROR });
        expect(onStalled).not.toHaveBeenCalled();
    });

    it('says so once however many nudges follow', () => {
        const { engine, onStalled } = setup();
        for (let i = 0; i < 3; i++) engine.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL });
        expect(onStalled).toHaveBeenCalledTimes(1);
    });

    it('ends the stall when the playhead moves forward, and only forward', () => {
        const { signals, engine, onStalled } = setup();
        signals.resetBaseline(10);
        engine.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.BUFFER_STALLED_ERROR });
        signals.noteTime(9);
        expect(onStalled).toHaveBeenLastCalledWith(true);
        signals.noteTime(10.5);
        expect(onStalled).toHaveBeenLastCalledWith(false);
    });

    it('moves to a new engine without keeping the old one\'s subscription', () => {
        const { signals, engine, onStalled } = setup();
        const next = fakeEngine();
        signals.attach(asEngine(next));
        engine.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.BUFFER_STALLED_ERROR });
        expect(onStalled).not.toHaveBeenCalled();
        next.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.BUFFER_STALLED_ERROR });
        expect(onStalled).toHaveBeenCalledWith(true);
    });

    it('subscribes once for the same engine', () => {
        const { signals, engine } = setup();
        signals.attach(asEngine(engine));
        expect(engine.handlers.get(ERROR)?.size).toBe(1);
    });

    it('stops listening once detached', () => {
        const { signals, engine, onStalled } = setup();
        signals.detach();
        engine.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.BUFFER_STALLED_ERROR });
        expect(onStalled).not.toHaveBeenCalled();
    });

    describe('a stall that lasts', () => {
        const stall = (engine: ReturnType<typeof fakeEngine>) =>
            engine.emit(ERROR, { fatal: false, details: Hls.ErrorDetails.BUFFER_STALLED_ERROR });

        it('is called wedged after 10 s, and again every 10 s it lasts', () => {
            vi.useFakeTimers();
            const { engine, onWedged } = setup();
            stall(engine);
            vi.advanceTimersByTime(9_900);
            expect(onWedged).not.toHaveBeenCalled();
            vi.advanceTimersByTime(100);
            expect(onWedged).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(10_000);
            expect(onWedged).toHaveBeenCalledTimes(2);
            vi.useRealTimers();
        });

        it('is not wedged once the playhead moves', () => {
            vi.useFakeTimers();
            const { signals, engine, onWedged } = setup();
            stall(engine);
            vi.advanceTimersByTime(5_000);
            signals.noteTime(1);
            vi.advanceTimersByTime(30_000);
            expect(onWedged).not.toHaveBeenCalled();
            vi.useRealTimers();
        });

        it('is not wedged after a pause or a new source', () => {
            vi.useFakeTimers();
            const { signals, engine, onWedged } = setup();
            stall(engine);
            signals.clear();
            vi.advanceTimersByTime(30_000);
            expect(onWedged).not.toHaveBeenCalled();
            vi.useRealTimers();
        });

        it('is counted from its start, not from each nudge', () => {
            vi.useFakeTimers();
            const { engine, onWedged } = setup();
            stall(engine);
            vi.advanceTimersByTime(6_000);
            stall(engine);
            vi.advanceTimersByTime(4_000);
            expect(onWedged).toHaveBeenCalledTimes(1);
            vi.useRealTimers();
        });
    });
});
