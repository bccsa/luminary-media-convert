import { displayDimensionsOf } from './aspect';
import type { ProbeResult, EncodeConfig } from './types';

const STORAGE_KEY = 'luminary_encode_configs';

/**
 * Content presets live under their own key, deliberately.
 *
 * The saved config is an `EncodeConfig` — the very object `buildEncodeConfig()`
 * submits — and the API validates it with `forbidNonWhitelisted`, so a preset
 * field smuggled into that shape would come back as a 400 rather than as a
 * remembered setting. A separate store also means a corrupt one costs only the
 * preset, not the track labels.
 */
const PRESET_STORAGE_KEY = 'luminary_content_presets';

/**
 * One video track's contribution to the layout fingerprint.
 *
 * The display size is appended only when it differs from the coded size, so
 * every key ever written for a square-pixel source stays byte-identical and
 * nothing already saved is orphaned — which is all but broadcast SD. It has to
 * be there at all because a 4:3 PAL SD and a 16:9 PAL SD are both `720x576` and
 * shared one slot: the track names and languages saved against one came back on
 * the other.
 */
function videoTrackSegment(track: {
    width: number;
    height: number;
    codec: string;
    displayWidth?: number;
    displayHeight?: number;
    pictureGroup?: number;
}): string {
    const display = displayDimensionsOf(track);
    const shown =
        display.width !== track.width || display.height !== track.height
            ? `@${display.width}x${display.height}`
            : '';
    // The angle a track shares, on the same terms: only when there is one, so
    // a key for a source whose tracks are all separate angles — every key
    // written before angles were detected — stays byte-identical. Without it,
    // two cameras at 1080p and 360p and one picture at 1080p and 360p would
    // share a slot and restore each other's angles.
    const grouped = track.pictureGroup != null ? `~g${track.pictureGroup}` : '';
    return `${track.width}x${track.height}${shown}:${track.codec}${grouped}`;
}

function audioTrackSegment(track: { codec: string; channels: number; sampleRate: number }): string {
    return `${track.codec}:${track.channels}:${track.sampleRate}`;
}

export function computeLayoutKey(probeResult: ProbeResult, type: 'video' | 'audio'): string {
    const videoParts =
        type === 'video'
            ? probeResult.videoTracks.map(v => videoTrackSegment(v)).join(',')
            : '';
    const audioParts = probeResult.audioTracks.map(a => audioTrackSegment(a)).join(',');

    if (type === 'video') {
        return `video|v:${videoParts}|a:${audioParts}`;
    }
    return `audio|a:${audioParts}`;
}

/**
 * Everything saved so far, or an empty store when there is nothing usable.
 *
 * Reading is separated from writing deliberately. Both accessors used to parse
 * inside their own single `try`, which meant a corrupted entry threw *before*
 * the write and was swallowed along with it: the corruption then survived every
 * later save, silently, and the user never got a remembered ladder again. A
 * store that cannot be read is a store with nothing in it, and the next write
 * is entitled to replace it — whatever was in there is unrecoverable anyway.
 *
 * `typeof null === 'object'`, and an array indexes without complaint, so both
 * are rejected explicitly rather than left to produce a store whose entries
 * come back as undefined.
 */
function readStore(): Record<string, EncodeConfig> {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        return parsed as Record<string, EncodeConfig>;
    } catch {
        // Unparseable, or storage itself refused to be read (a private window,
        // or a browser set to block site data).
        return {};
    }
}

export function getStoredConfig(layoutKey: string): EncodeConfig | null {
    return readStore()[layoutKey] ?? null;
}

export function saveConfig(layoutKey: string, config: EncodeConfig): void {
    const store = readStore();
    store[layoutKey] = config;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch {
        // A full quota or a browser that refuses to store anything. Losing the
        // suggestion is the whole cost; the form carries on regardless.
    }
}

/** What content preset this layout was last encoded with. */
export interface StoredContentPreset {
    preset: string;
    customFactor?: number;
}

/**
 * The preset store, read the same way and for the same reasons as the config
 * one: a store that cannot be parsed is a store with nothing in it, and the
 * next write is entitled to replace it.
 */
function readPresetStore(): Record<string, StoredContentPreset> {
    try {
        const raw = localStorage.getItem(PRESET_STORAGE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        return parsed as Record<string, StoredContentPreset>;
    } catch {
        return {};
    }
}

/**
 * The preset last chosen for this layout, or null.
 *
 * Remembering it is the point of the whole feature for a weekly workflow: the
 * same camera, the same layout and a service every Sunday should open on the
 * preset the operator picked last week, not back at Standard for someone to
 * set again every time. The caller validates the id — this store only promises
 * that something was written, not that this build still knows the name.
 */
export function getStoredContentPreset(
    layoutKey: string
): StoredContentPreset | null {
    return readPresetStore()[layoutKey] ?? null;
}

export function saveContentPreset(
    layoutKey: string,
    value: StoredContentPreset
): void {
    const store = readPresetStore();
    store[layoutKey] = value;
    try {
        localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(store));
    } catch {
        // Same bargain as `saveConfig`: the preset is a convenience, and the
        // form works identically without it.
    }
}

/**
 * The top-level Copy and VBR switches, remembered across every source.
 *
 * Global rather than keyed by layout, because they record how the operator
 * likes to work, not what one camera produced: someone who wants CBR wants it
 * on next week's file too. Kept under its own key for the reason the preset is.
 *
 * `copyPreAbr` only ever describes a source that already carries its own
 * ladder — the one kind of file where copying is a choice at all. Anything
 * else opens re-encoding whatever is stored here.
 */
const STREAM_MODE_STORAGE_KEY = 'luminary_stream_modes';

export interface StoredStreamModes {
    /** Copy a source that already carries its own ladder. */
    copyPreAbr?: boolean;
    /** Re-encode with VBR rather than a fixed bitrate. */
    vbr?: boolean;
}

/**
 * What the switches were last set to. A field that is not a boolean is
 * dropped, and a store that cannot be read is an empty one — the switches then
 * fall back to the form's own defaults.
 */
export function getStoredStreamModes(): StoredStreamModes {
    try {
        const raw = localStorage.getItem(STREAM_MODE_STORAGE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const { copyPreAbr, vbr } = parsed as Record<string, unknown>;
        return {
            ...(typeof copyPreAbr === 'boolean' ? { copyPreAbr } : {}),
            ...(typeof vbr === 'boolean' ? { vbr } : {}),
        };
    } catch {
        return {};
    }
}

/** Merge `patch` into what is remembered. */
export function saveStreamModes(patch: StoredStreamModes): void {
    try {
        localStorage.setItem(
            STREAM_MODE_STORAGE_KEY,
            JSON.stringify({ ...getStoredStreamModes(), ...patch })
        );
    } catch {
        // Same bargain as `saveConfig`: a convenience, not a requirement.
    }
}
