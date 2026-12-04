import { escape, glob, hasMagic } from 'glob';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface GlobOptions {
    /** include directories in the results; defaults to true */
    matchDirectories?: boolean;
    /** a matched directory also matches everything under it; defaults to true */
    implicitDescendants?: boolean;
    /** follow symbolic links while searching; defaults to true */
    followSymbolicLinks?: boolean;
}

export interface Globber {
    glob(): Promise<string[]>;
}

/**
 * The part of @actions/glob these actions use, on glob v15: newline separated patterns applied in order, `!` excludes and `#` comments.
 * @actions/glob pins a minimatch with a published advisory, and its fix needs minimatch 11, which @actions/glob can't run on.
 */
export async function create(patterns: string, options: GlobOptions = {}): Promise<Globber> {
    return { glob: () => match(patterns, options) };
}

// backslashes are path separators on Windows, as in @actions/glob; elsewhere they escape
const windows = process.platform === 'win32';

async function match(patterns: string, options: GlobOptions): Promise<string[]> {
    const lines = patterns.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith('#'));
    if (!lines.some(line => !line.startsWith('!'))) { return []; }
    const matchDirectories = options.matchDirectories ?? true;
    const implicitDescendants = options.implicitDescendants ?? true;
    const follow = options.followSymbolicLinks ?? true;
    // keyed case-insensitively on Windows, so an exclude removes a match whatever its casing
    const found = new Map<string, string>();
    // later patterns win, so an exclude can be undone by a later include
    for (const line of lines) {
        const exclude = line.startsWith('!');
        const pattern = expandHome(exclude ? line.substring(1).trim() : line);
        for (const file of await expand(pattern, implicitDescendants, follow)) {
            const key = windows ? file.toLowerCase() : file;
            if (exclude) {
                found.delete(key);
            } else if (!found.has(key)) {
                found.set(key, file);
            }
        }
    }
    const results: string[] = [];
    for (const file of found.values()) {
        // following links, a broken link is left out, as in @actions/glob
        let stats: fs.Stats;
        try {
            stats = follow ? await fs.promises.stat(file) : await fs.promises.lstat(file);
        } catch {
            continue;
        }
        if (!matchDirectories && stats.isDirectory()) { continue; }
        results.push(file);
    }
    return results.sort();
}

/** a leading `~` is the home directory, as in @actions/glob */
function expandHome(pattern: string): string {
    if (pattern !== '~' && !pattern.startsWith('~/') && !(windows && pattern.startsWith('~\\'))) { return pattern; }
    return escape(os.homedir(), { windowsPathsNoEscape: windows }) + pattern.substring(1);
}

async function expand(pattern: string, implicitDescendants: boolean, follow: boolean): Promise<string[]> {
    // @actions/glob matches braces and extglob characters literally, and ignores case only on Windows
    const globOptions = { absolute: true, dot: true, follow, nobrace: true, noext: true, nocase: windows, windowsPathsNoEscape: windows };
    const searchPatterns = implicitDescendants ? [pattern, `${pattern}/**`] : [pattern];
    const matches = (await glob(searchPatterns, globOptions)).map(file => path.resolve(file));
    const root = literalRoot(pattern);
    const results: string[] = [];
    const realpaths = new Map<string, string | null>();
    for (const file of matches) {
        // following links, a path through a link back to one of its own parents is a cycle, as in @actions/glob;
        // without following, nothing under a symlinked directory matches, though the link itself still can
        const skip = follow ? await throughCycle(root, file, realpaths) : await underSymlink(root, file);
        if (!skip) { results.push(file); }
    }
    return results;
}

/** the directories from the search root down to the parent of a match, or none when the match is outside the root */
function parentChain(root: string, file: string): string[] {
    const relative = path.relative(root, file);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) { return []; }
    const chain = [root];
    for (const segment of relative.split(path.sep).slice(0, -1)) {
        chain.push(path.join(chain[chain.length - 1], segment));
    }
    return chain;
}

async function throughCycle(root: string, file: string, realpaths: Map<string, string | null>): Promise<boolean> {
    const seen = new Set<string>();
    for (const directory of parentChain(root, file)) {
        if (!realpaths.has(directory)) {
            const real = await fs.promises.realpath(directory).catch(() => null);
            realpaths.set(directory, real && windows ? real.toLowerCase() : real);
        }
        const real = realpaths.get(directory);
        if (!real) { return false; }
        if (seen.has(real)) { return true; }
        seen.add(real);
    }
    return false;
}

/** the leading part of a pattern without wildcards, where the search starts */
function literalRoot(pattern: string): string {
    const segments = pattern.split(windows ? /[\\/]/ : /\//);
    const literal: string[] = [];
    for (const segment of segments) {
        if (hasMagic(segment, { nobrace: true, noext: true, windowsPathsNoEscape: windows })) { break; }
        literal.push(segment);
    }
    return path.resolve(literal.join('/') || '.');
}

async function underSymlink(root: string, file: string): Promise<boolean> {
    for (const directory of parentChain(root, file)) {
        try {
            if ((await fs.promises.lstat(directory)).isSymbolicLink()) { return true; }
        } catch {
            return true;
        }
    }
    return false;
}
