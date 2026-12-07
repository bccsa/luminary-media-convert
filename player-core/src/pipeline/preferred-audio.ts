import { matchesPreferredLanguage } from '../audioTrackLanguage.js';

const MEDIA = '#EXT-X-MEDIA:';

/**
 * Marks the audio rendition in `language` as each audio group's default, so an engine starts on it rather than
 * switching to it once it plays: switching throws away the sound already fetched. A group without the language,
 * and a master without one asked for, are left as they are.
 */
export function preferAudioLanguage(
    master: string,
    language: string | null | undefined,
): string {
    if (!language) return master;
    const lines = master.split('\n');
    const groups = new Map<string, number[]>();
    lines.forEach((line, index) => {
        if (!line.startsWith(MEDIA) || attribute(line, 'TYPE') !== 'AUDIO')
            return;
        const group = attribute(line, 'GROUP-ID') ?? '';
        groups.set(group, [...(groups.get(group) ?? []), index]);
    });
    for (const indexes of groups.values()) {
        const chosen = indexes.find((index) =>
            matchesPreferredLanguage(
                attribute(lines[index]!, 'LANGUAGE'),
                language,
            ),
        );
        if (chosen === undefined) continue;
        for (const index of indexes)
            lines[index] = withDefault(lines[index]!, index === chosen);
    }
    return lines.join('\n');
}

/** An attribute's value, unquoted; quoted values may hold commas. */
function attribute(line: string, name: string): string | undefined {
    const match = new RegExp(`[:,]${name}=("([^"]*)"|[^,]*)`).exec(line);
    if (!match) return undefined;
    return match[2] ?? match[1];
}

function withDefault(line: string, isDefault: boolean): string {
    const value = isDefault ? 'YES' : 'NO';
    const unquoted = /([:,])DEFAULT=(YES|NO)(?=,|$)/;
    if (unquoted.test(line))
        return line.replace(unquoted, `$1DEFAULT=${value}`);
    return `${line},DEFAULT=${value}`;
}
