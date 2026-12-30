/** Replies that finished after the phone had thrown the page away: offers to put them where they belong. */
import { BASE, jsonHeaders, originalFetch, post, state } from './core.js';
import { comingReplies, isLostAnswer, isStopping, isWaitingFor, lostAnswers } from './keeper.js';
import { wasSaved } from './saves.js';

let busy = false;
/** Asked to look again meanwhile */
let again = false;
let timer = null;
/** How long a finished reply is left to its own page: to collect it, and to save it once it has it. */
const COLLECTING = 6000;
const SAVING = 60000;
/** Jobs already offered in this page, and chats already pointed out. */
const seen = new Set();
const TITLE = '답장 배달부';

export async function checkRecovery() {
    if (!state.ready) return;
    if (busy) {
        again = true;
        return;
    }
    busy = true;
    again = false;
    try {
        const response = await originalFetch(`${BASE}/jobs`, { headers: jsonHeaders(), cache: 'no-store' });
        if (!response.ok) return;
        const context = SillyTavern.getContext();
        const chatId = context.getCurrentChatId?.();
        // A page that is still alive collects its own replies, unless it had to give up
        const isOurs = (job) => job.page === state.pageId && (!job.done || job.received || isWaitingFor(job.id));
        const jobs = await response.json();
        const lost = jobs.filter(job => (job.kind === 'chat' || (job.kind === 'command' && !job.received)) && job.info && !isOurs(job) && !isStopping(job.id) && !job.attached && !job.delivered && !seen.has(job.id));
        // A copied character has chats with the same names
        const { characters, characterId, groupId } = context;
        const avatar = characters?.[characterId]?.avatar ?? '';
        const isHere = ({ info }) => info.chatId === chatId && (info.groupId || groupId ? info.groupId === groupId : info.avatar === avatar || !characters.some(x => x.avatar === info.avatar));
        /** @type {Map<string, any[]>} Chats that aren't open, and their replies */
        const elsewhere = new Map();
        let next = await offerAnswers(jobs.filter(isLostAnswer));
        for (const job of lost.sort((a, b) => a.createdAt - b.createdAt)) {
            const left = job.finishedAt + (job.received ? SAVING : COLLECTING) - Date.now();
            if (!job.done) {
                showRunning(job);
            } else if (left > 0) {
                next = Math.min(next, left);
            } else if (job.status >= 400) {
                seen.add(job.id);
                const reason = await readReason(job);
                forget(job);
                sayLost(job, reason);
            } else if (!job.info.chatId && job.received) {
                // The lost page had shown it, and there is no telling where
                seen.add(job.id);
                forget(job);
            } else if (job.info.chatId && !isHere(job)) {
                // One that was shown is most likely in the chat. Opening it will tell
                if (!job.received) elsewhere.set(job.info.chatId, [...elsewhere.get(job.info.chatId) ?? [], job]);
            } else if (context.isGenerating?.()) {
                next = Math.min(next, 5000);
            } else {
                seen.add(job.id);
                await offer(job, { canInsert: !!job.info.chatId });
            }
        }
        clearTimeout(timer);
        if (next < Infinity) timer = setTimeout(checkRecovery, next + 200);
        // Said once per chat; opening it offers the reply. The chat may also have been deleted
        const away = [...elsewhere].filter(([id]) => !seen.has(id)).flatMap(([id, list]) => (seen.add(id), list));
        if (away.length) {
            const names = [...new Set(away.map(job => job.info.name || '/gen'))].join(', ');
            toastr.info(`받아둔 답장이 있어요: ${names}. 그 채팅을 열면 넣을 수 있어요. 내용만 보려면 여기를 누르세요.`, TITLE, {
                timeOut: 10000,
                escapeHtml: true,
                onclick: async () => {
                    try {
                        for (const job of away.filter(x => !seen.has(x.id))) await offer(job, { canInsert: false, isAway: true });
                    } catch (error) {
                        console.warn('[bg-keeper] A reply could not be shown', error);
                    }
                },
            });
        }
    } catch (error) {
        console.warn('[bg-keeper] Looking for finished replies failed', error);
    } finally {
        busy = false;
        if (again) checkRecovery();
    }
}

/** SillyTavern hands on most errors like a reply. Those, and empty ones, are of no use to anybody later. */
async function isAnswer(job) {
    if (!job.done || job.size > 5000 || answers.has(job.id)) return true;
    const response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=0`, { headers: jsonHeaders(), cache: 'no-store' });
    if (!response.headers.has('x-bgk-job')) return false;
    const raw = await response.text();
    const isText = /\/generate$/.test(job.target) && job.kind !== 'image';
    const reply = isText ? await parse(job, raw) : null;
    // One that took hours may well be of use to the extension without a text, the call of a tool for example
    if (raw && !/^\s*\{"error":|^data: \{"error":/m.test(raw) && (!reply || reply.text || reply.images.length || job.resumed > 0)) {
        answers.add(job.id);
        return true;
    }
    forget(job);
    const reason = findReason(job, raw);
    if (reason) sayLost(job, reason);
    return false;
}
/** Those that have been looked at */
const answers = new Set();

/** When the latest answer the user knows of had finished */
const TOLD = 'bg-keeper:told';

/**
 * What other extensions had asked for. They get it when they ask the same again; the user is told, and can read it.
 * @returns {Promise<number>} When to look again
 */
async function offerAnswers(all) {
    const jobs = [];
    for (const job of all) if (await isAnswer(job)) jobs.push(job);
    lostAnswers.clear();
    for (const job of jobs.sort((a, b) => a.createdAt - b.createdAt)) lostAnswers.set(job.info.asked, job.id);
    // Pictures and the like can't be shown here, and nobody waits for what SillyTavern asks by itself
    const texts = jobs.filter(job => job.info.name && /\/generate$/.test(job.target) && job.kind !== 'image');
    const told = Number(localStorage.getItem(TOLD)) || 0;
    const news = texts.filter(job => job.done && job.finishedAt > told && Date.now() - job.finishedAt > COLLECTING);
    // Said when somebody is there to read it
    if (news.length && document.visibilityState !== 'hidden') {
        localStorage.setItem(TOLD, String(Math.max(...news.map(job => job.finishedAt))));
        toastr.info(`화면이 닫힌 사이에 받아둔 결과가 있어요: ${[...new Set(news.map(job => job.info.name))].join(', ')}. 그 확장에서 똑같이 다시 요청하면 바로 이어져요. 내용만 보려면 여기를 누르세요.`, TITLE, {
            timeOut: 20000,
            escapeHtml: true,
            onclick: async () => {
                try {
                    for (const job of news.filter(x => lostAnswers.get(x.info.asked) === x.id)) await offer(job, { canInsert: false, isAway: true });
                } catch (error) {
                    console.warn('[bg-keeper] A result could not be shown', error);
                }
            },
        });
    }
    return texts.some(job => !job.done || Date.now() - job.finishedAt <= COLLECTING) ? 10000 : Infinity;
}

const escape = (text) => SillyTavern.libs.lodash.escape(String(text ?? ''));
const nameOf = ({ kind, info }) => (kind === 'command' ? '/gen 결과를' : info.type === 'extension' ? `${info.name || '확장'}의 결과를` : `${info.name}의 답장을`);
function sayLost(job, reason = '') {
    // A reason stays until it has been read: it may say that asking again would cost twice
    if (!job.received) toastr.warning(`이전 화면에서 보낸 ${nameOf(job)} 받지 못했어요. ${reason}`.trim(), TITLE, { ...(reason ? { timeOut: 0, extendedTimeOut: 0 } : { timeOut: 8000 }), escapeHtml: true });
}

/** What the relay, or the server, said instead of an answer. Only for those that were asked for until they are there */
function findReason(job, raw) {
    if (!job.resumes) return '';
    for (const line of raw.split('\n')) {
        try {
            const { error } = JSON.parse(line.replace(/^data:/, ''));
            if (error) return String(error.message ?? error).slice(0, 500);
        } catch {
            // Not this line
        }
    }
    return '';
}

async function readReason(job) {
    if (!job.resumes) return '';
    const response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=0`, { headers: jsonHeaders(), cache: 'no-store' });
    return response.headers.has('x-bgk-job') ? findReason(job, await response.text()) : '';
}

const forget = (job) => post(`${BASE}/forget`, { ids: [job.id] }).catch(() => { });

function showRunning(job) {
    seen.add(job.id);
    const minutes = Math.floor((Date.now() - job.createdAt) / 60000);
    toastr.info(`이전 화면에서 보낸 ${nameOf(job)} 아직 받는 중이에요 (${minutes}분째). 중지하려면 여기를 누르세요.`, TITLE, {
        timeOut: 15000,
        escapeHtml: true,
        onclick: async () => {
            await post(`${BASE}/cancel`, { ids: [job.id] });
            toastr.success('중지했어요.', TITLE);
        },
    });
    const poll = setInterval(async () => {
        if (document.visibilityState === 'hidden') return;
        try {
            const response = await originalFetch(`${BASE}/jobs`, { headers: jsonHeaders(), cache: 'no-store' });
            const current = (await response.json()).find(x => x.id === job.id);
            if (current && !current.done) return;
            clearInterval(poll);
            seen.delete(job.id);
            if (current) checkRecovery();
        } catch {
            // Next time
        }
    }, 10000);
}

/** @param {{ canInsert: boolean, isAway?: boolean }} options If its chat isn't known, or isn't open, it can only be copied */
async function offer(job, { canInsert, isAway = false }) {
    const response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=0`, { headers: jsonHeaders(), cache: 'no-store' });
    if (!response.headers.has('x-bgk-job')) return;
    const raw = await response.text();
    const reply = await parse(job, raw);
    if (!reply.text && !reply.images.length) {
        const reason = findReason(job, raw);
        if (raw && !reason && job.resumed > 0 && job.info.type === 'extension') {
            return toastr.info('글로 보여줄 수 없는 결과예요. 그 확장에서 똑같이 다시 요청하면 바로 이어져요.', TITLE, { timeOut: 10000 });
        }
        sayLost(job, reason);
        return forget(job);
    }
    const context = SillyTavern.getContext();
    const isCommand = job.kind === 'command';
    const isResult = job.info.type === 'extension';
    // The page was closed right after saving it
    if (canInsert && !isCommand && isInChat(context.chat, job.info, reply.text)) return forget(job);
    // In a group, some commands belong to nobody
    canInsert &&= !!job.info.name;

    const { AFFIRMATIVE, NEGATIVE } = context.POPUP_RESULT;
    const COPY = canInsert ? 3 : AFFIRMATIVE;
    const notes = [
        isResult && '그 확장에서 똑같이 다시 요청하면 AI에 또 묻지 않고 이 결과로 이어져요.',
        isCommand && '뒤에 이어지던 명령은 화면이 닫힐 때 멈췄고, 결과만 남아 있어요.',
        job.error && '받는 도중에 끊겨서 여기까지만 있어요.',
        reply.images.length && `이미지 ${reply.images.length}장 포함${canInsert ? '' : ' (채팅에 넣을 때만 볼 수 있어요)'}`,
    ].filter(Boolean).map(note => `<p>${note}</p>`).join('');
    const choice = await context.callGenericPopup(
        `<h3>받아둔 ${isCommand ? '/gen 결과가' : isResult ? '결과가' : '답장이'} 있어요</h3><p>${[job.info.name, new Date(job.finishedAt).toLocaleString()].filter(Boolean).map(escape).join(' · ')}</p>${notes}<div class="bgk-recovered">${escape(reply.text)}</div>`,
        context.POPUP_TYPE.CONFIRM, '',
        {
            okButton: canInsert ? '채팅에 넣기' : '복사', cancelButton: '버리기',
            customButtons: [...(canInsert && isCommand ? [{ text: '복사', result: COPY }] : []), { text: '나중에', result: 2 }],
            wide: true, allowVerticalScrolling: true,
        },
    );
    if (choice === COPY) {
        if (!copy(reply.text)) {
            seen.delete(job.id);
            toastr.error(isResult ? '복사하지 못했어요.' : '복사하지 못했어요. 채팅을 다시 열면 또 물어볼게요.', TITLE);
            return;
        }
        toastr.success('복사했어요.', TITLE);
        // It can still be put into its chat
        if (isAway) return;
    } else if (choice === AFFIRMATIVE) {
        // The answer took a while. Another chat may be open, or another reply on its way into this one
        const { getCurrentChatId, isGenerating } = SillyTavern.getContext();
        const outcome = getCurrentChatId() !== job.info.chatId || isGenerating() ? 'gone' : await insert(job.info, reply);
        // It is on the screen, and will be saved with the next message. The server keeps it, in case that never happens
        if (outcome === 'unsaved') return;
        if (outcome === 'gone') {
            seen.delete(job.id);
            setTimeout(checkRecovery, 5000);
            return;
        }
    } else if (choice !== NEGATIVE) {
        return;
    }
    seen.add(job.id);
    lostAnswers.delete(job.info.asked);
    await forget(job);
}

/** @returns {Promise<{ text: string, continuation: string, reasoning: string, images: string[] }>} `continuation` begins as it was sent */
async function parse(job, raw) {
    const { path, source } = job.info;
    const isChat = path.includes('chat-completions');
    const reply = { reasoning: '', images: [], signature: '', toolSignatures: {} };
    let text = '';
    if (/^\s*[{[]/.test(raw)) {
        let data;
        // Cut off
        try { data = JSON.parse(raw); } catch { return { text: '', continuation: '', reasoning: '', images: [] }; }
        const api = isChat ? 'openai' : path.includes('text-completions') ? 'textgenerationwebui' : path.includes('novelai') ? 'novel' : path.includes('horde') ? 'koboldhorde' : 'kobold';
        const parts = data.responseContent?.parts ?? [];
        text = SillyTavern.getContext().extractMessageFromData(data, api) ?? '';
        const message = data.choices?.[0]?.message;
        reply.reasoning = parts.filter(x => x.thought).map(x => x.text ?? '').join('\n\n')
            || message?.reasoning_content || message?.reasoning
            || (Array.isArray(data.content) ? data.content.filter(x => x.type === 'thinking').map(x => x.thinking).join('\n\n') : '');
        reply.images = parts.filter(x => x.inlineData && !x.thought).map(x => `data:${x.inlineData.mimeType};base64,${x.inlineData.data}`);
    } else {
        let read = null;
        if (isChat) {
            // Not part of the context yet. Without it the common formats below still work.
            read = await import('/scripts/openai.js').then(x => x.getStreamingReply, () => null);
        }
        for (const line of raw.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            let data;
            try { data = JSON.parse(line.slice(5)); } catch { continue; }
            const piece = read
                ? read(data, reply, { chatCompletionSource: source, overrideShowThoughts: true })
                : data?.choices?.[0]?.delta?.content ?? data?.choices?.[0]?.text ?? data?.delta?.text ?? data?.content ?? data?.token ?? '';
            if (typeof piece === 'string') text += piece;
        }
    }
    return { text: String(text).trim(), continuation: String(text).trimEnd(), reasoning: String(reply.reasoning ?? ''), images: reply.images };
}

const squeeze = (text) => String(text ?? '').replace(/[\s*"“”…_.]+/g, '');

/**
 * Looks at everything since the request, because others may have answered after it. An earlier version of the same reply
 * is there as well, and may share a header or a status line with it, so the whole text counts.
 */
function isInChat(chat, info, text) {
    const whole = squeeze(text);
    if (!whole) return false;
    const fits = (candidate) => {
        const other = squeeze(candidate);
        // Short answers like "yes" are the end of many
        return whole.length < 30 ? other === whole : other.endsWith(whole);
    };
    return chat.slice(Math.max(0, info.chatLength - 1)).some(message => !message.is_user && [message.mes, ...(message.swipes ?? [])].some(fits));
}

/** Whether this is what the lost page had written of the reply until then. */
const isBeginning = (part, text) => squeeze(text).startsWith(squeeze(part));

/** What belongs to one version of a message only. SillyTavern removes the same before it asks for another one. */
const OF_VERSION = ['memory', 'display_text', 'reasoning_display_text', 'media', 'inline_image', 'files', 'fileLength', 'generationType', 'negative', 'title', 'append_title', 'swipe_tool_calls'];

/** @returns {Promise<'saved'|'unsaved'|'gone'>} 'gone': another chat was opened before it was saved */
async function insert(info, { text, continuation, reasoning, images }) {
    const context = SillyTavern.getContext();
    const { chat } = context;
    const last = chat.at(-1);
    const lastIsReply = !!last && !last.is_user && !last.is_system;

    if (info.type === 'impersonate') {
        const input = /** @type {HTMLTextAreaElement} */ (document.getElementById('send_textarea'));
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return 'saved';
    }

    const { setSendButtonState, syncMesToSwipe } = await import('/script.js');
    const save = (type, getMessage) => context.saveReply({ type, getMessage, reasoning, imageUrls: images });
    const addVersion = async (index, words = text) => {
        last.swipes ??= [last.mes];
        last.swipe_info ??= [];
        last.swipe_id ??= 0;
        // Changes to the version that is shown aren't in the list of versions yet
        last.swipe_info[last.swipe_id] ??= {};
        if (last.swipe_id !== index) syncMesToSwipe(chat.length - 1);
        last.swipe_id = index;
        for (const key of OF_VERSION) delete last.extra?.[key];
        await save('swipe', words);
    };
    const count = last?.swipes?.length ?? 1;
    // As during any other reply: nobody can open another chat until everything is done
    const before = comingReplies();
    setSendButtonState(true);
    try {
        await asSpeaker(info, { text, reasoning }, async () => {
            if (info.type === 'continue' && lastIsReply && chat.length === info.chatLength) {
                const isShown = info.swipeId === (last.swipe_id ?? 0);
                const begun = String(isShown ? last.mes : last.swipes?.[info.swipeId] ?? last.mes);
                const words = begun.slice(0, info.lastLength) + continuation;
                // Continued once more since, or another version is shown
                if (isShown && isBeginning(begun.slice(info.lastLength), text)) await save('appendFinal', words);
                else await addVersion(count, words);
            } else if (info.type === 'swipe' && lastIsReply && chat.length === info.chatLength) {
                // The slot this reply was made for, if it was begun and is not another reply. Otherwise a new one
                const isBegun = info.swipeId === count - 1 && isBeginning(last.swipes?.[info.swipeId] ?? last.mes, text);
                await addVersion(isBegun ? info.swipeId : count);
            } else if (info.type !== 'command' && lastIsReply && chat.length === info.chatLength + 1 && last.name === info.name && isBeginning(last.mes, text)) {
                if (last.extra) last.extra.reasoning = '';
                await save('appendFinal', text);
            } else if (info.type === 'regenerate' && lastIsReply && chat.length === info.chatLength + 1) {
                // The reply that was to be replaced is still in the file. It becomes an earlier version
                await addVersion(count);
            } else {
                await save('normal', text);
            }
        });
        for (let tries = 0; tries < 3; tries++) {
            if (SillyTavern.getContext().getCurrentChatId() !== info.chatId) return 'gone';
            const start = Date.now();
            await context.saveChat();
            // SillyTavern leaves it out if another save is taking long
            if (wasSaved(info.chatId, start)) return 'saved';
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        return 'unsaved';
    } finally {
        // Unless a listener has let the user go on, and the state belongs to a new reply
        if (comingReplies().every(job => before.includes(job))) setSendButtonState(false);
        context.swipe?.refresh?.();
    }
}

/**
 * SillyTavern writes in the name of the selected character. In a group nobody is selected between two replies, so the
 * member who was asked is, for as long as it takes.
 */
async function asSpeaker(info, { text, reasoning }, write) {
    const { groupId, characters, characterId, name2, chat, addOneMessage } = SillyTavern.getContext();
    if (!groupId) return write();
    const { setCharacterId, setCharacterName } = await import('/script.js');
    const member = characters.findIndex(x => x.avatar === info.avatar);
    if (member < 0) {
        // Deleted since. Better the plain text than nothing
        const message = { name: info.name, is_user: false, is_system: false, send_date: new Date().toISOString(), mes: text, extra: { reasoning } };
        chat.push(message);
        return addOneMessage(message);
    }
    setCharacterId(member);
    setCharacterName(info.name);
    try {
        await write();
    } finally {
        // As it was: the card of a member may be open. Unless somebody else has been selected meanwhile
        const now = SillyTavern.getContext();
        if (now.groupId === groupId && String(now.characterId) === String(member)) {
            setCharacterId(characterId);
            setCharacterName(name2);
        }
    }
}

/** Works on http addresses too, where the clipboard interface is missing. */
function copy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;opacity:0';
    document.body.append(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
}
