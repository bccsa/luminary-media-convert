<script setup lang="ts">
/**
 * The language the chapters are written in. Each language has a chapter file
 * of its own, and players show the one whose code matches the audio's, so the
 * video's audio languages are offered first. Another is added right here by
 * its code, suggested from the codes audio tracks are given.
 */
import { computed, nextTick, ref } from 'vue';
import { LANGUAGE_OPTIONS } from '@luminary-media-converter/encode-config';
import LanguagePills from './LanguagePills.vue';
import { LANGUAGE_CODE } from './languages';

defineProps<{
    /** The languages to offer, in order. */
    languages: string[];
    modelValue: string;
    /** Languages with edits not saved yet. */
    unsaved?: string[];
    disabled?: boolean;
}>();

const emit = defineEmits<{ 'update:modelValue': [language: string] }>();

const adding = ref(false);
const code = ref('');
const codeInput = ref<HTMLInputElement | null>(null);

const codeError = computed(() => {
    const c = code.value.trim();
    if (!c) return null;
    return LANGUAGE_CODE.test(c)
        ? null
        : 'Two or three letters, e.g. fre, or pt-BR';
});

async function openAdd(): Promise<void> {
    code.value = '';
    adding.value = true;
    await nextTick();
    codeInput.value?.focus();
}

function add(): void {
    const c = code.value.trim();
    if (!LANGUAGE_CODE.test(c)) return;
    adding.value = false;
    emit('update:modelValue', c);
}
</script>

<template>
    <LanguagePills
        :languages="languages"
        :model-value="modelValue"
        :unsaved="unsaved"
        :disabled="disabled"
        :hide-add="adding"
        @update:model-value="emit('update:modelValue', $event)"
        @add="openAdd"
    >
        <template #end>
            <form
                v-if="adding"
                class="flex items-center gap-1.5"
                data-test="addChapterLanguageForm"
                @submit.prevent="add"
                @keydown.escape="adding = false"
            >
                <input
                    ref="codeInput"
                    v-model="code"
                    type="text"
                    list="chapter-language-codes"
                    placeholder="fre"
                    aria-label="Language code"
                    class="h-7 w-24 rounded-full border border-sky-300 bg-white px-2.5 text-xs text-slate-900 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/25 dark:border-sky-400/30 dark:bg-slate-800 dark:text-slate-100"
                    :title="codeError ?? 'A language code, e.g. fre, or pt-BR'"
                    data-test="newChapterLanguage"
                />
                <datalist id="chapter-language-codes">
                    <option
                        v-for="[c, name] in LANGUAGE_OPTIONS"
                        :key="c"
                        :value="c"
                    >
                        {{ name }}
                    </option>
                </datalist>
                <button
                    type="submit"
                    class="chapter-toolbar-muted h-7 rounded-full! px-3"
                    :disabled="!code.trim() || !!codeError"
                >
                    Add
                </button>
                <button
                    type="button"
                    class="chapter-toolbar-muted h-7 rounded-full! px-3"
                    @click="adding = false"
                >
                    Cancel
                </button>
            </form>
        </template>
    </LanguagePills>
</template>
