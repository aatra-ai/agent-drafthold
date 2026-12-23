// The stylesheet at `/ui/static/app.css` (M9b D2). Built from the tokens, so the contrast test covers it.
// Light is the default; dark follows the system unless the viewer chose a theme (`data-theme` on <html>).
import { cssVars, PALETTES } from "./tokens.ts";

const LIGHT = cssVars(PALETTES.light);
const DARK = cssVars(PALETTES.dark);

/** The whole stylesheet. */
export const APP_CSS = `
:root{${LIGHT};color-scheme:light;
--font:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
--fs-xs:.75rem;--fs-sm:.8125rem;--fs-md:.9375rem;--fs-lg:1.125rem;--fs-xl:1.375rem;--fs-2xl:1.75rem;
--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:20px;--s6:24px;--s8:32px;--s10:40px;--s12:48px;
--r-sm:8px;--r-md:12px;--r-lg:20px;--r-full:999px;
--shadow:0 1px 2px rgb(16 24 40 / .06),0 1px 3px rgb(16 24 40 / .08);
--shadow-lg:0 10px 30px rgb(16 24 40 / .14);
--ease:cubic-bezier(.2,.8,.2,1)}
:root[data-theme=dark]{${DARK};color-scheme:dark;--shadow:0 1px 2px rgb(0 0 0 / .4);--shadow-lg:0 12px 32px rgb(0 0 0 / .5)}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${DARK};color-scheme:dark;--shadow:0 1px 2px rgb(0 0 0 / .4);--shadow-lg:0 12px 32px rgb(0 0 0 / .5)}}

*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;font-family:var(--font);font-size:var(--fs-md);line-height:1.55;color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased}
h1,h2,h3{line-height:1.25;margin:0;font-weight:650;letter-spacing:-.01em}
h1{font-size:var(--fs-2xl)}h2{font-size:var(--fs-lg)}h3{font-size:var(--fs-md)}
p{margin:0}
a{color:var(--accent);text-underline-offset:.18em;text-decoration-thickness:1px}
a:hover{color:var(--accent-hover)}
a:visited{color:var(--accent)}
code,pre,kbd,.mono{font-family:var(--mono);font-size:.875em}
pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
.icon{flex:none;vertical-align:-.15em}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
[hidden]{display:none!important}
.muted{color:var(--muted)}
.small{font-size:var(--fs-sm)}
.stack>*+*{margin-top:var(--s3)}
.stack-lg>*+*{margin-top:var(--s6)}
.row-flex{display:flex;align-items:center;gap:var(--s2);flex-wrap:wrap}

/* Skip link and shell */
.skip{position:absolute;left:var(--s4);top:var(--s3);z-index:10;background:var(--surface);color:var(--accent);padding:var(--s2) var(--s4);border-radius:var(--r-sm);transform:translateY(-200%)}
.skip:focus{transform:none;box-shadow:var(--shadow-lg)}
.topbar{position:sticky;top:0;z-index:5;background:var(--surface);border-bottom:1px solid var(--divider)}
.topbar-inner{max-width:1240px;margin:0 auto;display:flex;align-items:center;gap:var(--s6);padding:0 var(--s6);min-height:60px}
.brand{display:inline-flex;align-items:center;gap:var(--s2);font-weight:700;color:var(--text);text-decoration:none;letter-spacing:-.01em}
.brand:visited,.brand:hover{color:var(--text)}
.mark{flex:none}
.nav{display:flex;gap:var(--s1);flex:1;min-width:0}
.nav a{display:inline-flex;align-items:center;gap:var(--s2);padding:var(--s2) var(--s3);border-radius:var(--r-full);color:var(--muted);text-decoration:none;font-weight:550;min-height:36px}
.nav a:visited{color:var(--muted)}
.nav a:hover{color:var(--text);background:var(--sunken)}
.nav a[aria-current=page]{color:var(--on-accent);background:var(--accent)}
.count{display:inline-block;min-width:1.5em;padding:0 .45em;border-radius:var(--r-full);background:var(--sunken);color:var(--text);font-size:var(--fs-xs);font-weight:650;line-height:1.6;text-align:center;border:1px solid var(--divider)}
.count.warning{background:var(--warning-soft);color:var(--warning);border-color:transparent}
.count.danger{background:var(--danger-soft);color:var(--danger);border-color:transparent}
.account{position:relative}
.menu>summary{list-style:none;display:inline-flex;align-items:center;gap:var(--s2);padding:var(--s2) var(--s3);border-radius:var(--r-sm);cursor:pointer;min-height:36px;color:var(--text)}
.menu>summary::-webkit-details-marker{display:none}
.menu>summary:hover{background:var(--sunken)}
.menu[open]>summary{background:var(--sunken)}
.menu-panel{position:absolute;right:0;top:calc(100% + 6px);width:260px;background:var(--surface);border:1px solid var(--divider);border-radius:var(--r-md);box-shadow:var(--shadow-lg);padding:var(--s3);z-index:20}
.menu-panel .who{padding:var(--s1) var(--s2) var(--s3);border-bottom:1px solid var(--divider);margin-bottom:var(--s3)}
.menu-panel .label{font-size:var(--fs-xs);font-weight:650;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:0 0 var(--s2) var(--s2)}
.seg{display:grid;grid-template-columns:repeat(3,1fr);gap:var(--s1);background:var(--sunken);padding:var(--s1);border-radius:var(--r-sm);margin-bottom:var(--s3)}
.seg button{display:inline-flex;align-items:center;justify-content:center;gap:var(--s1);border:0;background:transparent;color:var(--muted);font:inherit;font-size:var(--fs-sm);padding:var(--s1) var(--s2);border-radius:4px;min-height:32px;cursor:pointer}
.seg button[aria-pressed=true]{background:var(--surface);color:var(--text);box-shadow:var(--shadow)}
.main{flex:1;width:100%;max-width:1240px;margin:0 auto;padding:var(--s8) var(--s6) var(--s12)}
.main:focus{outline:none}
.footer{border-top:1px solid var(--divider);color:var(--muted);font-size:var(--fs-sm)}
.footer-inner{max-width:1240px;margin:0 auto;padding:var(--s4) var(--s6);display:flex;gap:var(--s4);justify-content:space-between;flex-wrap:wrap}

/* Page header */
.crumbs{display:flex;gap:var(--s2);align-items:center;font-size:var(--fs-sm);color:var(--muted);margin-bottom:var(--s3)}
.crumbs ol{display:flex;gap:var(--s2);list-style:none;margin:0;padding:0;flex-wrap:wrap}
.crumbs li+li::before{content:"/";margin-right:var(--s2);color:var(--muted)}
.crumbs a{color:var(--muted)}
.crumbs a:hover{color:var(--text)}
.page-head{display:flex;justify-content:space-between;align-items:flex-start;gap:var(--s4);flex-wrap:wrap;margin-bottom:var(--s6)}
.page-head .sub{color:var(--muted);margin-top:var(--s2);max-width:70ch}
.eyebrow{font-family:var(--mono);font-size:var(--fs-sm);color:var(--muted);margin-top:var(--s1);overflow-wrap:anywhere}
.chips{display:flex;gap:var(--s2);flex-wrap:wrap;align-items:center;margin-top:var(--s3)}

/* Chips */
.chip{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:var(--r-full);font-size:var(--fs-sm);font-weight:600;line-height:1.5;white-space:nowrap;border:1px solid transparent}
.chip::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.chip.plain::before{display:none}
.chip.neutral{background:var(--sunken);color:var(--muted);border-color:var(--divider)}
.chip.info{background:var(--info-soft);color:var(--info)}
.chip.success{background:var(--success-soft);color:var(--success)}
.chip.warning{background:var(--warning-soft);color:var(--warning)}
.chip.danger{background:var(--danger-soft);color:var(--danger)}
.tone-neutral{color:var(--muted)}.tone-info{color:var(--info)}.tone-success{color:var(--success)}.tone-warning{color:var(--warning)}.tone-danger{color:var(--danger)}

/* Cards and callouts */
.card{background:var(--surface);border:1px solid var(--divider);border-radius:var(--r-lg);box-shadow:var(--shadow)}
.card-body{padding:var(--s5)}
.card-head{display:flex;justify-content:space-between;align-items:baseline;gap:var(--s3);flex-wrap:wrap;padding:var(--s4) var(--s5);border-bottom:1px solid var(--divider)}
.card-head p{font-size:var(--fs-sm);color:var(--muted)}
.callout{display:flex;gap:var(--s3);align-items:flex-start;padding:var(--s3) var(--s4);border-radius:var(--r-md);border:1px solid transparent}
.callout .icon{width:18px;height:18px;margin-top:2px}
.callout strong{display:block}
.callout.neutral{background:var(--sunken);border-color:var(--divider)}
.callout.info{background:var(--info-soft)}.callout.info .icon{color:var(--info)}
.callout.success{background:var(--success-soft)}.callout.success .icon{color:var(--success)}
.callout.warning{background:var(--warning-soft)}.callout.warning .icon{color:var(--warning)}
.callout.danger{background:var(--danger-soft)}.callout.danger .icon{color:var(--danger)}
.flash{margin-bottom:var(--s5)}
.callout+.filters,.callout+.card{margin-top:var(--s5)}

/* Buttons */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--s2);min-height:40px;padding:0 var(--s5);border-radius:var(--r-full);border:1px solid var(--border);background:var(--surface);color:var(--text);font:inherit;font-weight:600;cursor:pointer;text-decoration:none;transition:background .15s var(--ease),border-color .15s var(--ease)}
.btn:visited{color:var(--text)}
.btn:hover{background:var(--sunken);color:var(--text)}
.btn.primary{background:var(--primary);border-color:var(--primary);color:var(--on-primary)}
.btn.primary:hover{background:var(--primary-hover);border-color:var(--primary-hover);color:var(--on-primary)}
.btn.primary:visited{color:var(--on-primary)}
.btn:active{transform:translateY(1px)}
.btn.danger{background:var(--danger);border-color:var(--danger);color:var(--on-danger)}
.btn.danger:hover{background:var(--danger-hover);border-color:var(--danger-hover)}
.btn.ghost{border-color:transparent;background:transparent}
.btn.ghost:hover{background:var(--sunken)}
.btn.block{width:100%}
.btn.sm{min-height:32px;padding:0 var(--s3);font-size:var(--fs-sm)}
.icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--r-sm);border:1px solid transparent;background:transparent;color:var(--muted);cursor:pointer;flex:none}
.icon-btn:hover{background:var(--sunken);color:var(--text)}
.icon-btn.done{color:var(--success)}

/* Forms */
.field{display:block}
.field+.field{margin-top:var(--s4)}
.label{display:block;font-weight:600;font-size:var(--fs-sm);margin-bottom:var(--s1)}
.label .opt{font-weight:400;color:var(--muted)}
.hint{display:block;font-size:var(--fs-sm);color:var(--muted);margin-top:var(--s1)}
.error-text{display:flex;gap:var(--s1);align-items:center;font-size:var(--fs-sm);color:var(--danger);font-weight:600;margin-top:var(--s1)}
.input,.select,.textarea{display:block;width:100%;min-height:40px;padding:var(--s2) var(--s3);font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:var(--r-sm);transition:border-color .15s var(--ease),box-shadow .15s var(--ease)}
.textarea{min-height:96px;resize:vertical;line-height:1.5}
.textarea.grow{min-height:40px;field-sizing:content;max-height:320px}
.textarea.mono,.input.mono{font-family:var(--mono);font-size:var(--fs-sm)}
.input:focus,.select:focus,.textarea:focus{outline:none;border-color:var(--focus);box-shadow:0 0 0 3px var(--accent-soft)}
[aria-invalid=true]{border-color:var(--danger)}
.input-group{display:flex;gap:var(--s2)}
.input-group .input{flex:1}
fieldset{border:0;margin:0;padding:0;min-width:0}
legend{font-weight:600;font-size:var(--fs-sm);margin-bottom:var(--s2);padding:0}
.choices{display:grid;gap:var(--s2)}
.choice{display:flex;gap:var(--s3);align-items:flex-start;padding:var(--s3);border:1px solid var(--border);border-radius:var(--r-md);cursor:pointer;background:var(--surface)}
.choice:hover{background:var(--sunken)}
.choice input{margin-top:4px;accent-color:var(--accent);width:16px;height:16px;flex:none}
.choice:has(input:checked){border-color:var(--accent);background:var(--accent-soft)}
.choice strong{display:block;font-size:var(--fs-md)}
.choice span{display:block;font-size:var(--fs-sm);color:var(--muted)}
.error-summary{border:1px solid var(--danger);background:var(--danger-soft);border-radius:var(--r-md);padding:var(--s3) var(--s4);margin-bottom:var(--s4)}
.error-summary h2{font-size:var(--fs-md);color:var(--danger)}
.error-summary ul{margin:var(--s2) 0 0;padding-left:var(--s5)}

/* Tabs and filters */
.tabs{display:flex;gap:var(--s1);border-bottom:1px solid var(--divider);margin-bottom:var(--s4);overflow-x:auto;scrollbar-width:thin}
.tabs a{display:inline-flex;align-items:center;gap:var(--s2);padding:var(--s2) var(--s3) var(--s3);color:var(--muted);text-decoration:none;font-weight:550;white-space:nowrap;border-bottom:2px solid transparent;margin-bottom:-1px;min-height:40px}
.tabs a:visited{color:var(--muted)}
.tabs a:hover{color:var(--text)}
.tabs a[aria-current=page]{color:var(--text);border-bottom-color:var(--accent)}
.filters{display:flex;gap:var(--s3);align-items:flex-end;flex-wrap:wrap;margin-bottom:var(--s5)}
.filters .field{margin:0;flex:1 1 160px;max-width:260px}
.filters .field.grow{flex:2 1 240px;max-width:none}
.filters .actions{display:flex;gap:var(--s2);align-items:center}

/* Inbox list */
.list{list-style:none;margin:0;padding:0}
.list>li+li{border-top:1px solid var(--divider)}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--s2) var(--s6);padding:var(--s4) var(--s5);color:inherit;text-decoration:none;transition:background .12s var(--ease)}
.row:visited{color:inherit}
.row:hover{background:var(--sunken);color:inherit}
.row:focus-visible{outline-offset:-2px;border-radius:0}
.list>li:first-child .row{border-radius:var(--r-lg) var(--r-lg) 0 0}
.list>li:last-child .row{border-radius:0 0 var(--r-lg) var(--r-lg)}
.list>li:only-child .row{border-radius:var(--r-lg)}
.row-title{display:flex;gap:var(--s2);align-items:baseline;flex-wrap:wrap}
.row-title .tool{font-weight:650}
.row-summary{margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row-meta{margin-top:var(--s1);font-size:var(--fs-sm);color:var(--muted);display:flex;gap:var(--s3);flex-wrap:wrap}
.row-side{display:flex;flex-direction:column;align-items:flex-end;gap:var(--s2);font-size:var(--fs-sm);text-align:right}
.row-side .due{font-weight:600}
.pager{display:flex;justify-content:space-between;align-items:center;gap:var(--s3);margin-top:var(--s4);font-size:var(--fs-sm);color:var(--muted);flex-wrap:wrap}
.empty{text-align:center;padding:var(--s12) var(--s6)}
.empty .icon{width:32px;height:32px;color:var(--muted);margin-bottom:var(--s3)}
.empty h2{margin-bottom:var(--s2)}
.empty p{color:var(--muted);max-width:52ch;margin:0 auto}
.empty .btn{margin-top:var(--s4)}

/* Draft page */
.draft-grid{display:grid;grid-template-columns:minmax(0,1fr) 380px;grid-template-rows:auto 1fr;grid-template-areas:"what side" "rest side";gap:var(--s6);align-items:start;align-content:start}
.area-what{grid-area:what}.area-side{grid-area:side}.area-rest{grid-area:rest}
.area-side>*+*{margin-top:var(--s5)}
.area-rest>*+*,.area-what>*+*{margin-top:var(--s5)}
.fields{margin:0}
.fields>div{padding:var(--s3) 0;border-top:1px solid var(--divider)}
.fields>div:first-child{border-top:0;padding-top:0}
.fields>div:last-child{padding-bottom:0}
.fields dt{display:flex;gap:var(--s2);align-items:center;flex-wrap:wrap;margin-bottom:var(--s1)}
.fields dt code{font-weight:600;color:var(--text);font-size:var(--fs-sm)}
.fields dd{margin:0}
.val{padding:var(--s2) var(--s3);background:var(--sunken);border-radius:var(--r-sm);white-space:pre-wrap;overflow-wrap:anywhere}
.val.code{font-family:var(--mono);font-size:var(--fs-sm)}
.val.empty-val{color:var(--muted);font-style:italic}
.was{margin-top:var(--s1);font-size:var(--fs-sm);color:var(--muted);display:flex;gap:var(--s2);align-items:baseline}
.was del{text-decoration-color:var(--danger);white-space:pre-wrap;overflow-wrap:anywhere}
.rationale{border-left:3px solid var(--agent);padding:var(--s2) var(--s4);background:var(--agent-soft);border-radius:0 var(--r-sm) var(--r-sm) 0}
.rationale p{white-space:pre-wrap}
.kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--s2) var(--s4);margin:0;font-size:var(--fs-sm)}
.kv dt{color:var(--muted)}
.kv dd{margin:0;overflow-wrap:anywhere;min-width:0}
.copy{display:inline-flex;align-items:center;gap:var(--s1);max-width:100%}
.copy code{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.decide h2{margin-bottom:var(--s1)}
.action{border:1px solid var(--divider);border-radius:var(--r-md);background:var(--surface)}
.action+.action{margin-top:var(--s2)}
.action>summary{display:flex;align-items:center;gap:var(--s2);padding:var(--s3) var(--s4);cursor:pointer;font-weight:600;list-style:none;border-radius:var(--r-md);min-height:44px}
.action>summary::-webkit-details-marker{display:none}
.action>summary::after{content:"";margin-left:auto;width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg) translateY(-2px);transition:transform .15s var(--ease)}
.action[open]>summary::after{transform:rotate(-135deg) translateY(-2px)}
.action>summary:hover{background:var(--sunken)}
.action[open]>summary{border-bottom:1px solid var(--divider);border-radius:var(--r-md) var(--r-md) 0 0}
.action>form,.action>div{padding:var(--s4)}
.action.danger>summary{color:var(--danger)}
.alt-actions{margin-top:var(--s5)}
.alt-actions .label-row{font-size:var(--fs-xs);font-weight:650;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:var(--s2)}
.thread{list-style:none;margin:0;padding:0}
.thread>li{display:grid;grid-template-columns:32px minmax(0,1fr);gap:var(--s3)}
.thread>li+li{margin-top:var(--s4)}
.avatar{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:var(--fs-sm);background:var(--sunken);color:var(--muted);border:1px solid var(--divider)}
.avatar.agent{background:var(--agent-soft);color:var(--agent);border-color:transparent}
.bubble{background:var(--sunken);border-radius:var(--r-md);padding:var(--s3) var(--s4)}
.bubble .who{font-size:var(--fs-sm);color:var(--muted);margin-bottom:var(--s1)}
.bubble .who strong{color:var(--text)}
.bubble p{white-space:pre-wrap;overflow-wrap:anywhere}
.disclosure>summary{cursor:pointer;color:var(--accent);font-size:var(--fs-sm);font-weight:600;width:max-content;max-width:100%}
.disclosure[open]>summary{margin-bottom:var(--s2)}
.timeline{list-style:none;margin:0;padding:0;position:relative}
.timeline>li{position:relative;padding:0 0 var(--s4) var(--s6)}
.timeline>li:last-child{padding-bottom:0}
.timeline>li::before{content:"";position:absolute;left:5px;top:16px;bottom:-4px;width:2px;background:var(--divider)}
.timeline>li:last-child::before{display:none}
.dot{position:absolute;left:0;top:6px;width:12px;height:12px;border-radius:50%;border:2px solid var(--surface);background:var(--border);box-shadow:0 0 0 1px var(--divider)}
.dot.success{background:var(--success)}.dot.danger{background:var(--danger)}.dot.warning{background:var(--warning)}.dot.info{background:var(--info)}
.timeline .when{font-size:var(--fs-sm);color:var(--muted)}
.compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:var(--s3)}
.compare>*{min-width:0}
.timeline pre,.payload{background:var(--sunken);padding:var(--s3);border-radius:var(--r-sm);font-size:var(--fs-xs)}
.result-text{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--sunken);border-radius:var(--r-sm);padding:var(--s3)}
.table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.table caption{text-align:left;font-weight:600;padding-bottom:var(--s2)}
.table th{text-align:left;font-weight:600;color:var(--muted);padding:var(--s2) var(--s3);border-bottom:1px solid var(--divider);white-space:nowrap}
.table td{padding:var(--s2) var(--s3);border-bottom:1px solid var(--divider);vertical-align:top}
.table tr:last-child td{border-bottom:0}
.table-wrap{overflow-x:auto}
.spinner{width:14px;height:14px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;display:inline-block;animation:spin .8s linear infinite;vertical-align:-2px}
@keyframes spin{to{transform:rotate(360deg)}}

/* Audit */
.events{list-style:none;margin:0;padding:0}
.events>li{display:grid;grid-template-columns:56px minmax(0,1fr) auto;gap:var(--s4);padding:var(--s3) var(--s5);align-items:start}
.events>li+li{border-top:1px solid var(--divider)}
.events .seq{font-family:var(--mono);font-size:var(--fs-sm);color:var(--muted);padding-top:2px}
.events .meta{font-size:var(--fs-sm);color:var(--muted);text-align:right;white-space:nowrap}
.events .sentence{font-weight:550}

/* Sign-in */
.auth{flex:1;display:grid;place-items:center;padding:var(--s10) var(--s4)}
.auth-card{width:100%;max-width:420px}
.auth-card .card-body{padding:var(--s8)}
.auth-brand{display:flex;align-items:center;gap:var(--s3);margin-bottom:var(--s6)}
.auth-brand .mark{width:36px;height:36px}
.auth-brand span{font-weight:700;font-size:var(--fs-lg)}
.auth h1{font-size:var(--fs-xl);margin-bottom:var(--s2)}
.auth .lede{color:var(--muted);margin-bottom:var(--s6)}
.auth form .btn.primary{margin-top:var(--s5)}
.auth-foot{margin-top:var(--s5);font-size:var(--fs-sm);color:var(--muted);text-align:center}

dialog{border:1px solid var(--divider);border-radius:var(--r-lg);padding:0;max-width:440px;width:calc(100% - 32px);background:var(--surface);color:var(--text);box-shadow:var(--shadow-lg)}
dialog::backdrop{background:rgb(10 12 16 / .55)}
dialog .card-body{display:grid;gap:var(--s4)}
dialog .row-flex{justify-content:flex-end}

@media (max-width:1023px){.draft-grid{grid-template-columns:minmax(0,1fr);grid-template-areas:"what" "side" "rest"}}
@media (max-width:720px){
.topbar-inner{gap:var(--s3);padding:0 var(--s4);flex-wrap:wrap;padding-top:var(--s2);padding-bottom:var(--s2)}
.nav{order:3;flex-basis:100%;overflow-x:auto}
.account{margin-left:auto}
.main{padding:var(--s5) var(--s4) var(--s10)}
h1{font-size:var(--fs-xl)}
.row{grid-template-columns:minmax(0,1fr);padding:var(--s4)}
.row-side{flex-direction:row;flex-wrap:wrap;align-items:center;text-align:left}
.events>li{grid-template-columns:minmax(0,1fr);gap:var(--s1);padding:var(--s3) var(--s4)}
.events .meta{text-align:left}
.events .seq{display:none}
.card-body{padding:var(--s4)}
.auth-card .card-body{padding:var(--s6)}
.filters .field{max-width:none}
}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
@media (pointer:coarse){.btn,.btn.sm,.icon-btn,.input,.select,.nav a,.tabs a,.menu>summary,.seg button{min-height:44px}.icon-btn{min-width:44px}.input,.select,.textarea{font-size:1rem}}
@media print{.topbar,.footer,.area-side .decide,.skip{display:none}.card{box-shadow:none}body{background:#fff}}
`;
