<script setup lang="ts">
/**
 * The language the chapters are written in. Each language has a chapter file
 * of its own, and players show the one whose code matches the audio's, so the
 * video's audio languages are offered first. Another can be added by its
 * code, suggested from the codes audio tracks are given.
 */
import { computed, nextTick, ref } from 'vue';
import { LANGUAGE_OPTIONS } from '@luminary-media-converter/encode-config';
import { LANGUAGE_CODE, languageName } from './subtitles';

const props = defineProps<{
    /** The languages to offer, in order. */
    languages: string[];
    modelValue: string;
    disabled?: boolean;
}>();

const emit = defineEmits<{ 'update:modelValue': [language: string] }>();

const ADD = '__add__';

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

async function onSelect(event: Event): Promise<void> {
    const select = event.target as HTMLSelectElement;
    if (select.value !== ADD) {
        emit('update:modelValue', select.value);
        return;
    }
    // The select goes back to the language still open until one is added.
    select.value = props.modelValue;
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
    <form
        v-if="adding"
        class="contents"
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
            class="playback-slot-select w-20"
            :title="codeError ?? 'A language code, e.g. fre, or pt-BR'"
            data-test="newChapterLanguage"
        />
        <datalist id="chapter-language-codes">
            <option v-for="[c, name] in LANGUAGE_OPTIONS" :key="c" :value="c">
                {{ name }}
            </option>
        </datalist>
        <button
            type="submit"
            class="chapter-toolbar-muted"
            :disabled="!code.trim() || !!codeError"
        >
            Add
        </button>
        <button
            type="button"
            class="chapter-toolbar-muted"
            @click="adding = false"
        >
            Cancel
        </button>
    </form>
    <select
        v-else
        :value="modelValue"
        :disabled="disabled"
        aria-label="Chapter language"
        title="The language these chapters are in · players show the one matching the audio"
        class="playback-slot-select"
        data-test="chapterLanguage"
        @change="onSelect"
    >
        <option v-for="l in languages" :key="l" :value="l">
            {{ languageName(l) }} ({{ l }})
        </option>
        <option :value="ADD">+ Add a language…</option>
    </select>
</template>
