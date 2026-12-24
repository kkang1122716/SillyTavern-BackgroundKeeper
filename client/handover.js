/**
 * Handing a reply over: SillyTavern is free at once, the reply goes on, and is put into its own chat when that chat is
 * open. Meanwhile the user can talk in others.
 *
 * SillyTavern only knows one chat and one reply at a time. So it must not notice more than a request that failed, and
 * everything it had already drawn of the reply has to be taken back in the same moment (see release()).
 */
import * as st from '/script.js';
import { getTokenCountAsync } from '/scripts/tokenizers.js';
import { getMessageTimeStamp } from '/scripts/RossAscends-mods.js';
import { power_user } from '/scripts/power-user.js';
import { currentUser } from '/scripts/user.js';
import { saveBase64AsFile } from '/scripts/utils.js';
import { parseReasoningInSwipes } from '/scripts/reasoning.js';
import { getRegexedString, regex_placement } from '/scripts/extensions/regex/engine.js';
import { BASE, getSettings, jsonHeaders, originalFetch, post, state } from './core.js';
import { isAsking } from './keeper.js';
import { notifyDone, PICTURES, pictureUrl, playSound, showPopup } from './notify.js';
import { parse } from './recovery.js';

const TITLE = '답장 배달부';
/** Each one keeps a connection open, and browsers have six per server */
const MAX_RUNNING = 3;
const PATHS = /^\/api\/(backends\/(chat-completions|text-completions|kobold)|novelai)\/generate$/;
const TYPES = new Set(['normal', 'regenerate', 'swipe']);
/** Name of our entry in the chat's metadata: IDs of the replies that were put in. It is saved together with them. */
const METADATA = 'bg-keeper';
const DAY = 24 * 60 * 60 * 1000;

const context = () => SillyTavern.getContext();
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// The replies that were handed over. One entry each in the browser's storage, so they survive a reload
// ---------------------------------------------------------------------------

/**
 * @typedef {object} Reply
 * @property {string} id
 * @property {string} page
 * @property {'running'|'ready'|'inserted'|'failed'|'lost'} state 'lost': its place in the chat is gone
 * @property {'normal'|'swipe'} way A new message after `target`, or another version of it
 * @property {string} type
 * @property {{ avatar: string, chatId: string, integrity: string, name: string }} chat
 * @property {any} target
 * @property {number} startedAt
 * @property {number} finishedAt
 * @property {{ api: string, model: string, stoppingStrings: string[] }} origin
 * @property {{ path: string, source: string }} info
 * @property {{ text: string, reasoning: string, signature: string, images: string[] }|null} result
 * @property {string} error
 * @property {number} [insertedAt]
 * @property {string} [insertedBy] Page
 * @property {boolean} [unsure] Only this page has given up. The server may have all of it
 * @property {boolean} [kept] The server still has it, because the browser had no room
 */

const prefix = () => `bg-keeper:post:${currentUser?.handle ?? ''}:`;
/** Used when the browser's storage is full @type {Map<string, Reply>} */
const unsaved = new Map();

/** @returns {boolean} Whether it survives a reload */
function store(reply) {
    try {
        localStorage.setItem(prefix() + reply.id, JSON.stringify(reply));
        unsaved.delete(reply.id);
    } catch {
        unsaved.set(reply.id, structuredClone(reply));
    }
    update();
    return !unsaved.has(reply.id);
}

/** @returns {Reply|null} */
function load(id) {
    if (unsaved.has(id)) return structuredClone(unsaved.get(id));
    try { return JSON.parse(localStorage.getItem(prefix() + id)); } catch { return null; }
}

function remove(id) {
    localStorage.removeItem(prefix() + id);
    unsaved.delete(id);
    update();
}

/** Lets the server delete its copy. */
function forget(id, tries = 0) {
    post(`${BASE}/forget`, { ids: [id] }).catch(() => { if (tries < 20) setTimeout(forget, 10000, id, tries + 1); });
}

/** @returns {Reply[]} Oldest request first */
function all() {
    const ids = new Set(unsaved.keys());
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix())) ids.add(key.slice(prefix().length));
    }
    return [...ids].map(load).filter(Boolean).sort((a, b) => a.startedAt - b.startedAt);
}

/** Not in a chat yet */
const waiting = () => all().filter(x => x.state !== 'inserted' && (x.state !== 'running' || jobs.has(x.id)));
/** @type {Map<string, any>} Running requests of this page that were handed over */
const jobs = new Map();

// ---------------------------------------------------------------------------
// Which message is meant
// ---------------------------------------------------------------------------

function hash(text) {
    let value = 5381;
    for (let i = 0; i < text.length; i++) value = (value * 33 ^ text.charCodeAt(i)) >>> 0;
    return value;
}

const datesOf = (message) => [message.send_date, ...(message.swipe_info ?? []).map(x => x?.send_date)].filter(Boolean).map(String);
const describe = (message) => ({ user: !!message.is_user, dates: [...new Set(datesOf(message))], hash: hash(String(message.mes ?? '')), swipeId: message.swipe_id ?? 0 });

/** @returns {number} Index of the message, -1 if it is gone or could be several */
function find(chat, target) {
    const same = chat.map((message, index) => ({ message, index })).filter(({ message }) => !!message.is_user === target.user);
    const dated = same.filter(({ message }) => datesOf(message).some(x => target.dates.includes(x)));
    if (dated.length === 1) return dated[0].index;
    // The same words elsewhere are another message, unless there is nothing else to go by
    const candidates = dated.length ? dated : same.filter(({ message }) => !target.dates.length || !datesOf(message).length);
    const exact = candidates.filter(({ message }) => [message.mes, ...(message.swipes ?? [])].some(x => hash(String(x ?? '')) === target.hash));
    return exact.length === 1 ? exact[0].index : -1;
}

/** Not those of the narrator or of extensions, which look like replies otherwise */
const canSwipe = (message) => !message.is_user && !message.is_system && message.extra?.type !== 'narrator' && !message.extra?.isSmallSys && message.extra?.swipeable !== false;
const isAnswer = (message) => canSwipe(message) && (!!message.gen_started || !!message.swipe_info?.some(x => x?.gen_started));

// ---------------------------------------------------------------------------
// While a reply comes in: can it be handed over?
// ---------------------------------------------------------------------------

/** @type {any} The reply SillyTavern is waiting for */
let current = null;
/** The reply that "regenerate" is about to remove @type {{ message: any, index: number }|null} */
let replaced = null;

/** Called by keeper.js for every reply in a chat, before it is sent. Makes the job ready to be handed over, if it can be. */
function prepare(job, { type, path, body, signal }) {
    current = null;
    update();
    const { chat, characters, characterId, groupId, streamingProcessor, chatMetadata, getCurrentChatId } = context();
    const character = characters?.[characterId];
    if (!getSettings().handover.enabled || !TYPES.has(type) || !PATHS.test(path) || groupId || !character?.avatar || !chat.length) return;
    // "/ask" selects another character for a moment, while the chat stays
    if (!opened || opened.outdated() || opened.avatar !== character.avatar) return;
    let request;
    try { request = JSON.parse(new TextDecoder().decode(body)); } catch { return; }
    // Tools would run in whichever chat is open, and several versions at once have no place here
    if (request.tools?.length || request.n > 1 || request.json_schema) return;
    const processor = streamingProcessor?.abortController?.signal === signal ? streamingProcessor : null;
    if (!processor && (request.stream || request.streaming)) return;
    if (processor && typeof processor.onErrorStreaming !== 'function') return;

    const old = type === 'regenerate' && replaced?.index === chat.length ? replaced.message : null;
    const last = chat.at(-1);
    if (type === 'swipe' && last.is_user) return;
    const target = describe(old ?? last);
    // The new version has a number already, but isn't there yet. What was shown before is the one to come back to
    if (type === 'swipe') target.swipeId = Math.max(0, (last.swipes?.length ?? 1) - 1);

    const item = {
        job, type, old, processor, target, drawn: false,
        way: old || type === 'swipe' ? 'swipe' : 'normal',
        chat: { avatar: character.avatar, chatId: getCurrentChatId(), integrity: String(chatMetadata?.integrity ?? ''), name: character.name },
        origin: { api: st.getGeneratingApi(), model: String(st.getGeneratingModel() ?? ''), stoppingStrings: st.getStoppingStrings(false, false) },
        info: { path, source: path.includes('chat-completions') ? context().chatCompletionSettings?.chat_completion_source ?? '' : '' },
        startedAt: Date.now(),
        /** Another chat can be opened during a generation, for example as a branch */
        outdated: st.watchChatLoads(),
        released: false,
        leave: null,
        /** Ends the wait for the next piece */
        interrupt: () => { },
    };
    job.parts = [];
    job.left = new Promise((_, reject) => { item.leave = reject; });
    job.left.catch(() => { });
    job.item = item;
    if (processor) guard(item);
    current = item;
    update();
}

/**
 * SillyTavern reads the reply through a generator, which may still be drawing long after everything has arrived. Between
 * two pieces it can be interrupted here. Until then nothing is different.
 */
function guard(item) {
    const { processor, job } = item;
    let generator = processor.generator;
    job.left.catch((error) => item.interrupt(error));
    Object.defineProperty(processor, 'generator', {
        configurable: true,
        enumerable: true,
        get: () => generator,
        set: (original) => {
            generator = async function* () {
                const pieces = original.call(this);
                let done = false;
                try {
                    for (; ;) {
                        if (job.handed) throw interrupted();
                        // Not Promise.race() with job.left: that would keep every piece until the end of the reply
                        const piece = await new Promise((resolve, reject) => {
                            item.interrupt = reject;
                            pieces.next().then(resolve, reject);
                        });
                        if (job.handed) throw interrupted();
                        if (piece.done) {
                            done = true;
                            // From here on it is SillyTavern's
                            settle(item);
                            return;
                        }
                        yield piece.value;
                    }
                } finally {
                    if (!done) pieces.return?.()?.catch?.(() => { });
                    // Stopped, or failed
                    if (!job.handed) settle(item);
                }
            };
        },
    });
}

const interrupted = () => new DOMException('The reply was handed over', 'AbortError');

/**
 * What the caller gets instead of an answer. Extensions that count tokens see a request that was given up, although it
 * goes on and costs as much as ever. `handedOver` gives them the whole answer once it is there.
 */
function promiseAnswer(job) {
    const reason = interrupted();
    const handedOver = new Promise((resolve, reject) => { job.settle = { resolve, reject }; });
    handedOver.catch(() => { });
    return Object.assign(reason, { handedOver });
}

/** Given up by this page, but the server may have the whole answer (see `unsure`) @type {Map<string, any>} */
const doubtful = new Map();

/** Everything that came, and the error at the end if it broke off. */
function keepPromise({ settle, parts, status, headers, stopped, outcome }) {
    if (!settle) return;
    const error = stopped ? new DOMException('The request was stopped', 'AbortError') : outcome?.error;
    if (!status || (error && !parts.length)) return settle.reject(error ?? new TypeError('No answer'));
    let next = 0;
    const body = new ReadableStream({
        pull(controller) {
            if (next < parts.length) controller.enqueue(parts[next++]);
            else if (error) controller.error(error);
            else controller.close();
        },
    });
    settle.resolve(new Response([204, 205, 304].includes(status) ? null : body, { status, headers }));
}

function settle(item) {
    if (current !== item) return;
    current = null;
    update();
}

/** Called by keeper.js when the caller has everything, or has given up. */
function finished(job) {
    const { item } = job;
    if (job.handed) return void complete(job);
    // With a processor SillyTavern may still be drawing, unless it never began
    if (!item.processor || job.outcome?.error || job.status >= 400) settle(item);
}

// ---------------------------------------------------------------------------
// Handing over
// ---------------------------------------------------------------------------

async function handOver() {
    const item = current;
    if (!item) return;
    if (jobs.size >= MAX_RUNNING) {
        toastr.info(`한 번에 ${MAX_RUNNING}개까지 맡길 수 있어요. 먼저 맡긴 답장이 오면 다시 눌러주세요.`, TITLE);
        return;
    }
    const { job, processor, chat, outdated } = item;
    if (!processor && job.closed) return;
    const drawing = !!processor && !!job.answered && job.status < 400;
    /** @type {Reply} */
    const reply = {
        id: job.id, page: state.pageId, state: 'running', way: item.way, type: item.type, chat, target: item.target,
        startedAt: item.startedAt, finishedAt: 0, origin: item.origin, info: item.info, result: null, error: '',
    };
    current = null;
    jobs.set(job.id, job);
    item.reply = reply;
    // From here on nothing that SillyTavern does to its request concerns the server any more
    job.handed = true;
    // SillyTavern can be stopped while it draws. Others who read the same answer (to count tokens) may have all of it
    job.open = drawing;
    store(reply);
    if (drawing) {
        const original = processor.onErrorStreaming;
        processor.onErrorStreaming = function () {
            delete this.onErrorStreaming;
            release(item);
            // As if it had failed, but without telling other extensions about a message that is not there
            const { type } = this;
            this.type = 'continue';
            original.call(this);
            this.type = type;
            // Otherwise SillyTavern takes it for a stream that is still running
            this.isFinished = true;
        };
    } else {
        release(item);
    }
    const reason = drawing ? interrupted() : promiseAnswer(job);
    item.leave(reason);
    try { if (!job.open) job.controller?.error(reason); } catch { /* It had ended */ }
    if (job.outcome) complete(job);

    for (let i = 0; i < 600 && context().isGenerating(); i++) await delay(50);
    for (let i = 0; i < 100 && context().swipe.state() !== 'none'; i++) await delay(50);
    if (!outdated() && !context().isGenerating()) {
        release(item);
        // The chat without the unfinished reply. It is what the reply will be added to
        await context().saveChat();
    }
    toastr.success('맡겼어요! 다른 채팅으로 가도 돼요.', TITLE, { timeOut: 3000 });
}

/** Takes back what SillyTavern has made of the reply so far. Nothing may be awaited here: it must happen in one go. */
function release(item) {
    const { job, type, old, processor } = item;
    if (item.released) return;
    item.released = true;
    // Another chat is on the screen, and the file of this one was never touched
    if (item.outdated()) return;
    const { chat } = context();
    if (processor && job.answered && processor.messageId >= 0 && processor.messageId === chat.length - 1) {
        const message = chat[processor.messageId];
        if (type === 'swipe') {
            // SillyTavern notices that this version doesn't exist and swipes back by itself
            if (message.swipe_id > 0 && message.swipe_id === message.swipes?.length - 1) {
                message.swipes.pop();
                message.swipe_info?.splice(message.swipes.length);
            }
        } else if (!message.is_user) {
            chat.pop();
            document.querySelector(`#chat .mes[mesid="${processor.messageId}"]`)?.remove();
            if (chat.length) st.updateViewMessageIds();
        }
    }
    // Kept until there is a new one. It becomes an earlier version then
    if (old && !chat.includes(old)) {
        chat.push(old);
        st.addOneMessage(old);
    }
}

// ---------------------------------------------------------------------------
// The reply has arrived
// ---------------------------------------------------------------------------

function findError(raw, status) {
    const read = (json) => {
        try {
            const { error, detail } = JSON.parse(json);
            const found = error ?? detail?.error;
            return found ? String(found.message ?? (typeof found === 'string' ? found : 'API error')) : '';
        } catch { return ''; }
    };
    const error = /^\s*\{/.test(raw) ? read(raw) : raw.split('\n').filter(x => x.startsWith('data:') && x.includes('"error"')).map(x => read(x.slice(5))).find(Boolean) ?? '';
    return error || (status >= 400 ? `HTTP ${status}` : '');
}

async function complete(job) {
    if (job.completed) return;
    job.completed = true;
    jobs.delete(job.id);
    if (job.settle && !job.stopped && job.outcome?.error && !job.result && !(job.status >= 400)) {
        const { id, settle, parts, status, headers, outcome } = job;
        doubtful.set(id, { settle, parts, status, headers, outcome });
        // Nobody waits forever
        setTimeout(endDoubt, 10 * 60 * 1000, id);
    } else {
        keepPromise(job);
    }
    if (job.stopped) return remove(job.id);
    const raw = await new Blob(job.parts).text();
    job.parts = null;
    const failure = job.outcome?.error ? String(job.outcome.error.message || '연결이 끊겼어요') : '';
    const reply = load(job.id);
    // This page was asleep, and another tab has done everything since
    if (!reply && failure) return update();
    await digest(reply ?? job.item.reply, raw, job.status, failure, job);
}

/** Settled with `whole`, or with what there is. */
function endDoubt(id, whole = {}) {
    const answer = doubtful.get(id);
    doubtful.delete(id);
    if (answer) keepPromise({ ...answer, ...whole });
}

/** Whether nothing more can come. Marked as failed without a text, it may only have been thought lost (tidy). */
function isDone(id) {
    const reply = load(id);
    return !!reply && reply.state !== 'running' && (reply.state !== 'failed' || (!!reply.result && !reply.unsure));
}

/** The page that waited for it is gone, but the server has it. Called by recovery.js. */
async function adopt(job) {
    const reply = load(job.id);
    const response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=0`, { headers: jsonHeaders(), cache: 'no-store' });
    if (!reply || !response.headers.has('x-bgk-job')) throw new Error(`HTTP ${response.status}`);
    const raw = await response.text();
    endDoubt(job.id, {
        parts: raw ? [new TextEncoder().encode(raw)] : [],
        status: job.status,
        headers: { 'content-type': response.headers.get('content-type') ?? '' },
        outcome: job.error ? { error: new Error(job.error) } : {},
    });
    await digest(reply, raw, job.status, job.error ?? '');
}

/** From raw answer to a reply that can be put in. `job` is there if this page has received it. */
async function digest(reply, raw, status, failure, job = undefined) {
    const { id } = reply;
    if (isDone(id)) return void deliver();
    reply.finishedAt = Date.now();
    try {
        const error = findError(raw, status) || failure;
        const parsed = status >= 400 ? null : await parse({ info: reply.info }, raw).catch(() => null);
        if (parsed && (parsed.text || parsed.images.length)) {
            const images = [];
            for (const [index, image] of parsed.images.entries()) {
                const [, format = 'png', data] = /^data:image\/([\w+]+);base64,(.*)$/s.exec(image) ?? [];
                images.push(data ? await saveBase64AsFile(data, reply.chat.name, `${id}_${index}`, format) : image);
            }
            reply.result = { text: parsed.text, reasoning: parsed.reasoning, signature: parsed.signature ?? '', images };
        }
        reply.error = error || (reply.result ? '' : '빈 답장이 왔어요');
        // A part of a reply isn't put in by itself. The list offers it
        reply.state = reply.error ? 'failed' : 'ready';
    } catch (error) {
        console.error('[bg-keeper] A handed over reply could not be read', error);
        reply.state = 'failed';
        reply.error = String(error?.message ?? error);
    }
    if (isDone(id)) return void deliver();
    // Not refused, and not confirmed by the server either: the connection or the login was lost
    reply.unsure = reply.state === 'failed' && !!job?.outcome?.error && !job.result && !(status >= 400);
    // The chat may have been renamed meanwhile
    reply = { ...reply, chat: load(id)?.chat ?? reply.chat };
    // The server's copy isn't needed any more, once this one is safe
    reply.kept = !store(reply);
    if (!reply.kept && !reply.unsure) forget(id);
    if (reply.kept) toastr.warning('브라우저 저장 공간이 꽉 찼어요. 맡긴 답장이 사라지지 않게, 새로고침하기 전에 그 채팅을 열어주세요.', TITLE, { timeOut: 15000 });
    announce(reply, job);
    deliver();
}

function announce(reply, job) {
    const { notify } = getSettings();
    const failed = reply.state === 'failed';
    if (document.visibilityState === 'hidden') {
        // Chats must not replace each other's notifications
        if (job?.notify && !job.result?.pushed) notifyDone({ ...job.notify, tag: `bg-keeper-reply-${reply.id}` }, { preview: job.result?.preview, failure: failed ? reply.error : '' });
        return;
    }
    if (!failed && isOpen(reply)) return;
    const body = failed ? `답장을 받지 못했어요: ${reply.error}` : '답장이 도착했어요. 누르면 그 채팅이 열려요.';
    if (!notify.enabled) {
        toastr[failed ? 'warning' : 'info'](body, reply.chat.name, { escapeHtml: true, timeOut: 8000, onclick: () => failed ? showList() : openChat(reply) });
        return;
    }
    if (notify.mode !== 'popup') playSound();
    const icon = job?.notify?.icon ?? pictureUrl(Object.keys(PICTURES)[0]);
    showPopup({ title: reply.chat.name, body, icon, onClick: () => failed ? showList() : openChat(reply) });
}

// ---------------------------------------------------------------------------
// Putting it into its chat
// ---------------------------------------------------------------------------

/** The chat on screen, once it is completely there @type {{ outdated: () => boolean, avatar: string }|null} */
let opened = null;

function onChatLoaded() {
    const { characters, characterId, chatMetadata } = context();
    opened = { outdated: st.watchChatLoads(), avatar: characters?.[characterId]?.avatar ?? '' };
    // What the file itself says is certain. Whatever was put in but never saved has to be put in again
    const inserted = new Set(chatMetadata?.[METADATA]?.inserted ?? []);
    for (const reply of all()) {
        if (inserted.has(reply.id)) {
            remove(reply.id);
            if (reply.kept) forget(reply.id);
        } else if (reply.state === 'inserted' && isOpen(reply)) {
            // Another tab may be about to save it. This one can't be: SillyTavern doesn't leave a chat while it saves
            const left = reply.insertedBy === state.pageId ? 0 : reply.insertedAt + 15000 - Date.now();
            if (left > 0) setTimeout(putAgain, left, reply.id);
            else store({ ...reply, state: 'ready' });
        }
    }
    deliver();
}

/** It wasn't in the file when the chat was opened. If it is still not here, whoever wanted to save it has failed. */
function putAgain(id) {
    const reply = load(id);
    if (reply?.state !== 'inserted' || reply.insertedBy === state.pageId) return;
    store({ ...reply, state: 'ready' });
    deliver();
}

/** Whether nothing else is going on in the chat */
function isFree() {
    const { groupId, characterId, isGenerating, swipe } = context();
    return !!opened && !opened.outdated() && !groupId && characterId !== undefined
        && !st.isChatLoading && !st.chatLoadFailed && !st.isChatSaving && !isGenerating() && swipe.state() === 'none'
        && !document.querySelector('#curEditTextarea, .reasoning_edit_textarea')
        && !(document.getElementById('dialogue_del_mes')?.offsetParent)
        // They may remember a message by its number
        && ![...document.querySelectorAll('dialog[open]')].some(x => !x.querySelector('.bgk-replies'));
}

/** Whether it belongs to the chat on screen. File names alone aren't enough: a copied character has the same ones. */
function isOpen(reply) {
    const { characters, characterId, groupId, chat, chatMetadata, getCurrentChatId } = context();
    if (groupId || characters?.[characterId]?.avatar !== reply.chat.avatar || getCurrentChatId() !== reply.chat.chatId) return false;
    return (!!reply.chat.integrity && chatMetadata?.integrity === reply.chat.integrity) || find(chat, reply.target) >= 0;
}

async function chatNames(avatar) {
    const response = await originalFetch('/api/characters/chats', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ avatar_url: avatar, simple: true }) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return (Array.isArray(data) ? data : Object.values(data)).map(x => String(x?.file_name ?? '').replace(/\.jsonl$/, ''));
}

/** The chat may have a new name. A copy has the same identity, but then the original is still there. */
async function followRename(reply) {
    const { characters, characterId, groupId, chatMetadata, getCurrentChatId } = context();
    const chatId = getCurrentChatId();
    if (groupId || !chatId || chatId === reply.chat.chatId || !reply.chat.integrity || chatMetadata?.integrity !== reply.chat.integrity || characters?.[characterId]?.avatar !== reply.chat.avatar) return;
    if ((await chatNames(reply.chat.avatar)).includes(reply.chat.chatId)) return;
    const latest = load(reply.id);
    if (latest) store({ ...latest, chat: { ...latest.chat, chatId } });
}

let delivering = false;
let again = false;
let retryTimer = null;

async function deliver() {
    if (delivering) {
        again = true;
        return;
    }
    delivering = true;
    let later = false;
    try {
        do {
            again = false;
            for (const { id } of all().filter(x => ['ready', 'lost', 'failed'].includes(x.state))) {
                try {
                    await followRename(load(id)).catch(() => { });
                    const reply = load(id);
                    if (reply?.state !== 'ready' || !isOpen(reply)) continue;
                    if (!await put(reply)) later = true;
                } catch (error) {
                    console.error('[bg-keeper] A reply could not be put into its chat', error);
                    // Must not hold up the others. The list still offers it
                    const reply = load(id);
                    if (reply?.state === 'ready') store({ ...reply, state: 'failed', error: '채팅에 넣지 못했어요' });
                }
            }
        } while (again);
    } finally {
        delivering = false;
        // One timer, however many are waiting
        clearTimeout(retryTimer);
        if (later) retryTimer = setTimeout(deliver, 1000);
    }
}

/** @returns {Promise<boolean>} False: not now, try again */
async function put(reply, { atEnd = false } = {}) {
    if (!isFree()) return false;
    const { outdated } = opened;
    const { result, origin } = reply;
    let text = st.cleanUpMessage({ getMessage: result.text, isImpersonate: false, isContinue: false, stoppingStrings: origin.stoppingStrings });
    if (power_user.trim_spaces) text = text.trim();
    // Better something odd than nothing
    text ||= result.text;
    const tokens = power_user.message_token_count_enabled ? await getTokenCountAsync(result.reasoning + text, 0) : undefined;

    // Everything may have changed meanwhile. From this check to the end of the change nothing is awaited
    if (outdated() || !isFree() || !isOpen(reply) || load(reply.id)?.state !== reply.state) return false;
    const { chat, chatMetadata, characters, characterId, eventSource, eventTypes, saveChat } = context();
    const list = chatMetadata[METADATA]?.inserted ?? [];
    if (list.includes(reply.id)) {
        store({ ...reply, state: 'inserted', insertedAt: Date.now(), insertedBy: state.pageId });
        return true;
    }
    const at = find(chat, reply.target);
    if (at < 0 && !atEnd) {
        store({ ...reply, state: 'lost' });
        toastr.warning('답장이 왔는데, 들어갈 자리의 메시지가 지워졌거나 바뀌었어요. 여기를 눌러 어떻게 할지 골라주세요.', reply.chat.name, { escapeHtml: true, timeOut: 15000, onclick: showList });
        return true;
    }

    const swiping = reply.way === 'swipe' && !atEnd && canSwipe(chat[at]);
    // Someone answered in its place already: both are kept, as versions of one message
    const answered = reply.way === 'normal' && !atEnd && !!chat[at + 1] && isAnswer(chat[at + 1]);
    // The messages behind it get new numbers, and an answer another extension waits for may be meant for one of them
    if (!swiping && !answered && !atEnd && at < chat.length - 1 && isAsking()) return false;

    const now = getMessageTimeStamp();
    const extra = { api: origin.api, model: origin.model, reasoning: getRegexedString(result.reasoning, regex_placement.REASONING), reasoning_duration: null };
    if (result.signature) extra.reasoning_signature = result.signature;
    if (tokens !== undefined) extra.token_count = tokens;
    if (result.images.length) Object.assign(extra, { media: result.images.map(url => ({ url, type: 'image', title: '', source: 'api' })), inline_image: true });
    const times = { send_date: now, gen_started: new Date(reply.startedAt), gen_finished: new Date(reply.finishedAt) };

    let index = at;
    let shown = true;
    if (swiping || answered) {
        index = answered ? at + 1 : at;
        const message = chat[index];
        st.ensureSwipes(message);
        if (index === chat.length - 1 || typeof message.swipe_id === 'number') st.syncMesToSwipe(index);
        // Only if the user still looks at what it was made for
        shown = !answered && index === chat.length - 1 && message.swipe_id === reply.target.swipeId;
        const versions = [text];
        const infos = [{ ...times, extra: structuredClone(extra) }];
        // Thoughts within the text. For what is shown, SillyTavern does this when it is told of the message
        if (!shown) parseReasoningInSwipes(versions, infos, null);
        message.swipes.push(versions[0]);
        message.swipe_info[message.swipes.length - 1] = infos[0];
        if (shown) {
            st.syncSwipeToMes(index, message.swipes.length - 1);
            st.addOneMessage(message, { type: 'swipe', forceId: index });
        }
    } else {
        const message = {
            name: characters[characterId].name, is_user: false, is_system: false, mes: text, ...times, extra,
            swipe_id: 0, swipes: [text], swipe_info: [{ ...times, extra: structuredClone(extra) }],
        };
        if (atEnd || at === chat.length - 1) {
            chat.push(message);
            index = chat.length - 1;
            st.addOneMessage(message);
        } else {
            index = at + 1;
            const first = st.getFirstDisplayedMessageId();
            chat.splice(index, 0, message);
            if (at >= first) {
                st.addOneMessage(message, { insertAfter: at, scroll: false });
                st.updateViewMessageIds(first);
            } else {
                // Above what is drawn
                st.updateViewMessageIds(first + 1);
            }
        }
    }
    chatMetadata[METADATA] = { inserted: [...list, reply.id].slice(-50) };
    store({ ...reply, state: 'inserted', insertedAt: Date.now(), insertedBy: state.pageId });
    const saved = saveChat();

    if (shown) {
        const message = chat[index];
        const still = () => !outdated() && chat[index] === message;
        const type = swiping ? 'swipe' : 'normal';
        if (type === 'swipe') await eventSource.emit(eventTypes.MESSAGE_SWIPED, index);
        if (still()) await eventSource.emit(eventTypes.MESSAGE_RECEIVED, index, type);
        if (still()) {
            // Listeners may have changed it, for example moved the thoughts out of the text
            // Long chats aren't drawn completely
            if (document.querySelector(`#chat .mes[mesid="${index}"]`)) st.addOneMessage(message, { type: 'swipe', forceId: index, scroll: false });
            await eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, index, type);
        }
        if (still()) st.syncMesToSwipe(index);
    } else {
        toastr.info('그사이 다른 답장이 있어서, 이 답장은 넘겨보기(스와이프)로 넣어뒀어요.', reply.chat.name, { escapeHtml: true });
    }
    if (!outdated()) context().swipe.refresh(true);
    await saved;
    if (!outdated()) await saveChat();
    return true;
}

async function openChat(reply) {
    await followRename(reply).catch(() => { });
    reply = load(reply.id) ?? reply;
    const { characters, selectCharacterById, isGenerating, openCharacterChat, getCurrentChatId } = context();
    if (isOpen(reply)) return true;
    if (isGenerating()) {
        toastr.info('지금 답장을 받는 중이에요. 이 답장도 맡기거나, 끝난 뒤에 열어주세요.', TITLE);
        return false;
    }
    const index = characters.findIndex(x => x.avatar === reply.chat.avatar);
    // Asking for a chat that doesn't exist would create it
    if (index < 0 || !(await chatNames(reply.chat.avatar).catch(() => [])).includes(reply.chat.chatId)) {
        toastr.warning('채팅을 찾을 수 없어요. 이름이 바뀌었거나 지워졌을 수 있어요.', reply.chat.name, { escapeHtml: true });
        return false;
    }
    if (context().groupId || String(context().characterId) !== String(index)) await selectCharacterById(index);
    if (getCurrentChatId() !== reply.chat.chatId && String(context().characterId) === String(index)) await openCharacterChat(reply.chat.chatId);
    return true;
}

// ---------------------------------------------------------------------------
// The button next to "send", and the list
// ---------------------------------------------------------------------------

/** @type {HTMLElement|null} */
let button = null;
/** @type {HTMLElement|null} */
let list = null;

function mascot() {
    const { source } = getSettings().notify.icon;
    return pictureUrl(Object.hasOwn(PICTURES, source) ? source : 'cat');
}

function update() {
    if (!button) return;
    const replies = waiting();
    const mode = current ? 'hand' : replies.length ? 'list' : '';
    button.dataset.mode = mode;
    button.dataset.count = String(replies.length || '');
    const title = mode === 'hand' ? '이 답장 맡기고 다른 채팅 하기' : '맡긴 답장 보기';
    if (button.title !== title) button.title = title;
    const image = /** @type {HTMLImageElement} */ (button.firstElementChild);
    // Loaded when it is needed for the first time
    if (mode && image.src !== mascot()) image.src = mascot();
    if (list) render();
}

const STATES = {
    running: () => '답장을 받는 중이에요',
    ready: () => '도착했어요. 채팅을 열면 들어가요',
    lost: () => '들어갈 자리의 메시지가 없어졌어요',
    failed: (reply) => `받지 못했어요: ${reply.error}`,
};

function render() {
    const replies = waiting();
    const make = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
    list.replaceChildren(make('h3', '', '맡긴 답장'), ...replies.map((reply) => {
        const row = make('div', 'bgk-reply');
        const words = make('div', '');
        words.append(make('b', '', reply.chat.name), make('small', '', reply.chat.chatId), make('span', '', STATES[reply.state]?.(reply) ?? ''));
        const buttons = make('div', 'bgk-buttons');
        const add = (label, action) => {
            const element = make('div', 'menu_button', label);
            element.tabIndex = 0;
            element.setAttribute('role', 'button');
            element.addEventListener('click', () => Promise.resolve(action()).catch((error) => {
                console.error('[bg-keeper]', error);
                toastr.error(String(error?.message ?? error), TITLE, { escapeHtml: true });
            }));
            buttons.append(element);
        };
        add('채팅 열기', async () => { if (await openChat(reply)) deliver(); });
        if (['lost', 'failed'].includes(reply.state) && reply.result) {
            add('채팅 끝에 넣기', async () => {
                if (!await openChat(reply)) return;
                for (let i = 0; i < 40 && !isFree(); i++) await delay(250);
                if (!await put(load(reply.id) ?? reply, { atEnd: true })) toastr.info('지금은 넣을 수 없어요. 잠시 뒤 다시 눌러주세요.', TITLE);
            });
        }
        if (reply.result) {
            add('복사', async () => {
                const area = document.createElement('textarea');
                area.value = reply.result.text;
                list.append(area);
                area.select();
                document.execCommand('copy');
                area.remove();
                toastr.success('복사했어요.', TITLE);
            });
        }
        add(reply.state === 'running' ? '중지' : '버리기', () => {
            const job = jobs.get(reply.id);
            if (job) return job.quit();
            remove(reply.id);
            forget(reply.id);
            endDoubt(reply.id);
        });
        row.append(words, buttons);
        return row;
    }));
    if (!replies.length) list.append(make('p', '', '맡긴 답장이 없어요. 답장을 받는 동안 보내기 버튼 옆의 친구를 누르면 맡길 수 있어요.'));
}

export async function showList() {
    if (list) return;
    list = document.createElement('div');
    list.className = 'bgk-replies';
    render();
    const { callGenericPopup, POPUP_TYPE } = context();
    try {
        await callGenericPopup(list, POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true });
    } finally {
        list = null;
    }
}

// ---------------------------------------------------------------------------

/** Replies that a page which no longer exists was waiting for. What the server still has, recovery.js offers. */
async function tidy() {
    const lost = all().filter(x => x.state === 'running' && !jobs.has(x.id));
    // Normally they go when the chat is opened the next time, and is seen to have them
    for (const reply of all()) if (reply.state === 'inserted' && Date.now() - reply.insertedAt > 30 * DAY) remove(reply.id);
    if (!lost.length || !state.ready) return;
    const response = await originalFetch(`${BASE}/jobs`, { headers: jsonHeaders(), cache: 'no-store' });
    if (!response.ok) return;
    const known = new Set((await response.json()).map(x => x.id));
    // Another tab may just have finished it
    await delay(1500);
    for (const { id } of lost) {
        const reply = load(id);
        if (!known.has(id) && reply?.state === 'running') store({ ...reply, state: 'failed', error: '받는 도중에 화면이나 서버가 꺼졌어요' });
    }
}

/** Those that recovery.js must leave alone */
function isOurs(id) {
    if (context().chatMetadata?.[METADATA]?.inserted?.includes(id)) {
        // Only the message to the server got lost
        if (!load(id)) forget(id);
        return true;
    }
    return isDone(id);
}
const isWaitedFor = (id) => !!load(id) && !isDone(id);
/** Given up by this page, although the server may have it */
const isUnsure = (id) => !!load(id)?.unsure && !isDone(id);
/** The user closes the page, and with it everything it was waiting for */
const closing = () => [...jobs.keys()].forEach(remove);
const isRunning = () => jobs.size > 0;

export function init() {
    const { eventSource, eventTypes, actions } = context();
    button = document.createElement('div');
    button.id = 'bgk_handover';
    button.className = 'interactable';
    button.tabIndex = 0;
    button.setAttribute('role', 'button');
    button.append(Object.assign(document.createElement('img'), { alt: '' }));
    button.addEventListener('click', () => (button.dataset.mode === 'hand' ? handOver() : showList()));
    document.getElementById('rightSendForm')?.prepend(button);

    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, (type, _options, dryRun) => {
        if (dryRun || type === 'quiet') return;
        const { chat } = context();
        replaced = type === 'regenerate' && chat.length && !chat.at(-1).is_user ? { message: chat.at(-1), index: chat.length - 1 } : null;
    });
    eventSource.on(eventTypes.CHAT_LOADED, onChatLoaded);
    eventSource.on(eventTypes.GENERATION_ENDED, () => setTimeout(deliver, 300));
    eventSource.on(eventTypes.CHARACTER_RENAMED, (from, to) => {
        if (opened?.avatar === from) opened.avatar = to;
        for (const reply of all()) if (reply.chat.avatar === from) store({ ...reply, chat: { ...reply.chat, avatar: to } });
    });
    eventSource.on(eventTypes.CHAT_RENAMED, ({ avatarId, groupId, oldFileName, newFileName }) => {
        // The event has the name as it was typed. The server leaves out what file names can't have
        // eslint-disable-next-line no-control-regex
        const name = (file) => String(file).replace(/[/?<>\\:*|"\u0000-\u001f\u0080-\u009f]/g, '').replace(/\.jsonl$/, '').trim();
        if (groupId) return;
        for (const reply of all()) if (reply.chat.avatar === avatarId && reply.chat.chatId === name(oldFileName)) store({ ...reply, chat: { ...reply.chat, chatId: name(newFileName) } });
        deliver();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'hidden') deliver(); });
    actions?.register?.('bg-keeper:replies', { place: 'wand', label: '맡긴 답장 보기', icon: 'fa-envelope', run: showList });
    state.handover = { prepare, finished, isOurs, isWaitedFor, isUnsure, adopt, isRunning, closing };
    // A chat may be there already
    if (context().getCurrentChatId() && context().chat.length && !st.isChatLoading) onChatLoaded();
    eventSource.once(eventTypes.APP_READY, () => tidy().catch(() => { }).finally(update));
    update();
}
