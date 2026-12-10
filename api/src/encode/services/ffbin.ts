/**
 * Where ffmpeg and ffprobe live.
 *
 * Standalone, they are whatever the shell would find: the developer installed
 * them, and PATH is the answer. The packaged desktop app ships its own builds
 * next to the executable, because a user who downloaded a video converter has
 * not also installed a media toolchain, and the one they might have could be
 * any version with any set of encoders compiled in.
 *
 * Read from the environment on every call rather than captured once, so the
 * embedding host can set them before Nest instantiates anything and services
 * constructed at any point afterwards all agree.
 */

import { join } from 'path';

/** The ffmpeg executable to spawn: `FFMPEG_PATH`, else PATH lookup. */
export const ffmpegBin = (): string => process.env.FFMPEG_PATH || 'ffmpeg';

/** The ffprobe executable to spawn: `FFPROBE_PATH`, else PATH lookup. */
export const ffprobeBin = (): string => process.env.FFPROBE_PATH || 'ffprobe';

/**
 * The same binary, safe to paste into a shell command string.
 *
 * `execFile` takes the path as an argument and needs none of this; the couple
 * of capability probes that go through `execSync` do, and an installation path
 * with a space in it — `/Applications/Luminary Media Convert.app/...` on a Mac,
 * always — would otherwise be read as a command plus an argument.
 */
export const shellQuote = (bin: string): string =>
    /[\s"'$`\\]/.test(bin) ? `"${bin.replace(/(["$`\\])/g, '\\$1')}"` : bin;

/** {@link ffmpegBin} quoted for a shell command line. */
export const ffmpegShellBin = (): string => shellQuote(ffmpegBin());

/**
 * An output path for FFmpeg's HLS muxer, always with `/` separators.
 *
 * These strings do not stay on the filesystem: the muxer derives the URIs it
 * writes into `master.m3u8` from the playlist path it was given. `join()` is
 * platform-specific, so on Windows the master came out carrying
 * `stream_720p_1280x720\playlist.m3u8` — a backslash is not a separator in a
 * URL, so a player resolves the whole thing as one filename, fetches the wrong
 * base, and every `#EXT-X-MAP` init 404s. The collection uploads perfectly and
 * is unplayable, on Windows only.
 *
 * The muxer also places the fMP4 init file (`-hls_fmp4_init_filename`) next to
 * the playlist by cutting the playlist path at its last `/` — and only `/`
 * (`strrchr(m3u8_name, '/')` in libavformat/hlsenc.c). Given a path made of
 * backslashes it finds none and writes the init into ffmpeg's working
 * directory instead, where nothing reading the stream directory finds it. That
 * made every quick cut on Windows fall back to a full re-encode: the first
 * copy part's start could never be measured.
 *
 * FFmpeg accepts forward slashes on Windows (`C:/…`), so normalising costs
 * nothing and keeps the playlists spec-correct wherever they were produced.
 */
export function hlsOutputPath(...parts: string[]): string {
    return join(...parts).replace(/\\/g, '/');
}
