# Optional email accounts on loopback

This experiment checks control of a mailbox. It has no default listener, mail provider, sign-in page, or connection to a game. The existing lobby and desktop app work offline as before.

## Run the checks

With the project's locked development tools installed, run these commands from the repository root.

```sh
node --import tsx --test "tests/accounts/*.test.ts"
node --import tsx --test tests/accounts/browser.ts
npm run check
```

The second command uses installed Chrome in headless mode. Two browser contexts each get an empty test page at the listener's origin. Their requests go to the real loopback service. All checks use synthetic mailboxes and in-memory delivery. The restart test removes its temporary database.

## Operator contract

Call [listenAccounts](http.ts) explicitly with a trusted `deliver({ email, code }, signal)` adapter. It returns an ephemeral `origin` on 127.0.0.1, a private `resolve(token)` function, and an asynchronous `close()`. Only the adapter receives the address and code together. Never log the arguments, raw HTTP traffic, or adapter errors.

The adapter must settle promptly, honor cancellation, and resolve only after accepting the message. The service signals cancellation after 15 seconds or on shutdown. A rejected or cancelled delivery cannot enable verification. A stuck adapter holds its slot until it settles.

By default all state lives in memory. An optional `file: { path, key }` keeps verified identities in [SQLite](identities.ts). Supply a dedicated private file outside the repository and a separate, persistent, random 32-byte key. The database holds HMAC-SHA-256 mailbox lookups, random IDs, and a key check. A wrong key fails at startup. Losing the file or key loses the mapping. Anyone with both can test candidate addresses.

Only the operator can resolve an active token to `{ accountId }`. Otherwise it gets `undefined`. Future settings and admission handlers should resolve each request themselves. Keep the ID private to the operator. Never accept a claimed ID from a player or pass these credentials to a game, public listing, or player-run host. Use a separate scoped grant for any future handoff.

## Client and wire format

The trusted shell calls [accountClient(origin)](../../web/network/accounts.ts) on its own origin. The returned `request(email)` method yields a pending handle. Call its `verify(code)` method for a session with `expiresAt`, `status()`, and `revoke()`. Credentials stay in closures. An `offline` or `busy` result leaves revocation unconfirmed. Retry with the same handle. Reloading discards the client handle without revoking the server session.

All [messages](../../shared/accounts.ts) use `POST /accounts`, exact Host and Origin, and UTF-8 `application/json` with at most 1,024 bytes each way. Requests require Content-Length. No encoded bodies, query strings, redirects, cookies for authentication, or cross-origin access. Responses use `Cache-Control: no-store`.

| Request type | Additional fields | Successful response |
| --- | --- | --- |
| `request` | `email` | `pending` with a fresh `challenge`, including for suppressed or failed mail |
| `verify` | `challenge`, eight-digit string `code` | `session` with a fresh `token` and `expiresAt` in Unix milliseconds |
| `status` | Bearer authorization header | `active` |
| `revoke` | Bearer authorization header | `revoked`, including for a previously revoked token |

Every body has a `type` field. Success uses HTTP 200. Invalid input, bad codes, and invalid sessions share HTTP 400 with `invalid`. Overload returns HTTP 429 with `busy`. The client treats transport errors and malformed replies as `offline`. Handles, tokens, and IDs are independent 32-byte random values encoded as lowercase hex.

## Limits

- Addresses use an ASCII subset, at most 254 characters. The local part permits letters, digits, underscores, plus signs, hyphens, and separated dots, up to 64 characters. Domains require at least two labels. Only the domain folds to lowercase for lookup. Aliases can represent separate accounts.
- Each code lasts five minutes from issuance. The service compares a keyed digest bound to the handle and permits five wrong guesses. Success consumes all outstanding challenges for that mailbox before issuing a session. Keep the original handle while waiting. A suppressed retry cannot redeem a previous code.
- The service allows one delivery per minute and three per rolling 15 minutes per lowercased address. All callers share 60 deliveries per 15 minutes, eight in flight, 32 connections, and eight requests per second with a burst of 64.
- Sessions last eight hours with no renewal. The service stores only token digests and limits active sessions to 2,048. The database holds at most 10,000 identities. Restart clears sessions, challenges, and rate limits. Only verified mappings can persist.
- Delivery, codes, and sessions expire when either elapsed time or wall time reaches the deadline. The client accepts a session deadline up to two minutes beyond its own eight-hour estimate to allow for clock skew. The operator enforces the original deadline.

## Before public use

This single-process fixture trusts the machine and its clock. Loopback HTTP cannot authenticate an operator or protect against hostile local software. A public service needs HTTPS on a dedicated trusted origin, an isolated account UI, protected key storage, and a reviewed mail provider. Add shared atomic challenge consumption and revocation, per-source abuse protection, alias and spam controls, delivery monitoring without secrets, retention and deletion policies, and key recovery. No provider, deployment, settings sync, or game admission is included.

Email proves mailbox access at a point in time. Mailbox compromise, reassignment, forwarding, or phishing can transfer access. [NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html#out-of-band) excludes email as an out-of-band authenticator. This flow makes no assurance-level or unique-person claim.

## Design references

- [RFC 5321 §2.3.11](https://datatracker.ietf.org/doc/html/rfc5321#section-2.3.11) and [OWASP email verification](https://cheatsheetseries.owasp.org/cheatsheets/Email_Validation_and_Verification_Cheat_Sheet.html) inform the case policy.
- [OWASP recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) and [session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) inform uniform responses, single-use challenges, opaque tokens, expiry, and logout.
- [Supabase's email code flow](https://supabase.com/docs/guides/auth/auth-email-passwordless) provides a resend precedent. [Community reports of scanners consuming sign-in links](https://github.com/orgs/supabase/discussions/41618) motivate entering a code in the requesting tab.
- Node 22.19 provides the [random number and comparison primitives](https://nodejs.org/download/release/v22.19.0/docs/api/crypto.html) and [experimental SQLite API](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html).
