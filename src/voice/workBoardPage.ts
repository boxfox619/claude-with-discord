/**
 * 아이패드 홈 화면에 붙여 두는 작업 현황판 화면. 멀리서 보고 말로 부른다.
 * 모양(style), 보이는 것(stageScript), 듣기와 답(listenScript), 답하는 중 듣기(echoScript), 외출 카메라(awayScript)로 나눠 두고 여기서 합친다.
 * 데이터는 /voice/board.json, 받아 적기는 /voice/board/hear, 답은 /voice/board/ask 에서 받는다.
 * 명령에는 현황판 열쇠가 아닌 따로 넣은 명령 열쇠(boardTalkKey)를 쓴다.
 */
import { AWAY_SCRIPT } from "./board/awayScript.js";
import { ECHO_SCRIPT } from "./board/echoScript.js";
import { LISTEN_SCRIPT } from "./board/listenScript.js";
import { STAGE_SCRIPT } from "./board/stageScript.js";
import { BOARD_STYLE } from "./board/style.js";

export const WORK_BOARD_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="작업 현황">
<meta name="theme-color" content="#030407">
<title>작업 현황</title>
<style>${BOARD_STYLE}</style>
</head>
<body data-scene="run">
<div id="sky"><i class="run"></i><i class="decision"></i><i class="stop"></i><i class="talk"></i><i class="glow"></i><i class="edge"></i></div>
<div class="pane" id="now"><div id="label"></div><div id="title"></div></div>
<div class="pane" id="speech"><div id="cap"></div></div>
<div id="foot"><div id="talk" data-s="off">준비 중</div><div id="night"></div><div id="err"></div></div>
<div id="cam-box"><div id="cam-note"></div><video id="cam" playsinline muted autoplay></video><button id="home" type="button">집에 왔어요</button></div>
<script>
${STAGE_SCRIPT}
${ECHO_SCRIPT}
${LISTEN_SCRIPT}
${AWAY_SCRIPT}
</script>
</body>
</html>
`;
