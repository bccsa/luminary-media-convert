import { ref, watch, type Ref } from 'vue';
import {
    type Segment,
    parseVtt,
    exportChaptersVtt,
} from '../components/segment-editor';
import { getChapters, putChapters } from '../api';
import type { ChaptersSaveResult } from '../types';
import { errorMessage } from '../utils/errors';

const STORAGE_KEY_PREFIX = 'luminary_chapters_';
const AUTOSAVE_DEBOUNCE_MS = 2000;

interface StoredEntry {
    lang: string;
    segments: Segment[];
    /** ISO timestamp of the last localStorage write. */
    updatedAt: string;
}

/**
 * One draft per session and language. A draft from before languages could be
 * chosen sits at the bare session key and names its language inside.
 */
function storageKey(sessionId: string, lang: string): string {
    return `${STORAGE_KEY_PREFIX}${sessionId}:${lang}`;
}

function legacyKey(sessionId: string): string {
    return `${STORAGE_KEY_PREFIX}${sessionId}`;
}

function parseEntry(raw: string | null): StoredEntry | null {
    if (!raw) return null;
    try {
        const entry = JSON.parse(raw) as StoredEntry;
        return Array.isArray(entry?.segments) ? entry : null;
    } catch {
        return null;
    }
}

function readLocal(sessionId: string, lang: string): StoredEntry | null {
    try {
        const entry = parseEntry(localStorage.getItem(storageKey(sessionId, lang)));
        if (entry) return entry;
        const legacy = parseEntry(localStorage.getItem(legacyKey(sessionId)));
        return legacy && (legacy.lang ?? 'en') === lang ? legacy : null;
    } catch {
        return null;
    }
}

function writeLocal(sessionId: string, entry: StoredEntry): void {
    try {
        localStorage.setItem(storageKey(sessionId, entry.lang), JSON.stringify(entry));
    } catch {
        // Quota / disabled storage — silently ignore (matches encode-config layoutStorage).
    }
}

function clearLocal(sessionId: string, lang: string): void {
    try {
        localStorage.removeItem(storageKey(sessionId, lang));
        const legacy = parseEntry(localStorage.getItem(legacyKey(sessionId)));
        if (legacy && (legacy.lang ?? 'en') === lang) {
            localStorage.removeItem(legacyKey(sessionId));
        }
    } catch {
        // ignore
    }
}

/**
 * Chapters from a `.vtt` file, in time order and inside the video: a cue that
 * starts at or past `duration` is dropped, and one that runs past it is cut
 * there. A file made for a longer cut of the video still loads what fits.
 */
export function readChaptersVtt(text: string, duration: number): Segment[] {
    return parseVtt(text)
        .filter((s) => !(duration > 0) || s.inSec < duration)
        .map((s) =>
            duration > 0 && s.outSec > duration ? { ...s, outSec: duration } : s,
        )
        .sort((a, b) => a.inSec - b.inSec);
}

/** Whether a language of a session has a chapter draft not saved yet. */
export function hasChapterDraft(sessionId: string, lang: string): boolean {
    return readLocal(sessionId, lang) !== null;
}

/** Remove a session's chapter drafts, in every language (e.g. after delete or from session list). */
export function clearChapterDraftForSession(sessionId: string): void {
    try {
        const keys: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key === legacyKey(sessionId) || key?.startsWith(`${legacyKey(sessionId)}:`)) {
                keys.push(key);
            }
        }
        for (const key of keys) localStorage.removeItem(key);
    } catch {
        // ignore
    }
}

export interface UseChaptersOptions {
    /** The language opened first. Default 'en'; {@link switchLanguage} changes it. */
    lang?: string;
    /**
     * Getter for the session's bearer token. Called fresh on every API call —
     * the view may still have been waiting on the session list when the editor
     * mounted, and a token read once at setup would have been null forever.
     */
    getSessionToken: () => string | Promise<string>;
    /** Test seam — provide an alternate fetch. */
    fetchRemote?: (sessionId: string, lang: string, token: string) => Promise<{ vtt: string } | null>;
    /** Test seam — provide an alternate uploader. */
    saveRemoteImpl?: (
        sessionId: string,
        lang: string,
        vtt: string,
        token: string,
    ) => Promise<ChaptersSaveResult | void>;
    /** Override the autosave debounce window (ms). Useful in tests. */
    autosaveMs?: number;
}

/**
 * Owns chapter editing state for a single session, with localStorage as the
 * dirty buffer and S3 (via the local API) as the canonical store.
 *
 * Load priority (v1): if localStorage has an entry for the session and
 * language, the editor opens with those segments + isDirty=true. Only `saveRemote` (success) or
 * `discardLocal` clears the dirty state.
 */
export function useChapters(opts: UseChaptersOptions) {
    /** The language being edited: each has a file, and a draft, of its own. */
    const lang = ref(opts.lang ?? 'en');
    const autosaveMs = opts.autosaveMs ?? AUTOSAVE_DEBOUNCE_MS;
    const getSessionToken = opts.getSessionToken;

    const segments: Ref<Segment[]> = ref([]);
    const isDirty = ref(false);
    const isSaving = ref(false);
    const lastSavedAt: Ref<Date | null> = ref(null);
    const loadError: Ref<string | null> = ref(null);
    const isLoaded = ref(false);
    /** Session id that `segments` currently reflect; drives reload when route id changes. */
    const loadedSessionId: Ref<string | null> = ref(null);

    let activeSessionId: string | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let suppressAutosave = false;
    /** Bumped by `unload()` and at each `load()` start so stale async work is ignored. */
    let loadEpoch = 0;

    const fetchRemote = opts.fetchRemote
        ?? ((sessionId: string, l: string, token: string) => getChapters(sessionId, l, token));
    const saveRemoteImpl = opts.saveRemoteImpl
        ?? ((sessionId: string, l: string, vtt: string, token: string) =>
            putChapters(sessionId, l, vtt, token));

    /**
     * Lets edits autosave again once what a load seeded has settled. Only the
     * latest load may: one overtaken by another (a language switched to as
     * the first was read) would otherwise lift the guard mid-way through it.
     */
    function resumeAutosave(epoch: number): void {
        queueMicrotask(() => {
            if (epoch === loadEpoch) suppressAutosave = false;
        });
    }

    async function load(sessionId: string): Promise<void> {
        const epoch = ++loadEpoch;
        activeSessionId = sessionId;
        loadError.value = null;
        suppressAutosave = true;
        const language = lang.value;

        const local = readLocal(sessionId, language);
        if (local) {
            if (epoch !== loadEpoch || activeSessionId !== sessionId) return;
            segments.value = local.segments;
            isDirty.value = true;
            isLoaded.value = true;
            loadedSessionId.value = sessionId;
            resumeAutosave(epoch);
            return;
        }

        try {
            const token = await getSessionToken();
            if (epoch !== loadEpoch || activeSessionId !== sessionId) return;
            const remote = await fetchRemote(sessionId, language, token);
            if (epoch !== loadEpoch || activeSessionId !== sessionId) return;
            segments.value = remote?.vtt ? parseVtt(remote.vtt) : [];
            isDirty.value = false;
        } catch (err) {
            if (epoch !== loadEpoch) return;
            segments.value = [];
            loadError.value = errorMessage(err);
        } finally {
            if (epoch === loadEpoch) {
                isLoaded.value = true;
                loadedSessionId.value = sessionId;
                resumeAutosave(epoch);
            }
        }
    }

    function saveLocal(): void {
        if (!activeSessionId) return;
        writeLocal(activeSessionId, {
            lang: lang.value,
            segments: segments.value,
            updatedAt: new Date().toISOString(),
        });
    }

    /**
     * Write the chapters, and hand back what the API answered: on a published
     * video, the new master revision the save wrote, which the view has to
     * follow. A refusal throws and leaves the draft — in memory and in
     * localStorage — exactly as it was, to save again.
     */
    async function saveRemote(): Promise<ChaptersSaveResult> {
        if (!activeSessionId) return {};
        const sessionId = activeSessionId;
        const language = lang.value;
        isSaving.value = true;
        try {
            const vtt = exportChaptersVtt(segments.value);
            const token = await getSessionToken();
            const result = await saveRemoteImpl(sessionId, language, vtt, token);
            // An autosave still pending for what was just saved would bring
            // the draft back; one for edits made since is kept.
            if (exportChaptersVtt(segments.value) === vtt) cancelAutosave();
            isDirty.value = false;
            lastSavedAt.value = new Date();
            clearLocal(sessionId, language);
            return result || {};
        } finally {
            isSaving.value = false;
        }
    }

    async function discardLocal(): Promise<void> {
        if (!activeSessionId) return;
        clearLocal(activeSessionId, lang.value);
        suppressAutosave = true;
        try {
            const token = await getSessionToken();
            const remote = await fetchRemote(activeSessionId, lang.value, token);
            segments.value = remote?.vtt ? parseVtt(remote.vtt) : [];
            isDirty.value = false;
        } finally {
            queueMicrotask(() => { suppressAutosave = false; });
        }
    }

    /**
     * Another language's chapters, as its draft has them or else as saved,
     * without opening it: what a translation is set beside.
     */
    async function peek(language: string): Promise<Segment[]> {
        const sessionId = activeSessionId;
        if (!sessionId) return [];
        const local = readLocal(sessionId, language);
        if (local) return local.segments;
        const token = await getSessionToken();
        const remote = await fetchRemote(sessionId, language, token);
        return remote?.vtt ? parseVtt(remote.vtt) : [];
    }

    function cancelAutosave(): void {
        if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
    }

    /**
     * Opens another language. Edits not yet saved in the one left are written
     * to its draft first, so they are there on coming back.
     *
     * `isLoaded` stays true throughout: the list is replaced, not reloaded, so
     * whatever follows a fresh load (seeding chapters from the timeline) does
     * not run against the language just left.
     */
    async function switchLanguage(next: string): Promise<void> {
        if (next === lang.value) return;
        if (debounceTimer) {
            cancelAutosave();
            saveLocal();
        }
        lang.value = next;
        if (!activeSessionId) return;
        // Emptied until the language is read; that is no edit of it.
        suppressAutosave = true;
        segments.value = [];
        isDirty.value = false;
        await load(activeSessionId);
    }

    function unload(): void {
        loadEpoch++;
        suppressAutosave = false;
        cancelAutosave();
        activeSessionId = null;
        lang.value = opts.lang ?? 'en';
        segments.value = [];
        isDirty.value = false;
        isSaving.value = false;
        lastSavedAt.value = null;
        loadError.value = null;
        isLoaded.value = false;
        loadedSessionId.value = null;
    }

    // Autosave — debounced. Mark dirty immediately so the UI reacts; commit
    // to localStorage after the debounce window. `suppressAutosave` lets
    // load() / discardLocal() seed segments without re-triggering the loop.
    watch(
        segments,
        () => {
            if (suppressAutosave || !activeSessionId) return;
            isDirty.value = true;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                debounceTimer = null;
                saveLocal();
            }, autosaveMs);
        },
        { deep: true },
    );

    return {
        lang,
        segments,
        isDirty,
        isSaving,
        lastSavedAt,
        loadError,
        isLoaded,
        loadedSessionId,
        load,
        saveRemote,
        discardLocal,
        switchLanguage,
        peek,
        unload,
    };
}
