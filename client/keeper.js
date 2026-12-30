/**
 * Keeps requests alive: sends them through the server plugin, and attaches again whenever the connection is lost.
 * To the caller it looks like one ordinary fetch.
 */
import { BASE, getSettings, isOlder, jsonHeaders, newId, originalFetch, post, state, wait } from './core.js';
import { announceKeptBack, awakeWhile, describeNotification, notifyDone, notifyResume, notifyRetry } from './notify.js';
import { repeat } from './repeat.js';
import { getSave, save, wasSaved, watchSave } from './saves.js';
import { BUILT_IN, COMMAND, getSource, whoAsks } from './sources.js';

/** Tries without any progress before giving up. With the delays below this is about ten minutes. */
const MAX_TRIES = 125;
const MAX_DELAY = 5000;
/** Nobody is looking, so save the battery. Coming back tries again at once. */
const MAX_DELAY_HIDDEN = 15000;
/** Refusals (session expired, ...) of a request the server already has. Waiting longer rarely helps. */
const MAX_REFUSALS = 5;
/** While an answer is still being made, the server goes on for up to a day, and so does the page. */
const MAX_TRIES_WAITING = 24 * 60 * 60 * 1000 / MAX_DELAY;
/**
 * Browsers open six connections to a server at most on http addresses, and those of waiting requests stay open. With more
 * than these the others only look in from time to time, or nothing else would get through for hours.
 */
const MAX_PARKED = 3;
const BRIEF_PAUSE = 10000;

/** @type {Set<Kept>} Requests this page is waiting for */
const active = new Set();
export const isWaitingFor = (id) => [...active].some(job => job.id === id);
export const comingReplies = () => [...active].filter(job => job.kind === 'chat');
/** Requests the user has stopped, until the server knows @type {Set<string>} */
const stopping = new Set();
export const isStopping = (id) => stopping.has(id);
/**
 * Answers for extensions whose page was thrown away: what was asked -> job. Only the extension knows what to do with one,
 * so it gets it when it asks the same again. Kept up to date by recovery.js.
 * @type {Map<string, string>}
 */
export const lostAnswers = new Map();

/**
 * @typedef {object} Kept
 * @property {string} id
 * @property {string} kind 'chat' | 'command' | 'quiet' | 'image' | 'other'
 * @property {any} notify
 * @property {number} received Bytes received
 * @property {boolean} accepted The server has the request
 * @property {boolean} held The server collects the reply and hands it over in large pieces
 * @property {boolean} ended The response has been read to its end
 * @property {AbortController|null} connection
 * @property {(() => void)|null} wake Ends the current waiting time
 * @property {boolean} stopped Ended with "stop everything"
 * @property {string} [boot] The server it was sent to
 * @property {number} [retries] How often it was asked for again, as far as the user knows
 * @property {boolean} [resumed] The answer is still being made, and the server asks for it again and again
 * @property {boolean} [parked] Keeps a connection open meanwhile
 * @property {boolean} [resumeTold] The user knows that the answer is still being made
 * @property {any} [info] Where the reply belongs
 * @property {number} [arrivedAt] From when on a saved chat can contain the reply
 */

/** Takes the place of fetch. Requests that are none of our business are passed on. */
export function keepAlive(input, init) {
    let url = null;
    try {
        const path = getSave(input, init);
        if (path) {
            const result = save(path, init);
            watchSave(input, result);
            return result;
        }
        url = getTarget(input, init);
    } catch {
        // Not ours to judge; the browser reports what is wrong with it
    }
    if (url) return keptFetch(input, init, url);
    const result = repeat(input, init) ?? originalFetch(input, init);
    watchSave(input, result);
    return result;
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

/** Finds out what a request is for. Replies in the chat and results of commands can be recovered. */
function classify(url, body, asking) {
    if (/\/(generate-image|generate-video|image\/generate)$|^\/api\/(sd\/|plugins\/[\w-]+\/generate$)/.test(url.pathname)) return { kind: 'image' };
    let type = '';
    if (url.pathname === '/api/backends/chat-completions/generate') {
        // SillyTavern puts the type first. Requests that extensions build themselves don't have one.
        type = /^\{"type":"(\w+)"/.exec(new TextDecoder().decode(body.slice(0, 64)))?.[1] ?? '';
        // It was announced for this one
        if (type) state.textRequestType = '';
    } else if (/^\/api\/(backends\/(text-completions|kobold)|novelai|horde)\/generate(-text)?$/.test(url.pathname)) {
        type = state.textRequestType;
        state.textRequestType = '';
    }
    if (type && type !== 'quiet') return { kind: 'chat', type };
    if (asking === COMMAND) return { kind: 'command', type: 'command' };
    return { kind: type ? 'quiet' : 'other' };
}

/** What the server should ask for again. */
function describeRetries(kind) {
    const { retry, resume } = getSettings();
    // An answer that is still being made is a matter of its own: it is neither a retry nor another charge
    const resumes = { resume: kind === 'chat' ? resume.chat : resume.extensions };
    if (kind !== 'chat' && !retry.extensions) return { retries: 0, ...resumes };
    // Older servers would ask again for empty ones instead
    const refusals = retry.refusals && !isOlder(state.version, '1.3.0');
    return {
        ...resumes,
        retries: retry.enabled || refusals ? retry.max : 0,
        retryEmpty: retry.enabled,
        // In what extensions ask for, a translation for example, the words prove nothing. The provider's own report does
        refusals: refusals ? { phrases: kind === 'chat' || kind === 'command' ? retry.phrases.split('\n') : [], limit: retry.limit } : null,
    };
}

/** The server says with every "not yet" how often it had to ask again. */
function noteRetry(job, headers) {
    // Once. It may go on for hours
    if (Number(headers.get('x-bgk-resumed')) > 0) {
        if (!job.resumed) {
            job.resumed = true;
            announceKeptBack(job.notify?.tag);
        }
        job.resumeTold ||= notifyResume();
    }
    const [count, max] = (headers.get('x-bgk-retries') ?? '').split('/').map(Number);
    if (!(count > (job.retries ?? 0))) return;
    if (job.kind !== 'chat' && job.kind !== 'command') return;
    // Otherwise it is said at the end
    if (notifyRetry(job.notify, { count, max, reason: headers.get('x-bgk-reason') })) job.retries = count;
}

/** Where a reply belongs, in case this page doesn't live to see it. */
function describeChat(type, url) {
    const context = SillyTavern.getContext();
    const last = context.chat?.at(-1);
    const character = context.characters?.[context.characterId];
    const isElsewhere = !context.groupId && state.shown !== null && state.shown !== (character?.avatar ?? '');
    return {
        type,
        path: url.pathname,
        // Empty: it can only be copied
        chatId: isElsewhere ? '' : context.getCurrentChatId?.() ?? '',
        groupId: context.groupId ?? null,
        name: context.name2 ?? '',
        avatar: character?.avatar ?? '',
        source: url.pathname.includes('chat-completions') ? context.chatCompletionSettings?.chat_completion_source ?? '' : '',
        chatLength: context.chat?.length ?? 0,
        lastLength: String(last?.mes ?? '').length,
        swipeId: last?.swipe_id ?? 0,
    };
}

/** What was asked, as a short text. Plain http addresses have no crypto.subtle. */
function fingerprint(path, body) {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (const bytes of [new TextEncoder().encode(path), new Uint8Array(body)]) {
        for (const byte of bytes) {
            a = Math.imul(a ^ byte, 2654435761);
            b = Math.imul(b ^ byte, 1597334677);
        }
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return `${body.byteLength}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

/** What is needed to hand an answer to an extension later, or to show it. */
function describeRequest(url, body, name) {
    const isChat = url.pathname.includes('chat-completions');
    return {
        type: 'extension',
        path: url.pathname,
        name,
        source: isChat ? /"chat_completion_source":"([\w-]+)"/.exec(new TextDecoder().decode(body))?.[1] ?? '' : '',
        asked: fingerprint(url.href, body),
    };
}

/** @returns {Promise<string>} The job that has the answer to this already, asked for by a page that is gone */
async function findLost(asked, signal) {
    const id = lostAnswers.get(asked);
    if (!id) return '';
    // Nobody else gets it
    lostAnswers.delete(asked);
    // Asking the AI instead would cost twice, so a connection that isn't back yet is waited for
    for (let tries = 1; tries < 15 && !signal.aborted; tries++) {
        try {
            const response = await originalFetch(`${BASE}/jobs`, { headers: jsonHeaders(), cache: 'no-store', signal: AbortSignal.timeout?.(8000) });
            if (response.ok) return (await response.json()).some(job => job.id === id && isLostAnswer(job)) ? id : '';
        } catch {
            // Next time
        }
        await wait({ wake: null }, Math.min(maxDelay(), 500 * tries));
    }
    return '';
}

const PAGES = 'bg-keeper:pages';
const pagesHere = () => (localStorage.getItem(PAGES) ?? '').split(',');
/** A page on another device may only be asleep, and still wants its answers. */
export const rememberPage = () => localStorage.setItem(PAGES, [state.pageId, ...pagesHere()].slice(0, 50).join(','));

const isProviderRequest = (path) => path === '/api/provider-request/send';

/**
 * An answer for an extension that nobody has received, or that is still on its way with nobody waiting for it. One that the
 * server has waited for is forgotten by the relay, so it is also kept for a page that had given up on it.
 */
export const isLostAnswer = (job) => job.info?.type === 'extension' && !job.received && !job.delivered && !job.attached
    && pagesHere().includes(job.page) && (job.resumed > 0 || (job.page !== state.pageId && !isProviderRequest(job.target)))
    && !job.error && !job.cancelled && !(job.status >= 400) && !isWaitingFor(job.id) && !isStopping(job.id);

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

/** Tells the server what the user has stopped, also if the connection is lost right now. */
function cancelOnServer(ids, keepalive = false, tries = 0) {
    ids.forEach(id => stopping.add(id));
    post(`${BASE}/cancel`, { ids }, { keepalive }).then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        ids.forEach(id => stopping.delete(id));
    }).catch(() => {
        if (tries < 100 && !state.unloading) setTimeout(cancelOnServer, Math.min(5000, 500 * 2 ** tries), ids, false, tries + 1);
    });
}

async function keptFetch(input, init, url) {
    const asking = /\/generate$/.test(url.pathname) ? whoAsks() : '';
    const waits = getSettings().resume.extensions && isProviderRequest(url.pathname);
    // Only to name it later
    const waiting = waits ? whoAsks() : '';
    // Lets the browser do the checking and encoding (FormData, compressed bodies, Request objects)
    const request = new Request(input, init);
    const signal = init?.signal ?? request.signal;
    if (signal.aborted) throw abortReason(signal);
    const body = await request.arrayBuffer();
    if (signal.aborted) throw abortReason(signal);

    const settings = getSettings();
    const { kind, type } = classify(url, body, asking);
    const wanted = {
        chat: true,
        command: settings.notify.commands,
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
        info: type ? describeChat(type, url) : null,
    };
    if (!type && (waits || /\/generate(-image|-video)?$/.test(url.pathname))) {
        job.info = describeRequest(url, body, [asking, waiting].includes(BUILT_IN) ? '' : source?.name ?? waiting);
        const lost = await findLost(job.info.asked, signal);
        if (signal.aborted) throw abortReason(signal);
        if (lost) Object.assign(job, { id: lost, accepted: true });
    }
    const meta = new TextEncoder().encode(JSON.stringify({
        id: job.id,
        page: state.pageId,
        url: url.origin === location.origin ? url.pathname + url.search : url.href,
        headers: Object.fromEntries(request.headers),
        kind,
        info: job.info,
        notify: job.notify,
        orphanMinutes: settings.orphanMinutes,
        ...describeRetries(kind),
    }));
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, meta.byteLength);
    const payload = new Blob([length.buffer, meta, body]);

    const onAbort = () => {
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
        signal.removeEventListener('abort', onAbort);
        active.delete(job);
        awakeWhile(active.size > 0);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    active.add(job);
    awakeWhile(true);

    try {
        const first = await connect(job, payload, signal);
        const headers = new Headers(first.headers);
        ['x-bgk-job', 'x-bgk-cancelled', 'x-accel-buffering', 'content-length', 'content-encoding'].forEach(name => headers.delete(name));
        const hasBody = ![204, 205, 304].includes(first.status);
        const response = new Response(hasBody ? relay(job, first, payload, signal, finish) : null, { status: first.status, statusText: first.statusText, headers });
        if (!hasBody) finish();
        Object.defineProperty(response, 'url', { value: url.href });
        return response;
    } catch (error) {
        finish();
        // The server may still get it
        if (settings.resume.extensions && job.info?.asked && job.accepted && !signal.aborted && !job.stopped) lostAnswers.set(job.info.asked, job.id);
        throw error;
    }
}

/** Whether enough other requests keep their connections open already. */
const isCrowded = (job) => !!job.resumed && [...active].filter(x => x !== job && x.parked).length >= MAX_PARKED;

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
        const brief = isCrowded(job);
        job.parked = !!job.resumed && !brief;
        const options = { signal: job.connection.signal, cache: /** @type {RequestCache} */ ('no-store') };
        try {
            let response;
            if (job.accepted || sent) {
                job.held = shouldHold(job);
                response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=${job.received}${job.held ? '&hold=1' : ''}${brief ? '&brief=1' : ''}`, { headers: jsonHeaders(), ...options });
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
                job.parked = false;
                return response;
            }
            if (headers.has('x-bgk-pending')) {
                job.accepted = true;
                tries = 0;
                noteRetry(job, headers);
                if (brief) await wait(job, BRIEF_PAUSE);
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
        if (++tries > (job.resumed ? MAX_TRIES_WAITING : MAX_TRIES)) throw new TypeError('Paw Post: the server could not be reached.');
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
    // SillyTavern passes streams on without a type
    const isStream = !/^application\/json/i.test(first.headers.get('content-type') ?? '');
    return new ReadableStream({
        start(controller) {
            // Reads ahead on purpose. SillyTavern stops reading at [DONE], but the end still has to be confirmed.
            pump(controller).then(
                () => { if (!cancelled) controller.close(); },
                (error) => { if (!cancelled) controller.error(error); },
            ).finally(finish);
        },
        cancel() {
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
                    // SillyTavern saves a streamed reply when it reads its last line, which may be before the end. Until then
                    // it is drawing, and saves don't count. Any other reply is handed over after the confirmation
                    if (isStream) job.arrivedAt ??= Date.now();
                    controller.enqueue(value);
                }
                job.ended = true;
                const result = await confirm(job);
                job.ended = result.complete;
                if (result.complete) {
                    // A part of a reply is better ended than failed: then SillyTavern shows all of it, and saves it
                    if (result.error && !(result.interrupted && job.kind === 'chat' && !mayUseTools(job))) throw new FinalError(result.error);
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

/** Then a reply may break off within a call, which would be carried out without what it was called with. */
const mayUseTools = ({ info }) => info.path.includes('chat-completions') && !!SillyTavern.getContext().canPerformToolCalls?.(info.type);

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
        if (result.retries && (result.empty || result.refused)) {
            toastr.warning(`${result.retries}번 다시 요청했지만 그래도 ${result.empty ? '비어 있어요' : '검열된 답장이 왔어요'}.`, '답장 배달부', { timeOut: 8000 });
        } else if (result.retries > (job.retries ?? 0)) {
            toastr.info(`${result.reason === 'refused' ? '검열된' : '빈'} 답장이 와서 ${result.retries}번 다시 요청했어요.`, '답장 배달부');
        }
        if (result.interrupted && (job.kind === 'chat' || job.kind === 'command')) toastr.warning('SillyTavern 서버가 꺼졌다 켜져서 답장이 중간에 끊겼어요.', '답장 배달부', { timeOut: 10000 });
        if (job.notify && !result.pushed) notifyDone(job.notify, result, () => [...active].some(x => x !== job && !x.resumed && x.notify?.tag === job.notify.tag));
        if (job.kind === 'chat') forgetWhenSaved(job);
    }
    return result;
}

/**
 * Once the chat has been saved with the reply, the server's copy isn't needed any more. That can take a while: SillyTavern
 * first lets other extensions, for example a translator, do their work. If it never happens, the copy stays, and
 * recovery.js finds out later whether the reply is in the chat.
 */
function forgetWhenSaved({ id, info, arrivedAt = Date.now() }) {
    let tries = 0;
    const check = () => {
        // What is written for the user goes into the input field
        const isDone = info.type === 'impersonate' ? !SillyTavern.getContext().isGenerating?.() : wasSaved(info.chatId, arrivedAt);
        if (!isDone) {
            if (++tries < 200) setTimeout(check, 3000);
            return;
        }
        post(`${BASE}/forget`, { ids: [id] }).catch(() => { if (++tries < 200) setTimeout(check, 10000); });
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
    post(`${BASE}/cancel`, { page: state.pageId, ids: [...active].map(job => job.id) }, { keepalive: true }).catch(() => { });
}

/** The browser brought a closed page back from its cache. */
export function reopenPage() {
    state.pageId = newId();
    rememberPage();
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
