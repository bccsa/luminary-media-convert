import { describe, expect, it } from 'vitest';
import { cuesToLyrics, lyricText } from './lyrics.js';

describe('lyricText', () => {
    it('drops WebVTT tags: voices, classes, styling and timestamps', () => {
        expect(
            lyricText(
                '<v Bjørn Nilsen>Altså <i>Faderen</i></v> <c.loud>og</c> <00:01.500>Sønnen',
            ),
        ).toBe('Altså Faderen og Sønnen');
    });

    it('drops cue tags written out as text, as subtitles saved before luminary-media-convert#409 carry them', () => {
        expect(
            lyricText(
                '&lt;v Bjørn Nilsen&gt;Altså Faderen og Sønnen og Den Hellige Ånd',
            ),
        ).toBe('Altså Faderen og Sønnen og Den Hellige Ånd');
        expect(
            lyricText(
                '&lt;v.host Ann&gt;Hi &lt;i&gt;there&lt;/i&gt;&lt;/v&gt;',
            ),
        ).toBe('Hi there');
        expect(
            lyricText('&lt;lang nb&gt;Hei&lt;/lang&gt; &lt;00:00:01.000&gt;du'),
        ).toBe('Hei du');
    });

    it('keeps angle brackets that are not cue tags', () => {
        expect(lyricText('1 &lt; 2 &amp;&amp; 3 &gt; 2')).toBe(
            '1 < 2 && 3 > 2',
        );
        expect(lyricText('&lt;video&gt; and &lt;bold&gt;')).toBe(
            '<video> and <bold>',
        );
    });

    it('trims each line and drops empty ones', () => {
        expect(lyricText('  one   two \n\n <v A></v> \nthree')).toBe(
            'one two\nthree',
        );
    });
});

describe('cuesToLyrics', () => {
    it('drops cues left empty once escaped tags are gone', () => {
        expect(
            cuesToLyrics([
                {
                    startTime: 2,
                    endTime: 3,
                    text: '&lt;v Bjørn Nilsen&gt;Amen',
                },
                {
                    startTime: 1,
                    endTime: 2,
                    text: '&lt;v Bjørn Nilsen&gt;&lt;/v&gt;',
                },
            ]),
        ).toEqual([{ start: 2, end: 3, text: 'Amen' }]);
    });
});
