# Admission for one published server

The trusted operator owns one [admission handle](service.ts) per live listing.
The handle runs in memory in one Node process. It opens no listener.

## Operator API

- `createAdmission({ listingId, signal, clock? })` takes the directory's 32-character lowercase
  hex ID and the host approval signal. The optional clock returns monotonic milliseconds.
  Keep the same handle across lease renewals and map changes.
- `await gate.setAccess({ accountsOnly, password? })` enables joins on success.
  Omit the password for open access. A password contains 1 to 128 UTF-16 code units of well-formed text.
  Every call immediately revokes outstanding approvals and pending checks. Only the latest call
  can enable joins. Publish matching access flags only after success. A failed update returns `false`.
- `await gate.approve(principal, password?)` returns a private, single-use token valid for 30 seconds.
  Keep each token with the consenting visitor at the operator. Omit the password on open listings.
- `gate.redeem([token, ...])` checks 1 to 64 distinct principals together. Success consumes the
  tokens and returns server-local aliases in input order. Approval and redemption both return
  `undefined` on refusal. A failed group consumes no tokens.
- Before calling `gate.ban(alias)`, authenticate the host and look up the current member in the room.
  A server-specific prefix catches foreign aliases but cannot prove membership. A `true` result
  blocks pending approvals and future sessions until shutdown. Disconnect the member separately.
  At 2,048 bans the handle keeps existing bans and returns `false` for new ones.
- `gate.close()` or host revocation permanently clears the handle. Close it on withdrawal or
  lease expiry. A new handle has different aliases and no prior bans.

## Trust and limits

Build each principal from the operator's own session. For an account, capture the 64-character
hex `accountId` from `resolve(token)` and pass `{ accountId, current: () => resolve(token)?.accountId === accountId }`.
For a guest, use `{ visitorId, current }` with a private operator-generated ID of 16 to 128 base64url
characters. Check that the same visitor session is still active. A new guest identity can bypass
a guest ban. Use accounts-only access when moderation must follow an account.

The synchronous `current` check runs at approval and redemption. Keep it local and side-effect free.
Never trust claims from party messages or device IDs. Keep addresses, credentials, approvals,
and principals out of host and game messages. Only the moderation alias may go to the host.
Check the roster and capacity before redemption. Install the entire group without yielding.
The room owns seat allocation, duplicate attendance checks, and continued session enforcement.

Each listing allows 256 pending approvals, four per identity. Each identity gets five password
checks and recovers one every 12 seconds. The listing allows a burst of 64 checks and four
password updates. Each budget recovers one per second. Malformed passwords and busy refusals
at the job limit spend no attempts. Expired approvals and idle rate limits are pruned on use.
The module accepts at most 16 concurrent [scrypt](https://nodejs.org/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback)
jobs across listings. It uses [OWASP's 16 MiB parameters](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt).
Refusals can differ in timing. Any future network adapter needs its own transport protection,
request limits, and control over who can publish.

Run `node --import tsx --test "tests/admission/*.test.ts"` from the repository root.
