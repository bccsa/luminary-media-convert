import { describe, expect, it } from 'vitest';
import { languageName, languageOptions } from './languages';

describe('languageName', () => {
    it('names a language in itself, and falls back to its code', () => {
        expect(languageName('fr')).toBe('Français');
        expect(languageName('en')).toBe('English');
        expect(languageName('not a code')).toBe('not a code');
    });
});

describe('languageOptions', () => {
    it('offers the audio languages first, then others already written, then added ones', () => {
        expect(
            languageOptions({
                audio: ['fr', 'en'],
                written: ['en', 'sw'],
                added: ['ny'],
                current: 'fr',
            })
        ).toEqual(['fr', 'en', 'sw', 'ny']);
    });

    it('always offers the language open', () => {
        expect(
            languageOptions({
                audio: [],
                written: [],
                added: [],
                current: 'en',
            })
        ).toEqual(['en']);
    });

    it('skips tracks that name no language', () => {
        expect(
            languageOptions({
                audio: ['', 'fr'],
                written: [],
                added: [],
                current: 'fr',
            })
        ).toEqual(['fr']);
    });
});
