import { fullResultGuidance, hiddenSectionsGuidance, nextPageGuidance } from './prompts/code-mode.js';

export const PREVIEW_CHARACTERS = 8_000;
export const PAGE_CHARACTERS = 6_000;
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
                value: `Result characters ${offset}-${offset + text.length} of ${totalCharacters}. ${nextOffset === undefined ? 'End of result.' : nextPageGuidance(result.resultId, nextOffset)}\n${text}`,
            },
        };
    }

    const serialized = JSON.stringify(result);

    if (serialized.length <= PREVIEW_CHARACTERS) {
        return { modelOutput: { type: 'json', value: output } };
    }

    const error = result.error ? `\nError: ${result.error.message.slice(0, 800)}` : '';
    const index = result.resultId ? resultSectionIndex(serialized) : { text: '', prefixes: [] };
    let retrieval;

    if (result.resultId) {
        if (index.text) {
            retrieval = hiddenSectionsGuidance(result.resultId);
        } else {
            retrieval = fullResultGuidance(result.resultId);
        }
    } else {
        retrieval = 'Complete result is in conversation history.';
    }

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

interface EvidenceSpan {
    start: number;
    end: number;
    contentEnd?: number;
    source?: string;
}

/** Owned and evicted with one scoped serialized result. Indexes contain ranges, not copied file values. */
export class CodePageEvidenceIndex {
    readonly #text: string;
    #ends: Map<number, number> | undefined;
    #sources: Set<string> | undefined;
    #spans: EvidenceSpan[] = [];

    public constructor(text: string) {
        this.#text = text;
    }

    #prepare(paths: Set<string>): void {
        if (paths.size === this.#sources?.size && [...paths].every((path) => this.#sources!.has(path))) {
            return;
        }

        const text = this.#text;

        if (!this.#ends) {
            const ends = (this.#ends = new Map());
            const stack: number[] = [];

            for (let cursor = 0; cursor < text.length; cursor++) {
                const token = text[cursor];

                if (token === '"') {
                    const start = cursor++;

                    while (cursor < text.length && text[cursor] !== '"') {
                        cursor += text[cursor] === '\\' ? 2 : 1;
                    }

                    ends.set(start, cursor + 1);
                } else if (token === '{' || token === '[') {
                    stack.push(cursor);
                } else if (token === '}' || token === ']') {
                    ends.set(stack.pop()!, cursor + 1);
                }
            }
        }

        const endOf = (start: number) => this.#ends!.get(start) ?? jsonValueEnd(text, start);
        const headers = new Map([...paths].map((path, order) => [path, order]));
        const sourceHeader = (line: string): string | undefined => {
            const header = line.trim();
            let order = headers.get(header) ?? Infinity;
            let source = order < Infinity ? header : undefined;

            // A metadata suffix starts with " (". Check only those prefixes,
            // preserving the previous first-match preference in catalog order.
            for (let suffix = header.indexOf(' ('); suffix !== -1; suffix = header.indexOf(' (', suffix + 2)) {
                const path = header.slice(0, suffix);
                const candidate = headers.get(path) ?? Infinity;

                if (candidate < order) {
                    source = path;
                    order = candidate;
                }
            }

            return source;
        };
        const spans: EvidenceSpan[] = [];
        const pending: { start: number; end: number; source?: string }[] = [{ start: 0, end: text.length }];

        while (pending.length) {
            const { start, end, source: inherited } = pending.pop()!;
            const token = text[start];
            let source = inherited;

            if (token === '"') {
                let lineStart = start + 1;

                for (let cursor = lineStart; cursor < end; cursor++) {
                    const closing = cursor === end - 1;
                    const newline = text[cursor] === '\\' && text[cursor + 1] === 'n';

                    if (closing || newline) {
                        if (cursor - lineStart <= 4096) {
                            const line = JSON.parse(`"${text.slice(lineStart, cursor)}"`) as string;
                            source = sourceHeader(line) ?? source;
                        }

                        const lineEnd = cursor + (newline ? 2 : 1);

                        if (lineEnd - lineStart <= PAGE_CHARACTERS) {
                            spans.push({ start: lineStart, end: lineEnd, contentEnd: cursor, source });
                        }

                        lineStart = lineEnd;
                    }

                    if (text[cursor] === '\\') {
                        cursor += text[cursor + 1] === 'u' ? 5 : 1;
                    }
                }

                if (end - start <= PAGE_CHARACTERS) {
                    spans.push({ start, end, source });
                }

                continue;
            }

            if (token !== '{' && token !== '[') {
                continue;
            }

            const object = token === '{';

            if (object) {
                for (let cursor = start + 1; cursor < end - 1;) {
                    const keyEnd = endOf(cursor);
                    const valueStart = keyEnd + 1;
                    const valueEnd = endOf(valueStart);

                    if (text.slice(cursor, keyEnd) === '"path"' && valueEnd - valueStart <= 4098) {
                        const path: unknown = JSON.parse(text.slice(valueStart, valueEnd));

                        if (typeof path === 'string' && paths.has(path)) {
                            source = path;
                        }
                    }

                    cursor = valueEnd + 1;
                }
            }

            if (end - start <= PAGE_CHARACTERS) {
                spans.push({ start, end, source });
            }

            for (let cursor = start + 1; cursor < end - 1;) {
                const keyEnd = object ? endOf(cursor) : cursor;
                const valueStart = object ? keyEnd + 1 : cursor;
                const valueEnd = endOf(valueStart);
                let childSource = source;

                if (object && keyEnd - cursor <= 4098) {
                    const key = JSON.parse(text.slice(cursor, keyEnd)) as string;

                    if (paths.has(key)) {
                        childSource = key;
                    }
                }

                pending.push({ start: valueStart, end: valueEnd, source: childSource });
                cursor = valueEnd + 1;
            }
        }

        spans.sort((a, b) => a.start - b.start || b.end - a.end);
        this.#spans = spans;
        this.#sources = new Set(paths);
    }

    public read(page: NonNullable<CodeOutcome['page']>, paths: Set<string>) {
        const lines: { path: string; number: number; text: string }[] = [];
        const fragments: { value: unknown; source?: string }[] = [];

        if (!page.text.length) {
            return { lines, fragments };
        }

        this.#prepare(paths);
        const limit = page.offset + page.text.length;
        let low = 0;
        let high = this.#spans.length;

        while (low < high) {
            const middle = (low + high) >>> 1;

            if (this.#spans[middle].start < page.offset) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        let coveredUntil = page.offset;

        for (let index = low; index < this.#spans.length; index++) {
            const span = this.#spans[index];

            if (span.start >= limit) {
                break;
            }

            if (span.end > limit) {
                continue;
            }

            // An enclosing complete value already supplies this fragment.
            // Source-bearing line spans still need canonical line accounting.
            if (span.start < coveredUntil && (span.contentEnd === undefined || !span.source)) {
                continue;
            }

            const value: unknown =
                span.contentEnd === undefined
                    ? JSON.parse(this.#text.slice(span.start, span.end))
                    : JSON.parse(`"${this.#text.slice(span.start, span.contentEnd)}"`);

            if (span.contentEnd !== undefined && span.source) {
                const line = /^(\d+)→(.*)$/u.exec((value as string).trimStart());

                if (line) {
                    lines.push({ path: span.source, number: Number(line[1]), text: line[2] });
                }
            }

            if (span.start >= coveredUntil) {
                fragments.push({ value, source: span.source });
                coveredUntil = span.end;
            }
        }

        return { lines, fragments };
    }
}

/** Decode only the displayed prefix of our own JSON, preserving object/file identity.
 * Missing keys and incomplete primitives stay absent; a partial string contributes
 * only complete encoded characters. Depth and work are bounded by the preview.
 */
function readJsonPrefix(text: string, partialStrings: WeakSet<object>, partialContainers: WeakSet<object>): unknown {
    const missing = Symbol('missing');
    let cursor = 0;
    const string = (partial: boolean): { value: string | typeof missing; complete: boolean } => {
        const start = cursor++;
        let end = cursor;

        while (cursor < text.length) {
            const character = text[cursor];

            if (character === '"') {
                cursor++;

                return { value: JSON.parse(text.slice(start, cursor)) as string, complete: true };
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

        return { value: partial ? (JSON.parse(`${text.slice(start, end)}"`) as string) : missing, complete: false };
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

            const key = string(false).value;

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
            const parsed = string(true);
            entry = parsed.value;

            if (!parsed.complete) {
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

    for (const frame of stack) {
        partialContainers.add(frame.value);
    }

    return result;
}

export interface VisibleCodeModeEvidence {
    value: unknown;
    // Only decoder-owned fragments can be partial; user payload fields cannot spoof this marker.
    partialStrings: WeakSet<object>;
    partialContainers: WeakSet<object>;
}

/** Read-progress accounting must not consume source lines hidden by our preview. */
export function visibleCodeModeEvidence(output: unknown): VisibleCodeModeEvidence | undefined {
    try {
        const { modelOutput, jsonPrefixes, diagnostic, partialDiagnostic } = renderOutcome(output);
        const partialStrings = new WeakSet<object>();
        const partialContainers = new WeakSet<object>();
        let shownDiagnostic: unknown = diagnostic;

        if (partialDiagnostic) {
            shownDiagnostic = { text: diagnostic };
            partialStrings.add(shownDiagnostic as object);
        }

        return {
            value:
                jsonPrefixes === undefined
                    ? modelOutput.value
                    : [
                          ...jsonPrefixes.map((prefix) => readJsonPrefix(prefix, partialStrings, partialContainers)),
                          shownDiagnostic,
                      ],
            partialStrings,
            partialContainers,
        };
    } catch {
        // Invalid post-hook values grant no extra delivered-evidence credit.
        return undefined;
    }
}
