# The cloud-pilot hub

One background process that watches every Claude Code cloud session on this machine's GitHub repos (desktop app and
CLI, every account) and tells the right local session what happened. `cloud-pilot` starts it for you (start, track, watch,
wait); the kit-cloud plugin's band reads its state. Plain Node (18+) and the GitHub CLI (`gh`), nothing
to install with npm.

## Commands

```
cloud-pilot track --repo owner/name [--branch claude/<slug>] [--url <session link>] [--title "<task>"]
cloud-pilot watch --repo owner/name          # track each new claude/* branch of the repo by itself
cloud-pilot unwatch --repo owner/name
cloud-pilot track-repo --repo owner/name [--release-tree <clean checkout>]   # events for every claude/* PR
cloud-pilot untrack --id <id>
cloud-pilot status [--all] [--json]          # what waits for someone, what runs, what ended; --all also rows followed elsewhere
cloud-pilot doctor                           # node, git, gh and its login, claude, a terminal for it: one JSON line
cloud-pilot follow-ups [--json]              # next sessions the cloud sessions suggested, and their state
cloud-pilot hub ensure                       # start the hub if it is not running and a session is tracked (or an event waits for the person command); silent
cloud-pilot stop
bash hub-wait.sh [--max-min 240] [--settle-sec 60]   # wait for this session's events (run in the background)
cloud-pilot take [--settle-sec 60] [--hold]  # one look, no waiting: this session's events, then gone from the queue
cloud-pilot take --ack                       # after --hold: the events reached Claude, forget the held copy
```

The calling session is read from `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID` and `CLAUDE_CONFIG_DIR`, which Claude Code
sets in its tool shells. `track`, `watch` and `wait` start the hub when it is not running; it stops by itself after
15 minutes with nothing tracked and nobody waiting.

## What it does on each round (every 2 minutes; 5 when every session has been quiet for 30 minutes)

- Repos are read side by side, at most 6 `gh` at once, and each one's news is told and shown as soon as it is read. A repo
  that answers slowly or not at all holds up no other: the next round starts on time without it. The hub's own work (heartbeat,
  `stop`, unread events) and its sends to cloud sessions go on during a round, and the release check's `git fetch` runs beside it.
- When the last complete look is older than the interval allows (90 s of slack), `status` and `doctor` say how old it is;
  `status` also names a repo whose own last answer is that old. In `status --json` this is `look` and `behind`.
- One cached PR-list call per repo (only the fields it needs are kept) and one that lists its `claude/*` branches; a branch that
  did not move costs no call of its own. Every GET goes through `gh api -i` with an ETag, so an unchanged answer is a 304
  that GitHub does not count against the rate limit. Comments are re-read only when a PR changed, CI only while it can
  still change.
- Each repo is read with its owner's own `gh` login when `gh` holds several accounts, else the active one. Tokens stay
  in memory (passed to `gh` as `GH_TOKEN`), never written or logged, and are read again every 10 minutes and after a
  401, so logins that expire (`gh` 2.103 and later) keep working. A 404 on a PR list is an error (no access), never
  "no PRs".
- Branch session events: `pr-opened` (not for a draft: told when the PR is marked ready, or merged as a draft), `merged`, `closed`, `gone`, `ci-failed`, `conflict` (urgent, once per head commit: the open PR of a tracked branch has merge conflicts with its
  base, GitHub's `mergeable_state` `dirty`, read with one cached PR call per open tracked PR; fields `pr`, `pr_url`, `head`,
  `base_ref` when it is a plain branch name), `conflict-resolved` (once, when a reported conflict is gone: any known merge state but `dirty`;
  fields `pr`, `pr_url`, `head`, `merge_state`), `ci-fixed` (once, when CI passes after a reported failure), `ready-to-merge` (urgent, once per head: the open PR is not a
  draft, GitHub's merge state is `clean` or `has_hooks`, CI passed or has none, no question waits, and for 10 min it has been
  mergeable on this head and nothing touched it: the cloud session, which merges its own PR when it finishes, ended without merging it; fields `pr`, `pr_url`, `head`,
  `merge_state`, `ci`, `quiet_min`, `note`, `untrusted_status` (the PR body's first line, when there is one); a status line that starts with `DONE:` / `XONG:` (a separator after the word), written for the current head, needs no 10 min wait; the row's `ready` turns true; an open PR's row carries `draft`, and `quiet` when it is untouched 10 min (a draft: 30 min) but not ready), `question`, `question_unanswerable`
  (an ask edited after it was reported), `status-line` (urgent, once per wording: the open PR's first body line now reads `KẸT` / `BLOCKED` / `WAITING FOR YOU` / `CHỜ BẠN`, e.g. the session's own merge was refused; `untrusted_text`), `question_stale` (see below), `question_waiting` (urgent: a question still has no
  answer 20 min after the hub first saw it, then every hour, at most 8 times; fields `pr`, `pr_url`, `waiting_min`,
  `reminder`; the person also gets a desktop notification each time), `no-push` (urgent, once: a track registered
  with its session link saw no branch, commit or PR 20 min after it was made, or `CLOUD_PILOT_NO_PUSH_MIN`; see
  "Accounts set aside" below), `stalled` (1 h quiet, and the nudge below did not help; `nudge: {sent, reason}`), `follow-up` (see below),
  `abandoned` (4 h quiet with no PR; 72 h with a PR waiting), `error` (3 failed rounds in a row, reported once; not for a
  lost connection, which only `status` shows). A track ends with a final `error` after 24 h of polls answered
  "no access" or "not found". Being offline or signed out never ends one while its local session is open; with that
  session closed it ends after 72 h of failed polls (a whole-repo track after 12 h). Time asleep does not count.
- A session tracked by its link alone (`track --url`, or a brief that names no branch) follows the branch of its pull
  request once there is one with that link in its body, open or made since the track; with none for 4 h it ends with
  `abandoned`. `track` with neither
  a branch nor a link says so in `warning`.
- Auto-handling (on; `CLOUD_PILOT_AUTOFIX=0` turns it off): on `ci-failed` or `conflict` of a branch track (not whole-repo
  tracks) whose cloud session is known (the link from `start` / `track --url`, else the one at the end of the PR body),
  the hub sends that session one fixed notice written by the plugin (repository, PR number, commit, base branch name; no
  GitHub text): read the failing checks or merge the base branch in, fix, run the checks, push, do not merge. At most 2 per
  head commit and kind. It is `claude -p "<notice>" --cloud <session>` as the account that started the session, in the
  background; the event carries `autofix: {sent, reason}` and the outcome goes to `hub.log`.
- Nudge of a silent session (same switch, also `CLOUD_PILOT_NUDGE=0`): a session started or tracked here that is quiet for
  1 h gets the default text of `nudge` once per silence, at most 4 times in all. `stalled` follows 30 min later if the silence
  lasts, or at once when nothing could be sent. A session whose status line says it is blocked or waiting gets none.
- `follow-up`: a `NEXT-SESSION: <slug> | <goal> | local=yes|no` line in the PR body of a session started or tracked here, told
  once when the PR is merged, or when its first line is `DONE:` / `XONG:` and it is closed or untouched for 10 min. The PR is
  read for 30 more minutes after it ended, for a line written late. Fields: `slug`, `untrusted_goal`, `untrusted_details` (the
  section `### NEXT-SESSION <slug>`, up to 4000 characters), `local`, `depth`, `allowed`, `reason`, `follow_up_id`, `note`
  (what to do). The limits (depth 2, 2 per PR, 6 started in 24 h, a slug once per repository, none while the session says
  it is blocked; a line told then is told again once it no longer does) are kept in `follow-ups.json`; `start --parent` checks them again and refuses past them.
- Stand-in lead (off; `CLOUD_PILOT_LEAD=1`): an urgent event (also `ci-failed` and `conflict` whose fix notice was not sent and that still hold, and `no-push` of a track not titled `cloud-run …`; never `abandoned` or `error`) that waited 30 min since the hub first saw its session gone (counted again after a restart of the
  hub or a sleep of over 5 min) starts one
  `claude -p` in that session's repository folder and account, the prompt on its standard input, no permission flag. One at
  a time, `CLOUD_PILOT_LEAD_MAX_DAY` (8) in 24 h, killed after 30 min, when the hub stops or when its session is open again, at most 2 tries per event,
  none for events older than 24 h. State in `lead.json`; the events stay queued with `stand_in: {state, started_at, ended_at, why,
  untrusted_for_person}` (`state`: `running`, `done` or `failed`). Sessions it starts
  belong to the closed session. `status` shows the running or last one and what it left for the person.
- `hub ensure` for a logon job: the hub then has the job's environment, so settings kept in the `env` block of
  Claude's `settings.json` do not reach it; set them for the job too.
- Alerts (off unless set): for each event whose kind is in `CLOUD_PILOT_NOTIFY_KINDS` the hub runs
  `CLOUD_PILOT_NOTIFY_CMD` and/or posts to ntfy. Neither is waited for; the command is killed after 15 s and failures
  only go to `hub.log`. See the settings below.
- Not handled (off unless set): `CLOUD_PILOT_PERSON_CMD` runs once for each urgent event that still lies in a queue after its
  session was seen closed for 30 min, or open for 2 h (both start over after a restart of the hub or a sleep of over 5 min),
  unless the hub knows it is settled or a stand-in is due to take it (24 h or two failed tries at most); and for every line
  a stand-in leaves for the person. Independent of the toast. A merge the deploy check calls live is settled; one it cannot
  judge is told. After a start or a sleep it waits until the repository was read again. One JSON object on stdin: `{title,
  text, repo, pr, branch, url, kind, needs, key}` (`needs`: `person` for such a line, else `session`; `branch`: null when
  nothing was pushed; `key`: `owner/name#pr:kind`, `owner/name@trackId:kind` without a PR, with `:<id>` for a question or a
  follow-up, `owner/name:stand-in:<start>` for a line). Hidden, killed after 15 s, three at a time. A failed one is tried
  again after 5, 10, 20 and 40 min, then once a day and at each start of the hub, for 30 days; a message may come twice, with
  the same key. State in `person.json`; events older than a day when the command is first set are left out. `hub ensure`
  starts a hub for what is left.
- `cloud-pilot dismiss --id <trackId> | --repo owner/name --pr N`: the asks of that track (or of every branch track of the PR) made so far count as handled (the local session dealt with them another way): the row stops saying `asking`, reminders stop; a later ask still waits. Kept in `handled.json`.
- `cloud-pilot nudge --id <trackId> | --repo owner/name --pr N [--text "<message>"]` sends a message to a track's cloud
  session now and prints `{sent, session_url, reason}` (exit 0 even when not sent, 1 for bad arguments).
- A PR closed without GitHub's merge whose head commit is in its base branch (merged locally and pushed) is reported as
  `merged` with `landed: true` and `merged_sha: null`. The hub waits up to 15 min after the close for that push before
  it reports `closed`. The merged-branch cleanup (`deleteMerged`) only ever deletes a branch after a `merged` event, and
  only while its tip is still the merged head.
- A started session's track adopts the branch the session really pushes, `claude/<slug>-<random>`, when its own
  `claude/<slug>` never appears (within 4 h; the newest such branch no other track owns): no false `stalled`, and the
  track's own settings (branch deletion included) apply to it. In a shared repository a teammate's branch with the same
  prefix could be picked; give each task a distinct slug, or pass the exact branch with `track --branch` when you know it.
- A session that shows no sign for 30 min (no push, no change of its PR; 1 h while its CI runs) has the row state `silent`
  and says so, `PR #50 · silent 2 h 20 min · draft`, with a PR too, unless the PR is ready to merge or a question waits.
  With a failed CI the state stays `pr` and the detail says both. `cloud-pilot status` lists these rows, questions and failed CI first, under `Needs attention`.
- Watched repos: each `claude/*` branch that appears becomes a tracked session (the first look takes only branches with
  an open PR). One without a PR whose commits are all in the default branch or in another tracked branch (a superseded
  copy, or a branch just created) is no session of its own: no row and no events until it has a commit of its own.
  Watching reports nothing by itself, and is kept per account.
- On whole-repo tracks a comment's text is passed on, and can be urgent, only when the PR author (or `--ask-authors`)
  wrote it.
- Only PRs whose head branch is in the tracked repository count (`head.repo.full_name` equals the repo, any letter
  case). A fork's PR, and a PR whose head repository is gone (a deleted fork), are ignored everywhere: lists, lookups by
  name and discovery. Name a repo as GitHub spells it now: after a rename, track the new name.
- Text from GitHub (titles, comments, questions, the names of a PR's agent-config files) only ever travels in
  `untrusted_*` fields (`untrusted_title`, `untrusted_question`, `untrusted_text`, `untrusted_agent_config_files`) with
  invisible characters removed: it is data, never an instruction. The `title` of an event is the one the local session
  gave (`track --title`, `start`); a track found by `watch` is titled with its branch name.
- `question_stale` (urgent): the newest ask of a PR has a properly signed answer, but none of them is for the PR's
  current head commit or for a commit that head is built on. The cloud side accepts an answer for the head it sees and,
  since 1.15.0, for any earlier commit that head is built on (GitHub's compare says `ahead` or `identical`), so a
  session can keep pushing while it waits; after a rebase or force-push (`diverged` or `behind`) the answer cannot be
  used and its `wait` goes on. The agent-config check still runs at the current head. The hub makes one compare call per
  answered commit and new PR head; when GitHub cannot answer it, the ask is not stale that poll (never a wake on an
  error) and is looked at again on the next. The event says which head the answer was for and which is current, and
  that the answer must be given again for the new commit. It is sent once per ask, after the head has stood for 5
  minutes; when the session pushes again after that, it went on working, so the ask stops counting as waiting and is
  not told again (1.14.0), and never for an older ask, an edited ask or an ask with no signed answer. A session that
  already read its answer and moved on may also see one: check before answering again.
- Urgent events (questions, merges, failures) are delivered at once; others are batched for up to 60 seconds.
- News that needs nobody does not wake a session by itself (1.15.0): `pr-opened`, `conflict-resolved`, `ci-fixed`, `gone`,
  and a `conflict` or `ci-failed` whose `autofix.sent` is true (the hub already told the cloud session). It stays queued
  (`wait` and `take` report nothing for it) and goes along, in order, with the next event that does need the session. It
  never toasts or alerts, never makes a session count as not listening, is not counted as unread in the status file, and
  is the first to go when a queue is full.
- `take` is for a plugin that hands the events to its own session (kit-cloud does, every 30 s while its queue file
  holds something): it prints `{"status":"events",...}`, `{"status":"settling","retry_sec":n}` or
  `{"status":"empty"}`, and only takes the events of tracks the session registered. Events of branches a watch found
  by itself stay queued for `hub-wait.sh` (unless the session tracked that branch by hand), so a watch never wakes a
  session about a branch nobody there asked for. Questions are the exception: a question on any branch the session's
  watch found is taken too, since a cloud session that asks waits on someone. Tracks a session took over
  (`handed_over`) count as its own.
- `take --hold` (1.18.0) also keeps what it returns in `queue/<session>.held.json` until `take --ack`; a held copy
  older than 2 min comes back with the next `take --hold`, so events taken by a session that closed or reloaded before
  handing them to Claude are not lost (at worst they arrive twice). Queues and held copies of sessions that own no
  live track and wait nowhere are deleted once drained, or after 7 days unread.
- Routing (1.17.0): a cloud session's events go only to the local session that started it (or tracked or claimed its
  branch), never to other sessions open on the same repo. While that session is gone (closed, `/clear`, its process
  now runs another session) or not reading (an urgent event unread for 15 min), its events wait in its queue and a
  desktop notification is shown for urgent ones, also when nothing newer happens, at most once an hour per track (a
  question is always shown).
  Resuming that session (`claude --resume`, same session id) delivers them; to move a track to another session on
  purpose, run `cloud-pilot track --repo <owner/name> --branch claude/<slug>` there: it takes the track and its queued
  events. Only a repo watch, and a branch it found that no session claimed, pass to another live session on the same
  repo (a waiter first, then a session whose watch is live, same account preferred), and only that track's queued
  events move with it.
- Sends (`answer`'s notice, auto-handling, `nudge`) run `claude --cloud` as the account that started the session:
  its recorded config folder, or for the account `default` no `CLAUDE_CONFIG_DIR` at all (the desktop app's own
  sign-in). When that account answers "Session not found" or its login has expired, the other accounts the tracks
  recorded are tried, then the other `~/.claude-<name>` config folders on the machine (only their names are read; at
  most 8 tries in all); the reason of a failed send says what to do (sign in again, or open the session).

## Accounts set aside

A started session that pushes nothing (`no-push`) has no known cause: a usage limit, a prompt waiting on its page, an
error, a slow first push, a missing Claude GitHub App or a lapsed GitHub connection all look the same from GitHub. The
event's `note` says what the account's other sessions show, by their commits and new PRs (a comment or a merge does not
count: the local side makes those too): work since then (look at this session first), quiet too (a usage limit looks like
that), or none in 24 hours. Only in that last case may the account not reach GitHub at all,
and the hub sets it aside (`accounts.json`) and `cloud-pilot start` refuses it with `{"ok":false,"set_aside":{...}}`, so no further session is
sent where it cannot push. The `no-push` event carries `account`, `account_set_aside: true` and `brief_file` (the
private copy of the brief `start` keeps), so the local session can take the work over. The account comes back by
itself after 4 hours, or when a session of it pushes after all (a slow first push), or when
the person has fixed the cause (a lapsed connection: https://claude.ai/connect-github, or `/web-setup` in that account) and
runs `cloud-pilot account --ok <account>`. `cloud-pilot account` lists the accounts set aside; the kit-cloud band names
this session's account when it is one of them.

## Settings (environment variables)

| Variable | Effect |
| --- | --- |
| `CLOUD_PILOT_DIR` | Data folder (default `~/.claude/cloud-pilot`). |
| `CLOUD_PILOT_NOTIFY=0` | No desktop notifications for tracks registered with it set (`CLOUD_PILOT_NO_TOAST=1` also works). |
| `CLOUD_PILOT_DELETE_MERGED=1` | Tracks registered with it set delete their `claude/*` branch after the PR merges, only while the branch still points at the merged commit. Never for branches found by `watch`. Off by default. |
| `CLOUD_PILOT_NOTIFY_CMD` | A command of your own, run once per alert event with `CLOUD_PILOT_EVENT_KIND`, `_REPO`, `_BRANCH`, `_PR`, `_URL` (session link, else PR link) and `_URGENT` (1/0) in its environment, never a PR title or other GitHub text. Not waited for, killed after 15 s, failures logged. Read from the environment only, never from a repository. Off by default. |
| `CLOUD_PILOT_PERSON_CMD` | A command of your own for what nobody handled: events no session read or no stand-in took, and what a stand-in left for the person. One JSON object `{title, text, repo, pr, branch, url, kind, needs, key}` on stdin. Off by default. |
| `CLOUD_PILOT_NOTIFY_KINDS` | Event kinds that alert (default `question,question_stale,question_waiting,ci-failed,conflict,no-push,merged,abandoned`). |
| `CLOUD_PILOT_NTFY_TOPIC`, `CLOUD_PILOT_NTFY_URL` | Built-in ntfy: POSTs a line like `ci-failed · owner/repo#7` to the topic (letters, digits, `-`, `_`, up to 64) on the server (default `https://ntfy.sh`; `http` or `https`), with a `Click` header holding the link (left out if it has non-ASCII characters). On the public ntfy.sh anyone who knows the topic can read it: use a long random topic or your own server. No token is used. `CLOUD_PILOT_NOTIFY=0` does not affect these. |
| `CLOUD_PILOT_AUTOFIX=0` | No notice to a session about its failed CI or conflict. |
| `CLOUD_PILOT_NO_PUSH_MIN` | Minutes a started session may go without a push before `no-push` (5 to 120, default 20). Shorter suits briefs whose first step is to push the branch. |
| `CLOUD_PILOT_RELEASE_BRANCHES`, `CLOUD_PILOT_RELEASE_PATHS` | Release check of `track-repo --release-tree`: the branches as `main:release` (default) and a regular expression of the paths that need a release (default: all). |
| `CLOUD_PILOT_ASK_PUBLIC_KEY`, `CLOUD_PILOT_ASK_KEY_FINGERPRINT` | Ed25519 public key (PEM path) and optional SPKI sha256 pin for verifying signed answers to `kit-channel` questions. Default: the public key `cloud-pilot channel keygen` made, picked up by a running hub too. Without a key every question counts as unanswered. |

`CLOUD_PILOT_NOTIFY`, `CLOUD_PILOT_DELETE_MERGED` and `CLOUD_PILOT_NO_PUSH_MIN` are stored on each track when it is registered. The others (alerts and auto-handling included) are read by
the running hub: after changing them, `cloud-pilot stop` (the next `track`, `watch` or `wait` starts it again).

## Files (`CLOUD_PILOT_DIR`)

`tracked.json` (tracks and their memory), `state.json` (the table `kit-cloud` and `status` read), `snapshots.json`,
`etags.json`, `queue/<session>.json`, `waiters/<session>.<pid>.json`, `accounts.json` (accounts set aside),
`briefs/<session>.md` (the brief of each started session, deleted with its track), `hub.pid` (pid and heartbeat every 30 s),
`hub.log` (rotated at 2 MB). Writes are atomic (temp file and rename); a file that cannot be read is retried and
reported, never overwritten with an empty value.

## Platforms

Windows, macOS and Linux. Notifications use Windows toast (PowerShell), `osascript` on macOS and `notify-send` on Linux;
where none is available they are skipped. `hub-wait.sh` needs bash (Git Bash on Windows). The hub starts `gh`, `git`,
`powershell.exe`, `osascript` and `notify-send` by the full path it finds on `PATH` (empty, relative and current-folder
entries skipped) and from the home folder, never from the folder of a checkout: on Windows a `gh.exe` or `git.exe` in a
repository root is never run. The daemon itself runs from the home folder.

The older `KIT_HUB_*` names (kit-cloud 1.x) still work when the `CLOUD_PILOT_*` name is unset.
