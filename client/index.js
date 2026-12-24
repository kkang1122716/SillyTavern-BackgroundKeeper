/**
 * Paw Post - UI extension. Entry point: connects the parts and follows the life of the page.
 */
import { initBackGuard } from './backguard.js';
import { state, getSettings, checkPlugin, post, SETTINGS_KEY } from './core.js';
import { installFetchHook, cancelAll, closePage, reopenPage, holdReplies, reconnect } from './keeper.js';
import { flushPending, initNotifications, removePush } from './notify.js';
import { resendSaves } from './saves.js';
// Used by keeper.js. Named here too, so that the browser finds all files at once instead of one after the other
import './sources.js';

let activated = false;
let hiddenAt = 0;

/** A page in the background for longer than this may hold connections that are dead without knowing it. */
const STALE_AFTER = 4000;

let recoverTimer = null;
/** Several reasons to look in a row are one look. */
function recoverSoon(delay) {
    clearTimeout(recoverTimer);
    recoverTimer = setTimeout(() => import('./recovery.js').then(x => x.checkRecovery()), delay);
}

/** Installing only the extension is an easy mistake, and nothing would tell. Said once per device. */
function hintAtPlugin() {
    const key = 'bg-keeper:hinted';
    if (state.plugin === 'ready') return localStorage.removeItem(key);
    if (state.plugin !== 'missing' || localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
    toastr.warning('서버 플러그인도 설치해야 요청을 유지할 수 있어요. 확장 메뉴 → 답장 배달부에서 방법을 확인하세요.', '답장 배달부', { timeOut: 15000 });
}

/** Updating only the extension is just as easy. Said once a day until it is done. */
function hintAtServerUpdate() {
    const key = 'bg-keeper:server-hint';
    if (!state.outdated) return localStorage.removeItem(key);
    const today = new Date().toDateString();
    if (localStorage.getItem(key) === today) return;
    localStorage.setItem(key, today);
    toastr.warning('서버 업데이트도 필요해요. SillyTavern 서버를 껐다 켜 주세요. 여기를 누르면 방법이 나와요.', '답장 배달부', {
        timeOut: 15000,
        onclick: () => import('./settings.js').then(x => x.showServerUpdate()),
    });
}

export async function onActivate() {
    if (activated) return;
    activated = true;
    const { icon } = getSettings().notify;
    // Pictures of earlier versions
    if (['asteroid', 'heart', 'star'].includes(icon.source)) icon.source = 'owl';
    // Installed first and without waiting: the other extensions wrap fetch around it, and keep seeing the
    // original addresses and responses. Until the server plugin has answered, it passes everything through.
    installFetchHook();

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            hiddenAt = Date.now();
            // Not for a quick look elsewhere
            setTimeout(holdReplies, 1000);
            return;
        }
        const stale = !!hiddenAt && Date.now() - hiddenAt > STALE_AFTER;
        reconnect(stale);
        if (stale) resendSaves();
        hiddenAt = 0;
        flushPending();
        if (!state.ready) checkPlugin();
        recoverSoon(2500);
    });
    // Closing or reloading the tab fires this; the home button and switching apps don't.
    window.addEventListener('pagehide', () => { if (getSettings().stopOnClose) closePage(); });
    window.addEventListener('pageshow', (event) => { if (event.persisted) reopenPage(); });
    window.addEventListener('beforeunload', () => {
        state.unloading = true;
        // The user may choose to stay
        setTimeout(() => { state.unloading = false; }, 5000);
    }, { capture: true });

    const { eventSource, eventTypes, actions } = SillyTavern.getContext();
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        const { characters, characterId, groupId } = SillyTavern.getContext();
        state.shown = groupId ? '' : characters?.[characterId]?.avatar ?? '';
        recoverSoon(1500);
    });
    eventSource.on(eventTypes.CHARACTER_RENAMED, (from, to) => { if (state.shown === from) state.shown = to; });
    // Text completion requests don't say what they are for, so the last announced generation is remembered
    // An extension may ask something quietly while a reply is being prepared
    let outer = '';
    let isPreparing = false;
    eventSource.on(eventTypes.GENERATION_STARTED, (type, _options, dryRun) => {
        if (dryRun) return;
        if (type !== 'quiet') isPreparing = true;
        else if (isPreparing && state.generationType !== 'quiet') outer = state.generationType;
        state.generationType = type || 'normal';
    });
    eventSource.on(eventTypes.GENERATE_AFTER_DATA, (_data, dryRun) => {
        if (dryRun) return;
        state.textRequestType = state.generationType;
        if (state.generationType !== 'quiet') {
            isPreparing = false;
            outer = '';
        } else if (outer) {
            state.generationType = outer;
        }
    });

    initBackGuard();
    // Not needed to start, and SillyTavern holds back the other extensions until the files above are here
    import('./settings.js').then(x => x.initSettings()).catch(error => console.error('[bg-keeper] The settings could not be loaded', error));
    actions?.register?.('bg-keeper:stop-all', {
        place: 'wand', label: 'API 요청 모두 중지', icon: 'fa-hand', run: async () => {
            const stopped = await cancelAll();
            toastr.info(stopped ? `진행 중이던 요청 ${stopped}개를 중지했어요.` : '진행 중인 요청이 없어요.', '답장 배달부');
        },
    });

    eventSource.once(eventTypes.APP_READY, async () => {
        await checkPlugin();
        hintAtPlugin();
        hintAtServerUpdate();
        initNotifications();
        recoverSoon(1500);
    });
    // Not waited for: SillyTavern starts extensions one after another, and the rest would wait for the network too
    checkPlugin();
}

/** "Clean extension data" in SillyTavern's extension manager. */
export async function onClean() {
    const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();
    await removePush().catch(() => { });
    const { sound, icon } = getSettings().notify;
    for (const path of [sound.path, icon.path]) {
        if (path) await post('/api/files/delete', { path }).catch(() => { });
    }
    delete extensionSettings[SETTINGS_KEY];
    saveSettingsDebounced();
}
