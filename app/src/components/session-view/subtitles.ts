/**
 * Subtitles as the encoder app handles them: one language's cues as segments
 * (a cue's text in its `label`), read from and written to `.srt` and `.vtt`
 * files, and lined up against another language's for translating.
 */
import {
    createSegmentId,
    escapeCueText,
    formatVttTimestamp,
    parseVtt,
    VTT_CUE_TAG,
    type Segment,
} from '../segment-editor';

const ENTITIES: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&nbsp;': ' ',
    '&lrm;': '‎',
    '&rlm;': '‏',
};

/**
 * A `.srt` or `.vtt` file's cues, in time order. The two differ only where the
 * reader does not look: SRT numbers its cues, writes a comma before the
 * milliseconds and has no header. Text comes back as typed, with WebVTT's
 * escapes undone.
 */
export function readSubtitleFile(text: string): Segment[] {
    const body = text.replace(/^﻿/, '');
    return parseVtt(body)
        .map((cue) => ({
            ...cue,
            label: cue.label?.replace(/&(?:amp|lt|gt|nbsp|lrm|rlm);/g, (e) => ENTITIES[e] ?? e),
        }))
        .sort((a, b) => a.inSec - b.inSec);
}

/** A cue's text for SRT, which knows only italic, bold and underline: other WebVTT tags go, their words stay. */
const srtText = (text: string) =>
    text.replace(VTT_CUE_TAG, (tag) => {
        const shared = /^<(\/?)([ibu])(?:\.[^>]*)?>$/.exec(tag);
        return shared ? `<${shared[1]}${shared[2]}>` : '';
    });

/** No cue without words: an empty one shows nothing and only takes room. */
const spoken = (segments: Segment[]) =>
    [...segments]
        .filter((cue) => cue.label?.trim())
        .sort((a, b) => a.inSec - b.inSec);

/** A WebVTT document of the cues that have words, in time order. */
export function subtitlesToVtt(segments: Segment[]): string {
    const lines = ['WEBVTT', ''];
    spoken(segments).forEach((cue, i) => {
        lines.push(
            String(i + 1),
            `${formatVttTimestamp(cue.inSec)} --> ${formatVttTimestamp(cue.outSec)}`,
            escapeCueText(cue.label!.trim()),
            ''
        );
    });
    return lines.join('\n');
}

/** The same cues as a `.srt` file. */
export function subtitlesToSrt(segments: Segment[]): string {
    const time = (sec: number) => formatVttTimestamp(sec).replace('.', ',');
    return spoken(segments)
        .map((cue, i) => `${i + 1}\n${time(cue.inSec)} --> ${time(cue.outSec)}\n${srtText(cue.label!.trim())}\n`)
        .join('\n');
}

/** A new language's cues, timed as `original`'s, waiting for their words. */
export function copyTimings(original: Segment[]): Segment[] {
    return original.map((cue) => ({
        id: createSegmentId(),
        inSec: cue.inSec,
        outSec: cue.outSec,
        label: '',
    }));
}

/**
 * Every line moved by `by` seconds, later when positive. A line pushed before
 * the start begins at 0:00; one that would end there is gone, since nothing
 * of it would show.
 */
export function shiftLines(segments: Segment[], by: number): Segment[] {
    return segments
        .filter((cue) => cue.outSec + by > 0)
        .map((cue) => ({ ...cue, inSec: Math.max(0, cue.inSec + by), outSec: cue.outSec + by }));
}
