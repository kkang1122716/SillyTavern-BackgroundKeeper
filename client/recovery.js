/** Replies that finished after the phone had thrown the page away: offers to put them where they belong. */
import { BASE, jsonHeaders, originalFetch, post, state } from './core.js';

let busy = false;
let timer = null;
/** How long a finished reply is left to its own page: to collect it, and to save it once it has it. */
const COLLECTING = 6000;
const SAVING = 60000;
/** Jobs already offered in this page, and chats already pointed out. */
const seen = new Set();
const TITLE = '답장 배달부';

export async function checkRecovery() {
    if (!state.ready || busy) return;
    busy = true;
    try {
        const response = await originalFetch(`${BASE}/jobs`, { headers: jsonHeaders(), cache: 'no-store' });
        if (!response.ok) return;
        const context = SillyTavern.getContext();
        const chatId = context.getCurrentChatId?.();
        // A page that is still alive collects its own replies
        const lost = (await response.json()).filter(job => job.kind === 'chat' && job.info && (job.page !== state.pageId || state.handover?.isUnsure(job.id)) && !job.attached && !seen.has(job.id) && !state.handover?.isOurs(job.id));
        // A copied character has chats with the same names
        const avatar = context.groupId ? '' : context.characters?.[context.characterId]?.avatar ?? '';
        const isHere = (info) => info.chatId === chatId && (!!info.groupId || info.avatar === avatar || !context.characters.some(x => x.avatar === info.avatar));
        /** @type {Map<string, string>} Chats with waiting replies, and the character's name */
        const elsewhere = new Map();
        let next = Infinity;
        for (const job of lost.sort((a, b) => a.createdAt - b.createdAt)) {
            const left = job.finishedAt + (job.received ? SAVING : COLLECTING) - Date.now();
            if (!job.done) {
                showRunning(job);
            } else if (left > 0) {
                next = Math.min(next, left);
            } else if (state.handover?.isWaitedFor(job.id)) {
                seen.add(job.id);
                await state.handover.adopt(job).catch((error) => {
                    console.warn('[bg-keeper] A handed over reply could not be fetched', error);
                    seen.delete(job.id);
                    next = Math.min(next, 10000);
                });
            } else if (job.status >= 400) {
                seen.add(job.id);
                forget(job);
            } else if (!isHere(job.info)) {
                elsewhere.set(job.info.chatId, job.info.name);
            } else if (!context.isGenerating?.()) {
                seen.add(job.id);
                await offer(job);
            }
        }
        clearTimeout(timer);
        if (next < Infinity) timer = setTimeout(checkRecovery, next + 200);
        // Said once per chat; opening it offers the reply
        const names = [...elsewhere].filter(([id]) => !seen.has(id)).map(([id, name]) => (seen.add(id), escape(name)));
        if (names.length) {
            toastr.info(`받아둔 답장이 있어요: ${[...new Set(names)].join(', ')}. 그 채팅을 열면 넣을 수 있어요.`, TITLE, { timeOut: 10000 });
        }
    } catch (error) {
        console.warn('[bg-keeper] Looking for finished replies failed', error);
    } finally {
        busy = false;
    }
}

const escape = (text) => SillyTavern.libs.lodash.escape(String(text ?? ''));
const forget = (job) => post(`${BASE}/forget`, { ids: [job.id] }).catch(() => { });

function showRunning(job) {
    seen.add(job.id);
    const minutes = Math.floor((Date.now() - job.createdAt) / 60000);
    toastr.info(`이전 화면에서 보낸 ${escape(job.info.name)}의 답장을 아직 받는 중이에요 (${minutes}분째). 중지하려면 여기를 누르세요.`, TITLE, {
        timeOut: 15000,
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

async function offer(job) {
    const response = await originalFetch(`${BASE}/jobs/${job.id}/stream?offset=0`, { headers: jsonHeaders(), cache: 'no-store' });
    if (!response.headers.has('x-bgk-job')) return;
    const reply = await parse(job, await response.text());
    if (!reply.text && !reply.images.length) return forget(job);
    const context = SillyTavern.getContext();
    // The page was closed right after saving it
    if (reply.text && context.chat.slice(-3).some(message => !message.is_user && message.mes.trim().endsWith(reply.text))) return forget(job);

    const partial = job.error ? '<p>받는 도중에 끊겨서 여기까지만 있어요.</p>' : '';
    const images = reply.images.length ? `<p>이미지 ${reply.images.length}장 포함</p>` : '';
    const choice = await context.callGenericPopup(
        `<h3>받아둔 답장이 있어요</h3><p>${escape(job.info.name)} · ${escape(new Date(job.finishedAt).toLocaleTimeString())}</p>${partial}${images}<div class="bgk-recovered">${escape(reply.text)}</div>`,
        context.POPUP_TYPE.CONFIRM, '',
        { okButton: '채팅에 넣기', cancelButton: '버리기', customButtons: [{ text: '나중에', result: 2 }], wide: true, allowVerticalScrolling: true },
    );
    if (choice === context.POPUP_RESULT.AFFIRMATIVE) {
        if (context.getCurrentChatId() !== job.info.chatId) {
            seen.delete(job.id);
            return;
        }
        await insert(job.info, reply);
    } else if (choice !== context.POPUP_RESULT.NEGATIVE) {
        return;
    }
    await forget(job);
}

/** @returns {Promise<{ text: string, reasoning: string, signature: string, images: string[] }>} */
export async function parse(job, raw) {
    const { path, source } = job.info;
    const isChat = path.includes('chat-completions');
    const reply = { reasoning: '', images: [], signature: '', toolSignatures: {} };
    let text = '';
    if (/^\s*[{[]/.test(raw)) {
        const data = JSON.parse(raw);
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
            // Further versions of the reply, which would be mixed into the first
            if (data?.choices?.[0]?.index > 0) continue;
            const piece = read
                ? read(data, reply, { chatCompletionSource: source, overrideShowThoughts: true })
                : data?.choices?.[0]?.delta?.content ?? data?.choices?.[0]?.text ?? data?.delta?.text ?? data?.content ?? data?.token ?? '';
            if (typeof piece === 'string') text += piece;
        }
    }
    return { text: String(text).trim(), reasoning: String(reply.reasoning ?? ''), signature: String(reply.signature ?? ''), images: reply.images };
}

async function insert(info, { text, reasoning, images }) {
    const context = SillyTavern.getContext();
    const { chat, eventSource, eventTypes } = context;
    const last = chat.at(-1);
    const lastIsReply = !!last && !last.is_user && !last.is_system;

    if (info.type === 'impersonate') {
        const input = /** @type {HTMLTextAreaElement} */ (document.getElementById('send_textarea'));
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return;
    }

    const save = (type, getMessage) => context.saveReply({ type, getMessage, reasoning, imageUrls: images });
    if (info.type === 'continue' && lastIsReply && chat.length === info.chatLength) {
        await save('appendFinal', String(last.mes).slice(0, info.lastLength) + text);
    } else if (info.type === 'swipe' && lastIsReply && chat.length === info.chatLength) {
        last.swipes ??= [last.mes];
        last.swipe_info ??= [];
        // The slot this reply was made for, or a new one if others were added since
        last.swipe_id = info.swipeId >= last.swipes.length - 1 ? Math.min(info.swipeId, last.swipes.length) : last.swipes.length;
        await save('swipe', text);
    } else if (lastIsReply && chat.length === info.chatLength + 1) {
        // What the lost page had written so far
        if (last.extra) last.extra.reasoning = '';
        await save('appendFinal', text);
    } else if (context.groupId) {
        // saveReply writes in the name of the member who spoke last, which nobody has in a chat that was just opened
        const message = {
            name: info.name, is_user: false, is_system: false, send_date: new Date().toISOString(), mes: text,
            extra: { reasoning }, swipes: [text], swipe_id: 0, original_avatar: info.avatar,
            force_avatar: info.avatar ? context.getThumbnailUrl('avatar', info.avatar) : undefined,
        };
        message.swipe_info = [{ send_date: message.send_date, extra: structuredClone(message.extra) }];
        chat.push(message);
        await eventSource.emit(eventTypes.MESSAGE_RECEIVED, chat.length - 1, 'normal');
        context.addOneMessage(message);
        await eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, chat.length - 1, 'normal');
    } else {
        await save('normal', text);
    }
    await context.saveChat();
    context.swipe?.refresh?.();
}
