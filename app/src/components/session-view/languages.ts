/** A language code as players and the API take it: `fr`, `pt-BR`. */
export const LANGUAGE_CODE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

/** The name a language goes by in itself, e.g. "Français" for `fr`; the code when there is none. */
export function languageName(code: string): string {
    try {
        const name = new Intl.DisplayNames([code], { type: 'language' }).of(
            code
        );
        return name
            ? name.charAt(0).toLocaleUpperCase(code) + name.slice(1)
            : code;
    } catch {
        return code;
    }
}

/**
 * The languages a panel offers: the video's audio languages first, as its
 * tracks list them, then any other language with something written already,
 * then ones added by hand. The language open is always among them.
 */
export function languageOptions(opts: {
    audio: readonly string[];
    written: readonly string[];
    added: readonly string[];
    current: string;
}): string[] {
    const all = [...opts.audio, ...opts.written, ...opts.added, opts.current];
    return [...new Set(all.filter((l) => !!l))];
}
