import type { Controls, View } from '../interface'
import { button, el, setText } from './dom'

const STORED_NAME = 'gamelobby.name'

// Storage can be blocked. The name is a convenience, so carry on without it.
function recallName(): string {
  try {
    return localStorage.getItem(STORED_NAME) ?? ''
  } catch {
    return ''
  }
}

function rememberName(name: string): void {
  try {
    localStorage.setItem(STORED_NAME, name)
  } catch {}
}

/** One name and one action. An invitation decides whether that action joins or creates. */
export function createEntry(controls: Controls) {
  const name = el('input', 'field')
  name.id = 'player-name'
  name.name = 'nickname'
  name.maxLength = 24
  name.required = true
  name.setAttribute('autocomplete', 'nickname')
  name.spellcheck = false
  name.value = recallName()

  const label = el('label', 'label', 'Your name')
  label.htmlFor = name.id
  const invitation = el('p', 'invitation')
  const submit = button('Create party', 'primary')
  const createInstead = button('Create a new party instead', 'text', () => enter(''))
  const form = el('form', 'entry', invitation, el('div', 'entry-row', el('div', 'entry-name', label, name), submit), createInstead)

  let code = ''
  let connected = false
  let pending = 0

  function refresh(): void {
    submit.disabled = createInstead.disabled = !connected || pending !== 0
  }

  function settle(): void {
    clearTimeout(pending)
    pending = 0
    refresh()
  }

  function enter(withCode: string): void {
    name.value = name.value.trim()
    if (!connected || pending || !form.reportValidity()) return
    rememberName(name.value)
    // Any new view settles this. The timer covers a server that never answers.
    pending = window.setTimeout(settle, 4000)
    refresh()
    controls.send(withCode ? { type: 'join', name: name.value, code: withCode } : { type: 'create', name: name.value })
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    enter(code)
  })

  return {
    element: form,
    focus: () => (name.value ? submit : name).focus({ preventScroll: true }),
    update(view: View) {
      code = view.inviteCode
      connected = view.connected
      invitation.hidden = createInstead.hidden = !code
      setText(invitation, `You are invited to party ${code}.`)
      setText(submit, code ? 'Join party' : 'Create party')
      settle()
    },
  }
}
