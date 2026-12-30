/** Shared state, settings and small helpers. */
import { originalFetch } from './index.js';

export const BASE = '/api/plugins/bg-keeper';
export const SETTINGS_KEY = 'background_keeper';
/** Must match PROTOCOL in server/index.cjs. */
const PROTOCOL = 1;
/**
 * The server plugin that is needed for everything to work. Older ones with the same protocol work as they always did,
 * so the user is only asked to update. To be raised when something in server/ has changed, not with every version.
 */
export const NEEDED_SERVER = '1.4.2';

export { originalFetch };

/** crypto.randomUUID is missing on plain http addresses, which is how many phones reach SillyTavern. */
export function newId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const state = {
    /** The server plugin is there and speaks the same version. */
    ready: false,
    /** @type {'checking'|'ready'|'missing'|'mismatch'|'offline'} */
    plugin: 'checking',
    boot: '',
    /** Of the server plugin, which is updated separately */
    version: '',
    /** It works, but lacks something this version could use */
    outdated: false,
    /** @type {RegExp|null} */
    paths: null,
    /** @type {RegExp|null} */
    hosts: null,
    pageId: newId(),
    unloading: false,
    generationType: 'normal',
    /**
     * Avatar of the character whose chat is on the screen. "/ask" selects another one for a moment.
     * @type {string|null} Empty without a character, null if not known yet
     */
    shown: null,
    /** Type of the text completion request that is about to be sent, if it was announced. */
    textRequestType: '',
    /** @type {{ ok: boolean, text: string }|null} How the page fared in the background */
    lastTrip: null,
    /** Called when `plugin` changes. */
    onChange: () => { },
};

/** What refusals usually say, one per line */
export const REFUSALS = [
    '도와드릴 수 없', '도와드리기 어렵', '도움을 드릴 수 없', '응할 수 없', '답변드릴 수 없', '답변할 수 없', '제공할 수 없', '제공해 드릴 수 없',
    '생성할 수 없', '작성할 수 없', '작성해 드릴 수 없', '이어갈 수 없', '부적절한 콘텐츠', '콘텐츠 정책', '정책에 위배', '가이드라인에 위배',
    'i can\'t help', 'i cannot help', 'i can\'t assist', 'i cannot assist', 'i\'m unable to', 'i am unable to', 'i can\'t continue', 'i cannot continue',
    'i can\'t create', 'i cannot create', 'i can\'t write', 'i cannot write', 'i can\'t provide', 'i cannot provide', 'i can\'t generate', 'i cannot generate',
    'i\'m not able to', 'content policy', 'content policies', 'against my guidelines', 'violates',
].join('\n');

const DEFAULTS = Object.freeze({
    enabled: true,
    external: true,
    stopOnClose: true,
    orphanMinutes: 30,
    keepAwake: false,
    /** 'media' | 'quiet' How the sound for that is played */
    keepAwakeBy: 'media',
    /** Ask again when a reply comes back empty */
    retry: { enabled: false, max: 2, extensions: false, refusals: false, phrases: REFUSALS, limit: 300 },
    /** Ask again, as often as it takes, when a relay says that the answer is still being made */
    resume: { chat: false, extensions: false },
    backGuard: true,
    retrySaves: true,
    notify: {
        enabled: true,
        /** 'sound' | 'both' | 'popup' */
        mode: 'both',
        whenVisible: false,
        errors: true,
        images: false,
        /** Results of the commands /gen and /genraw */
        commands: true,
        /** An empty or refused reply is asked for again */
        retries: true,
        /** Answers that other extensions asked an AI for */
        extensions: false,
        /** Folder of the extension -> its name, and whether its answers are announced */
        sources: {},
        /** 'default' | 'cute' | 'custom' */
        style: 'cute',
        title: '{{char}}',
        body: '{{preview}}',
        icon: { source: 'app', path: '' },
        sound: { source: 'chime', path: '', volume: 0.8 },
        popup: { background: '#1f2430', text: '#f4f4f6', accent: '#8ab4ff', radius: 14, seconds: 6, position: 'top' },
    },
});

function fill(target, defaults) {
    for (const [key, value] of Object.entries(defaults)) {
        if (value && typeof value === 'object') {
            if (!target[key] || typeof target[key] !== 'object') target[key] = {};
            fill(target[key], value);
        } else if (typeof target[key] !== typeof value) {
            target[key] = value;
        }
    }
    return target;
}

export function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    return fill(extensionSettings[SETTINGS_KEY] ??= {}, DEFAULTS);
}

export const saveSettings = () => SillyTavern.getContext().saveSettingsDebounced();

export const jsonHeaders = () => SillyTavern.getContext().getRequestHeaders();

/** POST with JSON, bypassing the hook. */
export function post(url, body, options = {}) {
    return originalFetch(url, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body), ...options });
}

/** A pause that ends early when the connection or the user is back. `job.wake` ends it, too. */
export function wait(job, ms) {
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

/** Test versions like 1.2.0-beta.1 come before 1.2.0. */
export function isOlder(version, than) {
    const parts = (text) => [...text.split('-')[0].split('.').map(Number), text.includes('-') ? 0 : 1];
    const [a, b] = [parts(version), parts(than)];
    const index = a.findIndex((part, i) => part !== b[i]);
    return index >= 0 && a[index] < b[index];
}

let checking = null;
let retryTimer = null;

/** Asks the server plugin who it is. Safe to call often. */
export function checkPlugin() {
    if (state.ready) return Promise.resolve();
    checking ??= askPlugin().finally(() => {
        checking = null;
        state.onChange();
    });
    return checking;
}

async function askPlugin() {
    clearTimeout(retryTimer);
    try {
        const response = await originalFetch(`${BASE}/info`, { headers: jsonHeaders(), cache: 'no-store', signal: AbortSignal.timeout?.(4000) });
        if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
            state.plugin = 'missing';
            return;
        }
        const info = await response.json();
        if (info.protocol !== PROTOCOL) {
            state.plugin = 'mismatch';
            return;
        }
        state.boot = info.boot;
        state.version = String(info.version ?? '');
        state.outdated = isOlder(state.version, NEEDED_SERVER);
        state.paths = new RegExp(info.paths);
        state.hosts = new RegExp(info.hosts);
        state.plugin = 'ready';
        state.ready = true;
    } catch (error) {
        console.warn('[bg-keeper] The server plugin did not answer', error);
        state.plugin = 'offline';
        // Coming back to the page asks again by itself
        retryTimer = setTimeout(() => { if (document.visibilityState !== 'hidden') checkPlugin(); }, 15000);
    }
}
