# Admin sign-in

How the owner proves who they are to the admin page, and how they get back in when a proof is lost.

This is built in three parts. Part 1 is built: passwords, recovery codes, the forgot flow and the
server code. Part 2 is built: the authenticator app (section 12). Part 3 is built: passkeys
(section 13). Where a detail is fixed by what was built, it is marked **(built)**.

## 1. The rules that never bend

1. Nobody gets in with fewer proofs than this file says.
2. The real owner is never locked out for good. Whoever controls the server machine can always get
   back in.
3. Devices keep syncing the whole time. Device pairing, tokens, notes and history are never touched
   by anything in this file.
4. A recovery code replaces ONE missing proof, never two.
5. Getting past everything needs control of the server machine.
6. There is one admin account.

## 2. The proofs

| Proof               | Needed?            | Part |
| ------------------- | ------------------ | ---- |
| Password            | Always             | 1    |
| Recovery codes      | Always made        | 1    |
| Authenticator app   | The owner's choice | 2    |
| Passkeys            | The owner's choice | 3    |
| Code from the server| Always possible    | 1    |

- **Password**: 12 characters or more, no other rules, up to 1024 bytes. Kept only as a scrypt hash.
- **Recovery codes**: 10 codes, each works once. **(built)** 20 characters in 5 groups of 4, from 31
  letters and digits with no look-alikes (no 0, 1, I, L, O): 99 bits each. Case, spaces and dashes
  are ignored when typed. Kept only as SHA-256 hashes (a code is random and long, so a slow hash
  adds nothing). Compared in constant time against every code that is left.
- **Authenticator app** (part 2): a 6-digit code that changes every 30 seconds. The page never says
  "TOTP". **(built)** Section 12 has every detail.
- **Passkeys** (part 3): a passkey alone signs in. The page never says "WebAuthn". **(built)**
  Section 13 has every detail.
- **Code from the server**: one command on the server machine prints a one-time code. **(built)** 16
  characters in 4 groups of 4, same letters: 79 bits. It works for 15 minutes and once. Only one is
  in force: a new one ends the one before. It is kept in memory alone, so a restart ends it.

## 3. Signing in

- With a passkey alone (part 3). Or:
- With the password. If the authenticator is on, the 6-digit code is asked next (part 2).

## 4. When something is lost

| Lost            | What gets the owner in                                                              |
| --------------- | ----------------------------------------------------------------------------------- |
| Password        | One recovery code, plus the authenticator code if the authenticator is on. Then a new password. Or: sign in with a passkey and set a new password (part 3). |
| Authenticator   | Password plus one recovery code. Then it is set up again or turned off (part 2).    |
| Password and authenticator | The code from the server: a recovery code stands in for one of them, never for both. |
| Everything      | The code from the server. Then a new password and a new set of recovery codes. Parts 2 and 3: it also turns the authenticator and all passkeys off. |

The sign-in page has a link "Forgot password?". Its form asks for one recovery code and the new
password. From there a second link, "I have a code from the server", leads to the form for the
server code.

After any reset (recovery code or server code):

- Every browser session is signed out. The browser that made the reset gets a new session.
- An alert is recorded and shown under Alerts: "The admin password was reset", with the date and how
  it was done.
- A used recovery code is gone. A used server code is gone.
- After a reset with the server code, all old recovery codes are gone, and the page shows the "save
  your codes" step before anything else.

## 5. The "save your codes" step

Recovery codes are shown once, when they are made. The page shows the 10 codes with Copy, Download
and Print, and the owner must type one of them back before going on. Typing it back does not use it
up.

The step is shown:

- in the first start, right after the password is chosen;
- at the next sign-in of an admin that has no saved codes (an admin made before this feature, or
  after a reset with the server code, or when the step was left half-way);
- in Settings, when the owner makes a new set.

**(built)** The server remembers whether the current set was typed back ("saved"). While it was
not, the page shows the step instead of anything else. Making a set always replaces the whole set,
so the old codes stop working at that moment.

## 6. Sensitive changes

These need the password again (part 3: or a passkey shown again) when the last proof of this
session is older than 5 minutes:

- make a new set of recovery codes;
- (part 2) turn the authenticator on or off; (part 3) add or remove a passkey.

Changing the password always asks for the current password in the same form.

**(built)** Each session remembers when it last proved itself (`proved_at`). Signing in, the first
start, a reset and `POST reauth` set it. A session from before this feature has never proved itself.

## 7. Wrong tries

Wrong tries get slower: 5 free tries for an address, then a wait that doubles from 5 seconds up to
15 minutes. There is no permanent lock. **(built)** One throttle is shared by the sign-in, the
password asked again, the recovery code and the server code, so trying one after another gains
nothing. All addresses together have a limit too; an address the owner got in from lately is free
of it.

## 8. Settings in the page

Under Settings, "Sign-in":

- how many recovery codes are left, with a warning at 3 or fewer;
- "Make new recovery codes" (the old ones stop working; needs a fresh password);
- "Change the password" (needs the current password);
- (part 2) the authenticator; (part 3) passkeys, and "Set a new password with a passkey".

## 9. The server command

```
itsyncs reset-code
docker exec itsyncs reset-code
node dist/try/server.mjs reset-code        (the try server)
```

It talks to the running server over the control socket, which only the server's own user can open.
It prints the code and when it ends. The server keeps running and devices keep syncing. It is
refused while there is no admin yet (the setup code is for that) and when the admin's data cannot be
used.

Deleting `db/admin.sqlite` and starting with `ITSYNCS_RESET_ADMIN=yes` stays only for a damaged
or missing `admin.sqlite`.

## 10. What part 1 fixed **(built)**

### Data (`db/admin.sqlite`, version 2)

- `recovery_codes (id, hash UNIQUE, created_at, used_at)`: a row for each code; `used_at` is null
  until it is used.
- `sessions.proved_at`: when the session last proved itself. 0 for sessions from version 1.
- Setting `recovery-codes-saved`: the time the current set was typed back. Absent: not saved.
- A version 1 file is upgraded when it is opened. Nothing in it is lost: the admin, the sessions and
  the settings stay. A server from before this feature refuses a version 2 file ("written by a
  newer version"): it then runs without its admin page, and devices sync on.

### API (`api/admin/…`)

Without a session:

| Route          | Body                    | Does                                                         |
| -------------- | ----------------------- | ------------------------------------------------------------ |
| `POST recover` | `code`, `password`      | Recovery code, new password. Ends all sessions, begins one.  |
| `POST reset`   | `code`, `password`      | Server code, new password. Also drops all recovery codes.    |

With a session:

| Route                         | Body       | Does                                                    |
| ----------------------------- | ---------- | ------------------------------------------------------- |
| `GET account`                 |            | `recoveryCodes: { left, total, saved }`                 |
| `POST reauth`                 | `password` | Proves the session again.                               |
| `POST recovery-codes`         |            | A new set. Answers the 10 codes once. Needs a fresh proof. |
| `POST recovery-codes-saved`   | `code`     | One of the set typed back. Marks the set saved.         |
| `POST password`               | `current`, `password` | As before.                                   |

Refusals: `wrong-code` (403), `no-code` (403: no server code is in force, or it ended),
`reauth-needed` (403), `rate-limited` (429, with `Retry-After`), `password-short`, `password-long`
(400), `first-start` (409), `server-busy`, `starting` (503).

### Alert

`{ kind: "password-reset", cause: "recovery-code" | "server-code" }`, with its time.

### Log

`admin-password-reset` (with `result` naming how), `admin-recovery-refused`,
`admin-server-code-refused`, `admin-server-code-made`, `admin-recovery-codes-made`,
`admin-recovery-codes-saved`, `admin-proved-again`. No code and no password is ever logged.

## 11. What parts 2 and 3 must keep

- **Part 2, forgot password (built, and changed in one point)**: `POST recover` also asks for the
  authenticator code when the authenticator is on, and a wrong authenticator code counts as a wrong
  try. Part 1 wrote that it "runs before the recovery code is looked at". Built is: both are looked
  at, and whichever is wrong the answer is `wrong-code`, so the answer still never tells which one
  was right. Only when the recovery code is right does the answer say that the authenticator code
  is missing or of another time. So a stranger cannot learn from this form whether the
  authenticator is on (section 12.5).
- **Part 2, sign in (built)**: the password alone does not begin a session when the authenticator
  is on. `#signIn` calls `#secondProof`.
- **Part 2, lost authenticator (built)**: password plus one recovery code. The code is used up in
  the same transaction that begins the session (`AdminRecords.addSession` with `code`), and only
  after the password was checked.
- **Parts 2 and 3, lost everything**: `AdminRecords.resetAccount` with `dropCodes: true` is the one
  place a reset with the server code writes. Turning the authenticator off and removing all
  passkeys belong in that same transaction.
- **Parts 2 and 3, sensitive changes**: use `Sessions.isFresh(session)` as `POST recovery-codes`
  does in `api.ts`, and answer `reauth-needed` otherwise. On the page,
  `packages/admin-web/src/components/recovery-codes.tsx` shows how that answer is handled: the same
  form then asks for the password and sends it to `POST reauth` first.
- **Part 3**: a sign-in with a passkey sets `proved_at` like a password does. "Sign in with a passkey
  and set a new password" is a sensitive change of a fresh session that does not need the current
  password; it needs a route of its own, not a weaker `POST password`.
- A recovery code may stand in for one proof only. No route may accept a recovery code in place of
  the password and another recovery code in place of the authenticator in the same request.

## 12. The authenticator app **(built)**

### 12.1 The codes

RFC 6238 over RFC 4226, with `node:crypto` alone: HMAC-SHA-1, 6 digits, a new code every 30
seconds. These three are the only settings that every authenticator app supports (many apps ignore
anything else a QR code asks for and then show codes that never match), so there is no choice. The
tests check the vectors of both RFCs.

- The secret is 160 random bits (20 bytes), the length RFC 4226 recommends. It is shown as base32:
  32 letters and digits.
- A code is accepted for the 30 seconds of now, the 30 before and the 30 after. That covers a clock
  that is a little off and the time typing takes.
- A code works once. The server keeps the newest step it accepted (`last_step`), and accepts only a
  later one. So a code that somebody saw being typed is worth nothing, and after a code from a
  phone that is ahead, the "earlier" code of now is refused too. Two requests with the same code at
  the same moment: one gets in.
- Typed digits may have spaces or a dash between them. Anything else is no code.
- A typed code is compared in constant time with every time that is looked at.

### 12.2 Storage (`db/admin.sqlite`, version 3)

- `authenticator (id = 1, secret BLOB, created_at, last_step)`: one row while the authenticator is
  on, none while it is off. The secret itself is kept, not a hash: the server must make the same
  codes. It is as secret as the file, which only the server's user can read.
- `authenticator_refused (step)`: steps to come whose code was typed too early (12.7).
- A version 2 file is upgraded when it is opened, and nothing in it is lost. A version 1 file goes
  through both upgrades in a row. All of it happens in the one transaction the file is opened with:
  it is of the old version or of the new one, never between. An older server refuses a version 3
  file ("written by a newer version"), runs without its admin page, and devices sync on.
- A secret that is being set up is kept in memory alone, for the session that asked, for 30
  minutes. A restart ends it. Nothing that is not turned on lies on disk.
- The test file of version 2 was written by part 1's own code (commit 5268a6e2):
  `packages/server-store/test/support/admin-v2-file.ts`.

### 12.3 Turning it on

In Settings, and offered as a step of its own in the first start, after the recovery codes. The step
can be skipped.

1. `POST authenticator-setup` needs a fresh password proof. It answers a new secret as `key`
   (base32), as `link` and the `name` of the entry. Nothing is on or off by this.
2. The page shows the link as a QR code, the key in groups of four to type by hand, a button that
   copies the key, and the link itself as a button, "Open in an authenticator app", for a phone
   that cannot scan its own screen.
3. `POST authenticator-on` with a code of the app turns it on. Until then nothing changes: the
   password alone still signs in, and an authenticator that was on before still counts.

The link is `otpauth://totp/ItSyncs:<host>?secret=<key>&issuer=ItSyncs`. `<host>` is the
server's address as the owner types it (the configured public address, or else the address the
browser used), with its port when that is not the usual one. So the app lists it as "ItSyncs" with
the address beside it, and two servers do not look the same. Algorithm, digits and period are left
out: they are what an app takes when nothing is said, and the QR code stays small.

Both calls need the fresh password. The key waits 30 minutes, so when the owner took longer than 5
minutes to install an app, the same form asks for the password and the same key still counts.

The code that turned it on is used up like any other.

### 12.4 Signing in

`POST sign-in` takes `password`, and with the authenticator on also `authenticator` (the 6 digits)
or `recoveryCode`.

- A wrong password is answered `wrong-password`, exactly as with the authenticator off, whatever
  else was sent. Nobody who does not know the password learns whether the authenticator is on.
- The right password alone is answered `authenticator-needed` (403), and begins nothing. The page
  then shows a second screen and sends the password again with the code. The server keeps nothing
  between the two steps, so there is no half-signed-in state to guard.
- The second screen has one field: digits typed or pasted, with or without a space, a numeric
  keyboard on a phone, `autocomplete="one-time-code"`. It sends by itself when 6 digits are in.
- "I can't use my authenticator app" leads to the password plus one recovery code (12.6).

**Wrong tries.** One throttle, as in section 7. A try has succeeded only when both proofs were
right. The right password with a wrong code is a wrong try, and wrong codes slow down exactly like
wrong passwords. The right password alone, with no code, is no guess and is not counted. There is no
permanent lock: the longest wait stays 15 minutes.

### 12.5 A forgotten password with the authenticator on

`POST recover` takes `code` (a recovery code), `password` (the new one), and `authenticator`.

- Both proofs are needed. A second recovery code is not accepted in place of the authenticator's
  code: a recovery code replaces one missing thing, never two.
- A stranger hears `wrong-code` whichever was wrong, the same answer as with the authenticator off.
- When the recovery code is right and the authenticator's code is missing, the answer is
  `authenticator-needed`. The form then shows the field for it. Nothing was used up.
- When both the password and the authenticator are lost, the form points to the code from the
  server.

### 12.6 A lost authenticator

`POST sign-in` with `password` and `recoveryCode` signs in and uses that recovery code up. The
authenticator stays on. The page then shows a screen that says so and offers three things: set the
app up again, turn it off, or leave it for now. The first two need nothing more, because both
proofs were given a moment ago.

### 12.7 Turning it off, or replacing it

Both need a fresh password proof AND a second proof: a code of the app, or a recovery code (which
is used up).

**(built)** A second proof stays fresh for 5 minutes for the session that gave it, like the
password: at sign-in (the app's code, or a recovery code in its place), or later in Settings. Within
that time it is not asked again. It is kept in memory alone, so a restart asks again.

- `POST authenticator-off` with `authenticator` or `recoveryCode`, or neither while the second
  proof is fresh.
- Replacing is `POST authenticator-setup` with the same proof, then `POST authenticator-on` with a
  code of the new app. The old app counts until then.
- The code from the server (`POST reset`) turns the authenticator off in the same transaction that
  sets the new password and drops the recovery codes.
- Turning it on, off or replacing it leaves other browsers signed in. "Sign out everywhere" ends
  them.

Refusals: `reauth-needed`, `authenticator-needed`, `wrong-code`, `other-time`, `no-setup` (409: no
secret waits for this session, or it waited longer than 30 minutes), `rate-limited`.

### 12.8 A clock that is wrong

A code that fits no time near now is looked for up to 15 hours each side (a phone whose time zone
was set wrong by hand is off by whole hours). If it fits there, it is still refused, but the answer
is `other-time` with `serverTime`, and the page says that the clock of the server or of the phone
may be wrong, and shows the server's time beside the browser's.

What this must not give away:

- It is told only to somebody who gave another proof already: the right password at sign-in, a
  session in Settings, or a right recovery code in the forgot form. Nobody else is ever told, and
  for nobody else is the wider search even made.
- A code of the past is worth nothing: it is from before the last accepted step.
- A code of a time to come would be worth waiting for. So its step is written down as refused, and
  that code never opens anything, also when its time has come. The owner loses nothing: the code of
  the next half-minute works.
- It counts as a wrong try like any other.

### 12.9 Alerts and log

Alerts, recorded like the password reset: `{ kind: "authenticator-on" }`,
`{ kind: "authenticator-replaced" }`, `{ kind: "authenticator-off", cause: "settings" |
"server-code" }`.

Log: `admin-authenticator-on`, `admin-authenticator-replaced`, `admin-authenticator-off` (with
`result` naming where), `admin-authenticator-shown`, `admin-authenticator-refused` (with `result`
`wrong-code` or `other-time`). `admin-signed-in` says `second` when a second proof was given. No
key and no code is ever logged.

### 12.10 API added

| Route                        | Body                                  | Does                                   |
| ---------------------------- | ------------------------------------- | -------------------------------------- |
| `POST sign-in`               | `password`, `authenticator` or `recoveryCode` | As 12.4 and 12.6.              |
| `POST recover`               | `code`, `password`, `authenticator`   | As 12.5.                               |
| `GET account`                |                                       | Also `authenticator: { on, since, proved }`. `proved`: this session's second proof is fresh. |
| `POST authenticator-setup`   | `authenticator` or `recoveryCode` when one is on | Answers `key`, `link`, `name`, `replaces`. |
| `POST authenticator-on`      | `authenticator`                       | Turns the app that was set up on.      |
| `POST authenticator-off`     | `authenticator` or `recoveryCode`     | Turns it off.                          |

### 12.11 What part 3 must keep

- A passkey alone signs in (section 3), so a passkey is the password and the second proof in one.
  Where the authenticator is on, a passkey sign-in does not ask for its code.
- `#secondProof` in `api.ts` is the one place a second proof is checked, and
  `Sessions.isSecondFresh` / `proveSecond` the one place its freshness is kept.
- `AdminRecords.resetAccount` with `dropCodes: true` now also deletes the authenticator. The
  passkeys go in the same place.
- `ADMIN_VERSION` is 3. The next upgrade is a `FROM_3` list in `UPGRADES`.

## 13. Passkeys **(built)**

A passkey is a key pair that a device, a password manager or a security key keeps. The server keeps
the public half. To sign in, the server sends a random question, the passkey signs it after it has
checked the person (fingerprint, face, PIN or screen lock), and the server checks the signature.
Nothing secret is ever typed, and nothing on the server lets anybody sign in.

### 13.1 The rules

- A passkey alone signs in: one press, no password, no code. It is the password and the second
  proof in one. Where the authenticator is on, a passkey sign-in does not ask for its code.
- It is the owner's choice. The password always stays, and a passkey can never be the only way in:
  it works only at one address, and that address can change.
- Lost password: sign in with a passkey, and set a new password (13.8).
- Lost passkey: sign in the usual way, and remove it (13.7).
- Lost everything: the code from the server removes every passkey, in the one transaction that sets
  the new password, drops the recovery codes and turns the authenticator off.
- Adding or removing a passkey is a sensitive change (section 6): it needs a fresh proof, and where
  the authenticator is on, its fresh second proof too, by the rule of 12.7.

Every state has a way back: the password and the recovery codes are untouched by anything a passkey
does, and the code from the server is always there.

### 13.2 The library

The checks are made by `@simplewebauthn/server`, version 14.1.0 exactly (MIT). It is the one
dependency this feature adds to the server. It has no native part and no install script, needs Node
22 or newer, and brings 23 packages with it, all MIT but `asn1js` (BSD-3-Clause),
`reflect-metadata` (Apache-2.0) and `tslib` (0BSD). `npm run lint` accepts all of them. No CBOR, COSE
or attestation is read by code of this repository.

On the page the matching helper `@simplewebauthn/browser`, version 14.0.0 exactly (MIT, no
dependency), calls the browser's `navigator.credentials`. It is bundled into the page like the rest.

### 13.3 What is fixed, and why

| Setting | Value | Why |
| ------- | ----- | --- |
| Address a passkey belongs to (RP ID) | The host name of `ITSYNCS_PUBLIC_URL`, when that is `https` and a name. For a browser on the server's own machine: `localhost`. | A browser signs the address into every answer. It is taken from the server's settings and never from a header of the request, which whoever sends it chooses. |
| Expected origin | The origin of `ITSYNCS_PUBLIC_URL`. On the machine itself: `http://localhost:<port>`, with the port of the socket the request came in on. | The same. The port is the one the server listens on, read from the socket, not from `Host`. |
| No public address, or one that is `http`, or a number | No passkeys over HTTPS. | There is no address to tie them to without believing a header. A browser takes no passkey for a number. |
| Attestation | `none` | Nothing depends on who built the passkey, so none is asked for and nothing about the device is told. |
| Discoverable (resident key) | `required` | The sign-in has no user name to look a passkey up by: the device finds it. So the server tells nobody which passkeys exist. |
| User verification | `required`, and checked in every answer | A passkey alone signs in, so it must prove the person, not only that the device is there. An answer without it is refused. |
| Algorithms | ES256 (-7) and RS256 (-257) | Every passkey there is can make one of the two. |
| Question (challenge) | 32 random bytes from `node:crypto`. Works once, for 5 minutes. | Gone from the server's memory as soon as an answer to it is looked at, right or wrong. |
| Whose question | Signed out: the browser that got the cookie `__Host-itsyncs-ask` (`itsyncs-local-ask` on the machine itself; `HttpOnly`, `SameSite=Strict`, 5 minutes). Signed in: the session. | An answer to another browser's question opens nothing. Only the SHA-256 of the cookie is kept. At most 10,000 questions wait; the oldest goes. |
| Count (signature counter) | Must be later than the one before. A passkey that stays at 0 is taken. | A count that goes back means a second copy. It is refused, and an alert says so (13.9). Synced passkeys do not count, and stay at 0. The new count is written in the same SQL statement that checks it. |
| The same device twice | `excludeCredentials` lists the passkeys of this address. | The device says that it has one, and makes no second. |
| Transports | Kept as the browser told them. | They are given back in `excludeCredentials`. |
| Backup flags | Kept, and renewed at each use. | The list says where a passkey lives (13.7). |
| What a passkey calls the admin | 16 random bytes, made once, kept as the setting `passkey-user`. Name `admin`, shown as "ItSyncs admin". | It says nothing, and it stays the same, so a device given a second passkey replaces its first. |
| Most passkeys | 20 | A list a person can still read. |

The count is checked by this repository's code after the library has checked everything else, so a
right signature with a low count can be told apart from a wrong signature: only the first is a sign
of a copy. The rule is the standard's.

### 13.4 Storage (`db/admin.sqlite`, version 4)

- `passkeys (id, credential BLOB UNIQUE, public_key BLOB, counter, transports, backup_eligible,
  backed_up, rp_id, aaguid, name, created_at, last_used_at)`. Neither the passkey's own name
  (`credential`) nor the public key is a secret. `rp_id` is the address the passkey belongs to.
  `aaguid` is the kind of thing that keeps it, as it said itself; the page does not show it yet.
- A number (`id`) is never given a second time.
- A version 3 file is upgraded when it is opened, and nothing in it is lost. Versions 1 and 2 go
  through every upgrade in a row, in the one transaction the file is opened with. An older server
  refuses a version 4 file, runs without its admin page, and devices sync on.
- `ADMIN_DATA_VERSION` in `data-folder.ts` is 4 with it. The two must always be equal.
- The test file of version 3 was written by part 2's own code (commit 2cb9b689):
  `packages/server-store/test/support/admin-v3-file.ts`.
- Questions that wait, and when a session last showed a passkey, are kept in memory alone. A restart
  asks again.

### 13.5 Signing in

1. `POST passkey-ask` answers what the browser needs (`options`) and sets the cookie. The answer is
   the same whether there is a passkey or none.
2. The browser finds a passkey, checks the person, and signs.
3. `POST passkey-sign-in` with `passkey` (what the browser gave) begins a session. The session has
   the fresh password proof, the fresh second proof and the fresh passkey proof.

- Whatever is wrong (no such passkey, a removed one, another address, another question, the person
  not checked, a wrong signature, a count that went back), the answer is `wrong-passkey`, the same
  bytes. A stranger learns neither whether there is a passkey nor whether the authenticator is on.
  Tests compare the answers of a server with and without each.
- A question that is gone (answered, older than 5 minutes, or another browser's) is answered
  `passkey-expired`. That depends on the question alone.
- **Wrong tries**: the one throttle of section 7. A refused answer is a wrong try like a wrong
  password. An answer to no question guessed nothing, and is not counted.
- On the page: a button "Sign in with a passkey" below the password. Where the browser can, it also
  offers its passkeys in the list under the password field (`autocomplete="current-password
  webauthn"`), and a browser that cannot simply does not. The page asks for a question when it
  loads, so nothing stands between the press and the browser's window, and renews it every 4
  minutes.
- A passkey from that list that the server refused is not offered again by itself, only after a
  press of the button. So nothing that answers without a person can send one wrong answer after
  another and use the tries up.
- "Nothing was chosen, so nobody was signed in" is said calmly, as a status and not as a fault. A
  browser says the same for "closed", "nothing chosen" and "waited too long", on purpose.

### 13.6 Where passkeys cannot work

A browser offers passkeys only over `https`, or at `localhost`. The page checks the browser, the
server says whether the address fits, and then the page shows no button that would only fail, and
one sentence in its place:

| Where | Sentence |
| ----- | -------- |
| Plain `http` at a name that is not `localhost` | Passkeys work only at an address that starts with https, or at localhost on the server's own machine. |
| A browser without passkeys | This browser can't use passkeys. |
| Another address than the configured one, such as `127.0.0.1` | Passkeys work only at `<address>`, and this page was opened at another address. |
| HTTPS with no public address in the settings | Passkeys need the server's address: write it into ITSYNCS_PUBLIC_URL in the server's settings, and start the server again. |
| The sign-in page, at an address that does not fit | Passkeys do not work at the address this page was opened at. |

The sign-in page is not told the address that would fit: a stranger who came by another name does
not learn it. Whether the page was opened at the right address is read from `Host` for these words
alone. What a passkey signs is checked against the configured address.

Settings say plainly: "A passkey belongs to this address, `<address>`. If the server's address
changes, the passkeys stop working, and you sign in with your password." A passkey of another address
stays in the list, marked as such, so it can be removed.

### 13.7 Settings

Under Settings, "Sign-in", below the authenticator app:

- **Add**: the server is asked first (`POST passkey-setup`), with whatever proof it wants. Then the
  owner names the passkey; the field begins with a name from the browser, such as "Chrome on
  Windows". Then the browser makes it, and `POST passkey-add` checks and keeps it. Nothing is added
  before that.
- **List**: name, when it was added, when it was last used, and where it lives: "Kept in your
  password manager and available on your other devices.", "Only on the device it was made on.", or
  "On a security key."
- **Rename**: needs a session and nothing more, as it changes no way in.
- **Remove**: a confirmation that names the passkey, says that the password keeps working, and
  says so when it is the last one. Removing the last one is fine. It also says that the passkey
  stays where it is kept until it is deleted there.
- The first start offers a passkey once, as a step of its own after the authenticator app, with
  "Skip for now". Where no passkey can work, the step says why and goes on.

### 13.8 A new password after a passkey

`POST passkey-password` with `password` sets a new password without the old one. It is a route of
its own; `POST password` goes on asking for the current password. It needs a passkey shown for this
session in the last 5 minutes: at the sign-in, or again with `POST passkey-again` and `POST reauth`
with `passkey`. A session that only gave the password is refused with `passkey-needed`, however
fresh. Every session ends and this browser gets a new one. Recovery codes, the authenticator and the
passkeys stay as they are. The alert "The admin password was reset" says that a passkey did it.

`POST reauth` takes `password` or `passkey`, never both. A passkey shown again counts as the password
given again and as the second proof, as a sign-in with it does.

### 13.9 Alerts and log

Alerts: `{ kind: "passkey-added" }`, `{ kind: "passkey-removed", cause: "settings" | "server-code" }`,
`{ kind: "passkey-refused" }` (a right signature whose count went back),
`{ kind: "password-reset", cause: "passkey" }`.

Log: `admin-passkey-added`, `admin-passkey-removed` (with `result` naming where),
`admin-passkey-refused` (with `result` `wrong`, `counter` or `not-added`), `admin-passkey-renamed`.
`admin-signed-in` and `admin-proved-again` say `second: "passkey"`. `admin-password-reset` says
`result: "passkey"`. No question and no cookie is ever logged.

### 13.10 API added

Without a session:

| Route                  | Body      | Does                                                        |
| ---------------------- | --------- | ----------------------------------------------------------- |
| `GET session`          |           | Also `passkeys`: whether one can work at this address.       |
| `POST passkey-ask`     |           | Answers `options`, and sets the cookie of the question.     |
| `POST passkey-sign-in` | `passkey` | Signs in with a passkey alone.                              |

With a session:

| Route                    | Body                                    | Does                                    |
| ------------------------ | --------------------------------------- | --------------------------------------- |
| `GET account`            |                                         | Also `passkeys: { here, address, proved, most, list }`. Each of `list`: `id`, `name`, `addedAt`, `lastUsedAt`, `synced`, `securityKey`, `address`, `here`. |
| `POST passkey-again`     |                                         | Answers `options` to show a passkey again. |
| `POST reauth`            | `password` or `passkey`                 | Proves the session again.               |
| `POST passkey-setup`     | `authenticator` or `recoveryCode` when the app is on | Answers `options` for a new passkey. Needs the fresh proofs. |
| `POST passkey-add`       | `passkey`, `name`                       | Checks and keeps the new passkey.       |
| `POST passkey-rename`    | `id`, `name`                            | A name of up to 60 characters.          |
| `POST passkey-remove`    | `id`, and the proof as for the setup    | Removes it. Needs the fresh proofs.     |
| `POST passkey-password`  | `password`                              | As 13.8.                                |

Refusals: `wrong-passkey` (403), `passkey-expired` (403), `passkey-needed` (403), `reauth-needed`,
`authenticator-needed`, `no-passkeys-here` (409: there is no address passkeys belong to),
`no-setup` (409: no question waits for this session), `passkey-exists` (409), `too-many-passkeys`
(409), `bad-passkey-name` (400), `unknown-passkey` (404), `rate-limited`.

### 13.11 Tests

- The server's tests make real signatures with a passkey in software
  (`packages/server-app/test/support/soft-passkey.ts`): a key pair, the bytes a passkey signs, and
  the signature, for ES256 and RS256. They show that each of these is refused: another origin,
  another port, the hash of another address, another question, a question answered before, another
  browser's question, the person not checked, a signature of another key, bytes changed after
  signing, a count that went back, a passkey nobody added, and a passkey that was removed.
- The page's tests drive a real Chrome with its passkey in software (the `WebAuthn` part of the
  DevTools protocol) against the real server: `packages/admin-web/browser/passkeys.test.ts`.

### 13.12 Not built

- A passkey is not offered in place of the password where a change asks for the password again. An
  owner who forgot the password sets a new one first (13.8).
- The page does not tell the browser to forget a passkey that was removed on the server.
- With `attestation: "none"` a browser may still send a statement with a certificate. The library
  then checks it, and may ask the certificate's issuer whether it was revoked. Only a signed-in owner
  with fresh proofs can cause that.
