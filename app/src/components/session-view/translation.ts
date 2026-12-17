import type { Segment } from '../segment-editor';

/** One line of the comparison: an original's words beside a translation's cue. */
export interface CompareRow {
    /** Where the row sits, and where a click on it seeks to. */
    inSec: number;
    outSec: number;
    /** What the original says at that time. */
    original: string;
    /** The translation's cue; none where it does not say anything yet. */
    cue?: Segment;
}

const overlap = (
    a: { inSec: number; outSec: number },
    b: { inSec: number; outSec: number }
) => Math.min(a.outSec, b.outSec) - Math.max(a.inSec, b.inSec);

/**
 * The translation's cues beside what the original says over each, in time
 * order, with a row of their own for the original's cues no translation cue
 * covers yet, so nothing the original says is left out of sight.
 */
export function compareRows(
    original: Segment[],
    translation: Segment[]
): CompareRow[] {
    const cues = [...translation].sort((a, b) => a.inSec - b.inSec);
    const rows: CompareRow[] = cues.map((cue) => ({
        inSec: cue.inSec,
        outSec: cue.outSec,
        original: original
            .filter((o) => overlap(o, cue) > 0)
            .sort((a, b) => a.inSec - b.inSec)
            .map((o) => o.label ?? '')
            .join('\n'),
        cue,
    }));
    for (const o of original) {
        if (cues.some((cue) => overlap(o, cue) > 0)) continue;
        rows.push({
            inSec: o.inSec,
            outSec: o.outSec,
            original: o.label ?? '',
        });
    }
    return rows.sort((a, b) => a.inSec - b.inSec || (a.cue ? -1 : 1));
}
