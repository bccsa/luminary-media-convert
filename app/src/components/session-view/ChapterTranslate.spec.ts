import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ChapterTranslate from './ChapterTranslate.vue';

const english = [
    { id: 'a', inSec: 0, outSec: 15, label: 'Welcome' },
    { id: 'b', inSec: 15, outSec: 40, label: 'The message' },
];

function mountTranslate(
    modelValue = [{ id: 'x', inSec: 0, outSec: 15, label: 'Bienvenue' }]
) {
    const peek = vi.fn(async (l: string) => (l === 'eng' ? english : []));
    const updates: unknown[] = [];
    const wrapper = mount(ChapterTranslate, {
        props: {
            language: 'fre',
            languages: ['swa', 'eng', 'fre'],
            written: ['eng'],
            peek,
            modelValue,
            'onUpdate:modelValue': (v: unknown) => updates.push(v),
        },
    });
    return { wrapper, peek, updates };
}

describe('ChapterTranslate', () => {
    it('sets the open language beside one that has chapters, title by title', async () => {
        const { wrapper, peek } = mountTranslate();
        await flushPromises();

        expect(peek).toHaveBeenCalledWith('eng');
        expect(
            (
                wrapper.get('[data-test="chapterOriginal"]')
                    .element as HTMLSelectElement
            ).value
        ).toBe('eng');
        const rows = wrapper.findAll('[data-test="translationCompareRow"]');
        expect(rows.map((r) => r.text())).toEqual([
            expect.stringContaining('Welcome'),
            expect.stringContaining('The message'),
        ]);
    });

    it("starts a missing title on the other language's timing", async () => {
        const { wrapper, updates } = mountTranslate();
        await flushPromises();

        await wrapper
            .findAll('[data-test="translationCompareWords"]')[1]!
            .setValue('Le message');

        const last = updates.at(-1) as {
            inSec: number;
            outSec: number;
            label: string;
        }[];
        expect(last.map((s) => [s.inSec, s.outSec, s.label])).toEqual([
            [0, 15, 'Bienvenue'],
            [15, 40, 'Le message'],
        ]);
    });

    it('asks for a second language when there is only one', () => {
        const wrapper = mount(ChapterTranslate, {
            props: {
                language: 'eng',
                languages: ['eng'],
                written: [],
                peek: vi.fn(),
                modelValue: [],
            },
        });
        expect(
            wrapper.find('[data-test="chapterTranslateNeedsTwo"]').exists()
        ).toBe(true);
    });
});
