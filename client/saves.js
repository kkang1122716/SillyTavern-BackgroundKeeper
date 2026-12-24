/**
 * Saves that survive a short loss of the connection. SillyTavern tries once and then asks to reload the page, which is
 * what often happens when a phone was locked for a while and its network isn't back yet.
 */
import { getSettings, originalFetch, state } from './core.js';

/** Whole files that are written over. Sending the same one twice changes nothing. */
const PATHS = new Set(['/api/settings/save', '/api/chats/save', '/api/chats/group/save']);
/** Tries while the page is in view: about a minute */
const MAX_TRIES = 15;
const MAX_DELAY = 5000;
/** An attempt without an answer is given up after this long, plus time for a large file on a slow connection */
const NO_ANSWER = 60 * 1000;
const SLOWEST = 50; // Bytes per millisecond
/** After this long the file may have been changed on another device */
const TOO_OLD = 10 * 60 * 1000;

/** @type {Map<string, Promise<any>>} The latest save per address. A newer one waits, or the older could undo it. */
const queues = new Map();
/** @type {Set<{ controller: AbortController|null, wake: (() => void)|null }>} */
const saving = new Set();

const CHATS = new Set(['/api/chats/save', '/api/chats/group/save']);
/** @type {{ startedAt: number, chatId: string }[]} The latest chat saves that have succeeded */
const saved = [];

/** Takes note of SillyTavern's chat saves. Nothing about them is changed here. */
export function watchSave(input, result) {
    if (!CHATS.has(input)) return;
    const { streamingProcessor, getCurrentChatId } = SillyTavern.getContext();
    // While a reply is being drawn, only a part of it is saved
    if (streamingProcessor && !streamingProcessor.isFinished && !streamingProcessor.isStopped) return;
    const entry = { startedAt: Date.now(), chatId: getCurrentChatId?.() ?? '' };
    result.then(({ ok }) => {
        if (ok) saved.unshift(entry);
        saved.length = Math.min(saved.length, 20);
    }, () => { });
}

/** Whether a chat has been saved with everything it had at that time. */
export const wasSaved = (chatId, since) => saved.some(x => x.startedAt >= since && (!chatId || x.chatId === chatId));

/** @returns {string} The address, if this is a save we look after */
export function getSave(input, init) {
    if (typeof input !== 'string' || !PATHS.has(input) || String(init?.method).toUpperCase() !== 'POST') return '';
    if (init.signal || init.body instanceof ReadableStream || state.unloading) return '';
    // A new chat is refused the second time, because the file is there already
    if (typeof init.body === 'string' && init.body.includes('"new_chat":true')) return '';
    return getSettings().retrySaves ? input : '';
}

export function save(path, init) {
    const result = (queues.get(path) ?? Promise.resolve()).then(() => keepTrying(path, init));
    const settled = result.catch(() => { });
    queues.set(path, settled);
    settled.then(() => { if (queues.get(path) === settled) queues.delete(path); });
    return result;
}

let latestTimer = null;
/**
 * While one chat save is running, SillyTavern drops those that wait for more than a second. After a slow one the chat
 * is therefore saved once more, as it is by then.
 */
function saveLatestSoon() {
    clearTimeout(latestTimer);
    latestTimer = setTimeout(() => SillyTavern.getContext().saveChat(), 1000);
}

async function keepTrying(path, init) {
    const start = Date.now();
    const entry = { controller: null, wake: null };
    const patience = NO_ANSWER + (init.body?.size ?? init.body?.byteLength ?? init.body?.length ?? 0) / SLOWEST;
    saving.add(entry);
    try {
        for (let tries = 1; ; tries++) {
            entry.controller = new AbortController();
            const timer = setTimeout(() => entry.controller?.abort(), patience);
            let failure;
            try {
                const response = await originalFetch(path, { ...init, signal: entry.controller.signal });
                // Only what a proxy says while the server is away. Everything else is a real answer
                if (![502, 503, 504].includes(response.status)) {
                    if (tries > 1 && response.ok && path !== '/api/settings/save') saveLatestSoon();
                    return response;
                }
                failure = response;
            } catch (error) {
                failure = error;
            } finally {
                clearTimeout(timer);
            }
            const replaced = entry.controller.signal.aborted;
            if (tries >= MAX_TRIES || Date.now() - start > TOO_OLD || state.unloading) {
                if (failure instanceof Response) return failure;
                throw replaced ? new TypeError('Failed to fetch') : failure;
            }
            console.debug('[bg-keeper] Saving failed, trying again', path);
            if (!replaced) await pause(entry, Math.min(MAX_DELAY, 500 * 2 ** (tries - 1)));
        }
    } finally {
        saving.delete(entry);
    }
}

/** Waits, but not longer than until the connection or the user is back. In the background it only waits for those. */
function pause(entry, ms) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            window.removeEventListener('online', done);
            document.removeEventListener('visibilitychange', done);
            entry.wake = null;
            resolve();
        };
        const timer = setTimeout(done, document.visibilityState === 'hidden' ? 30000 : ms);
        window.addEventListener('online', done);
        document.addEventListener('visibilitychange', done);
        entry.wake = done;
    });
}

/** Back after a while: a save that is still on its way may be on a dead connection, which can take minutes to notice. */
export function resendSaves() {
    for (const { controller, wake } of saving) {
        controller?.abort();
        wake?.();
    }
}
