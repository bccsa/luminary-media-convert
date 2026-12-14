import { execFile } from 'child_process';
import { promisify } from 'util';
import { ffprobeBin } from './ffbin.js';

const execFileAsync = promisify(execFile);

/**
 * Codec names of a source's audio tracks, in track order (`0:a:N` is entry
 * N). Empty when the probe fails: a caller then adds nothing it would only
 * add for a known codec.
 */
export async function probeAudioCodecs(inputPath: string): Promise<string[]> {
    try {
        const { stdout } = await execFileAsync(
            ffprobeBin(),
            [
                '-v',
                'error',
                '-select_streams',
                'a',
                '-show_entries',
                'stream=codec_name',
                '-of',
                'csv=p=0',
                inputPath,
            ],
            { timeout: 30_000 }
        );
        return String(stdout ?? '')
            .trim()
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
    } catch {
        return [];
    }
}

/**
 * The bitstream filter an audio stream copy into fMP4 needs, if any.
 *
 * AAC in MPEG-TS is ADTS-framed, and fMP4 needs it raw with its config in the
 * init. The `mp4` muxer would add `aac_adtstoasc` itself; the HLS muxer's fMP4
 * output does not, and refuses the first packet instead. The filter passes AAC
 * that is already raw (MKV, MP4) through untouched, but refuses any other
 * codec, so it is only added for AAC.
 *
 * `index` is the output audio stream the option applies to, for a command
 * that writes several.
 */
export function audioCopyBitstreamArgs(
    codec: string | undefined,
    index?: number
): string[] {
    if (codec !== 'aac') return [];
    return [
        index === undefined ? '-bsf:a' : `-bsf:a:${index}`,
        'aac_adtstoasc',
    ];
}
