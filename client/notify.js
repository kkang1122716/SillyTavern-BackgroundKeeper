/** Notifications: sound, system notification, in-app popup, and push for suspended pages. */
import { BASE, getSettings, jsonHeaders, newId, originalFetch, post, state } from './core.js';

const DEVICE_KEY = 'bg-keeper:device';
const APP_ICON = '/img/apple-icon-192x192.png';
/** Pixel art in client/icons */
export const PICTURES = { cat: '고양이', rabbit: '토끼', dog: '강아지', owl: '올빼미' };
export const pictureUrl = (name) => new URL(`./icons/${name}.png`, import.meta.url).href;
const DEFAULT_TEXT = {
    title: 'SillyTavern',
    body: '{{char}}의 답장이 도착했어요.',
    errorTitle: 'SillyTavern',
    errorBody: '답장을 받지 못했어요: {{preview}}',
};

/** @type {ServiceWorkerRegistration|null} */
let registration = null;
/** @type {any} Notification that could not be shown while the page was hidden */
let pending = null;

/** Identifies this browser, so only the device that asked is notified. */
function deviceId() {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
        id = newId();
        localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
}

const CUTE_TEXT = {
    title: '{{char}}',
    body: '답장이 배달됐어요!',
    errorTitle: '답장 배달부',
    errorBody: '배달에 실패했어요: {{preview}}',
};

const RETRY_TEXT = {
    empty: '빈 답장이 와서 다시 요청하고 있어요 ({{count}})',
    refused: '검열된 답장이 와서 다시 요청하고 있어요 ({{count}})',
};

let turn = Math.floor(Math.random() * 4);

function getIcon() {
    const { style, icon } = getSettings().notify;
    if (style === 'cute') {
        // Nobody chosen: they take turns
        const all = Object.keys(PICTURES);
        return pictureUrl(Object.hasOwn(PICTURES, icon.source) ? icon.source : all[turn++ % all.length]);
    }
    if (style !== 'custom' || icon.source === 'app') return APP_ICON;
    if (icon.source === 'upload') return icon.path || APP_ICON;
    if (Object.hasOwn(PICTURES, icon.source)) return pictureUrl(icon.source);
    const { characters, characterId, getThumbnailUrl } = SillyTavern.getContext();
    const avatar = characters?.[characterId]?.avatar;
    return avatar && avatar !== 'none' ? new URL(getThumbnailUrl('avatar', avatar), location.origin).href : APP_ICON;
}

/** Everything the notification needs, fixed when the request starts. {{preview}} and {{time}} are filled in at the end. */
export function describeNotification(kind, from = '') {
    const { notify } = getSettings();
    const { name1, name2 } = SillyTavern.getContext();
    const custom = notify.style === 'custom';
    const cute = notify.style === 'cute';
    const texts = cute ? CUTE_TEXT : DEFAULT_TEXT;
    const names = (text) => text.replaceAll('{{char}}', () => name2 || '캐릭터').replaceAll('{{user}}', () => name1 || '');
    const isImage = kind === 'image';
    const isCommand = kind === 'command';
    // Often JSON meant for the extension, so nothing of it is shown
    const isExtension = kind === 'other' || kind === 'quiet';
    const chatId = String(SillyTavern.getContext().getCurrentChatId?.() ?? '');
    return {
        device: localStorage.getItem(DEVICE_KEY) ?? '',
        title: isCommand ? '/gen' : isExtension && from ? from : names(custom ? notify.title || texts.title : texts.title),
        body: isCommand ? (cute ? '/gen 결과가 배달됐어요!' : '/gen 결과가 도착했어요.') : isImage ? (cute ? '그림이 배달됐어요!' : '이미지가 완성됐어요.') : isExtension ? (cute ? '기다리던 답변이 배달됐어요!' : '기다리던 답변이 도착했어요.') : names(custom ? notify.body : texts.body),
        errorTitle: texts.errorTitle,
        errorBody: texts.errorBody,
        icon: getIcon(),
        tag: isImage ? 'bg-keeper-image' : isCommand ? 'bg-keeper-command' : isExtension ? 'bg-keeper-extension' : `bg-keeper-reply:${chatId.slice(-60)}`,
        mode: notify.mode,
        errors: notify.errors,
        single: isExtension,
        // Something to read only, so not if the user wants to hear and not to see
        retryBody: notify.retries && notify.mode !== 'sound' && !isExtension && !isImage ? RETRY_TEXT : null,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
}

function render(template, { preview = '', failure = '' } = {}) {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const fill = (text) => text.replaceAll('{{preview}}', () => failure || preview).replaceAll('{{time}}', () => time);
    return {
        title: fill(failure ? template.errorTitle : template.title),
        body: fill(failure ? template.errorBody : template.body),
        icon: template.icon,
        tag: template.tag,
        mode: template.mode,
    };
}

/** @type {Map<string, any>} */
const doneTimers = new Map();
/** What was left to another one that was still on its way @type {Map<string, () => void>} */
const keptBack = new Map();

/** A request of this page has finished while the page was running. */
export function notifyDone(template, result, isMoreComing = () => false) {
    if (result.failure && !template.errors) {
        // Whoever was told that it is asked for again has to hear how that ended
        if (!result.retries || !template.retryBody || document.visibilityState !== 'hidden') return;
        template = { ...template, mode: 'popup' };
    }
    // Group chats and tool calls finish several in a row; the last one speaks for all
    clearTimeout(doneTimers.get(template.tag));
    keptBack.delete(template.tag);
    doneTimers.set(template.tag, setTimeout(() => {
        const message = render(template, result);
        const say = () => {
            if (template.single && isMoreComing()) keptBack.set(template.tag, say);
            else announce(message);
        };
        say();
    }, template.single ? 2500 : 700));
}

/** The one it was left to takes hours. */
export function announceKeptBack(tag) {
    const say = keptBack.get(tag);
    keptBack.delete(tag);
    say?.();
}

/**
 * An empty or refused reply is being asked for again.
 * @returns {boolean} Whether the user can see it
 */
export function notifyRetry(template, { count, max, reason }) {
    const body = (RETRY_TEXT[reason] ?? RETRY_TEXT.empty).replace('{{count}}', `${count}/${max}`);
    if (document.visibilityState !== 'hidden') {
        toastr.info(body, '답장 배달부', { timeOut: 6000 });
        return true;
    }
    if (!template?.retryBody || !registration || globalThis.Notification?.permission !== 'granted') return false;
    // Without a sound: what matters is still to come
    showSystemNotification({ ...render(template), body, mode: 'popup' }, false);
    return true;
}

/**
 * The answer takes longer than a connection lasts, and is being asked for again until it is there.
 * @returns {boolean} Whether the user can see it. Otherwise it can wait until they are back
 */
export function notifyResume() {
    if (document.visibilityState === 'hidden') return false;
    toastr.info('AI가 아직 답을 만들고 있어요. 답이 올 때까지 알아서 이어 받을게요.', '답장 배달부', { timeOut: 8000, preventDuplicates: true });
    return true;
}

/** @param {{ title: string, body: string, icon: string, tag: string, mode: string }} message */
async function announce(message, { force = false } = {}) {
    const hidden = document.visibilityState === 'hidden';
    if (!hidden && !force && !getSettings().notify.whenVisible) return;
    const rang = message.mode !== 'popup' && await playSound();
    if (!hidden) {
        if (message.mode !== 'sound') showPopup(message);
        return;
    }
    if (message.mode === 'sound' && rang) return;
    const shown = await showSystemNotification(message, rang);
    // Without permission (or on plain http) the popup waits until the user is back
    if (!shown && message.mode !== 'sound') pending = message;
}

export function flushPending() {
    if (!pending) return;
    showPopup(pending);
    pending = null;
}

/** Every message is a new notification, and the older one of the same chat goes. The service worker does the same. */
async function showSystemNotification({ title, body, icon, tag: group, mode }, rang) {
    if (!registration || globalThis.Notification?.permission !== 'granted') return false;
    const tag = `${group}#${Date.now()}`;
    try {
        const older = (await registration.getNotifications()).filter(x => (x.data?.group ?? x.tag) === group);
        await registration.showNotification(title, { body, icon, badge: '/img/apple-icon-72x72.png', tag, data: { group }, timestamp: Date.now(), silent: mode === 'popup' || rang });
        older.forEach(x => x.close());
    } catch (error) {
        console.warn('[bg-keeper] The notification could not be shown', error);
        return false;
    }
    if (mode === 'sound') {
        setTimeout(async () => (await registration.getNotifications({ tag })).forEach(x => x.close()), 3500);
    }
    return true;
}

/** The user is here and sees for themselves. */
export async function clearNotifications() {
    if (document.visibilityState === 'hidden') return;
    (await registration?.getNotifications().catch(() => []))?.forEach(x => x.close());
}

// ---------------------------------------------------------------------------
// Popup inside SillyTavern
// ---------------------------------------------------------------------------

export function showPopup({ title, body, icon }) {
    const { style, popup } = getSettings().notify;
    document.querySelector('.bgk-popup')?.remove();
    const card = document.createElement('div');
    card.className = style === 'cute' ? 'bgk-popup bgk-cute' : 'bgk-popup';
    card.setAttribute('role', 'status');
    card.tabIndex = 0;
    card.dataset.position = style === 'custom' ? popup.position : 'top';
    if (style === 'custom') {
        card.style.setProperty('--bgk-background', popup.background);
        card.style.setProperty('--bgk-text', popup.text);
        card.style.setProperty('--bgk-accent', popup.accent);
        card.style.setProperty('--bgk-radius', `${popup.radius}px`);
    }
    const image = document.createElement('img');
    image.alt = '';
    image.src = icon;
    image.addEventListener('error', () => image.remove());
    const text = document.createElement('div');
    const heading = document.createElement('b');
    heading.textContent = title;
    const content = document.createElement('span');
    content.textContent = body;
    text.append(heading, content);
    card.append(image, text);
    const close = () => card.remove();
    card.addEventListener('click', close);
    card.addEventListener('keydown', (event) => { if (['Enter', ' ', 'Escape'].includes(event.key)) close(); });
    document.body.append(card);
    setTimeout(close, (style === 'custom' ? popup.seconds : 6) * 1000);
}

// ---------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------

const RATE = 22050;

/** Builds a WAV file in memory. */
function wav(seconds, sample) {
    const count = Math.floor(seconds * RATE);
    const view = new DataView(new ArrayBuffer(44 + count * 2));
    const text = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
    text(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, count * 2, true);
    for (let i = 0; i < count; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample(i / RATE))) * 32767, true);
    return URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }));
}

/** [start, frequency, how fast it fades] */
const tones = (notes) => (t) => notes.reduce((sum, [start, frequency, fade]) => {
    const at = t - start;
    return at < 0 ? sum : sum + 0.4 * Math.min(1, at * 200) * Math.exp(-at * fade) * (Math.sin(2 * Math.PI * frequency * at) + 0.25 * Math.sin(4 * Math.PI * frequency * at));
}, 0);

const BUILT_IN = {
    chime: () => wav(1.1, tones([[0, 880, 6], [0.16, 1174.7, 5]])),
    bell: () => wav(1.6, tones([[0, 1318.5, 3.5]])),
    soft: () => wav(1.2, tones([[0, 523.3, 5], [0.14, 659.3, 5], [0.28, 784, 4.5]])),
    pop: () => wav(0.25, tones([[0, 620, 22], [0.06, 930, 25]])),
};
const soundUrls = {};

function getSoundUrl() {
    const { source, path } = getSettings().notify.sound;
    if (source === 'upload' && path) return path;
    if (source === 'sillytavern') return document.querySelector('#audio_message_sound')?.src || document.querySelector('#audio_message_sound source')?.src || '';
    const name = Object.hasOwn(BUILT_IN, source) ? source : 'chime';
    return soundUrls[name] ??= BUILT_IN[name]();
}

/** One element for all sounds: phones only allow sound from an element that was used during a tap once. */
const player = new Audio();
let unlocked = false;

function unlock() {
    if (unlocked) return;
    unlocked = true;
    player.src = getSoundUrl();
    player.muted = true;
    player.play().then(() => player.pause(), () => { unlocked = false; }).finally(() => {
        player.muted = false;
        if (!unlocked) return;
        document.removeEventListener('click', unlock, true);
    });
}

/** @returns {Promise<boolean>} Whether it could be heard */
export async function playSound() {
    try {
        const url = getSoundUrl();
        if (!url) return false;
        if (player.src !== new URL(url, location.href).href) player.src = url;
        player.muted = false;
        player.volume = Math.min(1, Math.max(0, getSettings().notify.sound.volume));
        player.currentTime = 0;
        await player.play();
        return true;
    } catch (error) {
        console.debug('[bg-keeper] The sound was not allowed to play', error);
        return false;
    }
}

/** Extensions start their own requests a moment after a reply (pictures, translation). The page has to live to do so. */
const STAY_AWAKE = 20000;

/**
 * Browsers on Android freeze a page after one minute in the background, unless it plays a sound of at least -72 dB.
 * This is -49 dB, but at 30 Hz, which phone speakers can't play and ears hardly hear.
 */
const HUM_LEVEL = 0.005;
const HUM_PITCH = 30;

/**
 * @typedef {object} Hum
 * @property {() => Promise<void>} start
 * @property {() => void} stop
 * @property {() => boolean} isPlaying
 */

/** Like a music player: the phone lists it as one and lets it run, but whatever else was playing stops. @returns {Hum} */
function mediaHum() {
    const audio = new Audio(wav(8, t => HUM_LEVEL * Math.sin(2 * Math.PI * HUM_PITCH * t)));
    audio.loop = true;
    audio.addEventListener('pause', onHumEnded);
    const show = (metadata) => { if ('mediaSession' in navigator) navigator.mediaSession.metadata = metadata; };
    return {
        start: async () => {
            await audio.play();
            // Shown by the phone like a song, so it is visible that it works
            show(new MediaMetadata({ title: '답장을 기다리는 중', artist: 'SillyTavern' }));
        },
        stop: () => { audio.pause(); show(null); },
        isPlaying: () => !audio.paused,
    };
}

/**
 * Like the sounds of a game: browsers don't ask the phone for the sole right to play, so music goes on. They count the
 * page as audible all the same. The phone itself doesn't know about it and may be less patient. @returns {Hum}
 */
function quietHum() {
    // Large steps let the processor rest in between
    const audio = new AudioContext({ latencyHint: 'playback' });
    const volume = new GainNode(audio, { gain: HUM_LEVEL });
    const tone = new OscillatorNode(audio, { frequency: HUM_PITCH });
    tone.connect(volume).connect(audio.destination);
    tone.start();
    audio.addEventListener('statechange', () => { if (audio.state !== 'running') onHumEnded(); });
    return {
        start: () => audio.resume(),
        stop: () => { audio.suspend(); },
        isPlaying: () => audio.state === 'running',
    };
}

/** @type {Hum|null} */
let hum = null;
let humKind = '';
/** Whether it should be playing */
let isHumming = false;
let humTimer = null;

/** Another app took over the sound, for example. */
function onHumEnded() {
    if (trip && isHumming) trip.sound = '도중에 멈췄어요';
}

/** Optional: a barely audible sound makes phones let the page run. */
export function awakeWhile(busy) {
    clearTimeout(humTimer);
    const { keepAwake, keepAwakeBy } = getSettings();
    if (busy && keepAwake) {
        const kind = keepAwakeBy === 'quiet' ? 'quiet' : 'media';
        if (kind !== humKind) {
            if (isHumming) rest();
            hum = kind === 'quiet' ? quietHum() : mediaHum();
            humKind = kind;
        }
        isHumming = true;
        if (hum.isPlaying()) return;
        hum.start().then(() => { if (trip) trip.sound = ''; }, (error) => {
            humError = error.name;
            if (trip) trip.sound = `재생하지 못했어요 (${error.name})`;
        });
    } else if (isHumming) {
        humTimer = setTimeout(rest, keepAwake ? STAY_AWAKE : 0);
    }
}

function rest() {
    isHumming = false;
    hum.stop();
    endTrip();
}

// What the phone did with the page while it was in the background. Only the phone itself can tell.

/** A pause this long means that the page was put to sleep. */
const ASLEEP = 15000;
/** @type {{ start: number, last: number, sleptAfter: number|null, sound: string, timer: any }|null} */
let trip = null;
let humError = '';

function lookAtClock() {
    const now = Date.now();
    if (now - trip.last > ASLEEP) trip.sleptAfter ??= trip.last - trip.start;
    trip.last = now;
}

function endTrip() {
    if (!trip) return;
    clearInterval(trip.timer);
    lookAtClock();
    const seconds = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)}초` : `${Math.floor(ms / 60000)}분 ${Math.round(ms % 60000 / 1000)}초`);
    const total = trip.last - trip.start;
    // Too short to say anything
    if (total > 5000) {
        const sound = trip.sound ? ` 무음: ${trip.sound}.` : ' 무음은 재생됐어요.';
        state.lastTrip = trip.sleptAfter === null
            ? { ok: true, text: `지난번 백그라운드 ${seconds(total)} 동안 계속 깨어 있었어요.${sound}` }
            : { ok: false, text: `지난번 백그라운드에서 ${seconds(trip.sleptAfter)} 만에 폰이 화면을 재웠어요.${sound}${humKind === 'quiet' ? ' "음악 앱처럼" 방식으로 바꿔 보세요.' : ''}` };
    }
    trip = null;
    state.onChange();
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return endTrip();
    if (trip || !isHumming) return;
    const now = Date.now();
    trip = { start: now, last: now, sleptAfter: null, sound: !hum.isPlaying() ? (humError ? `재생하지 못했어요 (${humError})` : '재생되지 않았어요') : '', timer: setInterval(lookAtClock, 1000) };
});

// ---------------------------------------------------------------------------
// Permission and push
// ---------------------------------------------------------------------------

/** @returns {'insecure'|'install'|'unsupported'|'denied'|'ask'|'granted'} */
export function permissionState() {
    if (!window.isSecureContext) return 'insecure';
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
        // iPhones offer notifications only to apps on the home screen
        const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        return isApple ? 'install' : 'unsupported';
    }
    return Notification.permission === 'default' ? 'ask' : /** @type {'granted'|'denied'} */ (Notification.permission);
}

/** Must be called from a tap. */
export async function askPermission() {
    if (permissionState() === 'ask') await Notification.requestPermission();
    await setupPush();
    return permissionState();
}

async function setupPush() {
    if (!state.ready || permissionState() !== 'granted') return false;
    registration = await navigator.serviceWorker.register(`${BASE}/sw.js`, { scope: `${BASE}/` });
    await activeWorker(registration);
    if (!registration.pushManager) return false;
    const { key } = await (await originalFetch(`${BASE}/push/key`, { headers: jsonHeaders(), cache: 'no-store' })).json();
    let subscription = await registration.pushManager.getSubscription();
    const current = subscription?.options?.applicationServerKey;
    if (subscription && current && toBase64Url(current) !== key) {
        // The server has a new key (new installation), which makes the old subscription useless
        await subscription.unsubscribe();
        subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const response = await post(`${BASE}/push/subscribe`, { device: deviceId(), subscription });
    return response.ok;
}

function activeWorker({ active, installing, waiting }) {
    if (active) return Promise.resolve();
    const worker = installing ?? waiting;
    return new Promise((resolve, reject) => worker?.addEventListener('statechange', () => {
        if (worker.state === 'activated') resolve();
        if (worker.state === 'redundant') reject(new Error('The notification worker could not start'));
    }));
}

const toBase64Url = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

export function initNotifications() {
    document.addEventListener('click', unlock, true);
    if (!getSettings().notify.enabled) return;
    // Three requests that nobody is waiting for. The chat is being loaded right now
    setTimeout(() => {
        if (!getSettings().notify.enabled) return;
        setupPush().catch(error => console.warn('[bg-keeper] Push is not available', error)).finally(() => {
            state.onChange();
            clearNotifications();
        });
    }, 3000);
}

export async function removePush() {
    const existing = await navigator.serviceWorker?.getRegistration(`${BASE}/`);
    // getRegistration also finds workers of a wider scope, which belong to someone else
    if (existing?.scope.endsWith(`${BASE}/`)) {
        await (await existing.pushManager?.getSubscription())?.unsubscribe();
        await existing.unregister();
    }
    registration = null;
    const device = localStorage.getItem(DEVICE_KEY);
    localStorage.removeItem(DEVICE_KEY);
    if (device && state.ready) await post(`${BASE}/push/unsubscribe`, { device });
}

const sample = () => render(describeNotification('chat'), { preview: '답장 미리보기가 여기에 나와요.' });

/** Shows how it looks inside SillyTavern. */
export const testPopup = () => announce(sample(), { force: true });

/** Sends one the way a sleeping phone gets it. @returns {Promise<{ ok: boolean, message?: string }>} */
export async function testPush() {
    const ready = await setupPush();
    if (!ready) return { ok: false, message: '이 브라우저는 푸시 알림을 등록하지 못했어요.' };
    const response = await post(`${BASE}/push/test`, { device: deviceId(), message: sample() });
    return response.ok ? response.json() : { ok: false, message: `HTTP ${response.status}` };
}
