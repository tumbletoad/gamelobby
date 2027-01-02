import { createHash } from 'node:crypto'
import { soloApprovalMs } from '../admission/service'

// Neither the document nor its script includes a listing, address or credential.
const clear = "history.replaceState(null, '', '/access')"
const busy = 'The operator is busy. Wait a moment, then open a new link from the lobby.'
const script = `
let openKey = location.hash.slice(1)
${clear}

const waiting = step => step === 'full' || step === 'reconnecting'
const lastRetry = step => step === 'code' ? 4 : 2
const destination = data => (data.choice === 'play' ? 'Play' : 'Watch') + ' on ' + data.name

async function readReply(response, previous, retries) {
  const length = Number(response.headers.get('content-length'))
  if ((response.status !== 200 && response.status !== 410) || response.headers.get('content-type') !== 'application/json' ||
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
  const canApprove = previous && (previous.step === 'password' ||
    (previous.step === 'code' && !previous.password) || waiting(previous.step))
  if (response.status === 410) {
    if (canApprove && size === 1 && (data.reason === 'changed' || data.reason === 'gone' || waiting(data.reason))) return data
    return
  }
  if (step === 'approved') {
    if (size === 1 && canApprove) return data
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
  if (waiting(step)) {
    if (canApprove && !retry && remaining <= ${soloApprovalMs}) return data
    return
  }
  if (retry) {
    if (step === previous.step && retries < lastRetry(step)) return data
  } else if ((previous.step === 'email' && step === 'code') ||
      (previous.step === 'code' && password && step === 'password')) return data
}

addEventListener('DOMContentLoaded', () => {
  const terminal = document.documentElement.hasAttribute('data-terminal')
  const find = id => document.getElementById(id)
  const form = find('visit')
  const input = find('value')
  const button = find('continue')
  const title = find('title')
  const note = find('note')
  const error = find('error')
  const limit = find('limit')
  const back = 'Return to the lobby to try again.'
  const request = new AbortController()
  note.textContent = 'Checking your link…'
  let tab = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  let prompt, timer, retries = 0, end = Infinity, wall = Infinity

  function finish(heading, detail) {
    clearTimeout(timer)
    request.abort()
    tab = openKey = input.value = error.textContent = ''
    form.hidden = limit.hidden = true
    document.title = heading + ' · GameLobby'
    title.classList.add('outcome')
    title.classList.toggle('approved', heading === 'Visit approved')
    title.textContent = heading
    note.removeAttribute('role')
    note.textContent = prompt ? destination(prompt) + '. ' + detail : detail
    prompt = undefined
    title.focus()
  }

  function expired() {
    finish('This link is no longer active',
      'This link was already used, expired or closed. Check the server in the lobby and request a new link.')
  }

  function tick() {
    const left = Math.min(end - performance.now(), wall - Date.now())
    if (left <= 0) return finish('This link timed out', 'Check the lobby before requesting a new link.')
    const seconds = Math.ceil(left / 1000)
    limit.textContent = seconds + (seconds === 1 ? ' second left' : ' seconds left')
    timer = setTimeout(tick, Math.ceil(left - (seconds - 1) * 1000))
  }

  async function send(body) {
    button.disabled = input.disabled = true
    input.value = error.textContent = ''
    button.textContent = 'Checking…'
    try {
      const response = await fetch('/access', {
        method: 'POST', credentials: 'omit', redirect: 'error', mode: 'same-origin', referrerPolicy: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: request.signal
      })
      if (!tab) return
      if (response.status === 409) return expired()
      // The server can decline even a valid final code.
      if (response.status === 403) return finish('Visit declined', 'Access was not granted. ' + back)
      if (response.status === 429) return finish('Try again shortly', '${busy}')
      const data = await readReply(response, prompt, retries)
      if (!tab) return
      if (response.status === 410) {
        if (data?.reason === 'changed') return finish('The server changed', 'Refresh the server list in the lobby.')
        if (data?.reason === 'gone') return finish('Server unavailable', 'Choose another server in the lobby.')
        if (data?.reason === 'full') return finish('The server is full', 'Check for a place in the lobby later.')
        if (data?.reason === 'reconnecting') return finish('The host is reconnecting', back)
        return expired()
      }
      if (!data) return finish('Couldn’t check access', back)
      if (data.step === 'approved') return finish('Visit approved', 'Close this tab and return to the lobby to continue.')
      const repeated = data.step === prompt?.step
      prompt = data
      retries = data.retry ? retries + 1 : 0
      clearTimeout(timer)
      end = Math.min(end, performance.now() + data.remaining)
      wall = Math.min(wall, Date.now() + data.remaining)
      tick()
      if (!tab) return
      title.textContent = destination(data)
      document.title = title.textContent + ' · GameLobby'
      button.disabled = form.hidden = limit.hidden = false
      if (waiting(data.step)) {
        find('field').hidden = true
        find('rule').textContent = 'Up to 30 seconds to retry, within the original 90-second limit.'
        note.setAttribute('role', 'status')
        note.textContent = data.step === 'full'
          ? repeated ? 'The server is still full.' : 'The server is full.'
          : repeated ? 'The host is still reconnecting.' : 'The host is reconnecting.'
        find('help').textContent = 'Your approval still works for this visit. No place is held for you.'
        button.textContent = 'Try again'
        button.focus()
        return
      }
      const email = data.step === 'email'
      const code = data.step === 'code'
      note.textContent = 'Use the password the host shared with you.'
      if (email) note.textContent = terminal ? 'Use a made-up address ending in @example.test.' : 'Sign in with a test email address.'
      if (code) note.textContent = terminal ? 'Enter the eight digits shown in the trial terminal.' : 'Enter the eight digits from the test inbox.'
      find('help').textContent = code ? 'No code? Wait a minute, then get a new link. After 3 codes, wait 15 minutes.' +
        (terminal ? ' Codes for Settings count too.' : '') : ''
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
      input.disabled = false
      if (data.retry) {
        if (email) input.value = body.value
        input.setAttribute('aria-invalid', 'true')
        error.textContent = (email ? (terminal ? 'Try a name ending in @example.test.' : 'Use a format like name@example.test.') :
          code ? 'That code didn’t work.' : 'Access denied. Try again.') +
          (retries === lastRetry(data.step) ? ' One try left.' : '')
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
  color-scheme: light;
  --page: #eef0ef; --paper: white; --field: #fafbfa; --text: #1a1d1c;
  --accent: #12694a; --hover: #0e5a3f; --button: white; --disabled: #e6f1ec;
  --dim: #5a625e; --line: #e0e4e2; --error: #a4262c;
  --gap: clamp(14px, 4vw, 20px);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #1c1f1e; --paper: #252928; --field: #1c1f1e; --text: #eef1ef;
    --accent: #74cfa3; --hover: #8adbb3; --button: #0c2219; --disabled: #2c4138;
    --dim: #aab3af; --line: #3b4240; --error: #ff9d98;
  }
}
* { box-sizing: border-box }
body {
  margin: 0; padding: clamp(12px, 50svh - 17rem, 18svh) 12px 12px;
  font: 16px/1.5 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif;
  background: var(--page); color: var(--text);
}
main {
  max-width: 26rem; margin-inline: auto; padding: clamp(16px, 5vw, 32px); overflow-wrap: anywhere;
  border: 1px solid var(--line); border-radius: 12px; background: var(--paper);
  box-shadow: 0 2px 6px #0001;
}
header { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-weight: 600 }
#limit { margin-left: auto; font-size: .875rem; font-weight: 400; color: var(--dim); font-variant-numeric: tabular-nums }
h1 { margin: var(--gap) 0 6px; text-wrap: balance;
  font: 600 clamp(1.375rem, 6vw, 1.65rem)/1.25 'Segoe UI Variable Display', system-ui, sans-serif }
p { margin: 0; color: var(--dim) }
form { margin-top: var(--gap) }
label { font-weight: 600 }
input, button { display: block; width: 100%; padding: 10px 12px; border-radius: 6px; font: inherit }
input { margin-top: 6px; border: 1px solid #868e8a; background: var(--field); color: inherit }
input[inputmode=numeric] { letter-spacing: .24em; font-variant-numeric: tabular-nums }
button { font-weight: 600; background: var(--accent); color: var(--button);
  border: 1px solid transparent; cursor: pointer }
button:enabled:hover { background: var(--hover) }
button:disabled { background: var(--disabled); color: var(--accent); cursor: progress }
:focus-visible { outline: 2px solid currentColor; outline-offset: 3px }
h1.outcome:focus-visible { outline: none }
h1.approved { color: var(--accent) }
button:focus-visible { outline-color: var(--accent) }
#error, #help, footer { font-size: .875rem; line-height: 1.25rem }
#error { min-height: 1.25rem; margin: 8px 0; color: var(--error) }
input[type=email] + #error { min-height: 2.5rem }
@media (max-width: 24rem) {
  #error { min-height: 2.5rem }
}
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
export const html = (terminal = false) => `<!doctype html>
<html lang="en"${terminal ? ' data-terminal' : ''}><head>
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
    <span id="limit" role="timer" aria-live="off" hidden></span>
  </header>
  <h1 id="title" tabindex="-1" aria-describedby="note">Server access</h1>
  <p id="note"></p>
  <noscript><p>JavaScript is required to approve a visit. Do not share this page's address. Close this tab and open a new link from your lobby with JavaScript enabled.</p></noscript>
  <form hidden id="visit" aria-labelledby="title" autocomplete="off" method="post">
    <span id="rule" hidden>You have 90 seconds from the time you request the link.</span>
    <div id="field">
      <label id="label" for="value"></label>
      <input required id="value" aria-describedby="note error help rule warning" autocomplete="off" autocapitalize="off" spellcheck="false">
      <p id="error" role="alert"></p>
    </div>
    <button id="continue" type="submit" aria-describedby="title note help rule warning">Continue</button>
    <p id="help"></p>
    <footer id="warning">
      Only use a link you requested on this device. If someone sent you this link, approving it lets them in.
      <p>Local test. No real email is sent.</p>
    </footer>
  </form>
</main>
</body></html>`
