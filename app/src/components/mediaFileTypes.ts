/**
 * The file extensions the encoder accepts as a source, kept equal to the encoder service's own list (a test checks
 * that). A file window filtered on `video/*` alone hides formats the computer has no type registered for, such as
 * MKV on most Windows and macOS machines, so every extension is named as well.
 */
export const MEDIA_FILE_EXTENSIONS = [
    '.mp4',
    '.mkv',
    '.mov',
    '.avi',
    '.webm',
    '.flv',
    '.wmv',
    '.m4v',
    '.ts',
    '.mts',
    '.m2ts',
    '.mpg',
    '.mpeg',
    '.3gp',
    '.3g2',
    '.mxf',
    '.ogv',
    '.mp3',
    '.aac',
    '.flac',
    '.wav',
    '.ogg',
    '.m4a',
    '.wma',
    '.opus',
    '.aiff',
] as const;

/** The `accept` of a source file input: every accepted extension, and any file the computer calls audio or video. */
export const MEDIA_FILE_ACCEPT = [
    'video/*',
    'audio/*',
    ...MEDIA_FILE_EXTENSIONS,
].join(',');
