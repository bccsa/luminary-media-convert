import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import LanguagePills from './LanguagePills.vue';

describe('LanguagePills', () => {
    it('names each language with its code, by its own label when given', () => {
        const wrapper = mount(LanguagePills, {
            props: {
                languages: ['eng', 'fre'],
                modelValue: 'eng',
                label: (l: string) => `Name ${l}`,
            },
        });
        expect(
            wrapper.findAll('[data-test="languagePill"]').map((p) => p.text())
        ).toEqual(['Name eng eng', 'Name fre fre']);
    });

    it('asks the panel to add a language, and hides the pill while it does', async () => {
        const wrapper = mount(LanguagePills, {
            props: { languages: ['eng'], modelValue: 'eng' },
        });
        await wrapper.get('[data-test="addLanguage"]').trigger('click');
        expect(wrapper.emitted('add')).toHaveLength(1);

        await wrapper.setProps({ hideAdd: true });
        expect(wrapper.find('[data-test="addLanguage"]').exists()).toBe(false);
    });
});
