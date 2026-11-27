import type { Child } from "hono/jsx";

const css = `
:root{--bg:#f7f7f5;--panel:#fff;--ink:#1d1d1b;--muted:#6b6b66;--line:#e4e4df;--accent:#2f5bea;--ok:#1f8a4c;--warn:#b7791f;--bad:#c53030;--chip:#efefea}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--panel:#1d1d1b;--ink:#ececE8;--muted:#9a9a93;--line:#2e2e2b;--accent:#7b9bff;--ok:#4cc38a;--warn:#e0a84f;--bad:#f07070;--chip:#2a2a27}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}
header{display:flex;gap:18px;align-items:center;padding:12px 20px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:2;flex-wrap:wrap}
header b{font-size:15px}header nav{display:flex;gap:4px;flex-wrap:wrap}header a{color:var(--muted);text-decoration:none;padding:4px 10px;border-radius:6px}
header a.on,header a:hover{background:var(--chip);color:var(--ink)}main{padding:20px;max-width:1300px;margin:0 auto}
h1{font-size:20px;margin:0 0 14px}h2{font-size:15px;margin:22px 0 8px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:8px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.card .n{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}.card .l{color:var(--muted);font-size:12px}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;color:var(--muted);font-weight:500;background:var(--chip)}
tr:last-child td{border-bottom:0}td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.chip{display:inline-block;padding:1px 8px;border-radius:99px;background:var(--chip);font-size:12px;white-space:nowrap}
.s-active{color:var(--ok)}.s-paused{color:var(--bad)}.s-throttled{color:var(--warn)}
.t-conflict,.t-blocked,.t-alert{color:var(--bad)}.t-done{color:var(--ok)}.t-directive,.t-correction{color:var(--accent)}
.muted{color:var(--muted)}.body{white-space:pre-wrap;max-height:9em;overflow:auto;font-size:13px}
.bar{height:6px;background:var(--chip);border-radius:3px;min-width:80px}.bar>i{display:block;height:100%;border-radius:3px;background:var(--accent)}
.bar.over>i{background:var(--bad)}.bar.soft>i{background:var(--warn)}
form.inline{display:flex;gap:6px;flex-wrap:wrap;align-items:center}input,select,textarea,button{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--ink)}
button{background:var(--accent);color:#fff;border:0;cursor:pointer}textarea{width:100%;min-height:70px}
code,pre{font:12px ui-monospace,Consolas,monospace;background:var(--chip);border-radius:6px}code{padding:1px 5px}pre{padding:10px;overflow:auto;white-space:pre-wrap}
.notice{background:var(--panel);border:1px solid var(--accent);border-radius:10px;padding:12px 14px;margin-bottom:14px}
a{color:var(--accent)}.wrap{overflow-x:auto}
`;

const NAV = [
  ["/", "Mission Control"], ["/overview", "Overview"], ["/tickets", "Tickets"], ["/claims", "Claims"], ["/usage", "Usage"],
  ["/directives", "Directives"], ["/reviews", "Reviews"], ["/quality", "Quality"], ["/memory", "Memory"], ["/agents", "Agents"],
] as const;

export function Layout(props: { title: string; path: string; refresh?: number; children?: Child }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="icon" type="image/png" sizes="256x256" href="/favicon.png?v=2" />
        <link rel="shortcut icon" href="/favicon.ico?v=2" />
        {props.refresh ? <meta http-equiv="refresh" content={String(props.refresh)} /> : null}
        <title>{`${props.title} · Agents Hub`}</title>
        <style dangerouslySetInnerHTML={{ __html: css }} />
      </head>
      <body>
        <header>
          <b>Agents Hub</b>
          <nav>
            {NAV.map(([href, label]) => (
              <a href={href} class={props.path === href ? "on" : ""}>{label}</a>
            ))}
          </nav>
        </header>
        <main>{props.children}</main>
      </body>
    </html>
  );
}

export const fmt = (n: number | null | undefined) => (n == null ? "–" : Math.round(Number(n)).toLocaleString("en"));
export const fmtUsd = (n: number | null | undefined) => (n == null ? "–" : `$${Number(n).toFixed(2)}`);
export function ago(d: Date | string | null | undefined): string {
  if (!d) return "never";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function BudgetBar(props: { used: number; budget: number }) {
  if (!props.budget) return <span class="muted">no budget</span>;
  const pct = (100 * props.used) / props.budget;
  return (
    <div title={`${fmt(props.used)} / ${fmt(props.budget)}`}>
      <div class={`bar ${pct > 100 ? "over" : pct > 80 ? "soft" : ""}`}><i style={`width:${Math.min(100, pct)}%`} /></div>
      <span class="muted">{Math.round(pct)}%</span>
    </div>
  );
}
