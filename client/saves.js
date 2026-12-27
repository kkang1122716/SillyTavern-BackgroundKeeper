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
const SETTINGS = '/api/settings/save';
let settingsSavedAt = 0;
/** What a proxy says while the server is away */
export const isLost = (response) => [502, 503, 504].includes(response.status);
/** @type {{ startedAt: number, chatId: string }[]} The latest chat saves that have succeeded */
const saved = [];

/** Takes note of SillyTavern's chat saves. Nothing about them is changed here. */
export function watchSave(input, result) {
    if (input === SETTINGS) {
        const startedAt = Date.now();
        result.then(({ ok }) => {
            if (!ok) return;
            settingsSavedAt = Math.max(settingsSavedAt, startedAt);
            noteSuccess(SETTINGS);
        }, () => { });
    }
    if (!CHATS.has(input)) return;
    const { streamingProcessor, getCurrentChatId } = SillyTavern.getContext();
    // While a reply is being drawn, only a part of it is saved
    if (streamingProcessor && !streamingProcessor.isFinished && !streamingProcessor.isStopped) return;
    const entry = { startedAt: Date.now(), chatId: getCurrentChatId?.() ?? '' };
    result.then(({ ok }) => {
        if (ok) {
            saved.unshift(entry);
            noteSuccess(input, entry.chatId);
        }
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
    const since = Date.now();
    const chatId = currentChat();
    const result = (queues.get(path) ?? Promise.resolve()).then(() => keepTrying(path, init));
    const settled = result.catch(() => { });
    queues.set(path, settled);
    settled.then(() => { if (queues.get(path) === settled) queues.delete(path); });
    // Anything else is an answer, which SillyTavern explains if it is a refusal
    const onLoss = () => noteLoss(path, chatId, since);
    result.then(response => { if (isLost(response)) onLoss(); }, onLoss);
    return result;
}

// ---------------------------------------------------------------------------
// What could not be saved, and saving by hand
// ---------------------------------------------------------------------------

/**
 * Since when the server lacks something that is on the screen, 0 if it doesn't. Nothing of this is saved by itself: the
 * user may have gone on with the chat on another device, and only they know.
 */
const lost = { chat: 0, settings: 0 };
export const hasUnsaved = () => !!(lost.chat || lost.settings);

const currentChat = () => String(SillyTavern.getContext().getCurrentChatId?.() ?? '');

/** @param {number} since When this content was to be saved */
function noteLoss(path, chatId, since) {
    if (path === SETTINGS) lost.settings = since;
    // Another chat was opened before it was given up
    else if (chatId !== currentChat()) return sayGone();
    else lost.chat = since;
    warn();
}

function noteSuccess(path, chatId = '') {
    if (!hasUnsaved()) return;
    if (path === SETTINGS) lost.settings = 0;
    else if (chatId === currentChat()) lost.chat = 0;
    if (!hasUnsaved()) warn();
}

const sayGone = () => toastr.warning('저장되지 않은 채 채팅이 바뀌어서, 마지막 내용이 사라졌을 수 있어요.', '답장 배달부', { timeOut: 10000 });

/** SillyTavern has loaded a chat. What the one before still had on the screen only is gone. */
export function onChatChanged() {
    if (!lost.chat) return;
    lost.chat = 0;
    warn();
    sayGone();
}

let notice = null;

/** Stays until it is saved, or closed by the user. */
function warn() {
    if (notice) toastr.clear(notice, { force: true });
    notice = null;
    if (!hasUnsaved()) return;
    notice = toastr.warning(`${lost.chat ? '채팅이 저장되지 않았어요. 저장될 때까지 다른 채팅을 열거나 탭을 닫지 마세요.' : '설정이 저장되지 않았어요.'} 지금 다시 저장하려면 여기를 누르세요.`, '답장 배달부', {
        timeOut: 0, extendedTimeOut: 0, closeButton: true, onclick: () => saveNow(),
    });
}

async function isOnline() {
    try {
        return (await originalFetch('/csrf-token', { cache: 'no-store', signal: AbortSignal.timeout(8000) })).ok;
    } catch {
        return false;
    }
}

/** @returns {Promise<{ chat: 'saved'|'failed'|'busy'|'none', settings: boolean }>} */
async function saveAll() {
    const context = SillyTavern.getContext();
    // SillyTavern leaves a save out while another one is running
    for (const { wake } of saving) wake?.();
    await Promise.all(queues.values());
    const start = Date.now();
    const chatId = currentChat();
    /** @type {'saved'|'failed'|'busy'|'none'} */
    let chat = 'none';
    // Only a part of a reply may be there. It is saved when it is complete
    if (chatId && context.chat.length && context.isGenerating?.()) {
        chat = 'busy';
    } else if (chatId && context.chat.length) {
        const look = () => `${currentChat()}|${context.chat.length}|${JSON.stringify(context.chat.at(-1) ?? '')}`;
        for (let tries = 0; tries < 3; tries++) {
            const before = look();
            const from = Date.now();
            await context.saveChat();
            chat = wasSaved(chatId, from) ? 'saved' : 'failed';
            // Something was added during a slow save, and SillyTavern has left it out
            if (chat === 'failed' || before === look() || context.isGenerating?.()) break;
        }
    }
    await import('/script.js').then(x => x.saveSettings()).catch(() => { });
    return { chat, settings: settingsSavedAt >= start };
}

async function askAboutOld() {
    const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = SillyTavern.getContext();
    const minutes = Math.round((Date.now() - lost.chat) / 60000);
    return await callGenericPopup(`<h3>${minutes}분 전 내용이에요</h3><p>그 뒤에 다른 기기에서 이 채팅을 이어갔다면, 지금 저장할 때 그 내용이 사라져요. 이어간 적이 없으면 저장해도 돼요.</p>`, POPUP_TYPE.CONFIRM, '', { okButton: '저장하기', cancelButton: '나중에' }) === POPUP_RESULT.AFFIRMATIVE;
}

let isSaving = false;

/** Asked for by the user, who wants to know how it went. */
export async function saveNow() {
    if (isSaving) return;
    isSaving = true;
    try {
        if (!lost.chat || Date.now() - lost.chat < TOO_OLD || await askAboutOld()) report(await trySaving());
    } finally {
        isSaving = false;
        // A tap takes the notice away
        if (hasUnsaved()) warn();
    }
}

/** @returns {ReturnType<typeof saveAll>|Promise<null>} Null without a connection */
async function trySaving() {
    const note = toastr.info('저장하는 중이에요… 통신이 느리면 오래 걸릴 수 있어요.', '답장 배달부', { timeOut: 0, extendedTimeOut: 0 });
    try {
        return await isOnline() ? await saveAll() : null;
    } finally {
        toastr.clear(note, { force: true });
    }
}

function report(result) {
    if (!result) {
        toastr.error('지금은 서버에 연결할 수 없어서 저장하지 못했어요. 통신이 돌아오면 다시 눌러주세요. 그때까지 다른 채팅을 열거나 탭을 닫지 마세요.', '답장 배달부', { timeOut: 10000 });
    } else if (result.chat === 'failed' || !result.settings) {
        toastr.error(`${result.chat === 'failed' ? '채팅을' : '설정을'} 저장하지 못했어요. 잠시 뒤 다시 눌러주세요.`, '답장 배달부', { timeOut: 10000 });
    } else if (result.chat === 'busy') {
        toastr.info('설정은 저장했어요. 채팅은 답장을 다 받으면 저절로 저장돼요.', '답장 배달부');
    } else {
        toastr.success(`${result.chat === 'saved' ? '채팅과 설정을' : '설정을'} 서버에 저장했어요.`, '답장 배달부');
    }
}

// ---------------------------------------------------------------------------

let latestTimer = null;
/**
 * While one chat save is running, SillyTavern drops those that wait for more than a second. After a slow one the chat
 * is therefore saved once more, as it is by then.
 */
function saveLatestSoon() {
    clearTimeout(latestTimer);
    latestTimer = setTimeout(() => SillyTavern.getContext().saveChat(), 1000);
}

export const patienceFor = ({ body }) => NO_ANSWER + (body?.size ?? body?.byteLength ?? body?.length ?? 0) / SLOWEST;

async function keepTrying(path, init) {
    const start = Date.now();
    const entry = { controller: null, wake: null };
    const patience = patienceFor(init);
    saving.add(entry);
    try {
        for (let tries = 1; ; tries++) {
            entry.controller = new AbortController();
            const timer = setTimeout(() => entry.controller?.abort(), patience);
            let failure;
            try {
                const response = await originalFetch(path, { ...init, signal: entry.controller.signal });
                // Only what a proxy says while the server is away. Everything else is a real answer
                if (!isLost(response)) {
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
            // The phone may have slept for hours in between
            if (Date.now() - start > TOO_OLD) throw new TypeError('Failed to fetch');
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
