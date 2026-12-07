import { describe, expect, it } from 'vitest';
import { preferAudioLanguage } from './preferred-audio.js';

const MASTER = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="English",LANGUAGE="eng",DEFAULT=YES,AUTOSELECT=YES,URI="a/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hd",NAME="Français, VF",LANGUAGE="fra",DEFAULT=NO,URI="a/fr.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="low",NAME="English",LANGUAGE="eng",DEFAULT=YES,URI="b/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="low",NAME="Français",LANGUAGE="fra",URI="b/fr.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="eng",DEFAULT=YES,URI="s/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="hd"',
    'v.m3u8',
].join('\n');

describe('preferAudioLanguage', () => {
    it('makes the language the default of every audio group that has it, and leaves subtitles alone', () => {
        const lines = preferAudioLanguage(MASTER, 'fr').split('\n');
        expect(lines[1]).toContain('DEFAULT=NO,AUTOSELECT=YES');
        expect(lines[2]).toContain('LANGUAGE="fra",DEFAULT=YES');
        expect(lines[3]).toContain('DEFAULT=NO');
        expect(lines[4]).toMatch(
            /LANGUAGE="fra",URI="b\/fr.m3u8",DEFAULT=YES$/,
        );
        expect(lines[5]).toContain('DEFAULT=YES');
    });

    it('leaves the master as it is without a language, or for one it does not have', () => {
        expect(preferAudioLanguage(MASTER, null)).toBe(MASTER);
        expect(preferAudioLanguage(MASTER, 'de')).toBe(MASTER);
    });
});
