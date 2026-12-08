import { describe, expect, it } from 'vitest';
import { cuesToLyrics, lyricSpans, lyricSpeaker, lyricText } from './lyrics.js';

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
        ).toEqual([
            { start: 2, end: 3, text: 'Amen', speaker: 'Bjørn Nilsen' },
        ]);
    });

    it('keeps the speaker, and spans only when the markup adds to the words', () => {
        expect(
            cuesToLyrics([
                { startTime: 1, endTime: 2, text: '<v Ann>Hi' },
                {
                    startTime: 2,
                    endTime: 3,
                    text: '&lt;v Bob&gt;Hey <i>you</i>',
                },
                { startTime: 3, endTime: 4, text: 'Plain' },
            ]),
        ).toEqual([
            { start: 1, end: 2, text: 'Hi', speaker: 'Ann' },
            {
                start: 2,
                end: 3,
                text: 'Hey you',
                speaker: 'Bob',
                spans: [{ text: 'Hey ' }, { text: 'you', italic: true }],
            },
            { start: 3, end: 4, text: 'Plain' },
        ]);
    });

    it('moves inline timestamps with the cue', () => {
        expect(
            cuesToLyrics([
                {
                    startTime: 11,
                    endTime: 13,
                    text: 'A <00:01.500>b',
                    shift: 10,
                },
            ])[0]?.spans,
        ).toEqual([{ text: 'A ' }, { text: 'b', at: 11.5 }]);
    });
});

describe('lyricSpeaker', () => {
    it('reads the first voice, real or escaped, with or without classes', () => {
        expect(lyricSpeaker('<v Bjørn Nilsen>No, he came back.')).toBe(
            'Bjørn Nilsen',
        );
        expect(lyricSpeaker('<v.host Ann Lee>Hi</v>')).toBe('Ann Lee');
        expect(lyricSpeaker('&lt;v Bjørn Nilsen&gt;No, he came back.')).toBe(
            'Bjørn Nilsen',
        );
        expect(lyricSpeaker('&lt;v.host Ann&gt;Hi&lt;/v&gt;')).toBe('Ann');
        expect(lyricSpeaker('<v Ann>Hi</v> <v Bob>there</v>')).toBe('Ann');
    });

    it('decodes and trims the name', () => {
        expect(lyricSpeaker('<v  Tom &amp; Jerry >Hi')).toBe('Tom & Jerry');
    });

    it('is undefined without a voice, or with a voice that names no one', () => {
        expect(lyricSpeaker('Just words')).toBeUndefined();
        expect(lyricSpeaker('<i>Just</i> words')).toBeUndefined();
        expect(lyricSpeaker('<v>Hi')).toBeUndefined();
    });
});

describe('lyricSpans', () => {
    it('gives italic, bold and underline to the words they wrap', () => {
        expect(
            lyricSpans('Altså <i>Faderen</i> <b>og</b> <u>Sønnen</u>'),
        ).toEqual([
            { text: 'Altså ' },
            { text: 'Faderen', italic: true },
            { text: ' ' },
            { text: 'og', bold: true },
            { text: ' ' },
            { text: 'Sønnen', underline: true },
        ]);
        expect(lyricSpans('<i><b>both</b></i>')).toEqual([
            { text: 'both', italic: true, bold: true },
        ]);
    });

    it('reads the default colour classes, text and background, and leaves other classes alone', () => {
        expect(
            lyricSpans(
                '<c.yellow.bg_blue>Hi</c> <c.loud>there</c> <c.lime>you</c>',
            ),
        ).toEqual([
            { text: 'Hi', color: '#ffff00', background: '#0000ff' },
            { text: ' there ' },
            { text: 'you', color: '#00ff00' },
        ]);
    });

    it('sets ruby text on its base', () => {
        expect(
            lyricSpans('<ruby>漢<rt>kan</rt>字<rt>ji</rt></ruby>です'),
        ).toEqual([
            { text: '漢', ruby: 'kan' },
            { text: '字', ruby: 'ji' },
            { text: 'です' },
        ]);
        expect(lyricSpans('<ruby>東京<rt>とうきょう</ruby>')).toEqual([
            { text: '東京', ruby: 'とうきょう' },
        ]);
    });

    it('marks the language of a span', () => {
        expect(lyricSpans('<lang nb>Hei</lang> du')).toEqual([
            { text: 'Hei', lang: 'nb' },
            { text: ' du' },
        ]);
    });

    it('times the words after an inline timestamp', () => {
        expect(lyricSpans('Never <00:01.500>gonna <00:00:02.250>give')).toEqual(
            [
                { text: 'Never ' },
                { text: 'gonna ', at: 1.5 },
                { text: 'give', at: 2.25 },
            ],
        );
    });

    it('reads escaped markup as the real thing', () => {
        expect(
            lyricSpans('&lt;v Ann&gt;Hi &lt;i&gt;there&lt;/i&gt;&lt;/v&gt;'),
        ).toEqual([{ text: 'Hi ' }, { text: 'there', italic: true }]);
    });

    it('treats whitespace as lyricText does, across spans', () => {
        const raw = '  <i>one </i>  two \n\n <v A></v> \n<b>three</b>';
        expect(
            lyricSpans(raw)
                .map((span) => span.text)
                .join(''),
        ).toBe(lyricText(raw));
        expect(lyricSpans(raw)).toEqual([
            { text: 'one ', italic: true },
            { text: 'two\n' },
            { text: 'three', bold: true },
        ]);
    });
});
