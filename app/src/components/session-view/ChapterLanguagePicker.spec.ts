import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ChapterLanguagePicker from './ChapterLanguagePicker.vue';

function mountPicker(props: { unsaved?: string[] } = {}) {
    return mount(ChapterLanguagePicker, {
        props: { languages: ['eng', 'fre'], modelValue: 'eng', ...props },
    });
}

const pill = (wrapper: ReturnType<typeof mountPicker>, lang: string) =>
    wrapper.get(`[data-test="languagePill"][data-lang="${lang}"]`);

describe('ChapterLanguagePicker', () => {
    it('shows a pill per language, the open one selected, then a way to add one', () => {
        const wrapper = mountPicker();
        const pills = wrapper.findAll('[data-test="languagePill"]');
        expect(pills.map((p) => p.attributes('data-lang'))).toEqual([
            'eng',
            'fre',
        ]);
        expect(pill(wrapper, 'eng').attributes('aria-selected')).toBe('true');
        expect(pill(wrapper, 'eng').text()).toContain('eng');
        expect(wrapper.find('[data-test="addLanguage"]').exists()).toBe(
            true
        );
    });

    it('marks the languages with unsaved edits', () => {
        const wrapper = mountPicker({ unsaved: ['fre'] });
        expect(
            pill(wrapper, 'fre').find('[aria-label="unsaved"]').exists()
        ).toBe(true);
        expect(
            pill(wrapper, 'eng').find('[aria-label="unsaved"]').exists()
        ).toBe(false);
    });

    it('switches to the language picked', async () => {
        const wrapper = mountPicker();
        await pill(wrapper, 'fre').trigger('click');
        await pill(wrapper, 'eng').trigger('click');
        expect(wrapper.emitted('update:modelValue')).toEqual([['fre']]);
    });

    it('adds a language by its code', async () => {
        const wrapper = mountPicker();
        await wrapper.get('[data-test="addLanguage"]').trigger('click');

        await wrapper.get('[data-test="newChapterLanguage"]').setValue(' swa ');
        await wrapper
            .get('[data-test="addChapterLanguageForm"]')
            .trigger('submit');

        expect(wrapper.emitted('update:modelValue')).toEqual([['swa']]);
        expect(wrapper.find('[data-test="addLanguage"]').exists()).toBe(
            true
        );
    });

    it('refuses what is not a language code', async () => {
        const wrapper = mountPicker();
        await wrapper.get('[data-test="addLanguage"]').trigger('click');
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
