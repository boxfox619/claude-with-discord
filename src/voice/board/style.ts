/** 현황판 화면 모양: 검은 화면 아래로 행성 가장자리 같은 빛, 글은 한 번에 하나만 크게. --u 는 아이패드(1194x834) 기준 배율 */
const arc = (hue: number, sat: number) =>
  `radial-gradient(circle calc(1500px * var(--u)) at 50% calc(1774px * var(--u)), #030407 0 75.93%, hsla(${hue},${sat}%,94%,.95) 76.07%, hsla(${hue},${sat}%,72%,.62) 76.47%, hsla(${hue},${sat}%,58%,.4) 77.87%, hsla(${hue},${sat}%,50%,.24) 81%, hsla(${hue},${sat}%,45%,.11) 86.67%, hsla(${hue},${sat}%,42%,.035) 93.33%, transparent 100%)`;

export const BOARD_STYLE = `
  :root { --u: 1; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #030407; color: #f4f6fb; height: 100%; overflow: hidden; }
  body {
    font-family: -apple-system, "Apple SD Gothic Neo", system-ui, sans-serif; word-break: keep-all; overflow-wrap: anywhere;
    -webkit-font-smoothing: antialiased; -webkit-user-select: none; user-select: none; -webkit-tap-highlight-color: transparent;
  }
  /* 색은 겹쳐 둔 빛을 서로 바꿔 비추고, 움직임은 옮기기와 투명도만 쓴다 (아이패드가 하루 종일 켜져 있다) */
  #sky { position: fixed; inset: 0; transition: opacity 1.6s ease; }
  #sky i { position: absolute; left: 0; right: 0; top: 0; bottom: calc(-90px * var(--u)); opacity: 0; transition: opacity 1.4s ease; }
  #sky .run { background: ${arc(216, 90)}; }
  #sky .decision { background: ${arc(24, 92)}; }
  #sky .stop { background: ${arc(345, 72)}; }
  #sky .talk { background: ${arc(200, 60)}; }
  #sky .glow { background: radial-gradient(60% 46% at 50% 84%, hsla(200,80%,70%,.55), hsla(210,80%,55%,.2) 45%, transparent 75%); transition: none; will-change: opacity, transform; transform-origin: 50% 84%; }
  #sky .edge { background: linear-gradient(90deg, #030407 0, transparent 32%, transparent 68%, #030407 100%); opacity: 1; }
  body[data-scene="run"] #sky .run, body[data-scene="decision"] #sky .decision, body[data-scene="stop"] #sky .stop, body[data-scene="talk"] #sky .talk { opacity: 1; }
  body.night #sky { opacity: .38; }

  .pane { position: fixed; inset: 0; transition: opacity .5s ease; }
  #label { position: absolute; top: calc(64px * var(--u)); left: 0; right: 0; height: calc(60px * var(--u)); text-align: center; font-size: calc(46px * var(--u)); font-weight: 600; letter-spacing: -.02em; }
  #label b { margin-left: .3em; color: #fff; font-weight: 700; font-variant-numeric: tabular-nums; }
  #label .run { color: hsl(216,90%,80%); } #label .decision { color: hsl(24,92%,80%); } #label .stop { color: hsl(345,80%,82%); }
  #title { position: absolute; top: calc(124px * var(--u)); height: calc(480px * var(--u)); left: 0; right: 0; }
  #cap { position: absolute; top: calc(70px * var(--u)); height: calc(560px * var(--u)); left: 0; right: 0; }
  .line { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; opacity: 0; transform: translateY(calc(30px * var(--u))); transition: opacity .6s ease, transform .9s cubic-bezier(.2,1.25,.35,1); }
  .line.in { opacity: 1; transform: none; }
  .line.dim.in { opacity: .5; }
  .line.out { opacity: 0; transform: translateY(calc(-24px * var(--u))); transition: opacity .35s ease, transform .5s ease-in; }
  .line span { display: block; max-width: calc(1060px * var(--u)); font-weight: 700; letter-spacing: -.035em; line-height: 1.2; text-wrap: balance; }
  #speech { opacity: 0; }
  body[data-scene="talk"] #speech { opacity: 1; }
  body[data-scene="talk"] #now { opacity: 0; }
  body.night #now { opacity: .5; }
  body.night[data-scene="talk"] #now { opacity: 0; }
  body.night[data-scene="talk"] #speech { opacity: .78; }

  #foot { position: fixed; left: 0; right: 0; bottom: calc(26px * var(--u)); display: flex; justify-content: center; gap: calc(26px * var(--u)); font-size: calc(22px * var(--u)); font-weight: 500; opacity: .55; transition: opacity .5s; }
  #foot div:empty { display: none; }
  #talk[data-s="hear"] { color: #bfe0ff; } #talk[data-s="off"], #err { color: #ffb38a; }
  body.night #foot { opacity: .34; }

  #cam-box { display: none; position: fixed; right: 20px; bottom: 20px; width: 240px; padding: 10px 12px 12px; border-radius: 18px; background: #030407; }
  body.away #cam-box { display: block; }
  #cam { width: 100%; border-radius: 12px; background: #000; opacity: .85; transform: scaleX(-1); }
  #home { display: block; width: 100%; margin-top: 10px; padding: 14px; border: 0; border-radius: 12px; background: #17335c; color: #cfe3ff; font: inherit; font-size: 17px; font-weight: 600; }
  #cam-note { color: #ffb38a; font-size: 14px; font-weight: 600; padding-bottom: 8px; text-align: right; }
  @media (prefers-reduced-motion: reduce) { .line, .line.out { transform: none; } }
`;
