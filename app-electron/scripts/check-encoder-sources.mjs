/**
 * Refuses to package an encoder that is not an LGPL build, or that is missing
 * an encoder or muxer build.sh now configures, before anything is packaged.
 *
 * `verify-package.mjs` already asserts the licence, but only on the artefact —
 * after electron-builder has spent minutes producing an installer that then
 * cannot ship. The inputs are knowable in seconds: `build.sh` writes
 * BUILDCONF.txt beside each binary, recording exactly what it configured.
 *
 * `bin/<target>/` is not tracked, so what sits there is whatever the last build
 * left. A target built before the LGPL switch, or before an encoder or muxer
 * was added, is indistinguishable from a current one until something reads it.
 *
 * Usage: check-encoder-sources.mjs darwin-arm64 darwin-x64
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin');

/** Mirrors verify-package.mjs — the same policy, asserted earlier. */
const FORBIDDEN_FLAGS = /--enable-(?:gpl|nonfree|version3)\b/g;

const BUILD_SH = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'ffmpeg-build',
    'build.sh'
);

/**
 * The encoders and muxers build.sh configures for `target`, read from the
 * script itself so there is one list: the shared `encoders="..."` and
 * `muxers="..."` lines, plus the `<glob>) encoders="$encoders,..."` append of
 * whichever `case` arm matches the target.
 *
 * A binary built before an entry was added is missing an output the API
 * writes with, and nothing says so until that code path runs: a build without
 * `rawvideo` failed every angle-detection frame grab and quietly treated every
 * quality as its own angle.
 */
function requiredFor(target, script) {
    const required = {};
    for (const [kind, name] of [
        ['encoder', 'encoders'],
        ['muxer', 'muxers'],
    ]) {
        const base = script.match(new RegExp(`^${name}="([^"]*)"`, 'm'));
        if (!base) throw new Error(`build.sh has no ${name}="..." line`);
        const names = base[1].split(',');
        const appends = new RegExp(
            String.raw`^\s*([\w*-]+)\)\s*${name}="\$${name},([^"]*)"`,
            'gm'
        );
        for (const [, glob, extra] of script.matchAll(appends)) {
            const arm = new RegExp(`^${glob.replaceAll('*', '.*')}$`);
            if (arm.test(target)) names.push(...extra.split(','));
        }
        required[kind] = names.filter(Boolean);
    }
    return required;
}

/** What `--enable-<kind>='a,b,c'` (quoted or not) in a BUILDCONF.txt enabled. */
function configured(conf, kind) {
    const list = conf.match(
        new RegExp(String.raw`--enable-${kind}='?([^'\s]*)'?(?:\s|$)`)
    )?.[1];
    return new Set((list ?? '').split(',').filter(Boolean));
}

const targets = process.argv.slice(2);
if (!targets.length) {
    console.error('Usage: check-encoder-sources.mjs <target> [target...]');
    process.exit(2);
}

const problems = [];

for (const target of targets) {
    const dir = join(BIN, target);

    if (!existsSync(dir)) {
        problems.push(
            `${target}: not built — run \`ffmpeg-build/build.sh ${target}\``
        );
        continue;
    }

    const conf = join(dir, 'BUILDCONF.txt');
    if (!existsSync(conf)) {
        // Written by every build.sh run, so its absence means these binaries
        // predate the LGPL switch rather than that something went wrong.
        problems.push(
            `${target}: no BUILDCONF.txt, so these binaries predate the LGPL build — ` +
                `rebuild with \`ffmpeg-build/build.sh ${target}\``
        );
        continue;
    }

    const confText = readFileSync(conf, 'utf8');
    const flags = [...new Set(confText.match(FORBIDDEN_FLAGS) ?? [])];
    if (flags.length) {
        problems.push(
            `${target}: configured with ${flags.join(', ')} — the licensing policy ` +
                `requires an LGPL build. Rebuild with \`ffmpeg-build/build.sh ${target}\``
        );
        continue;
    }

    // A GPL text here would travel with an LGPL binary and misdescribe it.
    const strays = readdirSync(dir).filter((f) => /^GPL-.*\.txt$/.test(f));
    if (strays.length) {
        problems.push(
            `${target}: ${strays.join(', ')} left from an earlier build — rebuild with ` +
                `\`ffmpeg-build/build.sh ${target}\``
        );
        continue;
    }

    const required = requiredFor(target, readFileSync(BUILD_SH, 'utf8'));
    const missing = Object.entries(required).flatMap(([kind, names]) => {
        const have = configured(confText, kind);
        return names.filter((n) => !have.has(n)).map((n) => `${kind} ${n}`);
    });
    if (missing.length) {
        problems.push(
            `${target}: built without ${missing.join(', ')}, which build.sh now ` +
                `configures — rebuild with \`ffmpeg-build/build.sh ${target}\``
        );
        continue;
    }

    console.log(
        `  ✓ ${target}: LGPL build, no forbidden flags, every encoder and muxer build.sh configures`
    );
}

if (problems.length) {
    console.error(`\n  ✗ ${problems.length} problem(s), nothing packaged:\n`);
    for (const p of problems) console.error(`      - ${p}`);
    console.error('');
    process.exit(1);
}
