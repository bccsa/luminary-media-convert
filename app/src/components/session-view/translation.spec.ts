import { describe, expect, it } from 'vitest';
import { compareRows } from './translation';

const cue = (inSec: number, outSec: number, label: string) => ({
    id: `${inSec}`,
    inSec,
    outSec,
    label,
});

describe('compareRows', () => {
    const original = [
        cue(1, 3, 'Hello'),
        cue(4, 6, 'How are you?'),
        cue(7, 9, 'Goodbye'),
    ];

    it("puts what the original says beside each cue, and shows the original's lines no cue covers", () => {
        const translation = [
            cue(1, 3.2, 'Bonjour'),
            cue(3.5, 6.5, 'Comment ça va ?'),
        ];
        const rows = compareRows(original, translation);
        expect(rows.map((r) => [r.inSec, r.original, r.cue?.label])).toEqual([
            [1, 'Hello', 'Bonjour'],
            [3.5, 'How are you?', 'Comment ça va ?'],
            [7, 'Goodbye', undefined],
        ]);
    });

    it('joins the original lines a long cue spans', () => {
        const rows = compareRows(original, [cue(0, 10, 'Tout')]);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.original).toBe('Hello\nHow are you?\nGoodbye');
    });
});
