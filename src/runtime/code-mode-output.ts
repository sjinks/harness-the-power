export const PREVIEW_CHARACTERS = 8_000;
const INDEX_CHARACTERS = 2_400;
const MAX_INDEX_SECTIONS = 16;

export interface CodeOutcome {
    success: boolean;
    result?: unknown;
    logs?: string[];
    error?: { message: string; name?: string; line?: number };
    resultId?: string;
    page?: { offset: number; nextOffset?: number; totalCharacters: number; text: string };
}

/** End of a value in our own JSON.stringify output, without parsing or copying large nested values. */
function jsonValueEnd(text: string, start: number): number {
    let depth = 0;
    let quoted = false;
    for (let i = start; i < text.length; i++) {
        const character = text[i];
        if (quoted) {
            if (character === '\\') {
                i++;
            } else if (character === '"') {
                quoted = false;
                if (depth === 0) {
                    return i + 1;
                }
            }
        } else if (character === '"') {
            quoted = true;
        } else if (character === '{' || character === '[') {
            depth++;
        } else if (character === '}' || character === ']') {
            if (depth === 0) {
                return i;
            }
            if (--depth === 0) {
                return i + 1;
            }
        } else if (character === ',' && depth === 0) {
            return i;
        }
    }
    return text.length;
}

/** Locate shallow batch members in the exact JSON that the existing pager returns. */
function resultSectionIndex(serialized: string): { text: string; prefixes: string[] } {
    let start = 1;
    while (start < serialized.length - 1) {
        const keyEnd = jsonValueEnd(serialized, start);
        const valueStart = keyEnd + 1; // JSON.stringify emits no space around the colon.
        if (serialized.slice(start, keyEnd) === '"result"') {
            start = valueStart;
            break;
        }
        start = jsonValueEnd(serialized, valueStart) + 1;
    }
    const array = serialized[start] === '[';
    if (!array && serialized[start] !== '{') {
        return { text: '', prefixes: [] };
    }
    const closing = array ? ']' : '}';
    const lines: string[] = [];
    const prefixes: string[] = [];
    let characters = 0;
    let cursor = start + 1;
    while (serialized[cursor] !== closing && lines.length < MAX_INDEX_SECTIONS) {
        const keyEnd = array ? cursor : jsonValueEnd(serialized, cursor);
        const key = array ? String(lines.length) : serialized.slice(cursor, keyEnd);
        const label = key.length <= 96 ? key : `${key.slice(0, 93)}…`;
        const offset = array ? cursor : keyEnd + 1;
        const end = jsonValueEnd(serialized, offset);
        const excerpt = serialized.slice(offset, Math.min(end, offset + 100));
        const line = `- offset ${offset}, length ${end - offset}: result[${label}] = ${excerpt}${end - offset > 100 ? '…' : ''}\n`;
        if (characters + line.length > INDEX_CHARACTERS) {
            break;
        }
        lines.push(line);
        // An unabridged object label supplies the same file identity as its
        // returned member. Truncated labels cannot prove the complete key.
        prefixes.push(!array && key === label ? `{${key}:${excerpt}` : excerpt);
        characters += line.length;
        cursor = end + (serialized[end] === ',' ? 1 : 0);
    }
    if (!lines.length) {
        return { text: '', prefixes: [] };
    }
    const remaining = serialized[cursor] === closing ? '' : `More result sections begin at offset ${cursor}.\n`;
    return { text: `Result sections (offsets into the complete JSON):\n${lines.join('')}${remaining}`, prefixes };
}

interface RenderedOutcome {
    modelOutput: { type: 'json' | 'text'; value: unknown };
    jsonPrefixes?: string[];
    diagnostic?: string;
    partialDiagnostic?: boolean;
}

function renderOutcome(output: unknown): RenderedOutcome {
    const result = output as CodeOutcome;
    if (result.page) {
        const { offset, nextOffset, totalCharacters, text } = result.page;
        return {
            modelOutput: {
                type: 'text',
                value: `Result characters ${offset}-${offset + text.length} of ${totalCharacters}. ${nextOffset === undefined ? 'End of result.' : `Read resultId ${result.resultId} with offset ${nextOffset} for the next page.`}\n${text}`,
            },
        };
    }
    const serialized = JSON.stringify(result);
    if (serialized.length <= PREVIEW_CHARACTERS) {
        return { modelOutput: { type: 'json', value: output } };
    }
    const error = result.error ? `\nError: ${result.error.message.slice(0, 800)}` : '';
    const index = result.resultId ? resultSectionIndex(serialized) : { text: '', prefixes: [] };
    const retrieval = result.resultId
        ? index.text
            ? `Read hidden sections with execute_typescript({"resultId":"${result.resultId}","offset":<section offset>}); do not rerun the source reads.`
            : `Read resultId ${result.resultId} with offset 0 to retrieve the complete JSON result.`
        : 'Complete result is in conversation history.';
    const header = `Code Mode ${result.success ? 'succeeded' : 'failed'}. Result truncated (${serialized.length} characters). ${retrieval}${error}\n${index.text}`;
    const jsonPrefix = serialized.slice(0, Math.max(0, PREVIEW_CHARACTERS - header.length));
    return {
        modelOutput: { type: 'text', value: header + jsonPrefix },
        jsonPrefixes: [jsonPrefix, ...index.prefixes],
        diagnostic: result.error?.message.slice(0, 800),
        partialDiagnostic: (result.error?.message.length ?? 0) > 800,
    };
}

/** The raw result is persisted by Mastra; only its model-facing projection is limited. */
export function codeModelOutput(output: unknown): RenderedOutcome['modelOutput'] {
    return renderOutcome(output).modelOutput;
}

/** Locate complete encoded source lines without materializing full hidden values. */
export function codePageEvidence(serialized: string, page: NonNullable<CodeOutcome['page']>, paths: Set<string>) {
    const lines: { path: string; number: number; text: string }[] = [];
    const fragments: { value: unknown; source?: string }[] = [];
    if (!page.text.length) {
        return { lines, fragments };
    }
    const limit = page.offset + page.text.length;
    const pending: { start: number; end: number; source?: string; fragments: boolean }[] = [
        { start: 0, end: serialized.length, fragments: true },
    ];
    while (pending.length) {
        const { start, end, source: inherited, fragments: collect } = pending.pop()!;
        if (end <= page.offset || start >= limit) {
            continue;
        }
        const token = serialized[start];
        if (token === '"') {
            let source = inherited;
            let lineStart = start + 1;
            const whole = start >= page.offset && end <= limit;
            for (let cursor = lineStart; cursor < Math.min(end, limit); cursor++) {
                const closing = cursor === end - 1;
                const newline = serialized[cursor] === '\\' && serialized[cursor + 1] === 'n';
                if (closing || newline) {
                    const complete = lineStart >= page.offset && cursor + (newline ? 2 : 1) <= limit;
                    // A short header can identify a later page of the same string,
                    // but never expose any hidden content as delivered evidence.
                    if (complete || (!source && cursor - lineStart <= 4096)) {
                        const text = JSON.parse(`"${serialized.slice(lineStart, cursor)}"`) as string;
                        const header = [...paths].find(
                            (path) => text.trim() === path || text.trim().startsWith(`${path} (`),
                        );
                        source = header ?? source;
                        if (collect && complete && !whole) {
                            fragments.push({ value: text, source });
                        }
                        const line = complete && source ? /^(\d+)→(.*)$/.exec(text.trimStart()) : null;
                        if (line) {
                            lines.push({ path: source!, number: Number(line[1]), text: line[2] });
                        }
                    }
                    lineStart = cursor + (newline ? 2 : 1);
                }
                if (serialized[cursor] === '\\') {
                    cursor += serialized[cursor + 1] === 'u' ? 5 : 1;
                }
            }
            if (collect && whole) {
                fragments.push({ value: JSON.parse(serialized.slice(start, end)) as unknown, source });
            }
            continue;
        }
        if (token !== '{' && token !== '[') {
            continue;
        }
        const object = token === '{';
        let source = inherited;
        // path may follow the content field. Inspect shallow members first;
        // jsonValueEnd skips their nested contents without materializing them.
        if (object) {
            for (let cursor = start + 1; cursor < end - 1;) {
                const keyEnd = jsonValueEnd(serialized, cursor);
                const valueStart = keyEnd + 1;
                const valueEnd = jsonValueEnd(serialized, valueStart);
                if (serialized.slice(cursor, keyEnd) === '"path"' && valueEnd - valueStart <= 4098) {
                    const path: unknown = JSON.parse(serialized.slice(valueStart, valueEnd));
                    if (typeof path === 'string' && paths.has(path)) {
                        source = path;
                    }
                }
                cursor = valueEnd + 1;
            }
        }
        const whole = start >= page.offset && end <= limit;
        if (collect && whole) {
            fragments.push({ value: JSON.parse(serialized.slice(start, end)) as unknown, source });
        }
        for (let cursor = start + 1; cursor < end - 1 && cursor < limit;) {
            const keyEnd = object ? jsonValueEnd(serialized, cursor) : cursor;
            const valueStart = object ? keyEnd + 1 : cursor;
            const valueEnd = jsonValueEnd(serialized, valueStart);
            let childSource = source;
            if (object && keyEnd - cursor <= 4098) {
                const key = JSON.parse(serialized.slice(cursor, keyEnd)) as string;
                if (paths.has(key)) {
                    childSource = key;
                }
            }
            if (valueEnd > page.offset && valueStart < limit) {
                pending.push({ start: valueStart, end: valueEnd, source: childSource, fragments: collect && !whole });
            }
            cursor = valueEnd + 1;
        }
    }
    return { lines, fragments };
}

/** Decode only the displayed prefix of our own JSON, preserving object/file identity.
 * Missing keys and incomplete primitives stay absent; a partial string contributes
 * only complete encoded characters. Depth and work are bounded by the preview.
 */
function readJsonPrefix(text: string, partialStrings: WeakSet<object>): unknown {
    const missing = Symbol('missing');
    let cursor = 0;
    let completeString = false;
    const string = (partial: boolean): string | typeof missing => {
        completeString = false;
        const start = cursor++;
        let end = cursor;
        while (cursor < text.length) {
            const character = text[cursor];
            if (character === '"') {
                cursor++;
                completeString = true;
                return JSON.parse(text.slice(start, cursor)) as string;
            }
            if (character === '\\') {
                const length = text[cursor + 1] === 'u' ? 6 : 2;
                if (cursor + length > text.length) {
                    break;
                }
                cursor += length;
            } else {
                cursor++;
            }
            end = cursor;
        }
        cursor = text.length;
        return partial ? (JSON.parse(`${text.slice(start, end)}"`) as string) : missing;
    };
    interface Frame {
        value: unknown[] | Record<string, unknown>;
        array: boolean;
        phase: 'key' | 'value' | 'after';
        key?: string;
    }
    const stack: Frame[] = [];
    let result: unknown;
    // An explicit stack also bounds deeply nested user results by preview size,
    // without depending on the JavaScript call-stack limit.
    while (cursor < text.length) {
        const parent = stack.at(-1);
        const closing = parent?.array ? ']' : '}';
        if (parent && text[cursor] === closing) {
            cursor++;
            stack.pop();
            if (!stack.length) {
                break;
            }
            continue;
        }
        if (parent?.phase === 'after') {
            if (text[cursor++] !== ',') {
                break;
            }
            parent.phase = parent.array ? 'value' : 'key';
            continue;
        }
        if (parent?.phase === 'key') {
            if (text[cursor] !== '"') {
                break;
            }
            const key = string(false);
            if (key === missing || text[cursor++] !== ':') {
                break;
            }
            parent.key = key;
            parent.phase = 'value';
        }
        if (cursor >= text.length) {
            break;
        }
        const character = text[cursor];
        let entry: unknown;
        let child: Frame | undefined;
        if (character === '{' || character === '[') {
            const array = character === '[';
            entry = array ? [] : Object.create(null);
            child = { value: entry as Frame['value'], array, phase: array ? 'value' : 'key' };
            cursor++;
        } else if (character === '"') {
            entry = string(true);
            if (!completeString) {
                entry = { text: entry };
                partialStrings.add(entry as object);
            }
        } else {
            const start = cursor;
            while (cursor < text.length && !',]}'.includes(text[cursor])) {
                cursor++;
            }
            // At the cut, a valid numeric prefix may be part of a larger value.
            if (cursor === text.length) {
                break;
            }
            entry = JSON.parse(text.slice(start, cursor));
        }
        if (parent) {
            if (parent.array) {
                (parent.value as unknown[]).push(entry);
            } else {
                Object.defineProperty(parent.value, parent.key!, {
                    value: entry,
                    enumerable: true,
                    configurable: true,
                    writable: true,
                });
            }
            parent.phase = 'after';
        } else {
            result = entry;
        }
        if (child) {
            stack.push(child);
        } else if (!stack.length) {
            break;
        }
    }
    return result;
}

export interface VisibleCodeModeEvidence {
    value: unknown;
    // Only decoder-owned fragments can be partial; user payload fields cannot spoof this marker.
    partialStrings: WeakSet<object>;
}

/** Read-progress accounting must not consume source lines hidden by our preview. */
export function visibleCodeModeEvidence(output: unknown): VisibleCodeModeEvidence | undefined {
    try {
        const { modelOutput, jsonPrefixes, diagnostic, partialDiagnostic } = renderOutcome(output);
        const partialStrings = new WeakSet<object>();
        let shownDiagnostic: unknown = diagnostic;
        if (partialDiagnostic) {
            shownDiagnostic = { text: diagnostic };
            partialStrings.add(shownDiagnostic as object);
        }
        return {
            value:
                jsonPrefixes === undefined
                    ? modelOutput.value
                    : [...jsonPrefixes.map((prefix) => readJsonPrefix(prefix, partialStrings)), shownDiagnostic],
            partialStrings,
        };
    } catch {
        // Invalid post-hook values grant no extra delivered-evidence credit.
        return undefined;
    }
}
