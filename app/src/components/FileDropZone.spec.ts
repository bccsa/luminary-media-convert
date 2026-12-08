import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import FileDropZone from './FileDropZone.vue';
import { MEDIA_FILE_EXTENSIONS } from './mediaFileTypes';
import { ALLOWED_EXTENSIONS } from '../../../api/src/encode/services/media-extensions';

const acceptOf = () =>
    (
        mount(FileDropZone).find('input[type="file"]').attributes('accept') ??
        ''
    ).split(',');

/**
 * The drop zone's file window is the browser's: it filters on `accept`, and `video/*` alone hides files whose type
 * the computer does not know, such as MKV.
 */
describe('FileDropZone', () => {
    it('names MKV in its file window, so MKV files are not hidden', () => {
        expect(acceptOf()).toContain('.mkv');
    });

    it('offers every extension the encoder accepts, and no other', () => {
        const named = acceptOf().filter((entry) => entry.startsWith('.'));
        expect([...named].sort()).toEqual([...ALLOWED_EXTENSIONS].sort());
        expect([...MEDIA_FILE_EXTENSIONS].sort()).toEqual(
            [...ALLOWED_EXTENSIONS].sort()
        );
    });

    it('still offers any file the computer calls audio or video', () => {
        expect(acceptOf()).toEqual(
            expect.arrayContaining(['video/*', 'audio/*'])
        );
    });
});
