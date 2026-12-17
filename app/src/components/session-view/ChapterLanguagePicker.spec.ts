import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ChapterLanguagePicker from './ChapterLanguagePicker.vue';

function mountPicker(languages = ['en', 'fr']) {
    return mount(ChapterLanguagePicker, {
        props: { languages, modelValue: 'en' },
    });
}

describe('ChapterLanguagePicker', () => {
    it('lists each language by name and code, then a way to add one', () => {
        const options = mountPicker()
            .findAll('option')
            .map((o) => o.text());
        expect(options).toHaveLength(3);
        expect(options[0]).toContain('(en)');
        expect(options[1]).toContain('(fr)');
        expect(options[2]).toBe('+ Add a language…');
    });

    it('switches to the language picked', async () => {
        const wrapper = mountPicker();
        await wrapper.get('[data-test="chapterLanguage"]').setValue('fr');
        expect(wrapper.emitted('update:modelValue')).toEqual([['fr']]);
    });

    it('adds a language by its code', async () => {
        const wrapper = mountPicker();
        await wrapper.get('[data-test="chapterLanguage"]').setValue('__add__');
        expect(wrapper.emitted('update:modelValue')).toBeUndefined();

        await wrapper.get('[data-test="newChapterLanguage"]').setValue(' sw ');
        await wrapper
            .get('[data-test="addChapterLanguageForm"]')
            .trigger('submit');

        expect(wrapper.emitted('update:modelValue')).toEqual([['sw']]);
        expect(wrapper.find('[data-test="chapterLanguage"]').exists()).toBe(
            true
        );
    });

    it('refuses what is not a language code', async () => {
        const wrapper = mountPicker();
        await wrapper.get('[data-test="chapterLanguage"]').setValue('__add__');
        await wrapper
            .get('[data-test="newChapterLanguage"]')
            .setValue('French');
        await wrapper
            .get('[data-test="addChapterLanguageForm"]')
            .trigger('submit');

        expect(wrapper.emitted('update:modelValue')).toBeUndefined();
        expect(
            wrapper.get('button[type="submit"]').attributes('disabled')
        ).toBeDefined();
    });
});
