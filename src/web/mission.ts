/** Mission Control: orchestrators, live bots and the chat on one page. Rendered client-side from /api/live. */
import { OWNER, BOT_PREFIX } from "../core/owner.js";
export const missionHtml = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" sizes="256x256" href="/favicon.png?v=2" />
<link rel="shortcut icon" href="/favicon.ico?v=2" />
<title>Mission Control · Agents Hub</title>
<style>
:root{
  --bg:#f6f6f3;--panel:#ffffff;--ink:#1c1c1a;--muted:#73736c;--line:#e7e6e1;--soft:#f1f0eb;
  --claude:#d97757;--grok1:#6366f1;--grok2:#0f9d76;--me:#2563eb;--warn:#c27a12;--bad:#d14343;--ok:#1f9d55;
  --shadow:0 1px 2px rgba(0,0,0,.04),0 4px 14px rgba(0,0,0,.05);
}
@media (prefers-color-scheme:dark){:root{
  --bg:#121211;--panel:#1b1b19;--ink:#ecebe6;--muted:#9b9a92;--line:#2c2b28;--soft:#232320;--shadow:none;
}}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:var(--bg);color:var(--ink);font:14px/1.45 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:inherit}
header{display:flex;align-items:center;gap:14px;padding:12px 22px;border-bottom:1px solid var(--line);background:var(--panel)}
.logo{display:flex;align-items:center;gap:10px;font-weight:650;font-size:15px}
.logo i{width:12px;height:12px;border-radius:50%;background:conic-gradient(var(--claude),var(--grok1),var(--grok2),var(--claude));animation:spin 6s linear infinite}
header nav{margin-left:auto;display:flex;gap:4px;flex-wrap:wrap}
header nav a{padding:5px 10px;border-radius:8px;color:var(--muted);text-decoration:none;font-size:13px}
header nav a:hover{background:var(--soft);color:var(--ink)}
.wrap{display:grid;grid-template-columns:minmax(0,1fr) 420px;height:calc(100% - 53px)}
.left{overflow:auto;padding:20px 22px 40px}
.sec{display:flex;align-items:baseline;gap:10px;margin:4px 0 12px}
.sec h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:0;font-weight:600}
.sec span{color:var(--muted);font-size:12px}
/* orchestrators */
.orchs{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px;margin-bottom:26px}
.orch{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 16px 14px;display:flex;flex-direction:column;gap:10px;box-shadow:var(--shadow);position:relative;transition:transform .3s;min-width:0}
.orch .head{display:flex;align-items:center;gap:12px;min-width:0}
.orch .avw{position:relative;flex:none}
.orch .rings{display:flex;gap:8px;margin-left:auto;flex:none}
.orch .ringw{display:flex;flex-direction:column;align-items:center;gap:1px}
.orch .cap{font-size:10.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.orch .tag{font-size:10.5px;font-weight:500;border:1px solid var(--line);border-radius:99px;padding:0 7px;color:var(--muted);vertical-align:2px;white-space:nowrap}
.orch .r{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.orch .st{font-size:13px}
.orch .lines{font-size:12.5px;color:var(--muted);display:flex;flex-direction:column;gap:2px}
.orch .lines b{color:var(--ink);font-weight:600}
.orch .pick{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:12px;color:var(--muted)}
.orch .pick select{padding:1px 6px;font-size:11.5px}
.orch .acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:auto;padding-top:10px;border-top:1px solid var(--line)}
.orch.flash{animation:flash 1.2s ease}
.ava{position:relative;flex:none;width:52px;height:52px;border-radius:50%;display:grid;place-items:center;color:#fff;font-weight:700;font-size:16px}
.ava svg{width:28px;height:28px}
.dot{position:absolute;right:1px;bottom:1px;width:13px;height:13px;border-radius:50%;border:2px solid var(--panel);background:#9b9a92}
.dot.online{background:var(--ok)}
.dot.online::after,.dot.thinking::after{content:"";position:absolute;inset:-4px;border-radius:50%;border:2px solid currentColor;opacity:0;animation:ping 1.8s ease-out infinite}
.dot.online{color:var(--ok)}.dot.thinking{background:var(--claude);color:var(--claude)}.dot.paused{background:var(--warn)}
.orch .who{min-width:0;flex:1}
.orch .n{font-weight:650;font-size:15px}
.orch .r{color:var(--muted);font-size:12px}
.orch .s{font-size:12px;margin-top:4px}
.thinkdots{display:inline-flex;gap:3px;margin-left:4px;vertical-align:middle}
.thinkdots b{width:5px;height:5px;border-radius:50%;background:var(--claude);animation:bounce 1.2s infinite}
.thinkdots b:nth-child(2){animation-delay:.15s}.thinkdots b:nth-child(3){animation-delay:.3s}
.ring{flex:none;width:50px;height:50px;position:relative}
.ring svg{transform:rotate(-90deg)}
.ring .v{position:absolute;inset:0;display:grid;place-items:center;font-size:11px;font-weight:650}
.btn{border:1px solid var(--line);background:var(--soft);color:var(--ink);border-radius:8px;padding:4px 9px;font:inherit;font-size:12px;cursor:pointer}
.btn:hover{border-color:var(--muted)}
.alerts{margin:-12px 0 22px;display:flex;flex-direction:column;gap:6px}
.alert{background:color-mix(in srgb,var(--warn) 12%,var(--panel));border:1px solid color-mix(in srgb,var(--warn) 35%,var(--line));border-radius:10px;padding:8px 12px;font-size:13px}
.offline{position:sticky;top:0;z-index:5;background:var(--bad);color:#fff;padding:8px 14px;border-radius:10px;margin-bottom:14px;font-size:13px;display:none}
.gpanels{display:flex;flex-direction:column;gap:12px;margin:-14px 0 26px}
.gpanel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 18px;box-shadow:var(--shadow)}
.limbar{position:relative;height:14px;border-radius:7px;background:var(--soft);display:flex;overflow:hidden;margin:6px 0 4px}
.limbar i{height:100%;border-right:2px solid var(--panel)}
.limbar i:last-child{border-right:0}
.limscale{display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-bottom:14px}
.botrows{display:grid;grid-template-columns:auto minmax(120px,1fr) 56px;gap:7px 12px;align-items:center;max-width:640px;margin-bottom:14px}
.botrows .nm{display:flex;align-items:center;gap:8px;font-size:13px;white-space:nowrap}
.botrows .nm i{width:10px;height:10px;border-radius:3px;flex:none}
.botrows .bar{height:8px;margin:0}
.botrows .v{text-align:right;font-weight:600;font-size:13px;font-variant-numeric:tabular-nums}
.gpanel h4{margin:0 0 4px;font-size:15px;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.gpanel h4 small{color:var(--muted);font-weight:400;font-size:12px}
.gpanel .meta{color:var(--muted);font-size:12px;margin-bottom:12px}
.gpanel .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:4px 18px;margin:8px 0 14px}
.gpanel .row{display:flex;align-items:center;gap:7px;font-size:12.5px}
.gpanel .row i{width:9px;height:9px;border-radius:3px;flex:none}.gpanel .row b{margin-left:auto}
.days{display:flex;align-items:flex-end;gap:10px;height:120px;border-bottom:1px solid var(--line);padding:0 4px}
.days .d{flex:1;display:flex;flex-direction:column;justify-content:flex-end;height:100%;min-width:0}
.days .d .col{display:flex;flex-direction:column-reverse;border-radius:4px 4px 0 0;overflow:hidden}
.days .d .col i{display:block}
.days .lbls{display:flex;gap:10px;padding:4px 4px 0}.days .lbls span,.dl2 span{flex:1;text-align:center;font-size:11px;color:var(--muted)}
.dl2{display:flex;gap:10px;padding:4px 4px 0}
.stale{color:var(--warn);font-weight:600}
.sec.toggle{cursor:pointer;user-select:none}
.sec.toggle h2::before{content:"▸ ";display:inline-block;transition:transform .2s}
.sec.toggle.open h2::before{content:"▾ "}
.ondemand{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px 16px;margin:-12px 0 24px;box-shadow:var(--shadow)}
.ondemand .t{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:13px}.ondemand .t .sp{margin-left:auto;display:flex;gap:6px;align-items:center}
.ondemand .bar{height:10px;border-radius:6px;background:var(--soft);margin:8px 0 4px;position:relative;overflow:visible}
.ondemand .bar i{display:block;height:100%;border-radius:6px}
.ondemand .mark{position:absolute;top:-3px;bottom:-3px;width:2px;background:var(--muted)}
.ondemand .stopped{background:color-mix(in srgb,var(--bad) 14%,var(--panel));border-color:var(--bad)}
/* decisions queue */
.dq{margin-bottom:26px}
.dq-head{display:flex;align-items:center;gap:10px;margin:0 0 12px;flex-wrap:wrap}
.dq-head h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:0;font-weight:600}
.dq-count{background:var(--bad);color:#fff;border-radius:99px;font-size:11.5px;font-weight:700;padding:1px 8px}
.dq-count.zero{background:var(--ok)}
.dq-head .sum{color:var(--muted);font-size:12px}
.dq-head .filters{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}
.dq-list{display:flex;flex-direction:column;gap:10px;max-height:62vh;overflow:auto;padding-right:4px}
.dcard{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--c);border-radius:12px;padding:12px 14px;box-shadow:var(--shadow);animation:pop .35s ease}
.dcard.high{box-shadow:0 0 0 1px color-mix(in srgb,var(--bad) 35%,transparent),var(--shadow)}
.dmeta{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--muted);flex-wrap:wrap}
.dmeta .src{display:inline-flex;align-items:center;gap:6px;color:var(--ink);font-weight:600}
.dmeta .src i{width:9px;height:9px;border-radius:50%;background:var(--c)}
.dmeta .tag{padding:1px 7px;border-radius:99px;background:var(--soft)}
.dmeta .hi{background:color-mix(in srgb,var(--bad) 15%,var(--panel));color:var(--bad);font-weight:600}
.dmeta .id{margin-left:auto;font-variant-numeric:tabular-nums}
.dtitle{font-weight:650;font-size:15px;margin:6px 0 4px}
.dctx{font-size:13px;white-space:pre-wrap;word-wrap:break-word;color:var(--ink)}
.dctx.clip{max-height:4.4em;overflow:hidden;-webkit-mask:linear-gradient(#000 60%,transparent);mask:linear-gradient(#000 60%,transparent)}
.dmore{border:0;background:none;color:var(--muted);font:inherit;font-size:12px;cursor:pointer;padding:2px 0}
.dlinks{display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;font-size:12px}
.dlinks a{color:var(--me);text-decoration:none}.dlinks a:hover{text-decoration:underline}
.dopts{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.dopt{border:1px solid var(--line);background:var(--soft);color:var(--ink);border-radius:10px;padding:7px 12px;font:inherit;font-size:13px;cursor:pointer;text-align:left;max-width:100%}
.dopt:hover{border-color:var(--ink)}
.dopt small{display:block;color:var(--muted);font-size:11.5px;margin-top:1px}
.dopt.rec{background:var(--ink);color:var(--panel);border-color:var(--ink)}
.dopt.rec small{color:color-mix(in srgb,var(--panel) 75%,transparent)}
.dopt.rec::before{content:"\\2605  Recommended";display:block;font-size:10px;letter-spacing:.04em;text-transform:uppercase;opacity:.75;margin-bottom:1px}
.dopt:disabled{opacity:.5;cursor:default}
.dfoot{display:flex;gap:14px;align-items:center;margin-top:8px;font-size:12px}
.dfoot button{border:0;background:none;color:var(--muted);font:inherit;font-size:12px;cursor:pointer;padding:0}
.dfoot button:hover{color:var(--ink)}
.dnote{width:100%;margin-top:8px;min-height:36px;border:1px solid var(--line);border-radius:10px;padding:7px 10px;font:inherit;font-size:13px;background:var(--bg);color:var(--ink);resize:vertical;display:none}
.dnote.on{display:block}
.dcard.task{border-left-style:dashed}
.dmeta .todo{background:color-mix(in srgb,var(--warn) 16%,var(--panel));color:var(--warn);font-weight:600}
.dfollow{font-size:12px;color:var(--muted);margin-top:6px}
.dopt.ok{background:var(--ok);color:#fff;border-color:var(--ok);font-weight:600}
.dopt.ok:hover{filter:brightness(1.08)}
.dopt.skip{background:none}
.dq-empty{background:var(--panel);border:1px dashed var(--line);border-radius:12px;padding:12px 14px;color:var(--muted);font-size:13px}
.dq-sub{margin-top:14px}
.dq-sub summary{cursor:pointer;color:var(--muted);font-size:12.5px;user-select:none}
.dq-row{display:flex;gap:8px;align-items:baseline;font-size:12.5px;padding:5px 2px;border-bottom:1px solid var(--line)}
.dq-row:last-child{border-bottom:0}
.dq-row .st{flex:none;font-size:11px;padding:1px 7px;border-radius:99px;background:var(--soft);color:var(--muted)}
.dq-row .st.done{background:color-mix(in srgb,var(--ok) 15%,var(--panel));color:var(--ok)}
.dq-row .st.wait{background:color-mix(in srgb,var(--warn) 15%,var(--panel));color:var(--warn)}
.dq-row .t{min-width:0;flex:1}
.dq-row .t b{font-weight:600}
.dq-row .m{color:var(--muted);flex:none}
/* Claude usage */
.usage{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px;box-shadow:var(--shadow);margin-bottom:26px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr);gap:22px}
.usage h4{margin:0 0 10px;font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.usage h4 .sp{margin-left:auto;display:flex;gap:6px;align-items:center;font-weight:400;color:var(--muted);font-size:12px}
.lim{margin-bottom:12px}
.lim .t{display:flex;gap:8px;font-size:13px}.lim .t span{margin-left:auto;color:var(--muted)}.lim .t b{min-width:36px;text-align:right}
.bar{height:6px;border-radius:4px;background:var(--soft);margin-top:5px;overflow:hidden}
.bar i{display:block;height:100%;border-radius:4px}
.stack{display:flex;height:10px;border-radius:5px;overflow:hidden;background:var(--soft);margin:2px 0 10px}
.stack i{height:100%}
.tabs{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.tabs button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:12px;padding:3px 9px;cursor:pointer}
.tabs button.on{background:var(--soft);color:var(--ink);font-weight:600}
.brk{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.brk .row{display:flex;align-items:center;gap:7px;font-size:12.5px;padding:2px 0}
.brk .row i{width:9px;height:9px;border-radius:3px;flex:none}
.brk .row b{margin-left:auto;font-weight:600}
.brk h5{margin:0 0 4px;font-size:11.5px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.05em}
.note{color:var(--muted);font-size:11.5px;margin-top:8px}
@media (max-width:1100px){.usage{grid-template-columns:1fr}}
@media (max-width:560px){.brk{grid-template-columns:1fr}}
/* bots */
.group{margin-bottom:22px}
.group h3{font-size:13px;margin:0 0 10px;display:flex;align-items:center;gap:8px}
.group h3 i{width:9px;height:9px;border-radius:50%}
.bots{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}
.bot{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:13px;display:flex;gap:12px;box-shadow:var(--shadow);position:relative;overflow:hidden;transition:opacity .4s}
.bot .ava{width:46px;height:46px}
.bot .ava svg{width:30px;height:30px}
.bot .nm{font-weight:650}
.bot .lb{color:var(--muted);font-size:11.5px}
.bot .doing{font-size:12.5px;margin-top:6px;color:var(--ink);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.bot .meta{display:flex;gap:10px;margin-top:6px;color:var(--muted);font-size:11.5px;flex-wrap:wrap}
.badge{position:absolute;top:10px;right:10px;font-size:10.5px;padding:2px 8px;border-radius:99px;background:var(--soft);color:var(--muted);font-weight:600;letter-spacing:.02em}
.working .badge{background:color-mix(in srgb,var(--ok) 15%,var(--panel));color:var(--ok)}
.paused .badge,.throttled .badge,.account_paused .badge{background:color-mix(in srgb,var(--warn) 15%,var(--panel));color:var(--warn)}
.working .ava::before{content:"";position:absolute;inset:-4px;border-radius:50%;background:conic-gradient(var(--c) 0 25%,transparent 25% 50%,var(--c) 50% 75%,transparent 75%);animation:spin 2.4s linear infinite;z-index:0;-webkit-mask:radial-gradient(circle,transparent 58%,#000 60%);mask:radial-gradient(circle,transparent 58%,#000 60%)}
.working .ava svg{position:relative;z-index:1}
.working .eye{animation:blink 3.2s infinite}
.working::after{content:"";position:absolute;left:0;bottom:0;height:3px;width:40%;background:linear-gradient(90deg,transparent,var(--c),transparent);animation:scan 1.8s ease-in-out infinite}
.recent .ava{opacity:.9}
.finished .badge{background:color-mix(in srgb,var(--me) 14%,var(--panel));color:var(--me)}
.finished .ava{opacity:.85}
.idle .ava,.account_paused .ava{filter:grayscale(1);opacity:.55}
.idle .zzz,.account_paused .zzz{display:block}
.zzz{display:none;position:absolute;left:44px;top:6px;font-size:11px;color:var(--muted);font-weight:700}
.zzz b{position:absolute;animation:float 3s ease-in infinite;opacity:0}
.zzz b:nth-child(2){animation-delay:1s;left:6px}.zzz b:nth-child(3){animation-delay:2s;left:12px}
.account_paused{opacity:.75}
.empty{color:var(--muted);font-size:13px;padding:10px 0}
/* chat */
.chat{border-left:1px solid var(--line);background:var(--panel);display:flex;flex-direction:column;min-height:0}
.chat-head{padding:14px 16px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:10px}
.chat-head b{font-size:15px}
.chat-head .people{margin-left:auto;display:flex}
.chat-head .people .ava{width:26px;height:26px;font-size:10px;margin-left:-6px;border:2px solid var(--panel)}
.chat-head .people .ava svg{width:14px;height:14px}
.msgs{flex:1;overflow:auto;padding:14px 14px 4px;display:flex;flex-direction:column;gap:12px}
.msg{display:flex;gap:9px;align-items:flex-start;animation:pop .35s ease}
.msg .ava{width:30px;height:30px;font-size:11px}
.msg .ava svg{width:16px;height:16px}
.msg .bub{background:var(--soft);border-radius:4px 14px 14px 14px;padding:8px 11px;max-width:88%;min-width:0}
.msg.me{flex-direction:row-reverse}
.msg.me .bub{background:var(--me);color:#fff;border-radius:14px 4px 14px 14px}
.msg.system .bub{background:transparent;border:1px dashed var(--line);color:var(--muted);font-size:12.5px}
.msg .hd{font-size:11.5px;color:var(--muted);margin-bottom:3px}
.msg.me .hd{color:rgba(255,255,255,.8);text-align:right}
.msg .hd b{color:var(--ink);font-weight:650}
.msg.me .hd b{color:#fff}
.msg .tx{white-space:pre-wrap;word-wrap:break-word;font-size:13.5px}
.msg .tx code{font:12px ui-monospace,Consolas,monospace;background:rgba(127,127,127,.15);padding:1px 4px;border-radius:4px}
.msg .tx pre{font:11.5px ui-monospace,Consolas,monospace;background:rgba(127,127,127,.12);padding:6px 8px;border-radius:6px;overflow:auto;margin:4px 0;white-space:pre-wrap}
.hubline{font-size:12px;background:rgba(127,127,127,.12);border-radius:8px;padding:5px 8px;margin:4px 0}
.msg .dl{margin-top:5px;display:flex;gap:6px;flex-wrap:wrap}
.msg .dl span{font-size:10.5px;padding:1px 7px;border-radius:99px;background:rgba(127,127,127,.14)}
.msg.me .dl span{background:rgba(255,255,255,.2)}
.typing{padding:4px 16px 8px;font-size:12px;color:var(--muted);height:22px}
form.compose{border-top:1px solid var(--line);padding:10px 12px 12px;display:flex;flex-direction:column;gap:8px}
.chips{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.chips small{color:var(--muted);font-size:11.5px;margin-right:2px}
.chip{border:1px solid var(--line);background:transparent;color:var(--ink);border-radius:99px;padding:3px 10px;font:inherit;font-size:12px;cursor:pointer}
.chip.on{background:var(--ink);color:var(--panel);border-color:var(--ink)}
.chip .q{color:var(--warn);font-size:10.5px;margin-left:3px}
.row{display:flex;gap:8px;align-items:flex-end}
textarea{flex:1;resize:none;min-height:42px;max-height:160px;border:1px solid var(--line);border-radius:12px;padding:10px 12px;font:inherit;background:var(--bg);color:var(--ink);outline:none}
textarea:focus{border-color:var(--muted)}
.send{background:var(--ink);color:var(--panel);border:0;border-radius:12px;width:42px;height:42px;cursor:pointer;display:grid;place-items:center}
.send:disabled{opacity:.4;cursor:default}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes ping{0%{transform:scale(.6);opacity:.8}100%{transform:scale(1.8);opacity:0}}
@keyframes bounce{0%,80%,100%{transform:translateY(0);opacity:.5}40%{transform:translateY(-4px);opacity:1}}
@keyframes blink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}
@keyframes scan{0%{left:-40%}100%{left:100%}}
@keyframes float{0%{transform:translate(0,6px);opacity:0}30%{opacity:1}100%{transform:translate(6px,-14px);opacity:0}}
@keyframes pop{from{transform:translateY(6px);opacity:0}to{transform:none;opacity:1}}
@keyframes flash{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--claude) 50%,transparent)}100%{box-shadow:0 0 0 14px transparent}}
.eye{transform-box:fill-box;transform-origin:center}
@media (max-width:900px){.wrap{grid-template-columns:1fr;height:auto}.chat{border-left:0;border-top:1px solid var(--line);height:80vh}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
</head>
<body>
<header>
  <div class="logo"><i></i>Agents Hub <span style="color:var(--muted);font-weight:400">· Mission Control</span></div>
  <nav>
    <a href="/overview">Overview</a><a href="/tickets">Tickets</a><a href="/usage">Usage</a><a href="/reviews">Reviews</a><a href="/quality">Quality</a>
    <a href="/directives">Directives</a><a href="/memory">Memory</a><a href="/agents">Agents</a>
  </nav>
</header>
<div class="wrap">
  <section class="left">
    <div id="decisions" class="dq"></div>
    <div id="offline" class="offline">The Agents Hub isn't responding, so this page is out of date and messages can't be sent. Start it again with the Agents Hub icon on your desktop.</div>
    <div class="sec"><h2>Orchestrators</h2></div>
    <div id="orchs" class="orchs"></div>
    <div id="gpanels" class="gpanels"></div>
    <div id="ondemand" class="ondemand"></div>
    <div id="alerts" class="alerts"></div>
    <div class="sec toggle" id="usagehead" title="Show or hide Claude usage"><h2>Claude usage</h2><span id="usagesum">Your plan limits, and where your Claude Code use goes</span></div>
    <div id="usage" class="usage" style="display:none"></div>
    <div class="sec"><h2>Your bots</h2><span id="botsum"></span></div>
    <div id="bots"></div>
  </section>
  <aside class="chat">
    <div class="chat-head"><b>Chat</b><span style="color:var(--muted);font-size:12px">You, Claude, the Grok orchestrators and the other agents</span><div class="people" id="people"></div></div>
    <div id="msgs" class="msgs"></div>
    <div id="typing" class="typing"></div>
    <form class="compose" id="compose">
      <div class="chips" id="chips"></div>
      <div class="chips" id="modelrow" style="display:none"><small>Claude model</small><select id="model" class="chip" style="padding:3px 8px"></select><small>effort</small><select id="effort" class="chip" style="padding:3px 8px"></select><small id="modelhint"></small></div>
      <div class="row">
        <textarea id="text" rows="1" placeholder="Write to Claude and the Grok orchestrators… (Enter to send, Shift+Enter for a new line)"></textarea>
        <button class="send" id="send" type="submit" title="Send"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
      </div>
    </form>
  </aside>
</div>
<script>
const COLORS = { claude: "var(--claude)", "${OWNER}": "var(--me)" };
const GROK_COLORS = ["var(--grok1)", "var(--grok2)", "#b45309", "#7c3aed"];
let live = null, lastChatKey = "", selected = new Set(["all"]), sending = false;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const linkify = (s) => s.replace(/\\b(BOT|BOTDEV)-(\\d+)\\b/g, '<a href="/tickets/$1-$2">$1-$2</a>');
// A hub block (usage, claim, ack…) becomes a one-line summary instead of raw JSON.
function hubSummary(raw) {
  let items;
  try { items = JSON.parse(raw); } catch { return "<pre>" + esc(raw) + "</pre>"; }
  const out = (Array.isArray(items) ? items : [items]).map((b) => {
    if (b.type === "account_usage") return "📊 Weekly quota " + (b.weekly_used_pct != null ? b.weekly_used_pct + "%" : "–") +
      (b.resets_at ? " · resets " + when(b.resets_at) : "") + (b.on_demand_usd ? " · on-demand $" + Number(b.on_demand_usd).toFixed(2) : "");
    if (b.type === "usage") return "📊 " + (b.agent ? esc(b.agent) + ": " : "") + [b.share_pct != null ? b.share_pct + "% of weekly quota" + (b.day ? " on " + esc(b.day) : "") : null,
      b.total_tokens != null ? Number(b.total_tokens).toLocaleString("en") + " tokens" : null, b.items_done != null ? b.items_done + " items" : null].filter(Boolean).join(" · ");
    if (b.type === "claim") return "🔒 Claimed " + (b.entities || []).length + " entit" + ((b.entities || []).length === 1 ? "y" : "ies");
    if (b.type === "ack") return "✓ Acknowledged directive #" + esc(b.directive);
    if (b.type === "remember") return "🧠 Saved to memory: " + esc(b.key);
    return "hub: " + esc(b.type || "block");
  });
  return '<div class="hubline">' + out.join("<br>") + "</div>";
}
function md(s) {
  const blocks = [];
  s = String(s ?? "").replace(/\`\`\`hub\\s*\\n([\\s\\S]*?)\`\`\`/g, (_, c) => { blocks.push(hubSummary(c)); return "\u0000" + (blocks.length - 1) + "\u0000"; });
  let h = esc(s);
  h = h.replace(/\`\`\`(?:json)?\\n?([\\s\\S]*?)\`\`\`/g, (_, c) => "<pre>" + c + "</pre>");
  h = h.replace(/\`([^\`]+)\`/g, "<code>$1</code>").replace(/\\*\\*([^*]+)\\*\\*/g, "<b>$1</b>");
  return linkify(h).replace(/\u0000(\\d+)\u0000/g, (_, i) => blocks[Number(i)]);
}
function ago(t) {
  if (!t) return "never";
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  if (s < 60) return "just now"; if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago"; return Math.round(s / 86400) + "d ago";
}
const when = (t) => new Date(t).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function grokColor(id) {
  const i = (live?.orchestrators || []).filter((o) => o.id !== "claude").findIndex((o) => o.id === id);
  return GROK_COLORS[Math.max(0, i)];
}
function colorOf(id) { return COLORS[id] || grokColor(id); }
function nameOf(id) { if (id === "${OWNER}") return "You"; return (live?.orchestrators || []).find((o) => o.id === id)?.name || id; }

const claudeSvg = '<svg viewBox="0 0 24 24" fill="#fff"><path d="M12 2l1.6 7.1L20.5 6l-5 5.3L22 12l-6.5.7 5 5.3-6.9-3.1L12 22l-1.6-7.1L3.5 18l5-5.3L2 12l6.5-.7-5-5.3 6.9 3.1z"/></svg>';
function robot(color) {
  return '<svg viewBox="0 0 32 32"><line x1="16" y1="3" x2="16" y2="7" stroke="' + color + '" stroke-width="2"/><circle cx="16" cy="3" r="2" fill="' + color + '"/>' +
    '<rect x="5" y="7" width="22" height="18" rx="6" fill="' + color + '"/><rect x="8" y="11" width="16" height="9" rx="4" fill="#fff" opacity=".95"/>' +
    '<rect class="eye" x="11" y="13.5" width="3" height="4" rx="1.5" fill="' + color + '"/><rect class="eye" x="18" y="13.5" width="3" height="4" rx="1.5" fill="' + color + '"/>' +
    '<rect x="2.5" y="13" width="2.5" height="6" rx="1.2" fill="' + color + '"/><rect x="27" y="13" width="2.5" height="6" rx="1.2" fill="' + color + '"/></svg>';
}
function avatar(id, size) {
  const c = colorOf(id);
  if (id === "claude") return '<div class="ava" style="background:' + c + '">' + claudeSvg + "</div>";
  if (id === "${OWNER}") return '<div class="ava" style="background:' + c + '">${OWNER.charAt(0).toUpperCase()}</div>';
  const label = nameOf(id).replace(/^Grok */, "G");
  // Longer labels ("G4.7", "Neon") get a smaller font so they stay inside the circle, also in the small chat avatars.
  const fit = label.length > 2 ? "font-size:" + (label.length > 3 ? 0.62 : 0.75) + "em;letter-spacing:-.02em;" : "";
  return '<div class="ava" style="background:#111;' + fit + "box-shadow:inset 0 0 0 3px " + c + '">' + esc(label) + "</div>";
}
function ring(pct, color, caption) {
  const r = 20, C = 2 * Math.PI * r, v = Math.max(0, Math.min(100, pct ?? 0));
  const shown = pct == null ? "–" : pct > 0 && pct < 10 ? (Math.round(pct * 10) / 10) + "%" : Math.round(v) + "%";
  return '<div class="ringw"><div class="ring"><svg width="50" height="50"><circle cx="25" cy="25" r="' + r + '" fill="none" stroke="var(--line)" stroke-width="5"/>' +
    '<circle cx="25" cy="25" r="' + r + '" fill="none" stroke="' + (v >= 100 ? "var(--bad)" : v >= 80 ? "var(--warn)" : color) + '" stroke-width="5" stroke-linecap="round" stroke-dasharray="' + (C * v / 100) + " " + C + '"/></svg>' +
    '<div class="v">' + shown + "</div></div>" + (caption ? '<div class="cap">' + esc(caption) + "</div>" : "") + "</div>";
}
/** One orchestrator card: header (avatar, name, role, rings), status, detail lines, then the buttons in one row. */
function card(c) {
  return '<div class="orch"><div class="head"><div class="avw">' + c.ava + '<i class="dot ' + esc(c.dot || "") + '"></i></div>' +
    '<div class="who"><div class="n">' + esc(c.name) + (c.tag ? ' <span class="tag">' + esc(c.tag) + "</span>" : "") + "</div>" +
    '<div class="r">' + (c.roleHtml ? c.role : esc(c.role)) + "</div></div>" +
    '<div class="rings">' + (c.rings || []).join("") + "</div></div>" +
    '<div class="st">' + (c.status || "") + "</div>" +
    ((c.lines || []).filter(Boolean).length ? '<div class="lines">' + c.lines.filter(Boolean).map((l) => "<div>" + l + "</div>").join("") + "</div>" : "") +
    (c.extra || "") +
    ((c.actions || []).length ? '<div class="acts">' + c.actions.join("") + "</div>" : "") + "</div>";
}

function deliveryLine(dc) {
  if (!dc) return "";
  if (!dc.enabled) return "<br>Delivery checks: off";
  let s = "<br>Delivery checks (Opus 5.5): " + (dc.today || 0) + " today";
  if (dc.running) s += ' · <b style="color:var(--claude)">checking ' + esc(dc.running.ticket) + "</b>";
  if (dc.queue && dc.queue.length) s += " · " + dc.queue.length + " waiting";
  if (dc.waiting) s += ' · <span style="color:var(--warn)">' + esc(dc.waiting) + "</span>";
  if (!dc.running && dc.last) s += " · last " + esc(dc.last.ticket) + (dc.last.ok ? " ✓" : ' <span style="color:var(--bad)">failed</span>');
  return s;
}

let openBilling = new Set();
try { openBilling = new Set(JSON.parse(localStorage.getItem("hub:billing") || "[]")); } catch (e) {}
const BOT_COLORS = ["#2f7cf6", "#f59e0b", "#14b8a6", "#a855f7", "#ec4899", "#22c55e", "#f97316", "#a16207", "#64748b"];
const dash = (v, suf) => (v == null ? "—" : v + (suf || ""));
function grokPanel(o) {
  const u = o.usage_panel;
  const colorOf = {};
  (u.bots || []).forEach((b, i) => { colorOf[b.bot_id] = BOT_COLORS[i % BOT_COLORS.length]; });
  (u.days || []).forEach((d) => d.bots.forEach((b) => { if (!colorOf[b.bot_id]) colorOf[b.bot_id] = BOT_COLORS[Object.keys(colorOf).length % BOT_COLORS.length]; }));
  const fmtDay = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const period = fmtDay(u.period_start) + " – " + (u.resets_at ? new Date(u.resets_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "—");
  const total = u.weekly_used_pct;
  // One bar = the whole weekly limit (0–100%): each bot's segment is the points of the limit it used.
  const used = total == null ? null : Math.round(total * 10) / 10;
  const other = used == null ? 0 : Math.max(0, used - (u.bots || []).reduce((x, b) => x + b.share_pct, 0));
  const stack = '<div class="limbar" title="Weekly limit: ' + dash(used, "% used") + '">' +
      (u.bots || []).map((b) => '<i style="width:' + Math.min(100, b.share_pct) + "%;background:" + colorOf[b.bot_id] + '" title="' + esc(b.display) + ": " + b.share_pct + '% of the limit"></i>').join("") +
      (other > 0.5 ? '<i style="width:' + other + '%;background:#9b9a92" title="Not split by bot: ' + Math.round(other * 10) / 10 + '%"></i>' : "") + "</div>" +
    '<div class="limscale"><span>0%</span><span><b style="color:var(--ink)">' + dash(used, "%") + " used</b>" + (used != null ? " · " + Math.round((100 - used) * 10) / 10 + "% left" : "") + "</span><span>100% weekly limit</span></div>";
  const rows = (u.bots || []).length ? '<div class="botrows">' + u.bots.map((b) =>
      '<div class="nm" title="' + esc(b.bot_id) + '"><i style="background:' + colorOf[b.bot_id] + '"></i>' + esc(b.display) + "</div>" +
      '<div class="bar"><i style="width:' + (Math.min(100, (b.share_pct / Math.max(...u.bots.map((x) => x.share_pct), 0.1)) * 100)) + "%;background:" + colorOf[b.bot_id] + '"></i></div>' +
      '<div class="v">' + b.share_pct + "%</div>").join("") + "</div>" +
      (u.bots_source === "days" ? '<div class="note">Per-bot split summed from the daily reports (no weekly per-bot report yet).</div>' : "")
    : '<div class="note">No per-bot report for this period yet.</div>';
  // Daily chart: one column per day of the period, stacked by bot.
  const start = new Date(u.period_start + "T00:00:00Z");
  const dayList = [];
  for (let i = 0; i < 8; i++) { const d = new Date(start.getTime() + i * 86400e3); dayList.push(d.toISOString().slice(0, 10)); }
  const byDay = Object.fromEntries((u.days || []).map((d) => [d.day, d]));
  const max = Math.max(10, ...(u.days || []).map((d) => d.total));
  const chart = '<div class="days">' + dayList.map((d) => {
    const e = byDay[d];
    return '<div class="d" title="' + fmtDay(d) + (e ? ": " + Math.round(e.total * 10) / 10 + "%" : ": no report") + '"><div class="col" style="height:' + (e ? (e.total / max) * 100 : 0) + '%">' +
      (e ? e.bots.map((b) => '<i style="flex:' + b.share_pct + ";background:" + colorOf[b.bot_id] + ";height:" + (b.share_pct / e.total) * 100 + '%"></i>').join("") : "") + "</div></div>";
  }).join("") + '</div><div class="dl2">' + dayList.map((d) => "<span>" + fmtDay(d) + "</span>").join("") + "</div>";
  const od = '<div class="row" style="font-size:13px;margin-top:14px"><b style="margin:0 6px 0 0;font-weight:600">On-demand usage</b>' +
    (u.on_demand_resets_at ? '<span style="color:var(--muted)">resets ' + new Date(u.on_demand_resets_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + "</span>" : "") +
    "<b>" + (u.on_demand_usd == null ? "—" : "$" + Number(u.on_demand_usd).toFixed(2)) + "</b></div>";
  return '<div class="gpanel"><h4>' + esc(o.name) + " · Usage &amp; Billing <small>" + dash(total, "%") + " of the weekly limit · " + period +
      (u.resets_at ? " · resets " + when(u.resets_at) : "") + "</small></h4>" +
    '<div class="meta">As of <span class="' + (u.stale ? "stale" : "") + '">' + when(u.as_of) + (u.stale ? " (older than 6 h)" : "") + "</span>" +
      (u.source && u.source.url ? ' · <a href="' + esc(u.source.url) + '" target="_blank" rel="noopener">source comment</a>' : u.source ? " · " + esc(u.source.ticket) : "") +
      " · reported by " + esc(o.name) + ", the hub can’t read Grok’s page directly</div>" +
    stack + (u.bots_note ? '<div class="note" style="margin-bottom:10px">' + esc(u.bots_note) + "</div>" : "") + rows + '<h5 style="margin:6px 0;font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em">Per day</h5>' +
    ((u.days || []).length ? chart + (u.days_note ? '<div class="note">' + esc(u.days_note) + "</div>" : "") : '<div class="note">' + esc(u.days_note || "No daily per-bot report for this period yet.") + "</div>") + od + "</div>";
}

function renderOrchs() {
  const el = document.getElementById("orchs");
  // Don't rebuild the cards while a menu on them is open (it would close under the cursor).
  if (document.activeElement && document.activeElement.tagName === "SELECT" && el.contains(document.activeElement)) return;
  // Cursor agents (Neon, Grok 4.7) are chat participants but not orchestrators: their card is under "Other agents".
  const cards = live.orchestrators.filter((o) => o.id === "claude" || o.transport === "linear").map((o) => {
    if (o.id === "claude") {
      const sel = (id, list, cur) => '<select class="chip" id="' + id + '">' + list.map((m) => '<option value="' + esc(m.id) + '"' + (m.id === cur ? " selected" : "") + ">" + esc(m.label) + "</option>").join("") + "</select>";
      const sb = o.standby;
      const sbOn = sb && sb.active && o.state !== "paused";
      const st = sbOn ? '<b style="color:var(--warn)">' + (sb.out ? "Out of usage" : "Standby on") + "</b> · " + esc(sb.label) + " answers for Claude" + (sb.out ? " until " + esc(new Date(sb.out.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) : "")
        : o.state === "thinking" ? 'Writing<span class="thinkdots"><b></b><b></b><b></b></span>' : o.state === "paused" ? '<b style="color:var(--warn)">Paused</b> · no automatic replies, review or checks' : o.state === "online" ? "Online · answers you and the Groks" : "Offline";
      const sbPick = sb ? '<div class="pick" title="Who answers for Claude when Claude has no usage left. Auto: ' + esc(sb.label) + ' only while Claude is out; On: always; Off: never."><span>Standby</span>' +
        sel("standbymode", [{ id: "auto", label: sb.label + " · auto" }, { id: "on", label: sb.label + " · on now" }, { id: "off", label: "Off" }], sb.mode) + "</div>" : "";
      const L = o.limits || {};
      const modelName = (id) => (live.models || []).find((m) => m.id === id)?.label || id || "–";
      return card({
        ava: avatar("claude"), dot: o.state, name: "Claude", tag: modelName(o.model) + (o.effort ? " · " + o.effort : ""), role: o.role, status: st,
        rings: [ring(L.five_hour?.used_pct, "var(--claude)", "5-hour"), ring(L.seven_day?.used_pct, "var(--claude)", "weekly")],
        lines: ["Chat replies today: <b>" + (o.chat_replies_today || 0) + "</b>" + deliveryLine(o.delivery_checks).replace("<br>", " · ")],
        extra: '<div class="pick" title="Model and effort Claude uses when a Grok tags @claude"><span>Replies to Groks</span>' + sel("grokmodel", live.models || [], o.grok_reply?.model) + sel("grokeffort", live.efforts || [], o.grok_reply?.effort) + "</div>" + sbPick,
        actions: ['<button class="btn" id="claudepause" data-paused="' + (o.state === "paused") + '" title="Stop or restart the automatic work of Claude (chat replies, scheduled review, checks) to save usage">' + (o.state === "paused" ? "Resume" : "Pause") + "</button>"],
      });
    }
    const q = o.quota;
    const state = o.state === "paused" ? '<b style="color:var(--warn)">Paused</b>' + (o.queued ? " · " + o.queued + " queued" : "") : o.state === "offline" ? "No channel ticket yet" :
      o.state === "online" ? "Active " + ago(o.last_message_at) : o.last_message_at ? "Last message " + ago(o.last_message_at) : "Waiting for first message";
    const lines = (o.channel_ticket ? ['Channel <a href="/tickets/' + esc(o.channel_ticket) + '">' + esc(o.channel_ticket) + "</a>"] : []).concat(q ? [
      'Reported <span class="' + (q.stale ? "stale" : "") + '" title="When Grok last reported its usage' + (q.stale ? " (more than 6 hours ago)" : "") + '">' + when(q.reported_at) + "</span>",
      q.on_demand_usd ? 'On-demand <b style="color:var(--warn)">$' + q.on_demand_usd.toFixed(2) + "</b>" : null,
    ] : ["No usage report yet"]);
    const actions = [];
    if (o.channel_ticket) {
      actions.push('<button class="btn" data-acc="' + esc(o.id) + '" data-deliver="' + (!o.deliver) + '">' + (o.deliver ? "Pause" : "Resume") + "</button>");
      if (o.deliver) actions.push('<button class="btn" data-usage="' + esc(o.id) + '" title="Ask ' + esc(o.name) + ' for its current usage">Ask usage</button>');
    }
    if (o.usage_panel) actions.push('<button class="btn" title="Usage &amp; Billing: per-bot shares, per day, on-demand" data-ubill="' + esc(o.id) + '">' + (openBilling.has(o.id) ? "Usage ▴" : "Usage ▾") + "</button>");
    return card({
      ava: avatar(o.id), dot: o.state, name: o.name, role: "Grok orchestrator · " + o.id.split("@")[0],
      status: state, rings: [ring(q?.weekly_used_pct, grokColor(o.id), "weekly")], lines, actions,
    });
  });
  // Cursor: one card for both Cloud Agents (Neon, Grok 4.7) with the % used of each plan pool.
  const cu = live.cursor;
  if (cu) {
    const fmt = (d) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    const lines = cu.pools.map((p) => "<b>" + esc(p.label) + "</b> (" + esc(p.bots.join(", ")) + ") $" + p.cost_usd.toFixed(2) + (p.size_usd ? " of ~$" + Math.round(p.size_usd) : ' · <span style="color:var(--warn)">not calibrated</span>'));
    lines.push("Cycle " + fmt(cu.cycle_start) + " – " + fmt(cu.cycle_end) + " · from " + (cu.source === "admin" ? "Admin API (all your Cursor use)" : "Cloud Agents runs only"));
    if (cu.admin && !cu.admin.ok) lines.push('<span style="color:var(--warn)" title="' + esc(cu.admin.error || "") + '">Admin key: ' + esc(/read:[*]/.test(cu.admin.error || "") ? "needs the read:* scope" : cu.admin.error || "not working") + "</span>");
    if (cu.admin && cu.admin.ok && cu.admin.on_demand_usd) lines.push('On-demand <b style="color:var(--warn)">$' + cu.admin.on_demand_usd.toFixed(2) + "</b>");
    const actions = cu.bots.map((b) => '<button class="btn" data-acc="' + esc(b.id) + '" data-deliver="' + (!b.deliver) + '" title="' + (b.deliver ? "Stop hub chat messages to " : "Send queued messages to ") + esc(b.display) + '">' + (b.deliver ? "Pause " : "Resume ") + esc(b.label) + "</button>");
    actions.push('<button class="btn" id="calibrate" title="Type the % used that Cursor shows for a pool: the hub works out the pool size">Calibrate %</button>');
    const active = cu.bots.filter((b) => b.agent && b.agent.status === "ACTIVE").map((b) => b.label);
    card.cursor = card({
      ava: '<div class="ava" style="background:#111;box-shadow:inset 0 0 0 3px #0891b2">C</div>', dot: active.length ? "online" : "idle", name: "Cursor",
      role: "Cloud Agents · " + cu.bots.map((b) => b.label).join(", "),
      status: active.length ? "Working: " + esc(active.join(", ")) : cu.bots.some((b) => !b.deliver) ? '<b style="color:var(--warn)">Paused: ' + esc(cu.bots.filter((b) => !b.deliver).map((b) => b.label).join(", ")) + "</b>" : "Idle",
      rings: cu.pools.map((p) => ring(p.pct, "#0891b2", p.key === "other" ? "other" : "cursor")), lines, actions,
    });
    cards.push(card.cursor);
  }
  // Dot GPT: ChatGPT Dots (gpt-* labels) work through Linear only. ChatGPT has no API: the hub can't wake them or read
  // their usage, so the card shows their Linear activity, the items they report and a pause that holds directives.
  const dots = live.bots.filter((b) => b.kind === "gpt" || /^gpt-/.test(b.label));
  {
    const working = dots.filter((b) => b.state === "working");
    const paused = dots.filter((b) => b.status === "paused");
    const last = dots.map((b) => b.last).filter(Boolean).sort((a, b) => new Date(b.ts) - new Date(a.ts))[0];
    const items = dots.reduce((n, b) => n + (b.items_today || 0), 0);
    const claims = dots.reduce((n, b) => n + (b.open_claims || 0), 0);
    const dotCh = live.orchestrators.find((o) => o.transport === "linear-bot");
    const chLine = dotCh && dotCh.channel_ticket ? 'Chat channel <a href="/tickets/' + esc(dotCh.channel_ticket) + '">' + esc(dotCh.channel_ticket) + "</a>" + (dotCh.deliver ? "" : ' · <b style="color:var(--warn)">chat paused</b>') : null;
    const lines = dots.length ? [
      "Label " + dots.map((b) => "<b>" + esc(b.label) + "</b>").join(", "),
      chLine,
      last ? "Last: " + (last.ticket ? '<a href="/tickets/' + esc(last.ticket) + '">' + esc(last.ticket) + "</a> · " : "") + esc(last.text) + " · " + ago(last.ts) : null,
      "Items today <b>" + items + "</b>" + (claims ? " · " + claims + " claimed" : ""),
      '<span style="color:var(--muted)">Usage: not exposed by ChatGPT (items only) · reached via Linear</span>',
    ] : [chLine,'<span style="color:var(--muted)">Appears with its first Linear comment (<b>Bot ID: gpt-…</b>).</span>',
      '<span style="color:var(--muted)">Usage: not exposed by ChatGPT (items only) · reached via Linear</span>'];
    const actions = dots.map((b) => '<button class="btn" data-agent="' + esc(b.name) + '" data-status="' + (b.status === "paused" ? "active" : "paused") +
      '" title="' + (b.status === "paused" ? "Resume: deliver held directives to " : "Pause: hold directives to ") + esc(b.display) + '">' + (b.status === "paused" ? "Resume" : "Pause") + (dots.length > 1 ? " " + esc(b.display) : "") + "</button>");
    cards.push(card({
      ava: '<div class="ava" style="background:#111;font-size:.75em;box-shadow:inset 0 0 0 3px #10a37f">Dot</div>', dot: working.length ? "online" : "idle", name: "Dot GPT",
      role: "ChatGPT Dot · Linear only",
      status: paused.length ? '<b style="color:var(--warn)">Paused</b>' : working.length ? "Working" : dots.length ? "Idle" : "Waiting for first comment",
      lines, actions,
    }));
  }
  // Linear app agents: shared with colleagues, so the card shows only the owner's tickets and chat, and Pause
  // only holds hub messages (it never stops the agent itself).
  for (const o of live.orchestrators.filter((x) => x.transport === "linear-app")) {
    const b = live.bots.find((x) => x.name === o.id);
    const last = b && b.last;
    cards.push(card({
      ava: '<div class="ava" style="background:#111;box-shadow:inset 0 0 0 3px #7c3aed">' + esc(o.name.slice(0, 2)) + "</div>",
      dot: o.state === "online" || (b && b.state === "working") ? "online" : "idle", name: o.name, role: "Linear and Slack agent · shared with the team",
      status: !o.deliver ? '<b style="color:var(--warn)">Hub messages paused</b>' : b && b.state === "working" ? "Working" : "Idle",
      lines: [
        'Chat channel <a href="/tickets/' + esc(o.channel_ticket) + '">' + esc(o.channel_ticket) + "</a>",
        last ? "Last: " + (last.ticket ? '<a href="/tickets/' + esc(last.ticket) + '">' + esc(last.ticket) + "</a> · " : "") + esc(last.text) + " · " + ago(last.ts) : null,
        o.last_message_at ? "Last chat reply " + ago(o.last_message_at) : null,
        '<span style="color:var(--muted)">Work done in Slack threads does not show here</span>',
      ], actions: [],
    }));
  }
  el.innerHTML = cards.join("");
  el.querySelectorAll("button[data-agent]").forEach((b) => b.onclick = async () => {
    b.disabled = true;
    await fetch("/api/agents/" + encodeURIComponent(b.dataset.agent) + "/status", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: b.dataset.status }) });
    refresh();
  });
  // Usage & Billing panels go below the cards (full width), not inside the cards grid.
  document.getElementById("gpanels").innerHTML = live.orchestrators.filter((o) => openBilling.has(o.id) && o.usage_panel).map(grokPanel).join("");
  const gm = document.getElementById("grokmodel"), ge = document.getElementById("grokeffort");
  const saveGrok = async () => {
    await fetch("/api/claude/grok-reply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: gm.value, effort: ge.value }) }).catch(() => {});
    gm.blur(); ge.blur();
    await refresh();
  };
  if (gm) gm.onchange = saveGrok;
  const sm = document.getElementById("standbymode");
  if (sm) sm.onchange = async () => {
    if (sm.value === "on" && !confirm("Switch the standby on now? Every message for Claude goes to the standby bot (paid Cursor pool) until you set it back to auto or off.")) { await refresh(); return; }
    await fetch("/api/claude/standby", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: sm.value }) }).catch(() => {});
    sm.blur();
    await refresh();
  };
  if (ge) ge.onchange = saveGrok;
  const cal = document.getElementById("calibrate");
  if (cal) cal.onclick = async () => {
    for (const p of live.cursor.pools) {
      const v = prompt('"' + p.label + '" (' + p.bots.join(", ") + "): what % used does Cursor show now? Leave empty to skip.", p.pct != null ? String(p.pct) : "");
      if (!v) continue;
      const r = await fetch("/api/cursor/calibrate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: p.key, pct: v }) }).then((x) => x.json()).catch(() => ({ error: "network error" }));
      if (r.error) alert(p.label + ": " + r.error);
    }
    await refresh();
  };
  const cp = document.getElementById("claudepause");
  if (cp) cp.onclick = async () => {
    const pause = cp.dataset.paused !== "true";
    if (pause && !confirm("Pause Claude? It stops answering you and the Groks, and skips the scheduled review, until you resume it.")) return;
    cp.disabled = true;
    await fetch("/api/claude/pause", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused: pause }) }).catch(() => {});
    await refresh();
  };
  el.querySelectorAll("button[data-ubill]").forEach((b) => b.onclick = () => {
    const id = b.dataset.ubill;
    if (openBilling.has(id)) openBilling.delete(id); else openBilling.add(id);
    try { localStorage.setItem("hub:billing", JSON.stringify([...openBilling])); } catch (e) {}
    renderOrchs();
  });
  el.querySelectorAll("button[data-usage]").forEach((b) => b.onclick = async () => {
    b.disabled = true; b.textContent = "Asked…";
    await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: [b.dataset.usage],
      text: "Please post your current usage now, from the usage view only, as ONE \`\`\`hub block of JSON lines: " +
        '{"type":"account_usage","weekly_used_pct":<n>,"period_start":"YYYY-MM-DD","resets_at":"<ISO with offset>","on_demand_usd":<n or null>,"on_demand_resets_at":"YYYY-MM-DD","as_of":"<ISO with offset>"}, ' +
        'then one {"type":"usage","agent":"<Bot ID>","share_pct":<n>,"period":"week"} per bot (By Bot view), and one {"type":"usage","agent":"<Bot ID>","share_pct":<n>,"day":"YYYY-MM-DD"} per bot for today. Missing numbers: null, never estimated.' }) });
    refresh();
  });
  el.querySelectorAll("button[data-acc]").forEach((b) => b.onclick = async () => {
    b.disabled = true;
    await fetch("/api/channels/" + encodeURIComponent(b.dataset.acc), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deliver: b.dataset.deliver === "true" }) });
    refresh();
  });
  document.getElementById("alerts").innerHTML = (live.alerts || []).filter((a) => Date.now() - new Date(a.ts) < 6 * 3600e3)
    .map((a) => '<div class="alert">⚠ ' + md(a.text) + ' <span style="color:var(--muted)">· ' + ago(a.ts) + "</span></div>").join("");
}

const STATE_TEXT = { working: "working", finished: "finished ✓", recent: "active today", idle: "idle", paused: "paused", throttled: "over budget", account_paused: "account paused" };
function renderBots() {
  const groups = {};
  for (const b of live.bots) (groups[b.group || b.account || "claude"] ||= []).push(b);
  // Grok accounts in channel order (Grok1, Grok2…, not by email), then Claude workers, then "Other agents" (Cursor and
  // other non-Grok bots).
  const rankOf = (k) => { const i = live.orchestrators.findIndex((o) => o.id === k); return k === "other" ? 1e4 : k === "claude" ? 1e3 : i < 0 ? 999 : i; };
  const ordered = Object.keys(groups).sort((a, b) => rankOf(a) - rankOf(b));
  for (const k of ordered) { const g = groups[k]; delete groups[k]; groups[k] = g; }
  const working = live.bots.filter((b) => b.state === "working").length;
  document.getElementById("botsum").textContent = live.bots.length ? working + " working now · " + live.bots.length + " total" : "";
  const el = document.getElementById("bots");
  if (!live.bots.length) { el.innerHTML = '<div class="empty">No bots seen yet. They appear when they comment on Linear.</div>'; return; }
  el.innerHTML = Object.entries(groups).map(([acc, bots]) => {
    const o = live.orchestrators.find((x) => x.id === acc);
    const color = acc === "claude" ? "var(--claude)" : acc === "other" ? "#0891b2" : grokColor(acc);
    const title = o ? esc(o.name) + ' <span style="color:var(--muted);font-weight:400">· ' + esc(acc.split("@")[0]) + (o.deliver === false ? " · paused" : "") + "</span>"
      : acc === "other" ? 'Other agents <span style="color:var(--muted);font-weight:400">· Cursor</span>' : "Claude workers";
    return '<div class="group"><h3><i style="background:' + color + '"></i>' + title + '</h3><div class="bots">' + bots.map((b) => {
      const doing = b.last ? (b.state === "working" ? "Working on " : b.state === "finished" ? "Finished " : "Last: ") + (b.last.ticket ? '<a href="/tickets/' + esc(b.last.ticket) + '">' + esc(b.last.ticket) + "</a> · " : "") + esc(b.last.text) : "No activity yet";
      const meta = [b.last ? ago(b.last.ts) : null, b.items_today ? b.items_today + " items today" : null, b.share_today != null ? b.share_today + "% of weekly quota today" : null, b.cursor && b.cursor.tokens_today ? (b.cursor.tokens_today / 1e6).toFixed(1) + "M tokens · $" + b.cursor.cost_today.toFixed(2) + " today" : null, b.cursor && b.cursor.cost_month ? "$" + b.cursor.cost_month.toFixed(2) + " this Cursor cycle" : null, b.open_claims ? b.open_claims + " claimed" : null].filter(Boolean);
      return '<div class="bot ' + b.state + '" style="--c:' + color + '" title="' + esc(b.name) + '">' +
        '<div class="ava" style="background:transparent">' + robot(color) + '</div><div class="zzz"><b>z</b><b>z</b><b>z</b></div>' +
        '<div style="min-width:0;flex:1"><div class="nm">' + esc(b.display) + '</div><div class="lb">' + esc(b.label) + "</div>" +
        '<div class="doing">' + doing + '</div><div class="meta">' + meta.map(esc).join("<span>·</span>") + "</div></div>" +
        '<span class="badge">' + STATE_TEXT[b.state] + "</span></div>";
    }).join("") + "</div></div>";
  }).join("");
}

function renderChips() {
  const groks = live.orchestrators.filter((o) => o.id !== "claude");
  const opts = [["all", "Everyone"], ["claude", "Claude"], ...groks.map((g) => [g.id, g.name])];
  const el = document.getElementById("chips");
  el.innerHTML = "<small>To</small>" + opts.map(([id, n]) => {
    const g = groks.find((x) => x.id === id);
    // Cursor agents need no channel ticket: the hub reaches them through the Cloud Agents API.
    const reachable = g && (g.transport === "cursor" || g.channel_ticket);
    const q = g && (!g.deliver || !reachable) ? '<span class="q">' + (reachable ? "paused" : "no channel") + "</span>" : "";
    return '<button type="button" class="chip' + (selected.has(id) ? " on" : "") + '" data-id="' + esc(id) + '">' + esc(n) + q + "</button>";
  }).join("");
  el.querySelectorAll(".chip").forEach((c) => c.onclick = () => {
    const id = c.dataset.id;
    if (id === "all") selected = new Set(["all"]);
    else { selected.delete("all"); selected.has(id) ? selected.delete(id) : selected.add(id); if (!selected.size) selected.add("all"); }
    renderChips();
  });
  document.getElementById("people").innerHTML = ["${OWNER}", "claude", ...groks.map((g) => g.id)].map((id) => avatar(id)).join("");
  renderModel();
}

function chosenModel() {
  let v = null;
  try { v = localStorage.getItem("hub:model:v2"); } catch {}
  const models = live?.models || [];
  return models.some((m) => m.id === v) ? v : (live?.orchestrators?.find((o) => o.id === "claude")?.default_model || models[0]?.id);
}
function chosenEffort() {
  let v = null;
  try { v = localStorage.getItem("hub:effort:v1"); } catch {}
  const efforts = live?.efforts || [];
  return efforts.some((e) => e.id === v) ? v : (live?.orchestrators?.find((o) => o.id === "claude")?.default_effort || "high");
}
function renderModel() {
  const row = document.getElementById("modelrow"), sel = document.getElementById("model");
  const toClaude = selected.has("all") || selected.has("claude");
  row.style.display = toClaude && (live.models || []).length ? "flex" : "none";
  const cur = chosenModel();
  const html = (live.models || []).map((m) => '<option value="' + esc(m.id) + '"' + (m.id === cur ? " selected" : "") + ">" + esc(m.label) + "</option>").join("");
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  sel.value = cur;
  const esel = document.getElementById("effort"), ecur = chosenEffort();
  const ehtml = (live.efforts || []).map((e) => '<option value="' + esc(e.id) + '"' + (e.id === ecur ? " selected" : "") + ">" + esc(e.label) + "</option>").join("");
  if (esel.dataset.html !== ehtml) { esel.innerHTML = ehtml; esel.dataset.html = ehtml; }
  esel.value = ecur;
  const mh = (live.models || []).find((m) => m.id === cur)?.hint || "", eh = (live.efforts || []).find((e) => e.id === ecur)?.hint || "";
  document.getElementById("modelhint").textContent = [mh, eh && ecur !== "high" ? eh : ""].filter(Boolean).join(" · ");
  sel.onchange = () => { try { localStorage.setItem("hub:model:v2", sel.value); } catch {} renderModel(); };
  esel.onchange = () => { try { localStorage.setItem("hub:effort:v1", esel.value); } catch {} renderModel(); };
}

function renderChat() {
  const key = live.chat.map((m) => m.id + JSON.stringify(m.deliveries)).join("|");
  if (key === lastChatKey) return;
  const box = document.getElementById("msgs");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  lastChatKey = key;
  if (!live.chat.length) { box.innerHTML = '<div class="empty" style="text-align:center;margin-top:30px">No messages yet. Say hi to Claude and the Grok orchestrators.</div>'; return; }
  box.innerHTML = live.chat.map((m) => {
    const me = m.author === "${OWNER}", sys = m.author_kind === "system";
    const to = m.recipients.length ? " → " + m.recipient_names.map(esc).join(", ") : "";
    const dl = Object.entries(m.deliveries || {}).map(([acc, d]) => {
      const n = esc(nameOf(acc));
      const wake = d.wake === "ok" ? " · woken" : d.wake === "failed" ? " · wake-up failed" : d.status === "posted" ? " · reads it at its next check" : "";
      if (d.status === "held") return '<span title="Held so it does not wake the Grok: it goes out with your next message to it">⏸ held for ' + n + ' · goes with your next message <button class="btn" style="padding:0 7px;font-size:11px" data-send="' + m.id + '">Send now</button></span>';
      return "<span>" + (d.status === "posted" ? "✓ delivered to " + n + wake : d.status === "queued" ? "⏳ queued for " + n + (d.reason ? " (" + esc(d.reason) + ")" : "") : "⚠ not delivered to " + n) + "</span>";
    }).join("");
    return '<div class="msg ' + (me ? "me" : "") + (sys ? " system" : "") + '">' + avatar(m.author) +
      '<div class="bub"><div class="hd"><b>' + esc(me ? "You" : m.author_name) + "</b>" + to + " · " + ago(m.ts) + "</div>" +
      '<div class="tx">' + md(m.text) + "</div>" + (dl ? '<div class="dl">' + dl + "</div>" : "") + "</div></div>";
  }).join("");
  box.querySelectorAll("button[data-send]").forEach((b) => b.onclick = async () => {
    if (!confirm("Send this message now? It wakes the Grok orchestrator, which uses its quota.")) return;
    b.disabled = true;
    await fetch("/api/chat/" + b.dataset.send + "/send", { method: "POST" }).catch(() => {});
    await refresh();
  });
  if (atBottom || sending) box.scrollTop = box.scrollHeight;
}

function renderTyping() {
  const t = document.getElementById("typing");
  t.innerHTML = live.runner?.running ? 'Claude is writing<span class="thinkdots"><b></b><b></b><b></b></span>' : "";
}

const KIND_COLORS = { orchestrator: "var(--claude)", review: "#b45309", chat: "var(--me)", worker: "var(--grok1)", other: "#9b9a92" };
const modelColor = (m) => /fable/.test(m) ? "#7c3aed" : /opus/.test(m) ? "var(--claude)" : /sonnet/.test(m) ? "var(--me)" : /haiku/.test(m) ? "var(--grok2)" : "#9b9a92";
const modelLabel = (m) => (live.models || []).find((x) => x.id === m)?.label || String(m).replace(/^claude-/, "").replace(/-([0-9]+)-([0-9]+)$/, " $1.$2");
let usageWin = "week";
try { usageWin = localStorage.getItem("hub:usageWin") || "week"; } catch (e) {}
const resetText = (t) => {
  if (!t) return "";
  const d = new Date(t), now = new Date();
  const hm = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return "Resets " + (d.toDateString() === now.toDateString() ? "at " + hm : d.toLocaleDateString("en-GB", { weekday: "short" }) + " " + hm);
};
function limitRow(label, w) {
  if (!w) return '<div class="lim"><div class="t">' + label + '<span>not reported</span></div><div class="bar"></div></div>';
  const v = Math.max(0, Math.min(100, w.used_pct));
  const col = v >= 90 ? "var(--bad)" : v >= 75 ? "var(--warn)" : "var(--me)";
  return '<div class="lim"><div class="t">' + label + "<span>" + resetText(w.resets_at) + "</span><b>" + Math.round(w.used_pct) + '%</b></div><div class="bar"><i style="width:' + v + "%;background:" + col + '"></i></div></div>';
}
let usageOpen = false;
try { usageOpen = localStorage.getItem("hub:usageOpen") === "1"; } catch (e) {}
document.getElementById("usagehead").onclick = () => {
  usageOpen = !usageOpen;
  try { localStorage.setItem("hub:usageOpen", usageOpen ? "1" : "0"); } catch (e) {}
  renderUsage();
};
function renderOnDemand() {
  const el = document.getElementById("ondemand"), o = live.on_demand;
  if (!o) { el.style.display = "none"; return; }
  const s = o.settings, pct = Math.min(100, (o.total_usd / s.limit_usd) * 100);
  const col = o.level === "stopped" || pct >= s.stop_pct ? "var(--bad)" : pct >= s.warn_pct ? "var(--warn)" : "var(--ok)";
  const per = o.per_account.map((a) => a.account.split("@")[0] + " " + (a.usd == null ? "—" : "$" + a.usd.toFixed(2)) + (a.on_demand_active ? ' <span style="color:var(--warn)">(on-demand active)</span>' : "")).join(" · ");
  el.classList.toggle("stopped", o.level === "stopped");
  el.style.display = "";
  el.innerHTML = '<div class="t"><b>On-demand budget · both Grok accounts</b><span>$' + o.total_usd.toFixed(2) + " of $" + s.limit_usd + (o.cycle ? " · resets " + new Date(o.cycle + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "") + "</span>" +
    '<span class="sp">' + (o.level === "stopped" ? '<b style="color:var(--bad)">Bots stopped</b><button class="btn" id="odresume">Resume bots</button>' : "") + '<button class="btn" id="odedit">Edit limit</button></span></div>' +
    '<div class="bar"><i style="width:' + pct + "%;background:" + col + '"></i><span class="mark" style="left:' + s.warn_pct + '%" title="Warning at ' + s.warn_pct + '%"></span><span class="mark" style="left:' + s.stop_pct + '%;background:var(--bad)" title="Automatic stop at ' + s.stop_pct + '%"></span></div>' +
    '<div class="note" style="margin-top:2px">' + per + " · warning at $" + Math.round(s.limit_usd * s.warn_pct / 100) + ", automatic stop of all bots at $" + Math.round(s.limit_usd * s.stop_pct / 100) +
    (o.stale_accounts.length ? ' · <b style="color:var(--warn)">no recent spend report from ' + o.stale_accounts.map((a) => a.split("@")[0]).join(", ") + "</b>" : "") + "</div>";
  document.getElementById("odedit").onclick = async () => {
    const v = prompt("Combined on-demand limit in USD for both Grok accounts (this billing cycle):", String(s.limit_usd));
    if (v == null) return;
    const lim = Number(String(v).replace(/[^0-9.]/g, ""));
    if (!(lim > 0)) return alert("Not a valid amount");
    await fetch("/api/ondemand", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit_usd: lim }) });
    await refresh();
  };
  const r = document.getElementById("odresume");
  if (r) r.onclick = async () => {
    if (!confirm("Resume all ${BOT_PREFIX} and ${BOT_PREFIX}2 bots? They will spend on-demand again.")) return;
    await fetch("/api/ondemand/resume", { method: "POST" });
    await refresh();
  };
}

function renderUsage() {
  const el = document.getElementById("usage");
  const cu = live.claude_usage || {};
  const L = cu.limits;
  const pc = (w) => (w ? Math.round(w.used_pct) + "%" : "–");
  const hot = (w) => (w && w.used_pct >= 90 ? ' class="stale"' : "");
  document.getElementById("usagesum").innerHTML = "5-hour <b" + hot(L && L.five_hour) + ">" + pc(L && L.five_hour) + "</b> · weekly <b" + hot(L && L.seven_day) + ">" + pc(L && L.seven_day) + "</b>" +
    (L && L.credits && L.credits.in_use ? ' · <b class="stale">usage credits in use</b>' : "") + (usageOpen ? "" : " · click for details");
  document.getElementById("usagehead").classList.toggle("open", usageOpen);
  el.style.display = usageOpen ? "" : "none";
  if (!usageOpen) return;
  const credits = L && L.credits ? (L.credits.enabled ? (L.credits.in_use ? '<b style="color:var(--warn)">On · in use now</b>' : "On · not in use") : "Off") : "–";
  const checked = L ? "checked " + ago(L.checked_at) : "not checked yet";
  const left = '<div><h4>Your usage limits<span class="sp">' + checked +
      ' <button class="btn" id="limrefresh" title="Check now (a tiny Haiku call)">Refresh</button>' +
      ' <a href="https://claude.ai/settings/usage" target="_blank" rel="noopener">See all →</a></span></h4>' +
    limitRow("5-hour limit", L && L.five_hour) + limitRow("Weekly · all models", L && L.seven_day) +
    '<div class="lim"><div class="t">Usage credits<span></span><b style="min-width:0;font-weight:500">' + credits + "</b></div></div>" +
    (cu.limits_error && !L ? '<div class="note">Couldn&#39;t read the limits: ' + esc(cu.limits_error) + "</div>" : "") +
    '<div class="note">Credit amounts are only in Claude settings. Limits refresh every 10 minutes while this page is open, and after every chat reply.</div></div>';
  const w = (cu.windows || {})[usageWin] || { by_kind: [], by_model: [] };
  const tabs = [["five_hour", "5 hours"], ["today", "Today"], ["week", "This week"]].map(([k, l]) => '<button data-win="' + k + '" class="' + (k === usageWin ? "on" : "") + '">' + l + "</button>").join("");
  const stack = (items, color) => '<div class="stack">' + items.map((x) => '<i style="width:' + x.share + "%;background:" + color(x) + '" title="' + esc(x.label || modelLabel(x.model)) + " " + x.share + '%"></i>').join("") + "</div>";
  const rows = (items, color, label) => items.length ? items.map((x) => '<div class="row"><i style="background:' + color(x) + '"></i>' + esc(label(x)) + "<b>" + (x.share > 0 ? x.share + "%" : "&lt;0.1%") + "</b></div>").join("") : '<div class="row" style="color:var(--muted)">No Claude Code use in this period</div>';
  const kc = (x) => KIND_COLORS[x.kind] || "#9b9a92", mc = (x) => modelColor(x.model);
  const right = '<div><h4>Where it goes<span class="sp"><span class="tabs">' + tabs + "</span></span></h4>" +
    '<div class="brk"><div><h5>By task</h5>' + stack(w.by_kind, kc) + rows(w.by_kind, kc, (x) => x.label) + "</div>" +
    "<div><h5>By model</h5>" + stack(w.by_model, mc) + rows(w.by_model, mc, (x) => modelLabel(x.model)) + "</div></div>" +
    '<div class="note">Share of your Claude Code use on this PC, weighted like the plan limits (bigger models count more). Chats on claude.ai and other devices also use your limits but aren&#39;t visible here.</div></div>';
  el.innerHTML = left + right;
  el.querySelectorAll("button[data-win]").forEach((b) => b.onclick = () => {
    usageWin = b.dataset.win;
    try { localStorage.setItem("hub:usageWin", usageWin); } catch (e) {}
    renderUsage();
  });
  const rb = document.getElementById("limrefresh");
  rb.onclick = async () => { rb.disabled = true; rb.textContent = "Checking…"; await fetch("/api/claude/limits", { method: "POST" }).catch(() => {}); await refresh(); };
}

// ───────────── Decisions queue ─────────────
let dqFilter = "all", dqSig = "", dqOpenCtx = new Set(), dqNotes = new Set();
function dqColor(d) { return d.who.kind === "claude" ? "var(--claude)" : d.account ? grokColor(d.account) : "var(--muted)"; }
function dqSource(d) { return esc(d.who.name) + (d.who.grok && !/orchestrator/.test(d.who.name) ? ' <span style="color:var(--muted);font-weight:400">· ' + esc(d.who.grok) + "</span>" : ""); }
function dqMatches(d, f = dqFilter) {
  if (f === "all") return true;
  if (f === "todo") return d.kind === "task";
  if (f === "claude") return d.who.kind === "claude";
  return d.account === f;
}
// Manual actions (kind "task"): an instruction for the owner or the engineers, buttons Done / Not needed.
function dqTaskCard(d) {
  const long = (d.context || "").length > 600;
  const ctx = d.context ? '<div class="dctx' + (long && !dqOpenCtx.has(d.id) ? " clip" : "") + '">' + md(d.context) + "</div>" +
    (long ? '<button class="dmore" data-more="' + d.id + '">' + (dqOpenCtx.has(d.id) ? "Show less" : "Show more") + "</button>" : "") : "";
  const links = (d.links || []).length || d.ticket ? '<div class="dlinks">' +
    (d.ticket ? (d.ticket_url ? '<a href="' + esc(d.ticket_url) + '" target="_blank" rel="noopener">' + esc(d.ticket) + " ↗</a>" : "<span>" + esc(d.ticket) + "</span>") : "") +
    (d.links || []).map((l) => '<a href="' + esc(l.url) + '" target="_blank" rel="noopener">' + esc(l.label) + " ↗</a>").join("") + "</div>" : "";
  const follow = d.follow_up ? '<div class="dfollow">After you click Done, ' + esc(d.who.name) + " will: " + esc(d.follow_up) + "</div>" : "";
  const opts = '<div class="dopts">' + d.options.map((o) => '<button class="dopt' + (o.key === "done" ? " ok" : "") + '" data-decide="' + d.id + '" data-opt="' + esc(o.key) + '">' +
    (o.key === "done" ? "✓ " : "") + esc(o.label) + (o.detail ? "<small>" + esc(o.detail) + "</small>" : "") + "</button>").join("") +
    '<button class="dopt skip" data-dismiss="' + d.id + '" data-task="1">Ignore, not needed</button></div>';
  return '<div class="dcard task' + (d.priority === "high" ? " high" : "") + '" style="--c:' + dqColor(d) + '" data-id="' + d.id + '">' +
    '<div class="dmeta"><span class="src"><i></i>' + dqSource(d) + "</span>" +
      '<span class="tag todo">To do · ' + (d.owner === "engineers" ? "engineers" : "you") + "</span>" +
      (d.priority === "high" ? '<span class="tag hi">Urgent</span>' : "") +
      "<span>" + ago(d.created_at) + '</span><span class="id">D-' + d.id + "</span></div>" +
    '<div class="dtitle">' + esc(d.title) + "</div>" + ctx + links + follow + opts +
    '<textarea class="dnote' + (dqNotes.has(d.id) ? " on" : "") + '" id="dnote-' + d.id + '" placeholder="Note (optional): e.g. the id of what you created"></textarea>' +
    '<div class="dfoot"><button data-note="' + d.id + '">' + (dqNotes.has(d.id) ? "Hide note" : "+ Add a note") + "</button></div></div>";
}
function dqCard(d) {
  if (d.kind === "task") return dqTaskCard(d);
  const long = (d.context || "").length > 260;
  const ctx = d.context ? '<div class="dctx' + (long && !dqOpenCtx.has(d.id) ? " clip" : "") + '">' + md(d.context) + "</div>" +
    (long ? '<button class="dmore" data-more="' + d.id + '">' + (dqOpenCtx.has(d.id) ? "Show less" : "Show more") + "</button>" : "") : "";
  const links = (d.links || []).length || d.ticket ? '<div class="dlinks">' +
    (d.ticket ? (d.ticket_url ? '<a href="' + esc(d.ticket_url) + '" target="_blank" rel="noopener">' + esc(d.ticket) + " ↗</a>" : "<span>" + esc(d.ticket) + "</span>") : "") +
    (d.links || []).map((l) => '<a href="' + esc(l.url) + '" target="_blank" rel="noopener">' + esc(l.label) + " ↗</a>").join("") + "</div>" : "";
  const opts = '<div class="dopts">' + d.options.map((o) => '<button class="dopt' + (o.key === d.recommended ? " rec" : "") + '" data-decide="' + d.id + '" data-opt="' + esc(o.key) + '">' +
    esc(o.label) + (o.detail ? "<small>" + esc(o.detail) + "</small>" : "") + "</button>").join("") + "</div>";
  return '<div class="dcard' + (d.priority === "high" ? " high" : "") + '" style="--c:' + dqColor(d) + '" data-id="' + d.id + '">' +
    '<div class="dmeta"><span class="src"><i></i>' + dqSource(d) + "</span>" +
      (d.priority === "high" ? '<span class="tag hi">Urgent</span>' : "") + (d.category ? '<span class="tag">' + esc(d.category) + "</span>" : "") +
      "<span>" + ago(d.created_at) + '</span><span class="id">D-' + d.id + "</span></div>" +
    '<div class="dtitle">' + esc(d.title) + "</div>" + ctx + links + opts +
    '<textarea class="dnote' + (dqNotes.has(d.id) ? " on" : "") + '" id="dnote-' + d.id + '" placeholder="Note for whoever asked (optional): it goes with your answer"></textarea>' +
    '<div class="dfoot"><button data-note="' + d.id + '">' + (dqNotes.has(d.id) ? "Hide note" : "+ Add a note") + '</button><button data-dismiss="' + d.id + '">Not needed, dismiss</button></div></div>';
}
function renderDecisions() {
  const el = document.getElementById("decisions");
  const q = live.decisions || { open: [], decided: [], closed: [], needs_human: [] };
  // Don't rebuild while you're typing a note, or when nothing changed.
  if (el.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") return;
  const sig = JSON.stringify([dqFilter, [...dqOpenCtx], [...dqNotes], q.open.map((d) => d.id + d.updated_at), q.decided.map((d) => d.id + d.status), q.closed.map((d) => d.id), q.needs_human.map((t) => t.identifier)]);
  if (sig === dqSig) return;
  dqSig = sig;
  const open = q.open.filter((d) => dqMatches(d));
  const sources = [["all", "All"], ["todo", "To-dos"], ["claude", "Claude"], ...(live.orchestrators || []).filter((o) => o.id !== "claude" && o.transport === "linear").map((o) => [o.id, o.name])];
  const counts = Object.fromEntries(sources.map(([k]) => [k, q.open.filter((d) => dqMatches(d, k)).length]));
  const nTodo = q.open.filter((d) => d.kind === "task").length, nDec = q.open.length - nTodo;
  const waiting = [nDec ? nDec + " decision" + (nDec === 1 ? "" : "s") : "", nTodo ? nTodo + " to-do" + (nTodo === 1 ? "" : "s") : ""].filter(Boolean).join(" · ");
  const head = '<div class="dq-head"><h2>Your decisions</h2><span class="dq-count' + (q.open.length ? "" : " zero") + '">' + q.open.length + "</span>" +
    '<span class="sum">' + (q.open.length ? waiting + " waiting for you" : "nothing waiting for you") + (q.decided.length ? " · " + q.decided.length + " answered, being applied" : "") +
    (q.needs_human.length ? " · " + q.needs_human.length + " Linear ticket" + (q.needs_human.length === 1 ? "" : "s") + " in Needs Human" : "") + "</span>" +
    '<div class="filters">' + sources.map(([k, n]) => '<button class="chip' + (dqFilter === k ? " on" : "") + '" data-dqf="' + esc(k) + '">' + esc(n) + (counts[k] ? " " + counts[k] : "") + "</button>").join("") + "</div></div>";
  const list = open.length ? '<div class="dq-list">' + open.map(dqCard).join("") + "</div>"
    : '<div class="dq-empty">' + (q.open.length ? "Nothing open here." : "All clear: nobody is waiting for a decision or a manual action from you. Claude, the Grok orchestrators and their bots put their questions and to-dos here.") + "</div>";
  const row = (d, st, cls, extra) => '<div class="dq-row"><span class="st ' + cls + '">' + st + '</span><span class="t"><b>' + esc(d.title) + "</b>" +
    (d.decision_label ? " · " + esc(d.decision_label) : "") + (d.decision_note ? " · <i>" + esc(d.decision_note) + "</i>" : "") + (extra || "") +
    '</span><span class="m">' + dqSource(d) + " · D-" + d.id + " · " + ago(d.decided_at || d.updated_at) + "</span></div>";
  const decided = q.decided.length ? '<details class="dq-sub" open><summary>Answered, being applied (' + q.decided.length + ")</summary>" +
    q.decided.map((d) => row(d, d.kind === "task" ? "follow-up" : "applying", "wait", d.kind === "task" && d.follow_up ? " → " + esc(d.follow_up) : "")).join("") + "</details>" : "";
  const closed = q.closed.length ? '<details class="dq-sub"><summary>Closed in the last 48 h (' + q.closed.length + ")</summary>" +
    q.closed.map((d) => row(d, d.status === "done" ? "✓ done" : d.kind === "task" ? "not needed" : "dismissed", d.status === "done" ? "done" : "", d.done_note ? " → " + esc(d.done_note) : "")).join("") + "</details>" : "";
  const nh = q.needs_human.length ? '<details class="dq-sub" open><summary>Linear tickets in Needs Human (' + q.needs_human.length + ")</summary>" +
    q.needs_human.map((t) => '<div class="dq-row"><span class="st wait">Needs Human</span><span class="t"><a href="' + esc(t.url || "#") + '" target="_blank" rel="noopener"><b>' + esc(t.identifier) + "</b></a> " + esc(t.title) + '</span><span class="m">' + esc(t.assignee || "") + (t.updated_at ? " · " + ago(t.updated_at) : "") + "</span></div>").join("") + "</details>" : "";
  el.innerHTML = head + list + decided + closed + nh;
}
document.getElementById("decisions").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.dqf) { dqFilter = b.dataset.dqf; dqSig = ""; renderDecisions(); return; }
  if (b.dataset.more) { const id = Number(b.dataset.more); dqOpenCtx.has(id) ? dqOpenCtx.delete(id) : dqOpenCtx.add(id); dqSig = ""; renderDecisions(); return; }
  if (b.dataset.note) { const id = Number(b.dataset.note); dqNotes.has(id) ? dqNotes.delete(id) : dqNotes.add(id); dqSig = ""; renderDecisions(); if (dqNotes.has(id)) document.getElementById("dnote-" + id)?.focus(); return; }
  const id = Number(b.dataset.decide || b.dataset.dismiss);
  if (!id) return;
  const note = document.getElementById("dnote-" + id)?.value.trim() || null;
  const card = b.closest(".dcard");
  if (b.dataset.dismiss && !b.dataset.task && !confirm("Dismiss D-" + id + "? Whoever asked is told that no action is needed.")) return;
  card.querySelectorAll("button").forEach((x) => { x.disabled = true; });
  const url = "/api/decisions/" + id + (b.dataset.dismiss ? "/dismiss" : "/decide");
  let r = null;
  try { r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ option: b.dataset.opt, note }) }); } catch (err) { r = null; }
  if (!r || !r.ok) { alert(r ? ((await r.json().catch(() => ({}))).error || "Could not save") : "The Agents Hub isn't responding"); card.querySelectorAll("button").forEach((x) => { x.disabled = false; }); return; }
  dqNotes.delete(id); dqSig = "";
  await refresh();
});

let hubDown = false;
function setOffline(down) {
  hubDown = down;
  document.getElementById("offline").style.display = down ? "block" : "none";
}
async function refresh() {
  try {
    const r = await fetch("/api/live");
    if (!r.ok) throw new Error("HTTP " + r.status);
    live = await r.json();
    setOffline(false);
    renderDecisions(); renderOrchs(); renderOnDemand(); renderUsage(); renderBots(); renderChips(); renderChat(); renderTyping();
  } catch (e) { console.warn(e); setOffline(true); }
}

const ta = document.getElementById("text");
ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; });
ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); document.getElementById("compose").requestSubmit(); } });
document.getElementById("compose").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = ta.value.trim();
  if (!text || sending) return;
  sending = true; document.getElementById("send").disabled = true;
  try {
    const to = selected.has("all") ? [] : [...selected];
    const payload = { text, to };
    if (selected.has("all") || selected.has("claude")) { payload.model = chosenModel(); payload.effort = chosenEffort(); }
    let r = null;
    try { r = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }); } catch (err) { r = null; }
    if (!r) { setOffline(true); alert("Not sent: the Agents Hub isn't running. Your message is still in the box: start the hub with the desktop icon, then send again."); }
    else if (!r.ok) alert((await r.json().catch(() => ({}))).error || "Could not send");
    else { ta.value = ""; ta.style.height = "auto"; }
    await refresh();
  } finally { sending = false; document.getElementById("send").disabled = false; ta.focus(); }
});

refresh();
setInterval(refresh, 4000);
</script>
</body>
</html>`;
