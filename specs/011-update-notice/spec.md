# 011: The admin page tells when a newer version exists

Status: built. Server: `packages/server-app/src/update-check.ts`, `how-it-runs.ts`. Page:
`packages/admin-web/src/components/update.tsx`. Guide: `docs/BACKUP-AND-UPDATES.md`, "New versions".

## 1. Why

The owner asked for it: "on docker admin page make a way so that it check if there are new update on
sync so user can get the notification". ItSyncs is an early version, and a fix for a fault or a
security problem only helps a person who hears that it exists.

A self-hosted server that asks anything of the internet is a matter of trust. So this spec says
exactly what is asked, of whom, when, and how to stop it, and the code is written so that a test can
show each of these.

## 2. Rules

**U1. The server only tells.** It never downloads, installs or starts another version. The owner
updates by hand, with the steps the page shows.

**U2. One question, to one host.** The server sends `GET
https://api.github.com/repos/raiz-toff/ItSyncs/releases/latest`: GitHub's public REST API, the
public repository of ItSyncs. No other host is contacted, for this or for anything else. The
request is made over HTTPS, with Node's own check of the certificate.

**U3. What is sent, completely.** The request line above, and these header lines:

```text
Host: api.github.com
User-Agent: ItSyncs
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
Connection: close
```

No body, no cookie, no token. Nothing about the installation: no id, no version of the server, no
name, no count, no note. `User-Agent` is there because GitHub refuses a request without one; it
names the program and nothing more. `X-GitHub-Api-Version` is the version of GitHub's API, the same
for every server. As with every request on the internet, GitHub sees the address the request comes
from. A test reads the request as the other side receives it and compares every line
(`update-check.test.ts`, "exactly these lines are sent").

**U4. No telemetry.** The server reports nothing about its use to anybody, and this feature adds no
such thing.

**U5. When.** Once after a start, at the earliest 30 seconds after it plus a random part of 5
minutes, so that many servers that start together do not ask together. Then once a day at most:
24 hours plus a random part of 30 minutes after the last check. And when the owner presses "Check
now", at most once a minute and 10 times an hour. The answer is kept in the admin data (the setting
`update-state`: the time, whether GitHub was reached, the newest version found), so a restart does
not ask again within the day. A check that failed is not tried again before the next day.

**U6. Nobody to tell, nothing asked.** Nothing is asked while there is no admin (the first start
is not done, or the server runs without its admin page): nobody could see the answer. After the
first start is done, the first check waits one more start delay, so the owner has seen the page that
says the check exists.

**U7. Off means no request.** The setting `ITSYNCS_UPDATE_CHECK` (`yes` by default; `no` turns it
off; `on` and `off` are read too, and the setting's old-name form works like every other setting's)
and a switch on the page, under Settings, that needs no restart. While the check is off no request
is made and no timer waits, and the page says "Update check is off". When the setting says `no`, the
page cannot turn the check on: whoever starts the server has the last word. A request that is under
way when the check is turned off is not kept.

**U8. A check that reaches nobody is normal.** No internet, GitHub down, the rate limit, an answer
that is no JSON, an answer that is too large, a redirect elsewhere: the page says, in one calm line
in Settings, "Last checked: … Could not reach GitHub. This is normal for a server without internet
access. Sync is not affected." The log gets one line of level `info` (`update-check`, with the
reason as `result`), never `warn` or `error`. The check runs on a timer of its own, waits for
nothing and is waited for by nothing: it cannot slow or stop a sync request. It ends after 8
seconds whatever happens, and reads at most 1 MiB. A newer version found earlier stays shown.

**U9. Redirects.** A redirect is followed only when it points at the same host over the same
scheme and port (GitHub answers so for a repository that was renamed), and at most 3 times. Any
other redirect ends the check as "could not reach GitHub", and the other host hears nothing.

**U10. What counts as newer.** A version is three numbers, `1.2.3`, with or without a `v` in
front. Anything else is no version and is ignored: a pre-release such as `1.0.0-rc.1`, a tag of
other words. A release marked as draft or as pre-release is ignored. A release older than or equal
to the running version means "up to date". The running version is `version` in
`packages/server-app/package.json`, which is where `tools/release/version.mjs` writes it for the
server. A repository with no release answers 404, and that is "up to date" too.

**U11. Nothing GitHub wrote is shown or trusted.** Of the answer the server reads three fields:
`tag_name`, `draft`, `prerelease`. It keeps one thing: the version, as its own code read it. The
release's name, notes and address are never kept, sent to the page or drawn. The links the page
shows are built by ItSyncs from the fixed address of the repository and that version:
`https://github.com/raiz-toff/ItSyncs/releases/tag/<version>`. The page checks the version's shape
once more before it shows it.

**U12. Information, not an alert.** A newer version does not count under "Needs attention", makes
no entry under Alerts and does not change the first sentence of the Overview. Those are for things
that need the owner now so that notes stay safe and in sync. A newer version is good to know and
can wait, and a notice that cries every day teaches people to look away. (If a release ever fixes a
fault that puts notes at risk, that needs a way for a release to say so. There is none, on purpose:
it would mean trusting text from GitHub. See section 7.)

## 3. What the owner sees

**Overview.** When a newer version is known: one calm panel under "Needs attention" and above the
devices. "ItSyncs 0.2.0 is available. You have 0.1.0." Two links: "What is new" (the release's
page at GitHub, in a new tab, with `rel="noopener noreferrer"`) and "How to update" (a sheet with
the steps, section 4). A button hides it for that version ("Hidden until the next version. Settings
still shows it.", with Undo). It comes back for the next version. What was hidden is kept in the
admin data, so it holds in every browser.

**Settings, "New versions".** Where the server stands ("ItSyncs is up to date. You have 0.1.0.",
or the sentence above with its two links), "Last checked: 5 hours ago.", the line of U8 when GitHub
was not reached, "Check now", the switch "Check for new versions", and under them the paragraph that
says what is sent (U2 to U4, U1). With the check off: "Update check is off. You have ItSyncs
0.1.0." and no button. Turned off by the setting: the same, with one sentence that the page cannot
turn it on, and the setting's name under "Details for support".

**The first start.** Its last step says: "Once a day this server asks GitHub whether a newer
ItSyncs exists. It sends nothing about you or your notes. You can turn this off under Settings."
The install guide says the same after its setup steps.

**Devices.** A device already reports the version of its plugin with each report (protocol field
`softwareVersion`; nothing was added to the protocol). The plugin and the server share one version
number. A device whose plugin is older than the server gets the words "older than this server
(0.2.0)" after its version, and one sentence in its details. It is a calm mark: such a device still
syncs.

## 4. The commands fit how the server runs

The page shows commands in three places: the first start (`setup-code`), "Forgot password?"
(`reset-code`) and "How to update". Before this spec it always showed the Docker command, which
fails for a server that does not run in Docker.

The server knows how it was started from the setting `ITSYNCS_RUNS_IN`:

| Value | Who sets it | Setup and reset command | How to update |
|---|---|---|---|
| `docker` | The image (`ENV` in the Dockerfile) | `docker exec itsyncs reset-code` | Two ways, each with a sentence that says whom it is for. First the published image: backup, `docker compose pull`, `docker compose up -d`. Then the build from the source: backup, `git pull`, `docker compose -f compose.yaml -f compose.build.yaml up -d --build`. Then the plugin |
| `try` | `tools/try/server.mjs` | `node dist/try/server.mjs reset-code`, with `--port` when it is not 8080 | Stop, `git pull`, `npm ci`, `npm run try`, start again, copy the plugin |
| `direct` (when not set) | Nobody | `itsyncs reset-code` | Backup, stop, `git pull`, `npm ci`, `npm run admin:build`, start again, then the plugin |

The same signal names the backup command that **Health and backup** shows under "Details for
support": `docker exec itsyncs itsyncs backup` in Docker, `node dist/try/server.mjs backup` in a try
(with `--port` when it is not 8080), and `itsyncs backup` otherwise. The server makes a backup while
it runs, so the page tells nobody to stop it.

A try that was started with `--data` needs the same `--data` on its commands. The page says so in a
sentence and does not name the folder: the command for a lost password is shown to a person who is
not signed in, and a folder's path can hold a person's name.

With Docker the page shows two ways to update, and the published image comes first. The install
guide's `compose.yaml` downloads the image `ghcr.io/raiz-toff/itsyncs`, so its update is
`docker compose pull` and `docker compose up -d`. Whoever builds the image from the source uses
`compose.build.yaml` together with `compose.yaml`, and updates with `git pull` and a build. Both
kinds of server run the same image with the same `ITSYNCS_RUNS_IN=docker`, and the page cannot read
the compose file. So it shows both, each under one plain sentence that says whom it is for. The
guide `docs/BACKUP-AND-UPDATES.md` ("5. Updating the server") is the one place that explains the
update, with the same words, and the other guides link to it.

## 5. The page's calls

All need a signed-in owner, and each is a POST with the page's token.

| Call | Body | Answer |
|---|---|---|
| `GET settings` | | adds `update`: `current`, `check` (`on`, `off`, `off-by-setting`), `checkedAt`, `result` (`newer`, `current`, `not-reached`, null), `latest`, `releasePage`, `dismissed`, and the commands of section 4 |
| `POST update-check` | `{}` | done, or refused with `too-soon` or `off` |
| `POST update-switch` | `{ "on": true }` | done, or refused with `off-by-setting` |
| `POST update-dismiss` | `{ "version": "0.2.0", "dismissed": true }` | done, or 404 when that is not the version found |
| `GET session` (no sign-in) | | adds `runsIn`, `withData`, and `command` (first start) or `resetCommand` (signed out) |

`GET changes` gives another mark when a check ends, so an open page shows the answer by itself.

## 6. Tests

- `packages/server-app/test/update-check.test.ts`: a stand-in for GitHub on 127.0.0.1 and a clock the
  test moves. Newer, same, older, pre-release, draft, a tag that is no version, 404, JSON cut off, a
  page in place of JSON, 403 and 429, 503, a wait that never ends, a body that never ends, a redirect
  to another host (that host gets no request), the lines sent, the spread after a start, once a day,
  a restart within the day, "Check now" and its limits, no admin, the switch (no request while off),
  hiding for one version.
- `packages/server-app/test/update-notice.test.ts`: the settings, the three ways to run and their
  commands, and the calls of section 5 over real HTTP.
- `packages/admin-web/test/update.test.tsx` and `words.test.ts`: what the page reads and draws, and
  its words.
- `packages/admin-web/browser/updates.test.ts`: a real browser against a real server and the
  stand-in. The states are also in the sweeps of `npm run admin:check` (scenes "update …", "signed
  out, …", "first start, …", and the places that open "How to update").

`ITSYNCS_UPDATE_CHECK_TEST_URL` names the stand-in. It is for tests alone, and the server takes it
only when it is a plain HTTP address on `127.0.0.1`, so it can never point the check at another
host.

## 7. Decided, and why

1. **On by default.** Weighed: a server that contacts anything unasked costs trust; an owner who
   never hears of a fix runs an early version for months. What tips it: the request tells GitHub
   nothing but the address it comes from, and the owner's computer talks to GitHub already, because
   the install guide gets `compose.yaml` and the server's image from there (the image is in GitHub's
   registry), and an update downloads the new image from there. No new party learns anything. The check is said in plain words where the owner sets the server up
   (the first start and the install guide), in Settings and in the guide, and it is one switch or
   one line to turn off.
2. **GitHub's API, not a server of ours.** There is none, and there must be none: a server of the
   project's own would be a place that could count installations.
3. **No release notes on the page.** They are text from outside. Showing them safely needs a
   Markdown reader and trust in whoever can write a release. A link to GitHub does the job.
4. **No "this release is urgent" mark.** For the same reason (U12).
5. **No published image, so one Docker way** (section 4).

## 8. Sources

- GitHub REST API, "Get the latest release":
  <https://docs.github.com/en/rest/releases/releases?apiVersion=2022-11-28#get-the-latest-release>.
  "The latest release is the most recent non-prerelease, non-draft release, sorted by the
  `created_at` attribute." Status codes 200 and 404. Fields used: `tag_name`, `draft`, `prerelease`.
- GitHub REST API, rate limits:
  <https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api?apiVersion=2022-11-28>.
  "The primary rate limit for unauthenticated requests is 60 requests per hour", counted for the
  address the requests come from. Over the limit the answer is 403 or 429, with
  `x-ratelimit-remaining: 0`. One request a day, and at most 10 an hour by hand, stays far below it,
  also for several servers behind one address.
- GitHub REST API, `User-Agent`:
  <https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api?apiVersion=2022-11-28#user-agent>.
  "Requests with no `User-Agent` header will be rejected." GitHub asks for the name of the
  application as its value.
- What the endpoint answers today for `raiz-toff/ItSyncs` (4 December 2026, 03:43 UTC; the
  repository has no release): `404`, `{"message":"Not Found", …}`, with `X-RateLimit-Limit: 60`. The page then says
  "ItSyncs is up to date."
