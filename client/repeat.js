/**
 * The small requests around an AI request: reading a character, counting tokens, keeping the result as a file. The
 * browser drops them when the page goes to the background, and one that fails ends whatever an extension was doing.
 * Only those that may be sent twice are sent again.
 */
import { getSettings, originalFetch, state, wait } from './core.js';
import { isLost, patienceFor } from './saves.js';
import { isForExtension } from './sources.js';

/**
 * They change nothing. Only for extensions: SillyTavern puts what it has read on the screen, even if the user has gone on
 * to something else by then. Chats are left out for the same reason.
 */
const READS = /^\/api\/(?:characters\/get|worldinfo\/(?:get|list)|settings\/get|avatars\/get|files\/(?:verify|sanitize-filename)|images\/(?:list(?:\/[^/]+)?|folders)|secrets\/read)$/;
const COUNTS = /^\/api\/tokenizers\/.+/;
const FILES = /^\/(?:csrf-token|user\/(?:files|images)\/.+|characters\/.+|api\/sprites\/get)$/;
/** They put a whole file in its place, so the second time changes nothing either. */
const WRITES = /^\/api\/(files|images|worldinfo)\/(?:upload|edit)$/;
/** After one of these an older write must not come through any more */
const CHANGES = /^\/api\/(files|images|worldinfo)\/(?:delete|import|rename)$/;

/** Tries while the page is in view: about a minute */
const MAX_TRIES = 15;
const MAX_DELAY = 5000;
/** After this long a file may have been changed on another device */
const TOO_OLD = 10 * 60 * 1000;

/** @type {Map<string, Promise<any>>} The latest write per file. A newer one waits, or the older could undo it. */
const queues = new Map();
/** @type {Set<{ connection: AbortController|null, wake: (() => void)|null, folder: string, outdated: boolean }>} */
const waiting = new Set();

/** @returns {Promise<Response>|null} Null if it is not one of these requests */
export function repeat(input, init) {
    if (state.unloading || !(typeof input === 'string' || input instanceof URL) || init?.keepalive || init?.body instanceof ReadableStream) return null;
    let url;
    try {
        url = new URL(String(input), document.baseURI);
    } catch {
        // The browser reports it
        return null;
    }
    if (url.origin !== location.origin || !getSettings().enabled) return null;
    const { pathname } = url;
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (method === 'POST') {
        const folder = CHANGES.exec(pathname)?.[1];
        if (folder) for (const entry of waiting) if (entry.folder === folder) entry.outdated = true;
        if (COUNTS.test(pathname)) return keepTrying(input, init);
        // One that can be stopped halfway is left to its owner
        if (WRITES.test(pathname) && !init.signal && typeof init.body === 'string') return isForExtension() ? write(input, init, pathname) : null;
    }
    const isRead = method === 'GET' ? FILES.test(pathname) : method === 'POST' && READS.test(pathname);
    return isRead && isForExtension() ? keepTrying(input, init) : null;
}

/** @returns {Promise<Response>|null} */
function write(input, init, pathname) {
    const folder = WRITES.exec(pathname)[1];
    const { body } = init;
    // The name comes before or after a file of many megabytes
    const find = (key) => new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)+)"`).exec(`${body.slice(0, 500)}\n${body.slice(-500)}`)?.[1];
    const name = find(folder === 'images' ? 'filename' : 'name');
    // The server would make up a new one each time
    if (!name) return null;
    const key = `${folder}|${folder === 'images' ? find('ch_name') : ''}|${name}`;
    const result = (queues.get(key) ?? Promise.resolve()).then(() => keepTrying(input, init, folder));
    const settled = result.catch(() => { });
    queues.set(key, settled);
    settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return result;
}

/** @param {string} [folder] What is written to, if anything */
async function keepTrying(input, init, folder = '') {
    const start = Date.now();
    const signal = init?.signal;
    const entry = { connection: null, wake: null, folder, outdated: false };
    const isTooLate = () => state.unloading || entry.outdated || (!!folder && Date.now() - start > TOO_OLD);
    const onAbort = () => {
        entry.connection?.abort();
        entry.wake?.();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiting.add(entry);
    try {
        for (let tries = 1; ; tries++) {
            if (signal?.aborted) throw signal.reason;
            const connection = entry.connection = new AbortController();
            const timer = folder ? setTimeout(() => connection.abort(), patienceFor(init)) : null;
            let failure;
            try {
                const response = await originalFetch(input, { ...init, signal: connection.signal });
                if (!isLost(response)) {
                    // The caller may still stop reading it
                    signal?.addEventListener('abort', () => connection.abort(signal.reason), { once: true });
                    return response;
                }
                failure = response;
            } catch (error) {
                failure = error;
            } finally {
                clearTimeout(timer);
            }
            if (signal?.aborted) throw signal.reason;
            const replaced = connection.signal.aborted;
            if (tries >= MAX_TRIES || isTooLate()) {
                if (failure instanceof Response) return failure;
                throw replaced ? new TypeError('Failed to fetch') : failure;
            }
            console.debug('[bg-keeper] A request got lost, sending it again', String(input));
            if (!replaced) await wait(entry, document.visibilityState === 'hidden' ? 30000 : Math.min(MAX_DELAY, 500 * 2 ** (tries - 1)));
            // The phone may have slept for hours in between
            if (isTooLate()) throw new TypeError('Failed to fetch');
        }
    } finally {
        waiting.delete(entry);
        signal?.removeEventListener('abort', onAbort);
    }
}

/** The page was away for long. What it had sent before may never be answered, without any sign of it. */
export function resendLost() {
    for (const { connection, wake } of waiting) {
        connection?.abort();
        wake?.();
    }
}

/**
 * SillyTavern counts tokens with jQuery instead of fetch, and waits forever if that fails. So does every extension that
 * wants to know how long a text is.
 */
export function repeatTokenCounts() {
    window.jQuery?.ajaxTransport?.('+*', (options) => {
        if (!options.async || options.type !== 'POST' || !/^\/api\/tokenizers\//.test(options.url)) return;
        const controller = new AbortController();
        return {
            send(headers, complete) {
                const init = { method: 'POST', headers, body: options.data, signal: controller.signal };
                (repeat(options.url, init) ?? originalFetch(options.url, init)).then(async (response) => {
                    const text = await response.text();
                    complete(response.status, response.statusText, { text }, [...response.headers].map(x => x.join(': ')).join('\r\n'));
                }).catch(() => { if (!controller.signal.aborted) complete(0, 'error'); });
            },
            abort() {
                controller.abort();
            },
        };
    });
}
