/** Small changes to the text of a script, and what changed between two versions of one. */

export interface Replacement {
    /** Text that is in the script exactly once. */
    old: string;
    new: string;
}

/** Why a replacement does not fit the code. */
export interface Misfit {
    index: number;
    /** How often its old text is there: 0, or more than once. */
    found: number;
}

const count = (text: string, part: string): number => text.split(part).length - 1;

/** All of them, one after the other, or the ones that do not fit. */
export function replaceText(code: string, replacements: Replacement[]): { code: string } | { misfits: Misfit[] } {
    const misfits: Misfit[] = [];
    replacements.forEach(({ old, new: text }, index) => {
        const found = old ? count(code, old) : 0;
        if (found !== 1) misfits.push({ index, found });
        else code = code.replace(old, () => text);
    });
    return misfits.length ? { misfits } : { code };
}

/** Longer stretches than this are not compared line by line. */
const MAX_COMPARED = 1500;

/** The lines that differ, with `-` and `+`, and the line before each place. Empty if nothing differs. */
export function changedLines(before: string, after: string): string[] {
    const a = before.split('\n');
    const b = after.split('\n');
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let end = 0;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const x = a.slice(start, a.length - end);
    const y = b.slice(start, b.length - end);

    // same[i][j]: how many lines of x from i and y from j can be kept.
    const comparable = x.length <= MAX_COMPARED && y.length <= MAX_COMPARED;
    const same = comparable ? Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1)) : [];
    if (comparable) {
        for (let i = x.length - 1; i >= 0; i--) {
            for (let j = y.length - 1; j >= 0; j--) same[i][j] = x[i] === y[j] ? same[i + 1][j + 1] + 1 : Math.max(same[i + 1][j], same[i][j + 1]);
        }
    }
    const out: string[] = [];
    let previous: string | undefined = a[start - 1];
    let open = false;
    const add = (line: string) => {
        if (!open && previous !== undefined) out.push(`  ${previous}`);
        open = true;
        out.push(line);
    };
    for (let i = 0, j = 0; i < x.length || j < y.length;) {
        if (comparable && i < x.length && j < y.length && x[i] === y[j]) {
            previous = x[i];
            open = false;
            i++;
            j++;
        } else if (i < x.length && (j >= y.length || !comparable || same[i + 1][j] >= same[i][j + 1])) {
            add(`- ${x[i++]}`);
        } else {
            add(`+ ${y[j++]}`);
        }
    }
    return out;
}
