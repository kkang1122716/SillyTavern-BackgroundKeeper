/**
 * Back button guard: going back asks first instead of leaving SillyTavern.
 * An extra history entry lies on top of the page. Going back only removes that entry, and the page stays.
 */
import { getSettings } from './core.js';
import { hasUnsaved } from './saves.js';

const MARK = 'bgKeeperGuard';
let armed = false;
let asking = false;
let leaving = false;
/** The user has been asked already */
export const isLeaving = () => leaving;
/** Right after a back press, until the next tap, browsers skip our entry. A second press is caught another way. */
let exposed = false;

const isEnabled = () => getSettings().backGuard;

/** Browsers only respect entries that were added during a tap or key press. */
function arm() {
    exposed = false;
    if (armed || leaving || !isEnabled()) return;
    if (!history.state?.[MARK]) history.pushState({ ...history.state, [MARK]: true }, '');
    armed = true;
}

/** After switching it off: takes the extra entry away, so the next back press works normally. */
export function disarm() {
    armed = false;
    exposed = false;
    if (history.state?.[MARK]) history.back();
}

async function onBack() {
    if (!armed || history.state?.[MARK]) return;
    armed = false;
    if (leaving || !isEnabled()) return;
    history.pushState({ ...history.state, [MARK]: true }, '');
    armed = true;
    exposed = true;
    if (asking) return;
    asking = true;
    try {
        const context = SillyTavern.getContext();
        const busy = context.isGenerating?.() && getSettings().stopOnClose ? '<p>지금 받고 있는 답장도 중지돼요.</p>' : '';
        const unsaved = hasUnsaved() ? '<p>아직 저장되지 않은 내용이 있어요. 지금 나가면 사라져요.</p>' : '';
        const choice = await context.callGenericPopup(`<h3>실리태번에서 나갈까요?</h3>${unsaved}${busy}`, context.POPUP_TYPE.CONFIRM, '', { okButton: '머무르기', cancelButton: false, customButtons: [{ text: '나가기', result: 2 }] });
        if (choice === 2) leave();
    } finally {
        asking = false;
    }
}

function leave() {
    leaving = true;
    // Our entry, and the page itself
    history.go(-2);
    setTimeout(() => {
        // Still here: there was no page before this one
        leaving = false;
        armed = !!history.state?.[MARK];
        toastr.info('돌아갈 이전 페이지가 없어요. 탭을 닫거나 홈 버튼으로 나가세요.', '답장 배달부');
    }, 1500);
}

export function initBackGuard() {
    if (!isEnabled()) disarm();
    for (const name of ['click', 'keydown']) document.addEventListener(name, arm, { capture: true, passive: true });
    window.addEventListener('popstate', onBack);
    window.addEventListener('beforeunload', (event) => {
        if (!exposed || leaving || !isEnabled()) return;
        // SillyTavern would stop the running reply here, even if the user then stays
        event.stopImmediatePropagation();
        event.preventDefault();
        event.returnValue = true;
    }, { capture: true });
}
