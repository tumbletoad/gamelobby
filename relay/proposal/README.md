# Private party proposals

The trusted operator creates one [proposal](service.ts) per private party.
Use `createProposal<T>({ catalog, server, leaderId, members, signal, changed, discard?, clock?, holdForParty? })`.
Pass a directory listing and 1 to 64 distinct party UUIDs, including the leader.
Invalid inputs throw. The optional clock returns elapsed milliseconds.

## Party state

- `snapshot()` returns a detached [Proposal](../../shared/proposal.ts) or `undefined` after closure.
  Broadcast the initial snapshot and read it again on each synchronous `changed()` notification.
  Only send snapshots to this private party. Check parsed JSON with
  `validProposal(catalog, value, members)`. The operator enforces expiry.
- Authenticate each actor and match the proposal ID before dispatch.
  `answer(actorId, choice)` accepts `play`, `watch`, or `pass` and returns a boolean.
  Unanswered members have no entry. Repeating a choice keeps its approval.
  Changing it discards approval. A pass has no access field.
- If an actor loses their connection or their access changes before confirmation, call
  `resetAccess(actorId)`. After a refusal, recheck each visitor’s session and reset anyone
  who signed out. A refusal alone does not say which visitor needs a new approval.
  It preserves a play or watch choice, resets access to `needed`, and invalidates any
  pending result. The request keeps its slot until it settles. A reset returns false
  during commit, after closure, or without a play or watch answer.
- `cancel(actorId)` returns true only for the current leader of an open proposal.
  Call `end()` if the listing closes, the roster or leader changes, or the operator shuts down.
  An abort also ends the proposal.
  It closes after 90 seconds by either elapsed time or wall time.

## Operator access

`await approve(actorId, choice, request, deadline?)` checks the current play or watch answer.
Pass a function that returns `Promise<T | undefined>` for that actor and listing.
For example, use `() => visitor.approve(gate, password)` with [Consent](../admission/README.md).
Keep the original object, password, and session inside the operator.
Only one request per actor can run until it settles, even across answer changes.
An obsolete result cannot restore access. A denial or exception sets access to `refused`.
Only approval returns true. Retry after refusal or expiry.

By default, grants expire 30 seconds from request start. An earlier `deadline` in Unix
milliseconds shortens the hold. Expiry restores `needed`. Both elapsed time and wall time apply.

For a group deciding together, the operator can set `holdForParty: true` and request
`'party'` consent. Both settings belong to the operator. Never read them from a message.
The grant lasts at most 90 seconds from request start and ends with the original proposal.
Wrap the exact choice and opaque consent in a private permit. For example, with
`createProposal<Permit>` and the authenticated actor's visitor, use this approval call.

```ts
type Permit = Readonly<{ choice: 'play' | 'watch'; consent: Consent }>
const proposal = createProposal<Permit>({
  catalog, server, leaderId, members, signal, changed, holdForParty: true,
  discard: permit => discardVisit(permit.consent)
})
await proposal.approve(actorId, choice, async () => {
  const consent = await visitor.approve(gate, password, 'party')
  return consent && Object.freeze({ choice, consent })
})
```

The optional `discard(value)` callback releases unused grants synchronously after
the proposal clears their state. It covers choice changes, access resets, expiry,
cancellation, shutdown, and stale results, even after closure. Keep the callback
synchronous and free of exceptions. A refused commit keeps grants for another try
while the proposal stays open. A successful commit takes ownership of all its grants.

Keep no other copy of the permit or consent. Never cache the password. Only redeem
the permits that the live proposal supplies to the commit callback. A token alone
cannot establish that the party, proposal, or answer is still current.

`confirm(actorId, commit)` returns `closed` during another commit or after closure.
Other refusals are `leader` for a nonleader, `waiting` for missing answers,
`access` for missing grants, and `empty` when everyone passed.
Otherwise it calls `commit(grants: readonly T[], ids: readonly string[]): boolean` synchronously.
The arrays follow roster order and exclude everyone who passed, including a leader who passed.
Recheck the listing version, capacity, duplicate attendance, and admission for the whole group.
Return false without consuming anything for `refused`, or install all visits and return true
for `confirmed`. Success closes the proposal. The operator owns the visits from then on.

Run `node --import tsx --test "tests/proposal/*.test.ts"` from the repository root.
