<script setup lang="ts">
/**
 * The languages of what a panel edits — subtitles, chapters — one pill each:
 * the open one marked, a dot on those with edits not saved, and a pill to add
 * another. How a language is added is the panel's own: it hears `add`, and can
 * put its own controls after the pills.
 */
import { languageName } from './languages';

const props = withDefaults(
    defineProps<{
        languages: string[];
        modelValue: string | null;
        /** What a pill says; the language's name in itself by default. */
        label?: (language: string) => string;
        /** Languages with edits not saved yet. */
        unsaved?: string[];
        /** No switching while true, e.g. during a save. */
        disabled?: boolean;
        addDisabled?: boolean;
        /** Leaves the add pill out, e.g. while the panel's own add controls are open. */
        hideAdd?: boolean;
    }>(),
    { label: undefined, unsaved: () => [] }
);

const emit = defineEmits<{
    'update:modelValue': [language: string];
    add: [];
}>();

const labelOf = (language: string) =>
    props.label?.(language) ?? languageName(language);

function pick(language: string): void {
    if (language !== props.modelValue) emit('update:modelValue', language);
}
</script>

<template>
    <div
        role="tablist"
        aria-label="Languages"
        class="flex flex-wrap items-center gap-1.5"
    >
        <button
            v-for="l in languages"
            :key="l"
            type="button"
            role="tab"
            :aria-selected="l === modelValue"
            :disabled="disabled"
            class="flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60"
            :class="
                l === modelValue
                    ? 'border-sky-700 bg-sky-50 font-semibold text-sky-800 dark:border-sky-400 dark:bg-sky-400/15 dark:text-sky-200'
                    : 'border-sky-200 bg-white font-medium text-slate-700 hover:bg-sky-50 dark:border-sky-400/12 dark:bg-transparent dark:text-slate-300'
            "
            :data-lang="l"
            data-test="languagePill"
            @click="pick(l)"
        >
            {{ labelOf(l) }}
            <span class="font-normal opacity-75">{{ l }}</span>
            <span
                v-if="unsaved.includes(l)"
                class="h-1.5 w-1.5 rounded-full bg-amber-600"
                aria-label="unsaved"
            ></span>
        </button>
        <slot name="end" />
        <button
            v-if="!hideAdd"
            type="button"
            class="h-7 rounded-full border border-dashed border-sky-300 bg-white px-2.5 text-xs font-semibold text-sky-700 hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-sky-400/30 dark:bg-transparent dark:text-sky-300"
            :disabled="disabled || addDisabled"
            data-test="addLanguage"
            @click="emit('add')"
        >
            + Add language
        </button>
    </div>
</template>
