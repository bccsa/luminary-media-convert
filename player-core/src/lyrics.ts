/** A run of a line's words that share one look, as the cue's WebVTT markup gives it. */
export interface LyricSpan {
    text: string;
    italic?: boolean;
    bold?: boolean;
    underline?: boolean;
    /** A WebVTT colour class's colour, as `#rrggbb`. */
    color?: string;
    /** A WebVTT `bg_` colour class's colour, as `#rrggbb`. */
    background?: string;
    /** The language the words are in, from `<lang>`. */
    lang?: string;
    /** The ruby text set above these words. */
    ruby?: string;
    /** Seconds on the media's clock from which these words are sung, from an inline timestamp. */
    at?: number;
}

/** One line of words, timed, as the now-playing screen shows them. */
export interface LyricCue {
    start: number;
    end: number;
    /** The words alone, without their markup. */
    text: string;
    /** Who says the line, from its first voice tag (`<v Name>`); absent without one. */
    speaker?: string;
    /** The words with their look; absent when the cue's markup adds nothing to `text`. */
    spans?: LyricSpan[];
}

/** A cue as a text track holds it: a `VTTCue`, or a plain object standing in for one. */
interface TimedText {
    startTime: number;
    endTime: number;
    text: string;
    /** Seconds the cue was moved by; its inline timestamps move with it. */
    shift?: number;
}

/**
 * A WebVTT cue tag written out as text (`&lt;v Name&gt;`): the segment editor escaped tags before
 * luminary-media-convert#409, and subtitles saved then still carry them.
 */
const ESCAPED_CUE_TAG =
    /&lt;(?:\/?(?:c|i|b|u|ruby|rt|v|lang)(?:\.[^\s.&<>]+)*(?:[ \t][^&<>\n]*)?|(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3})&gt;/g;

const CUE_TAG_NAMES = new Set(['c', 'i', 'b', 'u', 'ruby', 'rt', 'v', 'lang']);
const CUE_TIMESTAMP = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;
const CUE_START_TAG = /^([^\s.]+)((?:\.[^\s.]+)*)(?:[ \t]+([\s\S]*))?$/;

/** WebVTT's default colour classes; `bg_<colour>` takes the same colours. Other classes are left alone. */
const CUE_COLOURS: Record<string, string> = {
    white: '#ffffff',
    lime: '#00ff00',
    cyan: '#00ffff',
    red: '#ff0000',
    yellow: '#ffff00',
    magenta: '#ff00ff',
    blue: '#0000ff',
    black: '#000000',
};

type Look = Omit<LyricSpan, 'text'>;

interface OpenTag {
    name: string;
    classes: string[];
    annotation: string;
}

function decodeEntities(text: string): string {
    return text
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ');
}

function lookOf(open: readonly OpenTag[], at: number | undefined): Look {
    const look: Look = {};
    for (const tag of open) {
        if (tag.name === 'i') look.italic = true;
        if (tag.name === 'b') look.bold = true;
        if (tag.name === 'u') look.underline = true;
        if (tag.name === 'lang' && tag.annotation.trim())
            look.lang = tag.annotation.trim();
        for (const name of tag.classes) {
            if (CUE_COLOURS[name]) look.color = CUE_COLOURS[name];
            else if (name.startsWith('bg_') && CUE_COLOURS[name.slice(3)])
                look.background = CUE_COLOURS[name.slice(3)];
        }
    }
    if (at !== undefined) look.at = at;
    return look;
}

function sameLook(a: LyricSpan, b: LyricSpan): boolean {
    return (
        !a.ruby &&
        !b.ruby &&
        a.italic === b.italic &&
        a.bold === b.bold &&
        a.underline === b.underline &&
        a.color === b.color &&
        a.background === b.background &&
        a.lang === b.lang &&
        a.at === b.at
    );
}

/**
 * Whitespace as {@link lyricText} has always treated it: runs made one space, each line trimmed, empty lines dropped.
 * Done across the spans, since a run of spaces can straddle two of them.
 */
function tidySpans(spans: readonly LyricSpan[]): LyricSpan[] {
    const lines: { char: string; span: number }[][] = [[]];
    spans.forEach((span, index) => {
        for (const char of span.text) {
            if (char === '\n') lines.push([]);
            else lines[lines.length - 1]!.push({ char, span: index });
        }
    });
    const kept: { char: string; span: number }[] = [];
    for (const line of lines) {
        const words: { char: string; span: number }[] = [];
        let space: number | null = null;
        for (const at of line) {
            if (/\s/.test(at.char)) {
                space ??= at.span;
                continue;
            }
            if (space !== null && words.length)
                words.push({ char: ' ', span: space });
            space = null;
            words.push(at);
        }
        if (!words.length) continue;
        if (kept.length)
            kept.push({ char: '\n', span: kept[kept.length - 1]!.span });
        kept.push(...words);
    }
    const out: LyricSpan[] = [];
    let last = -1;
    for (const { char, span } of kept) {
        if (span === last) out[out.length - 1]!.text += char;
        else out.push({ ...spans[span]!, text: char });
        last = span;
    }
    return out.reduce<LyricSpan[]>((merged, span) => {
        const before = merged[merged.length - 1];
        if (before && sameLook(before, span)) before.text += span.text;
        else merged.push(span);
        return merged;
    }, []);
}

/** A cue's text read once: who speaks it, and its words with their look. Real and escaped tags alike. */
function parseCue(raw: string): { speaker?: string; spans: LyricSpan[] } {
    const source = raw.replace(
        ESCAPED_CUE_TAG,
        (tag) => `<${tag.slice(4, -4)}>`,
    );
    const open: OpenTag[] = [];
    const spans: LyricSpan[] = [];
    let speaker: string | undefined;
    let at: number | undefined;
    // A ruby's base words wait for their annotation, which follows them.
    let ruby: { base: LyricSpan[]; text: string; inRt: boolean } | null = null;

    const endRubyPair = (): void => {
        if (!ruby) return;
        const base = ruby.base.map((span) => span.text).join('');
        const annotation = ruby.text.replace(/\s+/g, ' ').trim();
        if (base)
            spans.push({
                ...ruby.base[0]!,
                text: base,
                ...(annotation ? { ruby: annotation } : {}),
            });
        ruby.base = [];
        ruby.text = '';
        ruby.inRt = false;
    };
    const addText = (text: string): void => {
        if (!text) return;
        const span = { ...lookOf(open, at), text: decodeEntities(text) };
        if (ruby?.inRt) ruby.text += span.text;
        else if (ruby) ruby.base.push(span);
        else spans.push(span);
    };
    const close = (name: string): void => {
        for (let i = open.length - 1; i >= 0; i--) {
            if (open[i]!.name !== name) continue;
            open.length = i;
            return;
        }
    };

    let from = 0;
    for (const match of source.matchAll(/<([^>]*)>/g)) {
        addText(source.slice(from, match.index));
        from = match.index! + match[0].length;
        const tag = match[1]!;
        const time = CUE_TIMESTAMP.exec(tag);
        if (time) {
            at =
                Number(time[1] ?? 0) * 3600 +
                Number(time[2]) * 60 +
                Number(time[3]) +
                Number(time[4]) / 1000;
            continue;
        }
        if (tag.startsWith('/')) {
            const name = tag.slice(1).trim();
            if (name === 'rt' && ruby?.inRt) endRubyPair();
            if (name === 'ruby' && ruby) {
                endRubyPair();
                ruby = null;
                close('rt');
            }
            close(name);
            continue;
        }
        const start = CUE_START_TAG.exec(tag);
        if (!start || !CUE_TAG_NAMES.has(start[1]!)) continue;
        const name = start[1]!;
        const annotation = start[3] ?? '';
        if (name === 'v' && speaker === undefined)
            speaker = decodeEntities(annotation).trim() || undefined;
        if (name === 'ruby') {
            endRubyPair();
            ruby = { base: [], text: '', inRt: false };
        }
        if (name === 'rt' && ruby) ruby.inRt = true;
        open.push({
            name,
            classes: start[2] ? start[2].slice(1).split('.') : [],
            annotation,
        });
    }
    addText(source.slice(from));
    endRubyPair();
    return { ...(speaker ? { speaker } : {}), spans: tidySpans(spans) };
}

/** The words of a cue without WebVTT's markup (voice, italics, classes), each line trimmed. */
export function lyricText(raw: string): string {
    return parseCue(raw)
        .spans.map((span) => span.text)
        .join('');
}

/** Who says a cue: the name in its first voice tag, real or escaped; undefined when it has none. */
export function lyricSpeaker(raw: string): string | undefined {
    return parseCue(raw).speaker;
}

/** A cue's words with the look its markup gives them; whitespace as in {@link lyricText}. */
export function lyricSpans(raw: string): LyricSpan[] {
    return parseCue(raw).spans;
}

function addsLook(span: LyricSpan): boolean {
    return (
        !!span.italic ||
        !!span.bold ||
        !!span.underline ||
        !!span.color ||
        !!span.background ||
        !!span.lang ||
        !!span.ruby ||
        span.at !== undefined
    );
}

/**
 * A track's cues as lyrics: in time order, without the empty ones, and without a cue repeated at the same time,
 * which a stream's subtitle segments carry where they overlap.
 */
export function cuesToLyrics(
    cues: ArrayLike<TimedText> | null | undefined,
): LyricCue[] {
    if (!cues) return [];
    const lines: LyricCue[] = [];
    for (const cue of Array.from(cues)) {
        const { speaker, spans } = parseCue(cue.text ?? '');
        const text = spans.map((span) => span.text).join('');
        if (!text) continue;
        const shift = cue.shift ?? 0;
        const line: LyricCue = { start: cue.startTime, end: cue.endTime, text };
        if (speaker) line.speaker = speaker;
        if (spans.some(addsLook))
            line.spans = spans.map((span) =>
                span.at === undefined || !shift
                    ? span
                    : { ...span, at: span.at + shift },
            );
        lines.push(line);
    }
    lines.sort((a, b) => a.start - b.start);
    return lines.filter((line, i) => {
        const before = lines[i - 1];
        return (
            !before || line.start !== before.start || line.text !== before.text
        );
    });
}

/**
 * The line being sung at `time`: the last one that has started. It stays lit through the pause after it until the
 * next begins, so the eye does not lose its place; -1 before the first.
 */
export function activeLyric(lines: readonly LyricCue[], time: number): number {
    let found = -1;
    for (const [i, line] of lines.entries()) {
        if (line.start > time) break;
        found = i;
    }
    return found;
}
