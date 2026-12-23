# 답장 배달부 (Paw Post)

<img src="client/icons/cat.png" width="72" alt="고양이"> <img src="client/icons/rabbit.png" width="72" alt="토끼"> <img src="client/icons/dog.png" width="72" alt="강아지"> <img src="client/icons/owl.png" width="72" alt="올빼미">

자리를 비운 동안 동물 친구들이 답장을 받아뒀다가 배달해 줘요. (예전 이름: Background Keeper)

휴대폰에서 홈 버튼을 눌러 브라우저가 내려가도 AI 답장이 끊기지 않게 하는 SillyTavern 1.20.1+ 확장입니다.

| 상황 | 동작 |
| --- | --- |
| 홈 버튼, 다른 앱으로 전환, 화면 꺼짐, 와이파이 끊김 | 서버가 이미 받은 요청은 계속 처리해요. 같은 탭에서 다시 연결하면 끊긴 곳부터 이어서 나와요 |
| 탭 닫기, 새로고침 | 서버에 탭 종료 신호가 도착하면 그 탭에서 유지 중인 요청을 중지해요 (설정에서 끌 수 있어요) |
| 정지 버튼 | 서버 플러그인이 전달 중인 요청의 연결을 끊어요. 실제 생성 중단 여부는 제공업체에 따라 달라요 |
| 폰이 메모리 부족으로 탭을 정리함 | 서버에 남아 있는 채팅 답장이 있으면 그 채팅을 다시 열 때 넣을지 물어봐요 |

그 밖의 기능
- **답장 알림**: 켜기·끄기, 소리 + 팝업 / 소리만 / 팝업만. 도트 친구들이 배달하는 귀여운 모양이 기본이고, 제목·내용·아이콘·소리·팝업 색을 직접 꾸밀 수도 있어요. 다른 확장이 요청한 답변은 **확장별로** 알림을 켜고 꺼요.
- **뒤로가기 방지**: 실수로 뒤로 가면 나가기 전에 물어봐요. 켜기·끄기 가능.
- **빈 답장 자동 재요청** (기본 꺼짐): 채팅 답장이 비어 있으면 설정한 횟수(1~5번)를 한도로 서버가 다시 요청해요. SillyTavern의 채팅·텍스트 완성, Kobold, NovelAI 텍스트 생성 경로에서만 작동해요. 다른 확장의 요청은 ‘다른 확장의 요청에도 적용’을 켜야 해요. 다시 요청할 때마다 요금이 더 나갈 수 있어요.
- **저장 다시 시도**: 화면을 오래 잠갔다 풀었을 때처럼 연결이 잠깐 끊겨 채팅·설정 저장에 실패하면, 자동으로 다시 저장해요. 켜기·끄기 가능.
- **모두 중지**: 요술봉 메뉴의 "API 요청 모두 중지"로 같은 계정의 다른 탭이나 사라진 탭에서 유지 중인 요청까지 한 번에 멈춰요.

## 설치

SillyTavern은 브라우저가 끊기면 AI 요청을 스스로 취소해요. 그래서 확장만으로는 안 되고 **서버 플러그인도 필요해요.** 같은 주소를 두 곳에 설치하면 됩니다.

1. **확장**: SillyTavern의 확장 메뉴 → "확장 설치"에 아래 주소를 붙여 넣어요.
   ```
   https://github.com/kkang1122716/SillyTavern-BackgroundKeeper
   ```
2. **서버 플러그인**: SillyTavern 폴더에서 아래 명령을 실행해요 (Termux도 같아요).
   ```
   node plugins.js install https://github.com/kkang1122716/SillyTavern-BackgroundKeeper
   ```
   Docker라면 `docker-compose.yml`이 있는 폴더의 `plugins`에 이 저장소를 `git clone` 하세요.

   명령어가 어려우면 GitHub의 Code → Download ZIP으로 받아, 압축을 푼 폴더를 `SillyTavern/plugins/`에 넣어도 돼요. 이 경우 업데이트는 직접 해야 해요.
3. `SillyTavern/config.yaml`(Docker는 `config/config.yaml`)에서 `enableServerPlugins: false`를 `true`로 바꿔요.
4. **SillyTavern 서버를 재시작해요.** 브라우저 탭을 닫았다 여는 것으로는 안 돼요.
   - pm2로 켜 둔 서버: `pm2 restart sillytavern` (이름이 다르면 `pm2 list`에 나온 이름으로)
   - Termux·PC: SillyTavern이 돌아가는 검은 창에서 `Ctrl+C`로 끄고 다시 실행
   - Docker: `docker compose restart`

   서버 로그(검은 창)에 `[bg-keeper] Paw Post v… loaded`가 나오면 성공이에요.
5. 확장 메뉴 → 답장 배달부에서 "작동 중이에요."를 확인하고 **이 기기에서 알림 허용**을 눌러요.

Git으로 설치한 서버 플러그인은 SillyTavern을 켤 때 자동으로 업데이트돼요 (`enableServerPluginsAutoUpdate`, 기본 켜짐). "버전이 달라요"라고 나오면 확장도 업데이트하고 다시 켜세요. 서버 플러그인은 SillyTavern과 같은 권한으로 실행돼요.

설명이 어려우면 이 저장소를 Code → Download ZIP으로 받아 ChatGPT, Claude, Gemini 같은 AI 공식 사이트에 올리고 물어봐도 돼요. 비밀번호나 API 키는 올리지 마세요.

### 업데이트

1. 서버: SillyTavern 서버를 재시작하거나, `node plugins.js update` 후 재시작해요.
2. 확장: SillyTavern의 확장 관리에서 업데이트하고 페이지를 새로고침해요.

### 안 될 때

| 증상 | 확인할 것 |
| --- | --- |
| "서버 플러그인이 없어서…" | 2~4번을 했는지, 특히 **설치한 뒤 서버를 재시작했는지** (탭만 다시 열면 안 돼요) |
| 답장 뒤의 이미지·번역이 백그라운드에서 안 이어짐 | "백그라운드에서 다음 요청까지 이어 가기"를 켜요. 그 아래에 지난번 결과가 나와요 |
| 폰 알림이 안 옴 | 아래 조건, 브라우저와 폰의 알림 허용. Brave는 설정에서 푸시 메시징에 Google 서비스를 쓰는 항목도 켜야 해요 |

## 폰 알림이 되는 조건

탭이 잠든 동안 폰으로 푸시 알림을 받으려면 아래 조건을 충족해야 해요.

- **https 주소이거나 `localhost`**여야 해요. 같은 폰의 Termux에서 돌리면 `localhost`라서 돼요. `http://192.168...` 같은 http 주소에서는 그냥은 안 되지만, 안드로이드라면 [아래 방법](#http-주소에서-폰-알림-켜기)으로 켤 수 있어요.
- **아이폰·아이패드**는 https에 더해, 공유 버튼 → "홈 화면에 추가"로 만든 아이콘으로 열어야 해요 (iOS 16.4 이상).
- 서버가 인터넷에 연결돼 있어야 해요. 알림은 구글·애플·모질라의 푸시 서버를 거치지만 내용은 암호화돼요.

푸시 알림을 쓸 수 없어도 답장 유지는 작동해요. 팝업을 켜 두었는데 시스템 알림을 표시하지 못하면 같은 탭으로 돌아왔을 때 팝업이 뜰 수 있어요. "백그라운드에서 다음 요청까지 이어 가기"를 켜면 백그라운드에서도 소리가 울릴 수 있어요 (폰에 따라 달라요).

### http 주소에서 폰 알림 켜기

안드로이드의 크롬 계열 브라우저에서, 내 SillyTavern 주소만 안전한 주소로 취급하게 하는 방법이에요. 알림을 받을 폰에서 설정해요.

1. 브라우저 주소창에 아래 주소를 직접 입력해요.

   | 브라우저 | 주소 |
   | --- | --- |
   | 크롬 | `chrome://flags/#unsafely-treat-insecure-origin-as-secure` |
   | Brave | `brave://flags/#unsafely-treat-insecure-origin-as-secure` |
   | 엣지 | `edge://flags/#unsafely-treat-insecure-origin-as-secure` |
   | 웨일 | `whale://flags/#unsafely-treat-insecure-origin-as-secure` |
   | 삼성 인터넷 | `internet://flags/#unsafely-treat-insecure-origin-as-secure` |

   웨일과 삼성 인터넷은 버전에 따라 이 항목이 없을 수 있어요. 없으면 크롬을 쓰세요. 파이어폭스와 아이폰·아이패드에서는 이 방법이 안 돼요.
2. **Insecure origins treated as secure** 칸에 내 SillyTavern 주소를 넣어요. **SillyTavern을 열었을 때의 주소창을 복사해서 붙여 넣는 게 가장 정확해요.**
   ```
   http://서버주소:8000
   ```
   `8000`은 기본 포트예요. 다른 포트를 쓴다면 내 숫자로 바꾸세요. 앞의 `http://`는 꼭 있어야 하고, 포트 뒤의 `/`나 다른 글자는 지워요.
3. 옆의 선택 상자를 **Enabled**로 바꾸고 **Relaunch**를 눌러 브라우저를 다시 시작해요.
4. SillyTavern을 열고 확장 메뉴 → 답장 배달부에서 **이 기기에서 알림 허용** → **폰 알림 테스트**를 눌러요. Brave는 설정에서 푸시 메시징에 Google 서비스를 쓰는 항목도 켜야 해요.

> **주의:** 이 설정은 연결을 암호화해 주지 않아요. 공용 와이파이에서는 비밀번호와 대화가 보일 수 있으니, 내 SillyTavern 주소만 넣으세요. 서버 주소가 보이는 화면은 남에게 올리지 마세요. 밖에서 자주 쓴다면 Tailscale 같은 방법으로 https를 만드는 편이 안전해요.

## 유지되는 요청

확장이 준비된 뒤 브라우저의 `fetch`로 보내는 **POST 요청** 중 [지원 목록](server/targets.cjs)에 있는 SillyTavern 경로나 외부 AI 서버 주소가 대상이에요. `fetch` 옵션의 본문으로 `ReadableStream`을 넘기는 요청은 제외돼요.

- 채팅·텍스트: Claude, ChatGPT, Gemini(AI Studio), Vertex AI, DeepSeek, OpenRouter, NovelAI, 사용자 지정(Custom)·프록시 등
- 이미지·영상: 나노바나나·Imagen·Veo, GPT Image, NovelAI, OpenRouter, Stable Diffusion·ComfyUI 등
- 음성, 번역, 벡터 검색, 이미지 설명, 다른 확장이 SillyTavern의 `/api/provider-request/send`로 보내는 요청
- 다른 서버 플러그인이 AI에 보내는 그림·분석 요청 (`/api/plugins/이름/` 뒤에 `generate`, `generate-image`, `generate-video`, `generate-voice`, `vertex` 중 하나가 붙는 경우)
- 확장이 OpenAI·Google·Anthropic·OpenRouter 등 목록에 있는 AI 서버로 **직접** 보내는 HTTPS 요청 (기본 포트만 지원, 끄기 가능)

## 개인정보와 보안

- 확장이 AI 서버로 직접 보내는 요청도 유지하려면 내 SillyTavern 서버가 요청을 대신 전달해요. 이때 요청 본문과 인증 정보도 해당 서버를 거쳐요. 원하지 않으면 ‘확장이 AI 서버로 직접 보내는 요청도 유지’를 끄세요.
- 폰 알림은 브라우저 회사의 푸시 서버를 거쳐요. 내용은 암호화되지만, 알림이 온 시각은 알 수 있어요.
- 알림 내용에 `{{preview}}`를 쓰면 답장 앞부분이 잠금 화면에도 보일 수 있어요.
- `data/_bg-keeper/push.json`에 알림용 비밀 키가 저장돼요. `data` 폴더를 남에게 주지 마세요.
- SillyTavern을 인터넷에 열어 쓴다면 비밀번호를 꼭 켜세요.

## 알아둘 점

- 홈 버튼을 누르기 전에 **서버 플러그인이 요청을 받아야** 해요. 프롬프트를 만드는 중이면 그 작업은 멈췄다가 돌아왔을 때 이어져요.
- 답장이 온 뒤 다른 확장이 자동으로 보내는 요청(이미지·번역 등)은 화면이 깨어 있어야 나가요. "백그라운드에서 다음 요청까지 이어 가기"를 켜면 무음을 재생해 탭이 잠드는 걸 늦춰요. 기기나 브라우저에 따라 탭이 잠들 수 있어요.
- 다른 확장이 요청한 답변은 서버가 받아뒀다가 화면이 깨어나면 넘겨줘요. 폰이 탭을 정리해 버리면 이런 답변은 복구되지 않아요. 복구는 채팅 답장만 돼요.
- 최근 앱 목록에서 브라우저를 밀어서 끄면 브라우저가 알려줄 틈이 없을 수 있어요. 이때는 다시 열었을 때 뜨는 안내나 "API 요청 모두 중지"로 멈추고, 진행 중인 요청에 연결된 화면이 없는 상태가 정한 시간(기본 30분) 동안 계속되면 자동으로 멈춰요.
- 서버 플러그인이 임시로 보관하는 답장은 메모리에만 있어서 SillyTavern을 끄면 사라져요. 아직 찾아가지 않은 답장은 최대 3시간 보관하지만, 보관 용량을 넘으면 더 일찍 삭제될 수 있어요.
- 서버 플러그인이 탭을 닫아도 끝까지 하도록 만들어졌으면 그 요청은 여기서 멈출 수 없어요.
- 확장을 늦게 켜거나 켜는 순서를 바꾸는 기능을 쓴다면 이 확장은 빼 주세요. 먼저 켜져야 해요.
- 원본 ResumableGen과 함께 쓰지 마세요. 하는 일이 같아요.
- 그룹 채팅에서 새 메시지로 복구하면 이미지는 빠지고 글만 들어가요.

## 라이선스

[AGPL-3.0](LICENSE). 서버가 요청을 대신 받아두고 이어주는 방식은 [Sakura-Byte/SillyTavern-ResumableGen](https://github.com/Sakura-Byte/SillyTavern-ResumableGen)(AGPL-3.0)에서 배웠어요. 코드는 대부분 새로 작성했고, 나머지 기능은 이 확장에서 만들었어요.
