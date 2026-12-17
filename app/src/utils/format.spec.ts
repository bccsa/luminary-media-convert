import { describe, expect, it } from 'vitest';
import { shortTime } from './format';

describe('shortTime', () => {
    it('reads as a list shows it', () => {
        expect(shortTime(12.46)).toBe('0:12.5');
        expect(shortTime(62)).toBe('1:02.0');
        expect(shortTime(3723)).toBe('1:02:03.0');
    });
});
