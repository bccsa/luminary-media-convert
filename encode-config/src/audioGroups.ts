import type { AudioGroup, AudioTrackInfo } from './types';
import { languageName } from './language-codes';

export interface AudioGroupTier {
    minHeight: number;
    groupId: string;
    label: string;
    bitrateKbps: number;
    channels: number;
}

export const AUDIO_GROUP_TIERS: AudioGroupTier[] = [
    { minHeight: 720, groupId: 'hd', label: 'HD', bitrateKbps: 256, channels: 2 },
    { minHeight: 360, groupId: 'mid', label: 'Standard', bitrateKbps: 128, channels: 2 },
    { minHeight: 0, groupId: 'low', label: 'Bandwidth Saving', bitrateKbps: 64, channels: 2 },
];

export function getAudioTierForHeight(height: number): AudioGroupTier {
    for (const tier of AUDIO_GROUP_TIERS) {
        if (height >= tier.minHeight) return tier;
    }
    return AUDIO_GROUP_TIERS[AUDIO_GROUP_TIERS.length - 1];
}

/** The language a track is filed under: its tag, or `und` for none. */
export function audioLanguageOf(track: AudioTrackInfo): string {
    return track.language || 'und';
}

/**
 * Best first: the most bits, then the lower index. Bitrate is all a probe says
 * about how much of the original a track kept, and it is what an already-ABR
 * source's tiers differ by.
 */
export function rankAudioTracks(a: AudioTrackInfo, b: AudioTrackInfo): number {
    return (b.bitrateKbps || 0) - (a.bitrateKbps || 0) || a.index - b.index;
}

/**
 * Suggest audio groups from the source's audio tracks.
 *
 * Two source shapes have to be told apart, because they want opposite things:
 *
 * - an **already-ABR source**, where several tracks in one language are the same
 *   audio at different bitrates. Each tier should take the matching one.
 * - **distinct content** — separate languages, commentary, described audio —
 *   where every tier must carry *all* of them, differing only in bitrate.
 *
 * Confusing the two is the bug this function had: tracks were bucketed by
 * language, then each tier indexed into its bucket by tier position. Sources
 * whose tracks carry no language metadata all land in one bucket, so the index
 * walked across unrelated tracks and a listener who changed quality changed
 * language — hd→ENG, mid→FRA, low→NYA from one real session.
 *
 * `fromBest` says what to do with an already-ABR source whose ladder is being
 * re-encoded rather than copied: each tier is then made from its language's
 * best track, at the tier's own bitrate, instead of copied from the source's
 * matching one. The source's lower tiers are the same audio with less left in
 * it, and re-encoding one of those is the one way to make a tier worse than
 * the source already had it. It changes nothing for any other source.
 */
export function buildSuggestedAudioGroups(
    audioTracks: AudioTrackInfo[],
    videoTrackCount: number,
    fromBest = false
): AudioGroup[] {
    if (audioTracks.length === 0) return [];

    const langMap = new Map<string, AudioTrackInfo[]>();
    for (const track of audioTracks) {
        const lang = audioLanguageOf(track);
        if (!langMap.has(lang)) langMap.set(lang, []);
        langMap.get(lang)!.push(track);
    }
    for (const tracks of langMap.values()) tracks.sort(rankAudioTracks);

    const languages = Array.from(langMap.keys());
    const isMultiSource =
        languages.length > 1 ||
        (languages.length === 1 && (langMap.get(languages[0])?.length ?? 0) > 1);
    const hasMultiAudioPerLang = Array.from(langMap.values()).some(
        (tracks) => tracks.length > 1
    );
    // Several video renditions *and* several tracks per language is the
    // signature of a source that already carries its own ladder.
    const isAlreadyABR = videoTrackCount > 1 && hasMultiAudioPerLang;

    // One track per language is a source with nothing to choose between, which
    // is exactly what is left once the best of each is taken: the tiers, their
    // bitrates and their labels then come out as they do for any such source.
    if (isAlreadyABR && fromBest) {
        return buildSuggestedAudioGroups(
            languages.map((lang) => langMap.get(lang)![0]),
            videoTrackCount
        );
    }

    const maxSourceBitrate = Math.max(
        ...audioTracks.map((t) => t.bitrateKbps || 0)
    );
    const maxSourceChannels = Math.max(...audioTracks.map((t) => t.channels || 2));
    const isMono = maxSourceChannels === 1;

    const applicableTiers = (
        maxSourceBitrate > 0
            ? AUDIO_GROUP_TIERS.filter((t) => {
                  const effective = isMono
                      ? Math.round(t.bitrateKbps / 2)
                      : t.bitrateKbps;
                  return effective <= maxSourceBitrate + 32;
              })
            : [...AUDIO_GROUP_TIERS]
    ).map((t, i) => ({
        ...t,
        bitrateKbps: isMono ? Math.round(t.bitrateKbps / 2) : t.bitrateKbps,
        channels: i === 0 ? maxSourceChannels : Math.min(2, maxSourceChannels),
    }));
    if (applicableTiers.length === 0) {
        const fallback = AUDIO_GROUP_TIERS[AUDIO_GROUP_TIERS.length - 1];
        applicableTiers.push({
            ...fallback,
            bitrateKbps: isMono
                ? Math.round(fallback.bitrateKbps / 2)
                : fallback.bitrateKbps,
            channels: Math.min(2, maxSourceChannels),
        });
    }

    const groups: AudioGroup[] = [];

    if (!isMultiSource) {
        const sourceAudio = audioTracks[0];
        for (const tier of applicableTiers) {
            groups.push({
                id: tier.groupId,
                label: tier.label,
                audioBitrateKbps: tier.bitrateKbps,
                channels: tier.channels,
                audioCodec: 'aac',
                sourceTrackIndex: sourceAudio.index,
                language: sourceAudio.language,
                vbr: true,
            });
        }
        return groups;
    }

    for (let i = 0; i < applicableTiers.length; i++) {
        const tier = applicableTiers[i];

        // Only an already-ABR source has alternate encodings to choose between;
        // anywhere else every track is its own content and belongs in every tier.
        const perTier = isAlreadyABR
            ? languages.map((lang) => {
                  const tracks = langMap.get(lang)!;
                  return tracks[Math.min(i, tracks.length - 1)];
              })
            : audioTracks;

        const labels = labelsForTier(perTier);

        perTier.forEach((track, n) => {
            const lang = track.language || 'und';
            groups.push({
                id: tier.groupId,
                label: labels[n],
                audioBitrateKbps: isAlreadyABR
                    ? track.bitrateKbps || tier.bitrateKbps
                    : tier.bitrateKbps,
                channels: isAlreadyABR ? track.channels : tier.channels,
                audioCodec: 'aac',
                sourceTrackIndex: track.index,
                language: lang === 'und' ? undefined : lang,
                copyStream: isAlreadyABR ? true : undefined,
                vbr: !isAlreadyABR,
            });
        });
    }

    return groups;
}

/**
 * Whether a track's audio can be handed to the output as it is.
 *
 * AAC only. The API copies whatever it is given, but the HLS it writes says
 * `mp4a.40.2` for every audio rendition, and a copied AC-3 or PCM track would
 * be a stream the player was told is something else. No courtesy rule on the
 * API side backs this up — it only steers what the Copy switch does.
 */
export function audioCopyable(track: AudioTrackInfo | undefined): boolean {
    return track?.codec?.toLowerCase() === 'aac';
}

/**
 * `group` copied from `track`: the source's own bitrate and channels, since
 * that is what a copy carries — and what a quick cut that falls back to
 * re-encoding will be asked for, as it is for a copied video rung.
 */
export function copiedAudioGroup(
    group: AudioGroup,
    track: AudioTrackInfo | undefined
): AudioGroup {
    // Only a layout the API accepts: it validates channels against 1, 2, 6
    // and 8, and a copy never uses the number anyway. The group's own value
    // can be the source's 3 or 5 too — the suggestion mirrors it — so stereo
    // is the last resort.
    const valid = (n: number | undefined) => [1, 2, 6, 8].includes(n ?? 0);
    const channels = valid(track?.channels)
        ? track!.channels
        : valid(group.channels)
          ? group.channels
          : 2;
    return {
        ...group,
        copyStream: true,
        vbr: false,
        audioBitrateKbps: track?.bitrateKbps || group.audioBitrateKbps,
        channels,
    };
}

/**
 * Every group copied, when every track they name can be — otherwise null, and
 * the caller re-encodes the audio rather than copy only some of it. Null rather
 * than the groups as they came: a suggestion for a source with its own audio
 * ladder arrives already copied, AC-3 and all.
 *
 * A tier that would then copy exactly the tracks an earlier tier copies is
 * dropped: a source without its own audio ladder puts every track in every
 * tier, and copied, those tiers are the same bytes uploaded again. Such tiers
 * are always a trailing run (see `buildSuggestedAudioGroups`), so a caller
 * that maps renditions to tiers by position lands on the last survivor. A
 * source with its own audio ladder copies a different track per tier and keeps
 * all of them.
 */
export function copyAudioGroups(
    groups: readonly AudioGroup[],
    audioTracks: readonly AudioTrackInfo[]
): AudioGroup[] | null {
    const trackOf = (g: AudioGroup) =>
        audioTracks.find((t) => t.index === g.sourceTrackIndex);
    if (!groups.every((g) => audioCopyable(trackOf(g)))) return null;

    const copied = groups.map((g) => copiedAudioGroup(g, trackOf(g)));
    const seen = new Set<string>();
    const keep = new Set<string>();
    for (const id of new Set(copied.map((g) => g.id))) {
        const tracks = copied
            .filter((g) => g.id === id)
            .map((g) => g.sourceTrackIndex)
            .sort((a, b) => a - b)
            .join(',');
        if (seen.has(tracks)) continue;
        seen.add(tracks);
        keep.add(id);
    }
    return copied.filter((g) => keep.has(g.id));
}

/**
 * Names a listener can actually pick between, one per track in the tier.
 *
 * A source-provided name wins when it is unique. What it cannot do is stand in
 * for several tracks at once, and sources name tracks unhelpfully often — one
 * broadcast carried four separate languages, none language-tagged, three of them
 * reaching the encode config named "NA". Anything that would appear twice in a
 * group is qualified by the source track it came from.
 */
function labelsForTier(tracks: readonly AudioTrackInfo[]): string[] {
    // The same in every tier: a listener picks a language, and the quality
    // follows the video, so a tier in the name only changes it as they watch.
    const base = tracks.map((track) => {
        if (track.name) return track.name;
        const lang = track.language || 'und';
        if (lang !== 'und') return languageName(lang) ?? lang.toUpperCase();
        return 'Audio';
    });

    const seen = new Map<string, number>();
    for (const label of base) seen.set(label, (seen.get(label) ?? 0) + 1);

    // Only qualify what would otherwise collide. Sources name their tracks
    // unhelpfully more often than not — a broadcast arrived with four separate
    // languages all called "NA" — and identical entries in one group give a
    // listener no way to choose between them.
    return base.map((label, i) =>
        (seen.get(label) ?? 0) > 1 ? `${label} (track ${tracks[i].index})` : label
    );
}
