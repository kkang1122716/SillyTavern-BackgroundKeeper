/** Settings panel. */
import { disarm } from './backguard.js';
import { NEEDED_SERVER, REFUSALS, getSettings, post, saveSettings, state } from './core.js';
import { cancelAll } from './keeper.js';
import { saveNow } from './saves.js';
import { askPermission, awakeWhile, permissionState, PICTURES, pictureUrl, playSound, testPopup, testPush } from './notify.js';

const TITLE = '답장 배달부';

const check = (path, label) => `<label class="checkbox_label"><input type="checkbox" data-bgk="${path}"><span>${label}</span></label>`;
const select = (path, label, options) => `<label class="bgk-row"><span>${label}</span><select class="text_pole" data-bgk="${path}">${Object.entries(options).map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}</select></label>`;
const number = (path, label, min, max) => `<label class="bgk-row"><span>${label}</span><input class="text_pole" type="number" min="${min}" max="${max}" data-bgk="${path}"></label>`;
const color = (path, label) => `<label class="bgk-row"><span>${label}</span><input type="color" data-bgk="${path}"></label>`;
const hint = (text) => `<small class="bgk-hint">${text}</small>`;
const button = (action, icon, label) => `<div class="menu_button menu_button_icon interactable" tabindex="0" role="button" data-bgk-action="${action}"><i class="fa-solid ${icon}"></i><span>${label}</span></div>`;

const HTML = `
<div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b class="bgk-name"><img src="${pictureUrl('cat')}" alt="" loading="lazy">답장 배달부 (Paw Post)</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="bgk-hello">
            <img data-bgk-mascot alt="" loading="lazy">
            <div class="bgk-status bgk-bubble" data-bgk-status="plugin"></div>
        </div>
        ${button('update', 'fa-circle-up', '서버 업데이트 방법 보기')}

        <section class="bgk-card">
            <h4>요청 지키기</h4>
            ${check('enabled', '백그라운드에서도 요청 유지')}
            ${check('stopOnClose', '탭을 닫거나 새로고침하면 요청 중지')}
            ${check('external', '확장이 AI 서버로 직접 보내는 요청도 유지')}
            ${check('keepAwake', '백그라운드에서 다음 요청까지 이어 가기 (무음 재생)')}
            ${hint('답장이 온 뒤 다른 확장이 보내는 이미지·번역 같은 요청은 화면이 깨어 있어야 나가요. 켜면 답장을 기다리는 동안과 그 뒤 20초 동안 무음을 틀어서 폰이 화면을 재우지 않게 해요. 배터리를 조금 더 써요.')}
            <div data-bgk-when="keepAwake">
                ${select('keepAwakeBy', '무음 트는 방식', { media: '음악 앱처럼 (더 확실함)', quiet: '음악과 함께 (시험 중)' })}
                ${hint('"음악 앱처럼"은 듣던 음악이 멈추고 재생 알림이 떠요. "음악과 함께"는 듣던 음악이 이어지지만, 폰에 따라 먼저 잠들 수 있어요. 한 번 써보고 아래에 나오는 결과를 확인하세요.')}
            </div>
            <div class="bgk-status" data-bgk-status="trip"></div>
            ${number('orphanMinutes', '화면이 안 돌아오면 자동 중지 (분)', 1, 180)}
            ${hint('폰이 탭을 강제로 정리하면 실리태번은 탭이 닫혔는지 알 수 없어요. 그럴 때 이 시간이 지나면 중지해요.')}
            ${button('stop', 'fa-hand', '진행 중인 요청 모두 중지')}
        </section>

        <section class="bgk-card">
            <h4>오래 걸리는 답 이어 받기 (디퍼드)</h4>
            ${hint('답이 몇 분에서 몇 시간씩 걸리는 디퍼드 모델을 중계 서버로 쓸 때 켜세요. 중계 서버가 "아직 만들고 있어요"라고 하면, 재생성을 누르지 않아도 답이 올 때까지 알아서 이어 받아요.')}
            ${check('resume.chat', '본채팅 답장')}
            ${check('resume.extensions', '다른 확장의 요청 (/gen 포함)')}
            <div data-bgk-when="resume.chat|resume.extensions">
                <div data-bgk-when="resume.chat">${hint('본채팅은 답이 올 때까지 다른 캐릭터로 옮길 수 없어요. 옮기려면 정지 버튼을 누르고, 나중에 그 채팅에서 재생성하면 보통 이어져요.')}</div>
                ${hint('만들던 답을 이어 받는 거라 보통은 요금이 또 나가지 않아요. 최대 24시간 기다리고, 이어 받는 동안에는 위의 "화면이 안 돌아오면 자동 중지"가 적용되지 않아요. 이어 받기를 지원하는 중계 서버에서만 작동해요.')}
            </div>
        </section>

        <section class="bgk-card">
            <h4>배달 알림</h4>
            ${check('notify.enabled', '답장이 오면 알림')}
            <div data-bgk-when="notify.enabled">
                <div class="bgk-status" data-bgk-status="permission"></div>
                ${button('permission', 'fa-bell', '이 기기에서 알림 허용')}
                ${select('notify.mode', '알림 방식', { both: '소리 + 팝업', sound: '소리만', popup: '팝업만' })}
                <h5>무엇을 알릴까요?</h5>
                ${check('notify.errors', '오류가 났을 때')}
                ${check('notify.images', '이미지·영상이 완성됐을 때')}
                ${check('notify.commands', '/gen 명령의 결과가 왔을 때')}
                <div data-bgk-when="retry.enabled|retry.refusals">${check('notify.retries', '빈 답장·검열로 다시 요청할 때')}</div>
                ${check('notify.extensions', '다른 확장이 요청한 답변이 왔을 때')}
                <div class="bgk-sources" data-bgk-when="notify.extensions">
                    <div data-bgk-sources></div>
                    ${hint('한 번이라도 AI에 요청한 확장이 여기 나와요. 알림을 듣고 싶은 것만 켜두세요.')}
                </div>
                ${check('notify.whenVisible', '실리태번을 보고 있을 때도 알림')}
                <div data-bgk-unless="notify.mode=popup">
                    <h5>소리</h5>
                    ${select('notify.sound.source', '알림음', { chime: '딩동', bell: '종', soft: '부드럽게', pop: '톡', sillytavern: '실리태번 기본음', upload: '내 파일' })}
                    <div data-bgk-when="notify.sound.source=upload">
                        ${button('sound', 'fa-file-audio', '소리 파일 고르기')}
                    </div>
                    <label class="bgk-row"><span>음량</span><input type="range" min="0" max="1" step="0.05" data-bgk="notify.sound.volume"></label>
                    ${hint('실리태번 화면이 잠든 동안 오는 알림은 폰의 기본 알림음으로 울려요.')}
                </div>
                <h5>모양</h5>
                ${select('notify.style', '알림 모양', { cute: '귀여운 배달부', default: '실리태번 기본', custom: '직접 꾸미기' })}
                <div data-bgk-unless="notify.style=default">
                    <div class="bgk-pictures">${Object.entries(PICTURES).map(([name, label]) => `<button type="button" data-bgk-picture="${name}" title="${label}"><img src="${pictureUrl(name)}" alt="${label}" loading="lazy"></button>`).join('')}</div>
                    <div data-bgk-when="notify.style=cute">${hint('배달할 친구를 골라요. 고른 친구를 한 번 더 누르면 모두 번갈아 가며 와요. 고른 친구는 설정창 맨 위에서도 맞아줘요.')}</div>
                </div>
                <div data-bgk-when="notify.style=custom">
                    ${select('notify.icon.source', '아이콘', { app: '실리태번', character: '캐릭터', upload: '내 이미지', ...PICTURES })}
                    <div data-bgk-when="notify.icon.source=upload">
                        ${button('icon', 'fa-image', '이미지 고르기')}
                    </div>
                    <label class="bgk-row"><span>제목</span><input class="text_pole" type="text" maxlength="100" data-bgk="notify.title"></label>
                    <label class="bgk-row"><span>내용</span><input class="text_pole" type="text" maxlength="300" data-bgk="notify.body"></label>
                    ${hint('쓸 수 있는 말: <code>{{char}}</code> 캐릭터, <code>{{user}}</code> 나, <code>{{preview}}</code> 답장 앞부분, <code>{{time}}</code> 시각. 답장 앞부분은 잠금 화면에도 보일 수 있어요.')}
                    ${color('notify.popup.background', '배경색')}
                    ${color('notify.popup.text', '글자색')}
                    ${color('notify.popup.accent', '강조색')}
                    ${number('notify.popup.radius', '모서리 둥글기', 0, 40)}
                    ${number('notify.popup.seconds', '보이는 시간 (초)', 1, 60)}
                    ${select('notify.popup.position', '위치', { top: '위', center: '가운데', bottom: '아래' })}
                    ${hint('색·모서리·위치는 실리태번 안에 뜨는 팝업에 적용돼요. 폰 알림창에는 제목·내용·아이콘만 바꿀 수 있어요.')}
                </div>
                <div class="bgk-buttons">
                    ${button('test', 'fa-eye', '미리보기')}
                    ${button('push', 'fa-mobile-screen', '폰 알림 테스트')}
                </div>
            </div>
        </section>

        <section class="bgk-card">
            <h4>작은 도움</h4>
            ${check('backGuard', '뒤로가기를 누르면 나가기 전에 물어보기')}
            ${check('retrySaves', '저장에 실패하면 자동으로 다시 저장')}
            ${button('save', 'fa-floppy-disk', '지금 저장하기')}
            ${check('retry.enabled', '빈 답장이 오면 자동으로 다시 요청')}
            ${check('retry.refusals', '검열·거절 답장이 오면 자동으로 다시 요청')}
            <div data-bgk-when="retry.enabled|retry.refusals">
                ${number('retry.max', '최대 몇 번 더 (1~5)', 1, 5)}
                ${check('retry.extensions', '다른 확장의 요청에도 적용')}
                ${hint('다시 요청할 때마다 요금이 더 나갈 수 있어요. 켜면 생각(추론) 과정은 본문이 시작될 때 한꺼번에 나와요.')}
            </div>
            <div data-bgk-when="retry.refusals">
                <label class="bgk-phrases"><span>검열로 볼 문구 (한 줄에 하나)</span><textarea class="text_pole" rows="6" maxlength="5000" data-bgk="retry.phrases"></textarea></label>
                ${button('phrases', 'fa-rotate-left', '기본 문구로 되돌리기')}
                ${number('retry.limit', '이보다 긴 답장은 검열로 안 봄 (글자)', 50, 2000)}
                ${hint('AI 회사가 "필터로 막았다"고 알려준 답장과, 위 문구가 들어 있는 짧은 답장을 검열로 봐요. 확인하느라 이 글자 수만큼은 모아뒀다가 한꺼번에 보여줘요. 캐릭터가 짧은 대사로 같은 말을 하면 잘못 알아볼 수 있으니, 그럴 땐 문구를 지우세요. 같은 요청을 그대로 다시 보내는 것뿐이라 계속 막힐 수도 있고, 막히는 요청을 너무 많이 보내면 AI 회사가 계정을 제한할 수도 있어요. 스트리밍을 끄고 Claude를 쓰면 막힌 답장이 빈 답장으로 올 수 있으니, 빈 답장 재요청도 함께 켜세요.')}
            </div>
        </section>
    </div>
</div>`;

const read = (path) => path.split('.').reduce((value, key) => value?.[key], getSettings());

function write(path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    keys.reduce((target, key) => target[key], getSettings())[last] = value;
}

const PLUGIN_TEXT = {
    checking: ['', '서버 플러그인을 확인하는 중이에요.'],
    ready: ['ok', '작동 중이에요.'],
    outdated: ['bad', '작동 중이지만 서버 업데이트가 필요해요. SillyTavern 서버를 껐다 켜 주세요. 그전까지는 새 기능 일부가 안 돼요.'],
    missing: ['bad', '서버 플러그인이 없어서 요청을 유지할 수 없어요. SillyTavern/plugins 폴더에도 설치하고, config.yaml에서 enableServerPlugins를 true로 바꾼 뒤 실리태번을 다시 켜세요.'],
    mismatch: ['bad', '확장과 서버 플러그인의 버전이 달라요. 둘 다 업데이트하고 실리태번을 다시 켜세요.'],
    offline: ['bad', '서버에 연결할 수 없어요. 잠시 뒤 다시 확인할게요.'],
};
const PERMISSION_TEXT = {
    granted: ['ok', '이 기기에서 폰 알림을 쓸 수 있어요.'],
    ask: ['', '아직 알림을 허용하지 않았어요.'],
    denied: ['bad', '브라우저가 이 사이트의 알림을 막고 있어요. 브라우저의 사이트 설정에서 허용하세요.'],
    insecure: ['bad', '지금 주소(http)에서는 폰 알림을 쓸 수 없어요. https 주소나 localhost로 접속하세요. 팝업은 화면으로 돌아왔을 때 떠요.'],
    install: ['bad', '아이폰·아이패드에서는 공유 버튼 → "홈 화면에 추가"로 설치한 뒤, 그 아이콘으로 열어야 알림을 쓸 수 있어요.'],
    unsupported: ['bad', '이 브라우저는 알림을 지원하지 않아요.'],
};

/** How the server plugin is updated. The page can't do that itself. */
export async function showServerUpdate() {
    const { callGenericPopup, POPUP_TYPE } = SillyTavern.getContext();
    await callGenericPopup(`
<div class="bgk-guide">
    <h3>서버 업데이트 방법</h3>
    <p>확장은 새 버전인데 서버 플러그인이 예전 버전(${SillyTavern.libs.lodash.escape(state.version)})이에요. 필요한 버전은 ${NEEDED_SERVER} 이상이에요.</p>
    <p><b>1. SillyTavern 서버를 껐다 켜요.</b> 켜질 때 저절로 업데이트돼요. 브라우저 탭을 다시 여는 것으로는 안 돼요.</p>
    <ul>
        <li>pm2로 켜 둔 서버: <code>pm2 restart sillytavern</code></li>
        <li>Termux·PC: 실리태번이 돌아가는 창에서 <code>Ctrl+C</code>로 끄고 다시 실행</li>
        <li>Docker: <code>docker compose restart</code></li>
    </ul>
    <p><b>2. 이 페이지를 새로고침해요.</b></p>
    <p><b>그래도 그대로면</b> SillyTavern 폴더에서 <code>node plugins.js update</code>를 실행하고 서버를 다시 껐다 켜요. ZIP으로 설치했다면 새로 받아서 폴더를 바꿔 넣어야 해요.</p>
    <p>답장을 받는 중이라면 끝난 뒤에 하세요. 서버가 꺼지면 답장이 중간에 끊겨요.</p>
</div>`, POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true });
}

export function initSettings() {
    if (document.getElementById('bgk_settings')) return;
    const root = document.createElement('div');
    root.id = 'bgk_settings';
    root.innerHTML = HTML;
    (document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings'))?.append(root);

    const matches = (rule) => rule.split('|').some((part) => {
        const [path, expected] = part.split('=');
        return expected === undefined ? !!read(path) : read(path) === expected;
    });
    const setStatus = (name, [kind, text]) => {
        const element = root.querySelector(`[data-bgk-status="${name}"]`);
        element.textContent = text;
        element.dataset.kind = kind;
    };
    /** Extensions name themselves, so their names are only ever put in as text */
    const showSources = () => {
        const list = root.querySelector('[data-bgk-sources]');
        const sources = Object.values(getSettings().notify.sources);
        list.replaceChildren(...sources.map((source) => {
            const label = document.createElement('label');
            label.className = 'checkbox_label';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = source.on;
            input.addEventListener('input', () => { source.on = input.checked; saveSettings(); });
            const name = document.createElement('span');
            name.textContent = source.name;
            label.append(input, name);
            return label;
        }));
        if (!sources.length) list.textContent = '아직 없어요. 번역 같은 기능을 한 번 쓰고 다시 열어보세요.';
    };
    /** Greets when nobody is chosen: another one each time the page is opened */
    const anyone = Object.keys(PICTURES)[Math.floor(Math.random() * Object.keys(PICTURES).length)];
    const mascot = root.querySelector('[data-bgk-mascot]');
    const showMascot = () => {
        const chosen = read('notify.icon.source');
        const url = pictureUrl(Object.hasOwn(PICTURES, chosen) ? chosen : anyone);
        if (mascot.src !== url) mascot.src = url;
    };
    const refresh = () => {
        showMascot();
        showSources();
        root.querySelectorAll('[data-bgk-when]').forEach(x => { x.hidden = !matches(x.dataset.bgkWhen); });
        root.querySelectorAll('[data-bgk-unless]').forEach(x => { x.hidden = matches(x.dataset.bgkUnless); });
        const isOutdated = state.ready && state.outdated;
        const [kind, text] = PLUGIN_TEXT[isOutdated ? 'outdated' : state.plugin];
        setStatus('plugin', [kind, state.ready ? `${text} (서버 플러그인 ${state.version})` : text]);
        root.querySelector('[data-bgk-action="update"]').hidden = !isOutdated;
        root.querySelectorAll('[data-bgk-picture]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.bgkPicture === read('notify.icon.source'))));
        const trip = read('keepAwake') ? state.lastTrip : null;
        root.querySelector('[data-bgk-status="trip"]').hidden = !trip;
        if (trip) setStatus('trip', [trip.ok ? 'ok' : 'bad', trip.text]);
        const permission = permissionState();
        setStatus('permission', PERMISSION_TEXT[permission]);
        root.querySelector('[data-bgk-action="permission"]').hidden = permission !== 'ask';
        root.querySelector('[data-bgk-action="push"]').hidden = permission !== 'granted' || !state.ready;
    };

    for (const input of root.querySelectorAll('[data-bgk]')) {
        const path = input.dataset.bgk;
        if (input.type === 'checkbox') input.checked = read(path); else input.value = read(path);
        input.addEventListener(input.type === 'number' ? 'change' : 'input', () => {
            let value = input.type === 'checkbox' ? input.checked : input.value;
            if (['number', 'range'].includes(input.type)) {
                value = Math.min(Number(input.max), Math.max(Number(input.min), Number(value) || Number(input.min)));
                input.value = String(value);
            }
            write(path, value);
            saveSettings();
            if (path === 'backGuard' && !value) disarm();
            if (path === 'keepAwake' && !value) awakeWhile(false);
            if (path === 'notify.sound.source' && (value !== 'upload' || read('notify.sound.path'))) playSound();
            refresh();
        });
    }

    for (const picture of root.querySelectorAll('[data-bgk-picture]')) {
        picture.addEventListener('click', () => {
            const select = root.querySelector('[data-bgk="notify.icon.source"]');
            const again = read('notify.icon.source') === picture.dataset.bgkPicture && read('notify.style') === 'cute';
            select.value = again ? 'app' : picture.dataset.bgkPicture;
            select.dispatchEvent(new Event('input'));
        });
    }

    const actions = {
        update: showServerUpdate,
        save: saveNow,
        phrases: () => {
            const area = root.querySelector('[data-bgk="retry.phrases"]');
            area.value = REFUSALS;
            area.dispatchEvent(new Event('input'));
        },
        stop: async () => {
            const stopped = await cancelAll();
            toastr.info(stopped ? `진행 중이던 요청 ${stopped}개를 중지했어요.` : '진행 중인 요청이 없어요.', TITLE);
        },
        permission: askPermission,
        test: testPopup,
        push: async () => {
            const result = await testPush();
            if (result.ok) toastr.success('보냈어요. 몇 초 안에 폰 알림이 와야 해요.', TITLE);
            else toastr.error(result.message || '알림을 보내지 못했어요.', TITLE, { escapeHtml: true });
        },
        sound: () => upload('notify.sound.path', 'audio/*', ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'opus'], 'sound', playSound),
        icon: () => upload('notify.icon.path', 'image/*', ['png', 'jpg', 'jpeg', 'webp', 'gif'], 'icon', testPopup),
    };
    for (const element of root.querySelectorAll('[data-bgk-action]')) {
        element.addEventListener('click', async () => {
            try {
                await actions[element.dataset.bgkAction]();
            } catch (error) {
                console.error('[bg-keeper]', error);
                toastr.error(String(error?.message ?? error), TITLE, { escapeHtml: true });
            }
            refresh();
        });
    }
    // New extensions may have been added since
    root.querySelector('.inline-drawer-toggle').addEventListener('click', refresh);
    state.onChange = refresh;
    refresh();
}

/** Lets the user pick a file and stores it with their SillyTavern data, so all their devices have it. */
function upload(path, accept, extensions, name, onDone) {
    return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.addEventListener('cancel', () => resolve());
        input.addEventListener('change', async () => {
            try {
                const file = input.files?.[0];
                if (!file) return resolve();
                const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
                if (!extensions.includes(extension)) throw new Error(`이 형식은 쓸 수 없어요. 가능한 형식: ${extensions.join(', ')}`);
                if (file.size > 5 * 1024 * 1024) throw new Error('파일이 너무 커요. 5MB 이하로 골라주세요.');
                const data = await new Promise((done, fail) => {
                    const reader = new FileReader();
                    reader.onload = () => done(String(reader.result).split(',')[1]);
                    reader.onerror = () => fail(reader.error);
                    reader.readAsDataURL(file);
                });
                const response = await post('/api/files/upload', { name: `bgk_${name}_${Date.now()}.${extension}`, data });
                if (!response.ok) throw new Error(`파일을 저장하지 못했어요 (HTTP ${response.status}).`);
                const old = read(path);
                write(path, (await response.json()).path);
                saveSettings();
                if (old) post('/api/files/delete', { path: old }).catch(() => { });
                await onDone();
                resolve();
            } catch (error) {
                reject(error);
            }
        });
        input.click();
    });
}
