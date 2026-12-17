// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nextTick, watch } from 'vue';
import { useChapters, readChaptersVtt, clearChapterDraftForSession } from './useChapters';
import { exportChaptersVtt } from '../components/segment-editor';

const STORAGE_PREFIX = 'luminary_chapters_';
/** Where an English draft of session sess-1 is kept. */
const EN_DRAFT = STORAGE_PREFIX + 'sess-1:en';

function flushMicrotasks() {
    return new Promise<void>((r) => queueMicrotask(r));
}

describe('useChapters', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    function setup(opts: Parameters<typeof useChapters>[0] = { getSessionToken: async () => 'token' }) {
        return useChapters({
            autosaveMs: 50,
            ...opts,
        });
    }

    describe('load', () => {
        it('starts with an empty list when neither local nor remote has data', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });

            await c.load('sess-1');

            expect(c.segments.value).toEqual([]);
            expect(c.isDirty.value).toBe(false);
            expect(c.isLoaded.value).toBe(true);
            expect(fetchRemote).toHaveBeenCalledWith('sess-1', 'en', 'tok');
        });

        it('parses the server VTT when present and stays clean', async () => {
            const fetchRemote = vi.fn().mockResolvedValue({
                vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nIntro\n',
            });
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });

            await c.load('sess-1');

            expect(c.segments.value).toHaveLength(1);
            expect(c.segments.value[0].label).toBe('Intro');
            expect(c.isDirty.value).toBe(false);
        });

        it('prefers localStorage over the server when both exist (dirty)', async () => {
            localStorage.setItem(
                STORAGE_PREFIX + 'sess-1',
                JSON.stringify({
                    lang: 'en',
                    segments: [{ id: 'a', inSec: 0, outSec: 10, label: 'Local' }],
                    updatedAt: '2026-04-25T00:00:00Z',
                }),
            );
            const fetchRemote = vi.fn().mockResolvedValue({
                vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nServer\n',
            });
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });

            await c.load('sess-1');

            expect(c.segments.value[0].label).toBe('Local');
            expect(c.isDirty.value).toBe(true);
            expect(fetchRemote).not.toHaveBeenCalled();
        });

        it('surfaces a load error when the server call throws', async () => {
            const fetchRemote = vi.fn().mockRejectedValue(new Error('boom'));
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });

            await c.load('sess-1');

            expect(c.segments.value).toEqual([]);
            expect(c.loadError.value).toBe('boom');
            expect(c.isLoaded.value).toBe(true);
        });

        it('ignores corrupt localStorage entries', async () => {
            localStorage.setItem(STORAGE_PREFIX + 'sess-1', 'not-json');
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });

            await c.load('sess-1');

            expect(fetchRemote).toHaveBeenCalled();
            expect(c.isDirty.value).toBe(false);
        });

        it('sets loadedSessionId to the session that was loaded', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-a');
            expect(c.loadedSessionId.value).toBe('sess-a');
        });

        it('does not apply results when unload races an in-flight remote load', async () => {
            let resolveRemote!: (v: { vtt: string } | null) => void;
            const remotePromise = new Promise<{ vtt: string } | null>((r) => {
                resolveRemote = r;
            });
            const fetchRemote = vi.fn().mockReturnValue(remotePromise);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            const p = c.load('sess-old');
            c.unload();
            resolveRemote({
                vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nStale\n',
            });
            await p;
            expect(c.segments.value).toEqual([]);
            expect(c.isLoaded.value).toBe(false);
            expect(c.loadedSessionId.value).toBeNull();
        });
    });

    describe('autosave', () => {
        it('writes segments to localStorage after the debounce window', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-1');
            await flushMicrotasks();

            c.segments.value = [{ id: 'a', inSec: 0, outSec: 10, label: 'A' }];
            await nextTick();

            // Before the debounce timer fires, nothing in storage yet but dirty=true.
            expect(c.isDirty.value).toBe(true);
            expect(localStorage.getItem(EN_DRAFT)).toBeNull();

            vi.advanceTimersByTime(60);

            const stored = localStorage.getItem(EN_DRAFT);
            expect(stored).toBeTruthy();
            const parsed = JSON.parse(stored!);
            expect(parsed.lang).toBe('en');
            expect(parsed.segments[0].label).toBe('A');
        });

        it('coalesces multiple rapid edits into a single localStorage write', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-1');
            await flushMicrotasks();
            const setSpy = vi.spyOn(Storage.prototype, 'setItem');

            c.segments.value = [{ id: 'a', inSec: 0, outSec: 5 }];
            await nextTick();
            vi.advanceTimersByTime(20);
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 10 }];
            await nextTick();
            vi.advanceTimersByTime(20);
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 15 }];
            await nextTick();
            vi.advanceTimersByTime(60);

            expect(setSpy).toHaveBeenCalledTimes(1);
            setSpy.mockRestore();
        });

        it('does not autosave during the initial load', async () => {
            const fetchRemote = vi.fn().mockResolvedValue({
                vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nA\n',
            });
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-1');

            vi.advanceTimersByTime(200);

            expect(localStorage.getItem(EN_DRAFT)).toBeNull();
            expect(c.isDirty.value).toBe(false);
        });
    });

    describe('saveRemote', () => {
        it('uploads the compiled VTT, clears the dirty flag, and removes localStorage', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const saveRemoteImpl = vi.fn().mockResolvedValue(undefined);
            const c = setup({
                getSessionToken: async () => 'tok',
                fetchRemote,
                saveRemoteImpl,
            });
            await c.load('sess-1');
            await flushMicrotasks();
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 10, label: 'A' }];
            await nextTick();
            vi.advanceTimersByTime(60);
            expect(localStorage.getItem(EN_DRAFT)).toBeTruthy();

            await c.saveRemote();

            const expectedVtt = exportChaptersVtt(c.segments.value);
            expect(saveRemoteImpl).toHaveBeenCalledWith('sess-1', 'en', expectedVtt, 'tok');
            expect(c.isDirty.value).toBe(false);
            expect(c.lastSavedAt.value).toBeInstanceOf(Date);
            expect(localStorage.getItem(EN_DRAFT)).toBeNull();
        });

        it('leaves no draft behind when saved before the autosave ran', async () => {
            const c = setup({
                getSessionToken: async () => 'tok',
                fetchRemote: vi.fn().mockResolvedValue(null),
                saveRemoteImpl: vi.fn().mockResolvedValue(undefined),
            });
            await c.load('sess-1');
            await flushMicrotasks();
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 10, label: 'A' }];
            await nextTick();

            await c.saveRemote();
            vi.advanceTimersByTime(200);

            expect(localStorage.getItem(EN_DRAFT)).toBeNull();
            expect(c.isDirty.value).toBe(false);
        });

        it('keeps the dirty state when the upload fails', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const saveRemoteImpl = vi.fn().mockRejectedValue(new Error('500'));
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote, saveRemoteImpl });
            await c.load('sess-1');
            await flushMicrotasks();
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 10 }];
            await nextTick();

            await expect(c.saveRemote()).rejects.toThrow('500');
            expect(c.isDirty.value).toBe(true);
            expect(c.isSaving.value).toBe(false);
        });
    });

    describe('discardLocal', () => {
        it('clears local storage and reloads from the server', async () => {
            localStorage.setItem(
                STORAGE_PREFIX + 'sess-1',
                JSON.stringify({
                    lang: 'en',
                    segments: [{ id: 'a', inSec: 0, outSec: 5, label: 'Local' }],
                    updatedAt: '2026-04-25T00:00:00Z',
                }),
            );
            const fetchRemote = vi.fn().mockResolvedValue({
                vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nServer\n',
            });
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-1');
            expect(c.isDirty.value).toBe(true);

            await c.discardLocal();

            expect(localStorage.getItem(STORAGE_PREFIX + 'sess-1')).toBeNull();
            expect(c.isDirty.value).toBe(false);
            expect(c.segments.value[0].label).toBe('Server');
        });
    });

    describe('switchLanguage', () => {
        const vttOf = (label: string) => ({ vtt: `WEBVTT\n\n00:00:00.000 --> 00:00:30.000\n${label}\n` });

        it('reads and saves the chapters of the language switched to', async () => {
            const fetchRemote = vi.fn(async (_id: string, lang: string) => vttOf(`Chapter ${lang}`));
            const saveRemoteImpl = vi.fn().mockResolvedValue(undefined);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote, saveRemoteImpl });
            await c.load('sess-1');
            await flushMicrotasks();

            await c.switchLanguage('fr');
            await flushMicrotasks();

            expect(c.lang.value).toBe('fr');
            expect(fetchRemote).toHaveBeenLastCalledWith('sess-1', 'fr', 'tok');
            expect(c.segments.value[0]!.label).toBe('Chapter fr');
            expect(c.isDirty.value).toBe(false);
            expect(c.isLoaded.value).toBe(true);

            await c.saveRemote();
            expect(saveRemoteImpl).toHaveBeenCalledWith('sess-1', 'fr', expect.any(String), 'tok');
        });

        it('keeps unsaved edits as the draft of the language left', async () => {
            const fetchRemote = vi.fn(async (_id: string, lang: string) => vttOf(`Chapter ${lang}`));
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-1');
            await flushMicrotasks();
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 10, label: 'Edited' }];
            await nextTick();

            // Before the autosave window ends.
            await c.switchLanguage('fr');
            await flushMicrotasks();
            await nextTick();
            vi.advanceTimersByTime(200);

            expect(JSON.parse(localStorage.getItem(EN_DRAFT)!).segments[0].label).toBe('Edited');
            expect(localStorage.getItem(STORAGE_PREFIX + 'sess-1:fr')).toBeNull();
            expect(c.isDirty.value).toBe(false);

            await c.switchLanguage('en');
            expect(c.segments.value[0]!.label).toBe('Edited');
            expect(c.isDirty.value).toBe(true);
        });

        it('is no edit when switched to as the first language finishes loading', async () => {
            let resolveFr!: (v: null) => void;
            const fetchRemote = vi.fn((_id: string, lang: string) =>
                lang === 'fr' ? new Promise<null>((r) => (resolveFr = r)) : Promise.resolve(null),
            );
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            // As the view does: it moves to an audio language once chapters are loaded.
            const stop = watch(c.isLoaded, (loaded) => loaded && void c.switchLanguage('fr'), { flush: 'sync' });
            await c.load('sess-1');
            stop();
            await flushMicrotasks();
            await flushMicrotasks();

            resolveFr(null);
            await flushMicrotasks();
            await flushMicrotasks();
            await nextTick();
            vi.advanceTimersByTime(200);

            expect(c.lang.value).toBe('fr');
            expect(c.isDirty.value).toBe(false);
            expect(localStorage.getItem(STORAGE_PREFIX + 'sess-1:fr')).toBeNull();
        });

        it('opens the default language again after unload', async () => {
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote: vi.fn().mockResolvedValue(null) });
            await c.load('sess-1');
            await c.switchLanguage('fr');

            c.unload();

            expect(c.lang.value).toBe('en');
        });
    });

    describe('drafts from before languages', () => {
        const legacy = (lang: string) =>
            localStorage.setItem(
                STORAGE_PREFIX + 'sess-1',
                JSON.stringify({ lang, segments: [{ id: 'a', inSec: 0, outSec: 5, label: 'Old' }], updatedAt: '' }),
            );

        it('opens only in the language they name', async () => {
            legacy('en');
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote: vi.fn().mockResolvedValue(null) });
            await c.load('sess-1');
            expect(c.segments.value[0]!.label).toBe('Old');

            await c.switchLanguage('fr');
            expect(c.segments.value).toEqual([]);
        });

        it('go with the rest of the session\'s drafts', () => {
            legacy('en');
            localStorage.setItem(STORAGE_PREFIX + 'sess-1:fr', '{}');
            localStorage.setItem(STORAGE_PREFIX + 'sess-10:en', '{}');

            clearChapterDraftForSession('sess-1');

            expect(localStorage.getItem(STORAGE_PREFIX + 'sess-1')).toBeNull();
            expect(localStorage.getItem(STORAGE_PREFIX + 'sess-1:fr')).toBeNull();
            expect(localStorage.getItem(STORAGE_PREFIX + 'sess-10:en')).toBe('{}');
        });
    });

    describe('unload', () => {
        it('cancels pending autosave timers and resets state', async () => {
            const fetchRemote = vi.fn().mockResolvedValue(null);
            const c = setup({ getSessionToken: async () => 'tok', fetchRemote });
            await c.load('sess-1');
            await flushMicrotasks();
            c.segments.value = [{ id: 'a', inSec: 0, outSec: 5 }];
            await nextTick();

            c.unload();
            vi.advanceTimersByTime(200);

            // No write happened because the timer was cleared and activeSessionId is gone.
            expect(localStorage.getItem(EN_DRAFT)).toBeNull();
            expect(c.isLoaded.value).toBe(false);
        });
    });
});

describe('readChaptersVtt', () => {
    const file = [
        'WEBVTT',
        '',
        '00:00:40.000 --> 00:01:30.000',
        'Sermon',
        '',
        '00:00:00.000 --> 00:00:40.000',
        'Welcome',
        '',
        '00:02:00.000 --> 00:02:30.000',
        'Past the end',
    ].join('\n');

    it('reads the chapters in time order', () => {
        expect(
            readChaptersVtt(file, 0).map((s) => [s.inSec, s.outSec, s.label]),
        ).toEqual([
            [0, 40, 'Welcome'],
            [40, 90, 'Sermon'],
            [120, 150, 'Past the end'],
        ]);
    });

    it('keeps only what fits a shorter video, cut at its end', () => {
        expect(
            readChaptersVtt(file, 60).map((s) => [s.inSec, s.outSec, s.label]),
        ).toEqual([
            [0, 40, 'Welcome'],
            [40, 60, 'Sermon'],
        ]);
    });

    it('finds no chapters in a file with no cues', () => {
        expect(readChaptersVtt('WEBVTT\n\nNOTE nothing here\n', 60)).toEqual([]);
    });
});
