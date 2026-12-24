/**
 * Keeps requests alive: sends them through the server plugin, and attaches again whenever the connection is lost.
 * To the caller it looks like one ordinary fetch.
 */
import { BASE, getSettings, jsonHeaders, newId, originalFetch, post, state } from './core.js';
import { awakeWhile, describeNotification, notifyDone } from './notify.js';
import { getSave, save } from './saves.js';
import { getSource, whoAsks } from './sources.js';

/** Tries without any progress before giving up. With the delays below this is about ten minutes. */
const MAX_TRIES = 125;
const MAX_DELAY = 5000;
/** Nobody is looking, so save the battery. Coming back tries again at once. */
const MAX_DELAY_HIDDEN = 15000;
/** Refusals (session expired, ...) of a request the server already has. Waiting longer rarely helps. */
const MAX_REFUSALS = 5;

/** @type {Set<Kept>} Requests this page is waiting for */
const active = new Set();

/**
 * @typedef {object} Kept
 * @property {string} id
 * @property {string} kind 'chat' | 'quiet' | 'image' | 'other'
 * @property {any} notify
 * @property {number} received Bytes received
 * @property {boolean} accepted The server has the request
 * @property {boolean} held The server collects the reply and hands it over in large pieces
 * @property {boolean} ended The response has been read to its end
 * @property {AbortController|null} connection
 * @property {(() => void)|null} wake Ends the current waiting time
 * @property {boolean} stopped Ended with "stop everything"
 * @property {boolean} [handed] Left to us by SillyTavern (handover.js)
 * @property {boolean} [open] Handed over, but its stream goes on for others who read it
 * @property {string} [boot] The server it was sent to
 * @property {any} [item] Belongs to handover.js
 * @property {Uint8Array[]} [parts] Everything received, if it can be handed over
 * @property {Promise<never>} [left] Fails when it is handed over
 * @property {{ error?: any }} [outcome]
 */

export function installFetchHook() {
    if (window.fetch.bgKeeper) return;
    const hooked = function fetch(input, init) {
        let url = null;
        try {
            const path = getSave(input, init);
            if (path) return save(path, init);
            url = getTarget(input, init);
        } catch {
            // Not ours to judge; the browser reports what is wrong with it
        }
        return url ? keptFetch(input, init, url) : originalFetch(input, init);
    };
    hooked.bgKeeper = true;
    window.fetch = hooked;
}

/** @returns {URL|null} The address, if this request should be kept alive */
function getTarget(input, init) {
    if (!state.ready) return null;
    const isRequest = input instanceof Request;
    const method = init?.method ?? (isRequest ? input.method : 'GET');
    if (String(method).toUpperCase() !== 'POST') return null;
    if (init?.body instanceof ReadableStream) return null;
    const settings = getSettings();
    if (!settings.enabled) return null;
    const url = new URL(isRequest ? input.url : String(input), document.baseURI);
    if (url.origin === location.origin) return state.paths.test(url.pathname) ? url : null;
    return settings.external && url.protocol === 'https:' && !url.port && state.hosts.test(url.hostname) ? url : null;
}

/** Finds out what a request is for. Only replies in the chat are announced and recovered. */
function classify(url, body) {
    if (/\/(generate-image|generate-video|image\/generate)$|^\/api\/(sd\/|plugins\/[\w-]+\/generate$)/.test(url.pathname)) return { kind: 'image' };
    let type = '';
    if (url.pathname === '/api/backends/chat-completions/generate') {
        // SillyTavern puts the type first. Requests that extensions build themselves don't have one.
        type = /^\{"type":"(\w+)"/.exec(new TextDecoder().decode(body.slice(0, 64)))?.[1] ?? '';
    } else if (/^\/api\/(backends\/(text-completions|kobold)|novelai|horde)\/generate(-text)?$/.test(url.pathname)) {
        type = state.textRequestType;
        state.textRequestType = '';
    }
    if (!type) return { kind: 'other' };
    return type === 'quiet' ? { kind: 'quiet' } : { kind: 'chat', type };
}

/** Where a chat reply belongs, in case this page doesn't live to see it. */
function describeChat(type, url) {
    const context = SillyTavern.getContext();
    const last = context.chat?.at(-1);
    const character = context.characters?.[context.characterId];
    return {
        type,
        path: url.pathname,
        chatId: context.getCurrentChatId?.() ?? '',
        groupId: context.groupId ?? null,
        name: context.name2 ?? '',
        avatar: character?.avatar ?? '',
        source: url.pathname.includes('chat-completions') ? context.chatCompletionSettings?.chat_completion_source ?? '' : '',
        chatLength: context.chat?.length ?? 0,
        lastLength: String(last?.mes ?? '').length,
        swipeId: last?.swipe_id ?? 0,
    };
}

const abortReason = (signal) => signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
const stoppedError = () => new DOMException('The request was stopped.', 'AbortError');

/** An error that trying again can't fix. */
class FinalError extends TypeError { }
/** The server has already dropped a response that had been read to its end. */
class GoneError extends FinalError { }

/**
 * SillyTavern draws a reply word by word even when nobody sees it, which keeps a phone in a pocket as busy as one in
 * use. Other extensions may watch for pauses in their streams, so only chat replies are treated this way.
 */
const shouldHold = (job) => job.kind === 'chat' && document.visibilityState === 'hidden';

const maxDelay = () => (document.visibilityState === 'hidden' ? MAX_DELAY_HIDDEN : MAX_DELAY);

function wait(job, ms) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            window.removeEventListener('online', done);
            document.removeEventListener('visibilitychange', done);
            job.wake = null;
            resolve();
        };
        const timer = setTimeout(done, ms);
        window.addEventListener('online', done);
        document.addEventListener('visibilitychange', done);
        job.wake = done;
    });
}

/** Leaves out a request the user has stopped; tells the server about it. */
function cancelOnServer(ids, keepalive = false) {
    post(`${BASE}/cancel`, { ids }, { keepalive }).catch(() => { });
}

async function keptFetch(input, init, url) {
    const asking = /\/generate$/.test(url.pathname) ? whoAsks() : '';
    // Lets the browser do the checking and encoding (FormData, compressed bodies, Request objects)
    const request = new Request(input, init);
    const caller = init?.signal ?? request.signal;
    // Ends with the caller's, except when the reply is handed over: then only the caller has gone
    const own = new AbortController();
    const { signal } = own;
    if (caller.aborted) throw abortReason(caller);
    const body = await request.arrayBuffer();
    if (caller.aborted) throw abortReason(caller);

    const settings = getSettings();
    const { kind, type } = classify(url, body);
    const wanted = {
        chat: true,
        image: settings.notify.images,
        // Not for vectors, translation services and the like
        other: !!asking && settings.notify.extensions,
        quiet: !!asking && settings.notify.extensions,
    };
    // Remembered even if nothing is announced yet, so that there is something to choose from
    const source = asking && (kind === 'other' || kind === 'quiet') ? getSource(asking) : null;
    const announce = settings.notify.enabled && wanted[kind] && (source?.on ?? true);
    /** @type {Kept} */
    const job = {
        id: newId(), kind, notify: announce ? describeNotification(kind, source?.name) : null,
        received: 0, accepted: false, held: false, ended: false, connection: null, wake: null, stopped: false,
    };
    const meta = new TextEncoder().encode(JSON.stringify({
        id: job.id,
        page: state.pageId,
        url: url.origin === location.origin ? url.pathname + url.search : url.href,
        headers: Object.fromEntries(request.headers),
        kind,
        info: kind === 'chat' ? describeChat(type, url) : null,
        notify: job.notify,
        orphanMinutes: settings.orphanMinutes,
        retries: settings.retry.enabled && (kind === 'chat' || settings.retry.extensions) ? settings.retry.max : 0,
    }));
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, meta.byteLength);
    const payload = new Blob([length.buffer, meta, body]);

    const onAbort = () => {
        if (job.handed) return;
        own.abort(caller.reason);
        const cancel = () => cancelOnServer([job.id], true);
        if (getSettings().stopOnClose) {
            cancel();
        } else {
            // SillyTavern also aborts when the page closes, and here that must not count. Our own listener for that
            // may run a moment later.
            setTimeout(() => { if (!state.unloading) cancel(); }, 0);
        }
        job.connection?.abort();
        job.wake?.();
    };
    const finish = () => {
        caller.removeEventListener('abort', onAbort);
        active.delete(job);
        awakeWhile(active.size > 0);
        if (job.item) state.handover?.finished(job);
    };
    /** Stops it for good, also after it was handed over */
    job.quit = () => {
        job.stopped = true;
        cancelOnServer([job.id]);
        own.abort(stoppedError());
        job.connection?.abort();
        job.wake?.();
    };
    if (kind === 'chat') {
        try {
            state.handover?.prepare(job, { type, path: url.pathname, body, signal: caller });
        } catch (error) {
            console.error('[bg-keeper] This reply cannot be handed over', error);
        }
    }
    caller.addEventListener('abort', onAbort, { once: true });
    active.add(job);
    awakeWhile(true);

    const connecting = connect(job, payload, signal);
    try {
        const first = await (job.left ? Promise.race([connecting, job.left]) : connecting);
        if (job.handed) await job.left;
        job.answered = true;
        job.status = first.status;
        const headers = job.headers = plainHeaders(first);
        const hasBody = ![204, 205, 304].includes(first.status);
        const response = new Response(hasBody ? relay(job, first, payload, signal, finish) : null, { status: first.status, statusText: first.statusText, headers });
        if (!hasBody) finish();
        Object.defineProperty(response, 'url', { value: url.href });
        return response;
    } catch (error) {
        if (job.handed) {
            // Handed over before the first word. Nobody but us reads it now
            connecting.then((first) => {
                job.status = first.status;
                job.headers = plainHeaders(first);
                relay(job, first, payload, signal, finish);
            }, (reason) => {
                job.outcome = { error: reason };
                finish();
            });
        } else {
            job.outcome = { error };
            finish();
        }
        throw error;
    }
}

/**
 * Gets a response that continues where the last one stopped. Survives lost connections.
 * @returns {Promise<Response>}
 */
async function connect(job, payload, signal) {
    let sent = false;
    let refusals = 0;
    for (let tries = 0; ;) {
        if (signal.aborted) throw abortReason(signal);
        if (job.stopped) throw stoppedError();
        job.connection = new AbortController();
        const options = { signal: job.connection.signal, cache: /** @type {RequestCache} */ ('no-store') };
        try {
            let response;
            if (job.accepted || sent) {
                job.held = shouldHold(job);
                response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=${job.received}${job.held ? '&hold=1' : ''}`, { headers: jsonHeaders(), ...options });
            } else {
                sent = true;
                job.boot = state.boot;
                response = await originalFetch(`${BASE}/run`, {
                    method: 'POST',
                    headers: { ...jsonHeaders(), 'Content-Type': 'application/octet-stream' },
                    body: payload,
                    ...options,
                });
            }
            const { headers, status } = response;
            if (headers.has('x-bgk-cancelled')) throw signal.aborted ? abortReason(signal) : stoppedError();
            if (headers.has('x-bgk-job')) {
                job.accepted = true;
                return response;
            }
            if (headers.has('x-bgk-pending')) {
                job.accepted = true;
                tries = 0;
                continue;
            }
            if (headers.has('x-bgk-missing')) {
                // It never arrived: send it again. If it had arrived, or the server has restarted since, the AI may
                // already have been asked, and asking twice would cost twice.
                if (job.ended) throw new GoneError();
                if (job.accepted || await hasRestarted(job)) throw new FinalError('Paw Post: the server no longer has this request (it was probably restarted).');
                sent = false;
            } else if (status < 500 && !job.accepted) {
                // Session expired, too large, ... SillyTavern shows it like any other refusal
                return response;
            } else if ([401, 403].includes(status) && ++refusals >= MAX_REFUSALS) {
                throw new FinalError(`Paw Post: the server refused to continue (HTTP ${status}). Reload the page.`);
            }
        } catch (error) {
            if (signal.aborted) throw abortReason(signal);
            if (error instanceof FinalError || (error?.name === 'AbortError' && !job.connection.signal.aborted)) throw error;
        }
        if (++tries > MAX_TRIES) throw new TypeError('Paw Post: the server could not be reached.');
        // A connection that was cut on purpose (coming back from the background) is replaced at once
        if (!job.connection.signal.aborted) await wait(job, Math.min(maxDelay(), 250 * 2 ** Math.min(tries, 6)));
    }
}

/** Whether it is another server than the one this request was sent to. */
async function hasRestarted(job) {
    const response = await originalFetch(`${BASE}/info`, { headers: jsonHeaders(), cache: 'no-store' });
    if (!response.ok) throw new TypeError('no answer');
    const { boot } = await response.json();
    state.boot = boot;
    return boot !== job.boot;
}

/** The body handed to the caller: one stream, made of as many connections as it takes. */
function relay(job, first, payload, signal, finish) {
    let cancelled = false;
    const isRead = () => !job.handed || job.open;
    return new ReadableStream({
        start(controller) {
            job.controller = controller;
            // Reads ahead on purpose. SillyTavern stops reading at [DONE], but the end still has to be confirmed.
            pump(controller).then(
                () => {
                    job.outcome = {};
                    job.closed = true;
                    if (!cancelled && isRead()) controller.close();
                },
                (error) => {
                    job.outcome = { error };
                    if (!cancelled && isRead()) controller.error(error);
                },
            ).finally(finish);
        },
        cancel() {
            if (job.handed) {
                job.open = false;
                return;
            }
            cancelled = true;
            cancelOnServer([job.id]);
            job.connection?.abort();
            job.wake?.();
        },
    });

    async function pump(controller) {
        let response = first;
        for (let idle = 0; ;) {
            const before = job.received;
            try {
                // Went to the background while waiting for the first word
                if (shouldHold(job) && !job.held) throw switchConnection(job);
                const reader = response.body.getReader();
                for (; ;) {
                    const { done, value } = await reader.read();
                    if (cancelled) return;
                    if (done) break;
                    job.received += value.byteLength;
                    job.parts?.push(value);
                    if (isRead()) controller.enqueue(value);
                }
                job.ended = true;
                const result = await confirm(job);
                job.ended = result.complete;
                if (result.complete) {
                    if (result.error) throw new FinalError(result.error);
                    return;
                }
            } catch (error) {
                if (cancelled) return;
                if (signal.aborted) throw abortReason(signal);
                if (error instanceof FinalError || (error?.name === 'AbortError' && !job.connection.signal.aborted)) throw error;
                console.debug('[bg-keeper] Connection lost, attaching again at byte', job.received);
            }
            idle = job.received > before ? 0 : idle + 1;
            if (idle > MAX_TRIES) throw new TypeError('Paw Post: the server could not be reached.');
            if (idle > 1) await wait(job, Math.min(maxDelay(), 250 * idle));
            if (cancelled) return;
            // connect() gives up here if the request was stopped meanwhile
            try {
                response = await connect(job, payload, signal);
            } catch (error) {
                // Everything is here; only the confirmation got lost
                if (error instanceof GoneError) return;
                throw error;
            }
        }
    }
}

/** Those of the answer itself */
function plainHeaders(response) {
    const headers = new Headers(response.headers);
    ['x-bgk-job', 'x-bgk-cancelled', 'x-accel-buffering', 'content-length', 'content-encoding'].forEach(name => headers.delete(name));
    return headers;
}

/** Whether somebody in this page waits for an answer that wasn't handed over. */
export const isAsking = () => [...active].some(job => !job.handed);

/** Ends the connection on purpose; the next one continues at the same byte. */
function switchConnection(job) {
    job.connection?.abort();
    return new DOMException('Continues on another connection', 'AbortError');
}

/** Tells the server what has arrived, and learns whether that was everything. */
async function confirm(job) {
    const response = await post(`${BASE}/jobs/${job.id}/received`, { bytes: job.received }, { signal: job.connection.signal });
    if (response.headers.has('x-bgk-cancelled')) throw stoppedError();
    // Already confirmed: the answer got lost on the way
    if (response.headers.has('x-bgk-missing')) return { complete: true };
    if (!response.ok) throw new TypeError(`HTTP ${response.status}`);
    const result = await response.json();
    if (result.complete) {
        job.result = result;
        // handover.js does all of this for its replies
        if (job.handed) return result;
        if (result.retries) toastr.info(`빈 답장이 와서 ${result.retries}번 다시 요청했어요.${result.empty ? ' 그래도 비어 있어요.' : ''}`, '답장 배달부');
        if (job.notify && !result.pushed) notifyDone(job.notify, result, () => [...active].some(x => x !== job && x.notify?.tag === job.notify.tag));
        if (job.kind === 'chat') forgetWhenSaved(job.id);
    }
    return result;
}

/** Once the generation is over the reply is in the saved chat, and the server's copy isn't needed any more. */
function forgetWhenSaved(id) {
    let tries = 0;
    const check = () => {
        if (SillyTavern.getContext().isGenerating?.()) return setTimeout(check, 2000);
        post(`${BASE}/forget`, { ids: [id] }).catch(() => { if (++tries < 20) setTimeout(check, 10000); });
    };
    setTimeout(check, 5000);
}

/** The page has gone to the background: lets the server collect the replies that are coming in. */
export function holdReplies() {
    for (const job of active) {
        if (job.accepted && !job.ended && !job.held && shouldHold(job)) switchConnection(job);
    }
}

/**
 * Back from the background. Held replies continue word by word. After a longer time connections may look open but be
 * dead, so then all of them are replaced.
 */
export function reconnect(all) {
    for (const job of active) {
        if (!all && !job.held) continue;
        job.connection?.abort();
        job.wake?.();
    }
}

/** The tab is being closed: stop everything it has asked for, including what is still on its way. */
export function closePage() {
    if (!state.ready) return;
    state.handover?.closing();
    post(`${BASE}/cancel`, { page: state.pageId }, { keepalive: true }).catch(() => { });
}

/** The browser brought a closed page back from its cache. */
export function reopenPage() {
    state.pageId = newId();
    state.unloading = false;
}

/** Stops every running request of this user, also those of other or lost pages. */
export async function cancelAll() {
    SillyTavern.getContext().stopGeneration();
    if (!state.ready) return 0;
    const stopping = [...active].reverse(); // Those still waiting for a connection first, so they never leave
    // Browsers open six connections to a server at most. They have to be free before the server can be told.
    for (const job of stopping) {
        job.stopped = true;
        job.connection?.abort();
        job.wake?.();
    }
    const response = await post(`${BASE}/cancel`, { all: true, ids: stopping.map(job => job.id) });
    const { stopped = 0 } = response.ok ? await response.json() : {};
    return Math.max(stopping.length, stopped);
}
