<script setup lang="ts">
/**
 * The open language's chapters beside another language's, title by title, as
 * the Subtitles panel translates its lines. A chapter the open language has no title for
 * yet takes the other's timing as soon as it is typed.
 */
import { computed, ref, watch } from 'vue';
import type { Segment } from '../segment-editor';
import TranslationCompare from './TranslationCompare.vue';
import { languageName } from './languages';

const props = defineProps<{
    /** The language being written. */
    language: string;
    /** Every language offered, in order. */
    languages: string[];
    /** Languages that have chapters already: the first of them is set beside by default. */
    written: string[];
    /** Another language's chapters, without opening it. */
    peek: (language: string) => Promise<Segment[]>;
    getCurrentTime?: () => number;
    onSeek?: (seconds: number) => void;
}>();

const segments = defineModel<Segment[]>({ required: true });

const others = computed(() =>
    props.languages.filter((l) => l !== props.language)
);
const original = ref<string | null>(null);
const originalSegments = ref<Segment[]>([]);
const error = ref<string | null>(null);

watch(
    others,
    (options) => {
        if (original.value && options.includes(original.value)) return;
        original.value =
            options.find((l) => props.written.includes(l)) ??
            options[0] ??
            null;
    },
    { immediate: true }
);

let reading = 0;
watch(
    original,
    async (language) => {
        const read = ++reading;
        error.value = null;
        originalSegments.value = [];
        if (!language) return;
        try {
            const found = await props.peek(language);
            if (read === reading) originalSegments.value = found;
        } catch (err) {
            if (read === reading) error.value = (err as Error).message;
        }
    },
    { immediate: true }
);
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col pt-1" data-test="chapterTranslate">
        <template v-if="original">
            <p
                class="m-0 flex shrink-0 flex-wrap items-center gap-2 pb-3 text-xs text-slate-700 dark:text-slate-300"
            >
                Translating
                <strong class="text-zinc-900 dark:text-slate-100">{{
                    languageName(language)
                }}</strong>
                from
                <label class="flex items-center">
                    <span class="sr-only">Original language</span>
                    <select
                        v-model="original"
                        class="rounded-md border border-sky-200 bg-white px-2.5 py-1.5 text-sm font-semibold text-zinc-900 outline-none focus:border-sky-600 dark:border-sky-400/12 dark:bg-[#0c1222] dark:text-slate-200 dark:focus:border-sky-400"
                        data-test="chapterOriginal"
                    >
                        <option v-for="l in others" :key="l" :value="l">
                            {{ languageName(l) }} ({{ l }})
                        </option>
                    </select>
                </label>
            </p>
            <p
                v-if="error"
                class="m-0 pb-2 text-xs text-red-600 dark:text-red-400"
            >
                {{ error }}
            </p>
            <TranslationCompare
                v-model="segments"
                :original="originalSegments"
                :translation-name="languageName(language)"
                placeholder="Translate this title"
                empty-text="Neither language has chapters yet."
                :get-current-time="getCurrentTime"
                :on-seek="onSeek"
            />
        </template>
        <div
            v-else
            class="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center"
            data-test="chapterTranslateNeedsTwo"
        >
            <p
                class="m-0 text-[0.8125rem] font-semibold text-zinc-900 dark:text-slate-200"
            >
                Add a second language to translate
            </p>
            <p
                class="m-0 max-w-sm text-xs leading-[1.45] text-slate-500 dark:text-slate-400"
            >
                {{ languageName(language) }} is the only language so far.
            </p>
        </div>
    </div>
</template>
