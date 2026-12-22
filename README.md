# Background Keeper (백그라운드 지킴이)

휴대폰에서 홈 버튼을 눌러 브라우저가 내려가도 AI 답장이 끊기지 않게 하는 SillyTavern 1.20.1+ 확장입니다.

| 상황 | 동작 |
| --- | --- |
| 홈 버튼, 다른 앱으로 전환, 화면 꺼짐, 와이파이 끊김 | 서버에서 계속 받고, 돌아오면 끊긴 곳부터 이어서 나와요. 그동안 폰은 쉬어요 |
| 탭 닫기, 새로고침 | 그 탭이 보낸 요청을 **전부 중지**해요 (설정에서 끌 수 있어요) |
| 정지 버튼 | AI 쪽 요청까지 바로 중지해요 |
| 폰이 메모리 부족으로 탭을 정리함 | 계속 받아두고, 그 채팅을 다시 열면 넣을지 물어봐요 |

그 밖의 기능
- **답장 알림**: 켜기·끄기, 소리 + 팝업 / 소리만 / 팝업만. 제목·내용·아이콘·소리·팝업 색과 위치를 꾸밀 수 있어요.
- **뒤로가기 방지**: 실수로 뒤로 가면 나가기 전에 물어봐요. 켜기·끄기 가능.
- **모두 중지**: 요술봉 메뉴의 "API 요청 모두 중지"로 다른 탭이나 사라진 탭의 요청까지 한 번에 멈춰요.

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
   명령어가 어려우면 GitHub의 Code → Download ZIP으로 받아, 압축을 푼 폴더를 `SillyTavern/plugins/`에 넣어도 돼요. 이 경우 업데이트는 직접 해야 해요.
3. `SillyTavern/config.yaml`에서 `enableServerPlugins: false`를 `true`로 바꿔요.
4. SillyTavern을 껐다가 다시 켜요. 검은 창에 `[bg-keeper] Background Keeper v… loaded`가 나오면 성공이에요.
5. 확장 메뉴 → Background Keeper에서 "작동 중이에요."를 확인하고 **이 기기에서 알림 허용**을 눌러요.

서버 플러그인은 SillyTavern을 켤 때 자동으로 업데이트돼요 (`enableServerPluginsAutoUpdate`, 기본 켜짐). "버전이 달라요"라고 나오면 확장도 업데이트하고 다시 켜세요. 서버 플러그인은 SillyTavern과 같은 권한으로 실행돼요.

## 폰 알림이 되는 조건

화면이 잠든 폰에 알림을 띄우는 방법은 브라우저의 푸시 알림뿐이고, 브라우저가 정한 조건이 있어요.

- **https 주소이거나 `localhost`**여야 해요. 같은 폰의 Termux에서 돌리면 `localhost`라서 돼요. `http://192.168...` 주소에서는 안 돼요.
- **아이폰·아이패드**는 https에 더해, 공유 버튼 → "홈 화면에 추가"로 만든 아이콘으로 열어야 해요 (iOS 16.4 이상).
- 서버가 인터넷에 연결돼 있어야 해요. 알림은 구글·애플·모질라의 푸시 서버를 거치지만 내용은 암호화돼요.

조건이 안 되면 답장은 그대로 유지되고, 팝업은 돌아왔을 때 떠요. "백그라운드에서 다음 요청까지 이어 가기"를 켜면 백그라운드에서도 소리가 울릴 수 있어요 (폰에 따라 달라요).

## 유지되는 요청

- 채팅·텍스트: Claude, ChatGPT, Gemini(AI Studio), Vertex AI, DeepSeek, OpenRouter, NovelAI, 사용자 지정(Custom)·프록시 등 SillyTavern이 지원하는 전부
- 이미지·영상: 나노바나나·Imagen·Veo, GPT Image, NovelAI, OpenRouter, Stable Diffusion·ComfyUI 등
- 음성, 번역, 벡터 검색, 이미지 설명, 그리고 다른 확장이 SillyTavern을 거쳐 보내는 요청
- 다른 서버 플러그인이 AI에 보내는 그림·분석 요청 (주소가 `/api/plugins/이름/generate…` 또는 `/vertex`일 때)
- 확장이 OpenAI·Google·Anthropic·OpenRouter 등 알려진 AI 주소로 **직접** 보내는 요청 (끄기 가능)

목록은 `server/targets.cjs` 한 곳에 있어요.

## 알아둘 점

- 홈 버튼을 누르는 순간 **AI에 요청이 이미 나가 있어야** 해요. 프롬프트를 만드는 중이면 그 작업은 멈췄다가 돌아왔을 때 이어져요.
- 답장이 온 뒤 다른 확장이 자동으로 보내는 요청(이미지·번역 등)은 화면이 깨어 있어야 나가요. 백그라운드에서도 이어지게 하려면 "백그라운드에서 다음 요청까지 이어 가기"를 켜세요.
- 다른 확장이 요청한 답변은 서버가 받아뒀다가 화면이 깨어나면 넘겨줘요. 폰이 탭을 정리해 버리면 이런 답변은 복구되지 않아요. 복구는 채팅 답장만 돼요.
- 최근 앱 목록에서 브라우저를 밀어서 끄면 브라우저가 알려줄 틈이 없을 수 있어요. 이때는 다시 열었을 때 뜨는 안내나 "API 요청 모두 중지"로 멈추고, 그냥 두면 정한 시간(기본 30분) 뒤 자동으로 멈춰요.
- 받은 답장은 서버 메모리에만 있어요. SillyTavern을 끄면 사라져요. 안 찾아간 답장은 최대 3시간 보관해요.
- 서버 플러그인이 탭을 닫아도 끝까지 하도록 만들어졌으면 그 요청은 여기서 멈출 수 없어요.
- 확장을 늦게 켜거나 켜는 순서를 바꾸는 기능을 쓴다면 이 확장은 빼 주세요. 먼저 켜져야 해요.
- 원본 ResumableGen과 함께 쓰지 마세요. 하는 일이 같아요.
- 그룹 채팅에서 복구하면 이미지는 빠지고 글만 들어가요.

## 라이선스

[AGPL-3.0](LICENSE). [Sakura-Byte/SillyTavern-ResumableGen](https://github.com/Sakura-Byte/SillyTavern-ResumableGen)의 구조(서버 작업 + 이어받기)를 바탕으로 다시 작성했어요.
