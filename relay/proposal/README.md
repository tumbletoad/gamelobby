# Private party proposals

The trusted operator creates one [proposal](service.ts) per private party.
Use `createProposal<T>({ catalog, server, leaderId, members, signal, changed, clock? })`.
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
- `cancel(actorId)` returns true only for the current leader of an open proposal.
  Call `end()` on roster change, leader change, or shutdown. An abort also ends the proposal.
  It closes after 90 seconds by either elapsed time or wall time.

## Operator access

`await approve(actorId, choice, request, deadline?)` checks the current play or watch answer.
Pass a function that returns `Promise<T | undefined>` for that actor and listing.
For example, use `() => visitor.approve(gate, password)` with [Consent](../admission/README.md).
Keep the original object, password, and session inside the operator.
Only one request per actor can run until it settles, even across answer changes.
An obsolete result has no effect. A denial or exception sets access to `refused`.
Only approval returns true. Retry after refusal or expiry.

Grants expire 30 seconds from request start or at an earlier `deadline` in Unix milliseconds.
Expiry restores `needed`. Both elapsed time and wall time apply.

`confirm(actorId, commit)` returns `closed` during another commit or after closure.
Other refusals are `leader` for a nonleader, `waiting` for missing answers,
`access` for missing grants, and `empty` when everyone passed.
Otherwise it calls `commit(grants: readonly T[], ids: readonly string[]): boolean` synchronously.
The arrays follow roster order and exclude everyone who passed, including a leader who passed.
Recheck the listing version, capacity, duplicate attendance, and admission for the whole group.
Return false without consuming anything for `refused`, or install all visits and return true
for `confirmed`. Success closes the proposal. The operator owns the visits from then on.

Run `node --import tsx --test "tests/proposal/*.test.ts"` from the repository root.
