import { createHash } from 'node:crypto'

// Keep the document independent of all listing, account and build-time data.
const clear = "history.replaceState(null, '', '/access')"
const busy = 'The operator is busy. Wait a moment, then open a new link from the lobby.'
const script = `
let openKey = location.hash.slice(1)
${clear}

async function readReply(response, previous, retries) {
  const length = Number(response.headers.get('content-length'))
  if (response.status !== 200 || response.headers.get('content-type') !== 'application/json' ||
      response.headers.has('content-encoding') || !Number.isInteger(length) || length < 1 || length > 1024) return
  let data
  try {
    data = await response.json()
  } catch (error) {
    if (error?.name === 'SyntaxError') return
    throw error
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  const { step, turn, retry, remaining, choice, name, password } = data
  const size = Object.keys(data).length
  if (step === 'approved') {
    if (size === 1 && (previous?.step === 'password' || (previous?.step === 'code' && !previous.password))) return data
    return
  }
  if (size !== 7 || typeof name !== 'string' || !/^Server [a-f0-9]{6}$/.test(name) ||
      (choice !== 'play' && choice !== 'watch') || typeof password !== 'boolean' || typeof retry !== 'boolean' ||
      turn !== (previous?.turn ?? 0) + 1 || !Number.isInteger(remaining) ||
      remaining < 1 || remaining > (previous?.remaining ?? 90000)) return
  if (!previous) {
    if (!retry && (step === 'email' || (step === 'password' && password))) return data
    return
  }
  if (name !== previous.name || choice !== previous.choice || password !== previous.password) return
  if (retry) {
    if (step === previous.step && retries < (step === 'code' ? 4 : 2)) return data
  } else if ((previous.step === 'email' && step === 'code') ||
      (previous.step === 'code' && password && step === 'password')) return data
}

addEventListener('DOMContentLoaded', () => {
  const find = id => document.getElementById(id)
  const form = find('visit')
  const input = find('value')
  const button = find('continue')
  const title = find('title')
  const note = find('note')
  const error = find('error')
  const limit = find('limit')
  const back = 'Return to the lobby to try again.'
  let tab = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  let prompt, timer, retries = 0

  function finish(heading, detail) {
    clearTimeout(timer)
    tab = openKey = input.value = error.textContent = ''
    form.hidden = limit.hidden = true
    document.title = heading + ' · GameLobby'
    title.classList.add('outcome')
    title.textContent = heading
    note.textContent = detail
    title.focus()
  }

  function expired() {
    finish('This link is no longer active',
      'This link was already used, was cancelled or has expired. Return to the lobby to request a new one.')
  }

  function timedOut() {
    finish('This link timed out', 'The 90-second limit has passed. Return to the lobby to request a new link.')
  }

  async function send(body) {
    button.disabled = input.disabled = true
    input.value = error.textContent = ''
    button.textContent = 'Checking…'
    clearTimeout(timer)
    try {
      const response = await fetch('/access', {
        method: 'POST', credentials: 'omit', redirect: 'error', mode: 'same-origin', referrerPolicy: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      if (!tab) return
      if (response.status === 410 || response.status === 409) return expired()
      if (response.status === 403) return finish('Visit declined', back)
      if (response.status === 429) return finish('Try again shortly', '${busy}')
      const data = await readReply(response, prompt, retries)
      if (!tab) return
      if (!data) return finish('Couldn’t check access', back)
      if (data.step === 'approved') return finish('Visit approved', 'Close this tab and return to the lobby.')
      prompt = data
      retries = data.retry ? retries + 1 : 0
      timer = setTimeout(timedOut, data.remaining)
      const email = data.step === 'email'
      const code = data.step === 'code'
      const action = data.choice === 'play' ? 'Play' : 'Watch'
      title.textContent = action + ' on ' + data.name
      note.textContent = email ? 'Sign in with a test email address.' :
        code ? 'Enter the eight digits from the test inbox.' : 'Use the password the host shared with you.'
      find('help').textContent = code ? 'No code? Wait 60 seconds, then get a new link from the lobby.' : ''
      find('label').textContent = email ? 'Email address' : code ? 'Sign-in code' : 'Server password'
      input.type = email ? 'email' : code ? 'text' : 'password'
      input.inputMode = email ? 'email' : code ? 'numeric' : 'text'
      input.maxLength = email ? 254 : code ? 8 : 128
      if (code) {
        input.pattern = '[0-9]{8}'
        input.title = 'Enter exactly eight digits.'
      } else {
        input.removeAttribute('pattern')
        input.removeAttribute('title')
      }
      button.textContent = email ? 'Request code' : code && data.password ? 'Verify code' : 'Approve visit'
      button.disabled = input.disabled = form.hidden = limit.hidden = false
      if (data.retry) {
        input.setAttribute('aria-invalid', 'true')
        error.textContent = email ? 'Check the email address.' :
          code ? 'That code didn’t work.' : 'Access denied. Try again.'
      } else input.removeAttribute('aria-invalid')
      input.focus()
    } catch {
      if (tab) finish('Couldn’t reach the operator', back)
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    if (tab && prompt && !button.disabled) send({ tab, step: prompt.step, turn: prompt.turn, value: input.value })
  })
  addEventListener('pagehide', expired)
  if (/^[A-Za-z0-9_-]{43}$/.test(openKey)) send({ open: openKey, tab })
  else expired()
  openKey = ''
})
`

const style = `
:root {
  color-scheme: light dark;
  --accent: light-dark(#12694a, #74cfa3);
  --dim: light-dark(#5a625e, #aab3af);
  --line: light-dark(#e0e4e2, #3b4240);
  --gap: clamp(14px, 4vw, 20px);
}
* { box-sizing: border-box }
body {
  margin: 0; padding: clamp(12px, 50svh - 17rem, 18svh) 12px 12px;
  font: 16px/1.5 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif;
  background: light-dark(#eef0ef, #1c1f1e); color: light-dark(#1a1d1c, #eef1ef);
}
main {
  max-width: 26rem; margin-inline: auto; padding: clamp(16px, 5vw, 32px); overflow-wrap: anywhere;
  border: 1px solid var(--line); border-radius: 12px; background: light-dark(white, #252928);
  box-shadow: 0 2px 6px #0001;
}
header { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-weight: 600 }
#limit { margin-left: auto; font-size: .875rem; font-weight: 400; color: var(--dim) }
h1 { margin: var(--gap) 0 6px; text-wrap: balance;
  font: 600 clamp(1.375rem, 6vw, 1.65rem)/1.25 'Segoe UI Variable Display', system-ui, sans-serif }
p { margin: 0; color: var(--dim) }
form { margin-top: var(--gap) }
label { font-weight: 600 }
input, button { display: block; width: 100%; padding: 10px 12px; border-radius: 6px; font: inherit }
input { margin-top: 6px; border: 1px solid #868e8a; background: light-dark(#fafbfa, #1c1f1e); color: inherit }
input[inputmode=numeric] { letter-spacing: .24em; font-variant-numeric: tabular-nums }
button { font-weight: 600; background: var(--accent); color: light-dark(white, #0c2219);
  border: 1px solid transparent; cursor: pointer }
button:enabled:hover { background: light-dark(#0e5a3f, #8adbb3) }
button:disabled { background: light-dark(#e6f1ec, #2c4138); color: var(--accent); cursor: progress }
:focus-visible { outline: 2px solid currentColor; outline-offset: 3px }
h1.outcome:focus-visible { outline: none }
button:focus-visible { outline-color: var(--accent) }
#error, #help, footer { font-size: .875rem; line-height: 1.25rem }
#error { min-height: 1.25rem; margin: 8px 0; color: light-dark(#a4262c, #ff9d98) }
#help:not(:empty) { margin-top: 10px }
footer { margin-top: var(--gap); border-top: 1px solid var(--line); padding-top: var(--gap) }
footer p { margin-top: 6px }
`

// The GameLobby icon from web/index.html avoids a default /favicon.ico request.
const icon = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='%23eef1ef'%3E%3Crect width='16' height='16' rx='3.5' fill='%2312694a'/%3E%3Crect x='5' y='5' width='6' height='6' rx='1.5'/%3E%3Crect x='5' y='2' width='6' height='2' rx='1'/%3E%3Crect x='5' y='12' width='6' height='2' rx='1'/%3E%3Crect x='2' y='5' width='2' height='6' rx='1'/%3E%3Crect x='12' y='5' width='2' height='6' rx='1' fill='%2374cfa3'/%3E%3C/svg%3E">`
const hash = (source: string) => "'sha256-" + createHash('sha256').update(source).digest('base64') + "'"
export const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
  "connect-src 'self'; img-src data:; script-src " + hash(script) + ' ' + hash(clear) + '; style-src ' + hash(style)

export const busyHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><script>${clear}</script>
<meta name="viewport" content="width=device-width,initial-scale=1">
${icon}
<title>GameLobby</title><style>${style}</style></head>
<body><main><h1>Try again shortly</h1><p>${busy}</p></main></body></html>`

// GameLobby mark from web/ui/shell.tsx.
export const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><script>${script}</script>
<meta name="viewport" content="width=device-width,initial-scale=1">
${icon}
<title>Server access · GameLobby</title><style>${style}</style>
</head><body>
<main>
  <header>
    <svg width="24" height="24" viewBox="0 0 16 16" aria-hidden="true">
      <rect width="16" height="16" rx="3.5" fill="#12694a"/>
      <g fill="#eef1ef">
        <rect x="5" y="5" width="6" height="6" rx="1.5"/><rect x="5" y="2" width="6" height="2" rx="1"/>
        <rect x="5" y="12" width="6" height="2" rx="1"/><rect x="2" y="5" width="2" height="6" rx="1"/>
      </g>
      <rect x="12" y="5" width="2" height="6" rx="1" fill="#74cfa3"/>
    </svg>
    GameLobby
    <span id="limit" hidden>90-second limit</span>
  </header>
  <h1 id="title" tabindex="-1" aria-describedby="note">Server access</h1>
  <p id="note" role="status">Checking your link…</p>
  <noscript>Turn on JavaScript and open a new link from the lobby.</noscript>
  <form hidden id="visit" aria-labelledby="title" aria-describedby="limit warning" autocomplete="off" method="post">
    <label id="label" for="value"></label>
    <input required id="value" aria-describedby="note error help" autocomplete="off" autocapitalize="off" spellcheck="false">
    <p id="error" role="alert"></p>
    <button id="continue" type="submit">Continue</button>
    <p id="help"></p>
    <footer id="warning">
      Only use a link you requested on this device. A forwarded link approves the sender.
      <p>Local test. No real email is sent.</p>
    </footer>
  </form>
</main>
</body></html>`
