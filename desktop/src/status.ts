const escape = (text: string) => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)

/** Shown when there is no lobby page to show. The link never loads. It asks for a restart. */
export function statusPage(detail: string): string {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html lang="en"><meta charset="utf-8"><title>GameLobby</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  :root { color-scheme: light dark; --page: #eef0ef; --text: #1a1d1c; --accent: #12694a; --on: #fff }
  @media (prefers-color-scheme: dark) { :root { --page: #1c1f1e; --text: #eef1ef; --accent: #74cfa3; --on: #10241b } }
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; background: var(--page); color: var(--text); font: 16px/1.5 system-ui }
  header { position: fixed; inset: 0 0 auto; height: 48px; -webkit-app-region: drag }
  main { width: min(32rem, 100vw - 4rem) }
  h1 { font-size: 1.5rem; font-weight: 600; margin: 0 0 .5rem }
  a { display: inline-block; margin: .75rem 0 1.5rem; padding: .5rem 1rem; border-radius: 6px; background: var(--accent); color: var(--on); text-decoration: none }
  a:focus-visible { outline: 2px solid var(--text); outline-offset: 2px }
  pre { max-height: 12rem; overflow: auto; font-size: .8125rem; white-space: pre-wrap; opacity: .75 }
</style>
<header></header>
<main><h1>GameLobby stopped working</h1>
<p>Restart it to get back to your lobby. A party on this computer has to start again.</p>
<a href="http://127.0.0.1/" autofocus>Restart GameLobby</a>
<pre>${escape(detail)}</pre></main></html>`)
}
