# Changelog

## 1.22.1

- **Untracking a session also drops its unread news.** `untrack` ended the tracking, but events that were still waiting
  reached Claude later. A worker of a race that merged before it was stopped keeps its news.
- **Your own command (`CLOUD_PILOT_PERSON_CMD`) hears of a session that pushed late and then stopped half-way**, also when
  an earlier "pushed nothing" was already settled.

## 1.22.0

- **What nobody handled can reach you your own way (off by default).** Set `CLOUD_PILOT_PERSON_CMD` to a mail or chat script:
  it gets one JSON object for each urgent event that no session read and no stand-in took, and for what a stand-in leaves
  for you to decide. What is settled meanwhile is left out, and a message your script failed to take is sent again.
- **The stand-in also takes failed CI and conflicts** that the cloud session could not be told about, and sessions that
  pushed nothing. It messages the cloud session first and fixes the work itself only when that does not help.
- **A stand-in that stops without its closing line** counts as failed and is tried once more, and a reminder of a question
  is tried a second time too.

## 1.21.0

- **A cloud session can suggest the next one.** It writes a `NEXT-SESSION` line in its pull request; once that is merged or
  done, your local Claude gets a `follow-up` event and starts it, does it on your machine or asks you. Limits stop chains
  (2 deep, 2 per pull request, 6 in 24 hours) and survive restarts. `cloud-pilot follow-ups` lists them,
  `dismiss --follow-up <id>` closes one, `start` and `track` take `--parent <track id>`, and `status` shows the depth.
- **A silent session is told once to carry on** before your local session is woken for it. Off with `CLOUD_PILOT_NUDGE=0`.
- **A stand-in for a closed session (off by default).** With `CLOUD_PILOT_LEAD=1` an urgent event that waited 30 minutes for a
  session you closed is handled by one `claude -p` run, with your own permission settings and a daily limit. It ends when
  you open that session again; what it leaves to you is in a notification, in `status` and with the event.
- **`cloud-pilot hub ensure`** starts the hub after a restart of the computer when sessions are still tracked, for a job at logon.

## 1.20.0

- **News from GitHub arrives on time again.** The hub reads your repositories side by side: a round that took minutes on a
  busy computer now fits its 2-minute interval, and one repository that does not answer no longer delays the others.
- **Old news says so.** `cloud-pilot status` and `/pilot doctor` tell you when the last look at GitHub is older than it
  should be, and which repository it is.
- **A shorter `status`.** What runs comes first, and finished rows that another session follows are left out.
  `cloud-pilot status --all` shows everything.

## 1.19.1

- **A cloud session that pushes nothing is no longer blamed on a lapsed GitHub connection.** The `no-push` event and the
  refusal of an account set aside now say the cause is unknown and what to look at first. The event adds what the
  account's other sessions show: a commit or new pull request since then (look at this session first), all quiet too (a
  usage limit looks like that), or nothing in 24 hours. A comment or a merge from your computer no longer counts as a
  sign that the account can push.
- **A silent session says so.** With no sign of it for 30 minutes (an hour while its checks run), a cloud session shows
  `silent 2 h 20 min`, also when it left a draft pull request. `cloud-pilot status` lists silent, asking and failed
  sessions first, under "Needs attention".
- **No rows for branches that hold nothing of their own.** A watched branch whose commits are all in the default branch or
  in another tracked branch is no longer listed or reported.
- The README picture that did not load is now text.

## 1.19.0

- **Keeps working when GitHub logins expire.** Logins that `gh` renews are read again every 10 minutes and after a
  refusal, and `gh` is never stopped while it may be renewing one.
- **Sleep, no network or a signed-out `gh` no longer ends your tracking while your session is open.** If the session is
  closed and GitHub cannot be read for 72 hours, tracking stops by itself.
- **Urgent news you did not read reaches your desktop.** An urgent event left unread for 15 minutes, or whose session has
  closed, shows one desktop notification. `CLOUD_PILOT_NOTIFY=0` still turns this off.
- **A session tracked by its link follows its pull request** once there is one, and ignores one it finished earlier.
- **An account set aside after a silent start comes back by itself after 4 hours**, and is not set aside at all when it
  pushed in the last day.
- **Races:** a stop message that failed is sent again by the same command, a race cut off while starting can still be
  settled or aborted, and a session that no longer exists can be dropped with `untrack`.
- **`/pilot doctor` answers in plain words** and checks everything `start` needs, without installing anything.
- **Less to download.** Pull request lists are cached, so a poll of a busy repository costs almost nothing when nothing
  changed.
- The hub finds the public key made by `channel keygen` by itself, GitHub remotes that use an ssh alias are recognised,
  `status` is right immediately after `track` and `untrack`, and wrong numbers for `wait` are refused.

## 1.18.0

- **No cloud news lost when a session closes at the wrong moment.** `take --hold` keeps a copy of what a plugin took
  until `take --ack`; if the session closes, is cleared or reloads before Claude got it, the next take returns it
  again (kit-cloud 2.17.0 uses it).
- **A GitHub hiccup no longer breaks a poll.** A `gh` call that timed out or was cut off is never read as an answer
  (it caused "Unterminated string in JSON" failures), and a 502/503/504 or a failed connection is retried once.
- **Fewer pointless "stalled" wake-ups.** No `stalled` when the session already got `no-push`, its PR is ready to
  merge for this commit, or a question is waiting.
- **Smaller state.** Compare answers keep only their status in the ETag cache (it had grown to 1.6 MB), and queues of
  sessions that own nothing are deleted after 7 days unread.
- **Clearer start failures.** On Windows a brief that gets too long once quoted is refused with a clear message (it
  failed with "error 206"), and a start that times out (now 180 s) says a cloud session may already exist.
- `install.json` now carries the real version, so kit-cloud's `/cloud doctor` stops warning about an old cloud-pilot.

## 1.17.0

- **Cloud news reaches only the session that started the cloud session.** When that local session closed, was
  `/clear`ed or looked busy, its cloud sessions were handed to whichever other Claude session was open on the same
  repository, so unrelated sessions were woken about work they never started (one cloud session passed through nine
  local sessions in a day). Now a session's own cloud sessions stay with it: while it is closed or not reading, their
  news waits and you get a desktop notification; resuming that session delivers it. Run `cloud-pilot track --repo
  <owner/name> --branch claude/<slug>` in another session to hand one over on purpose (its waiting news moves too).
  Only a repo watch, and branches it found that nobody claimed, still pass to another open session.
- Handing a repo watch to another session no longer moves the old session's other queued news with it.

## 1.16.0

- **`cloud-pilot race`: run 2 or 3 cloud sessions on one hard task and keep the first verified fix.** `race` starts the
  sessions on the same brief (each with its own variation line), `race check` shows which ones claim a verified fix,
  `race settle --winner` stops the others, `race abort` stops all of them, and `race status` lists races. `race
  --transfer-from` hands a stuck task to a fresh session together with what its predecessor found. You merge the winner
  yourself; workers never merge. See [start/README.md](start/README.md).
- The cloud-pilot skill drops two lines the model follows anyway (a second review step for hard work, a warning about silent watches). No behaviour change.

## 1.15.0

- **An answer keeps working while the cloud session keeps working.** An answer used to count only for the exact commit
  it was given for, so the session's next push made it useless and the same question had to be answered again (one was
  answered three times). Now an answer stays good for later commits built on that one; only a rebase or force-push of
  the PR branch needs a new answer, and a PR that touches agent config is still refused at its latest commit. Cloud
  sessions are told to keep pushing while they wait, but never to rebase. `question_stale` now comes only after such a
  rewrite, and `wait` says which commit the answer was given for (`answered_head`). A cloud session whose repository
  still has the older channel script keeps needing an answer for the exact commit: re-run `cloud-pilot channel setup`
  in each repository to update it.
- **Fewer wake-ups for news that needs nothing from you.** A PR opened, a conflict or failed CI that was solved, a
  deleted branch, and a conflict or failed CI that cloud-pilot already sent back to the cloud session no longer wake
  your session, toast or alert on their own. They wait and arrive together with the next thing that does need you
  (a question, a merge, a PR ready to merge...). If a conflict or failed CI that was sent back is still the same 30
  minutes later on the same commit, you are told then, once. In real use about four in ten wake-ups ended with nothing
  to do.
- **Shorter, clearer session titles.** Without `--title`, a session is titled with the brief's first `# heading`, or
  else its first line cut at the first sentence end, at most 100 characters, instead of a long instruction line.
- A question no longer shows the "Generated by Claude Code" footer some tools add to the comment. What you sign is
  unchanged: the answer still covers the exact question text.

## 1.14.0

- **A question that was dealt with stops showing as waiting.** A question whose answer was for an older commit is told
  once; when the cloud session pushes again after that, it has evidently gone on working, so the question no longer
  shows as "asking", no longer holds the PR back from "ready to merge" and is no longer reminded (one question was
  answered three times and still showed as asking for hours).
- **New: `cloud-pilot dismiss --repo owner/name --pr N`** (or `--id <trackId>`). For a question you handled some other
  way, for example on a PR that touches agent config, which the channel never approves: the question stops showing as
  waiting and its reminders stop; a later question still waits. `answer` now points to it when it refuses such a PR.

## 1.13.1

- To be exact about 1.13.0: a draft PR no longer sends `pr-opened`, but a failed CI, a conflict, a question or a
  blocked status line on a draft still reach you.
- `DONE` / `XONG` skips the 10 minute wait only when followed by a separator (`DONE:`, `XONG —`) and only when that
  status line was written for the PR's current commit: an old "done" left from an earlier push, or "Done-ish", does not.
- A blocked status line typed in decomposed Unicode (`KẸT` as E + combining dot) is recognised too.
- `cloud-pilot answer` and `nudge` find the cloud session behind a draft PR again (1.13.0 stopped recording a draft
  PR on its track).

## 1.13.0

- **A blocked cloud session is heard at once.** When a cloud session's status line (the first line of its PR body) turns
  to `BLOCKED`, `WAITING FOR YOU` (or the Vietnamese `KẸT` / `CHỜ BẠN`), for example because its own merge was
  refused, the session that started it now gets an urgent `status-line` event right away, not `stalled` an hour later.
- **A session that says it is done is not kept waiting.** A mergeable PR whose status line starts with `DONE` (or
  `XONG`) gets `ready-to-merge` without the 10 minute quiet stretch, and `ready-to-merge` now carries that status line
  (`untrusted_status`), so you no longer have to guess whether the session finished.
- **A draft PR no longer wakes you.** `pr-opened` waits until the PR is marked ready (a draft that is merged as it is
  still reports `merged`); the band shows the draft meanwhile.

## 1.12.1

- `ready-to-merge` now waits 10 minutes from when the PR became mergeable on its latest commit, not only from the last
  push: a CI that passes after a long run no longer makes a PR "ready" while the cloud session is about to merge it. A
  question whose answer was for an older commit also holds it back.
- An open PR's row says `quiet` when it is untouched for 10 minutes but cannot merge (a review or its base blocks it),
  and "ready to merge" is short enough for narrow columns.

## 1.12.0

- **You hear when a cloud session ends with its PR ready but not merged.** The cloud session merges its own PR when it
  finishes; when that merge is refused, or it stops blocked, the PR sat ready and nobody was told (one waited 28
  minutes). A PR that is not a draft, has no conflict, passed CI (or has none), has no question waiting and has not been
  touched for 10 minutes now sends an urgent `ready-to-merge` to the session that started it, once per commit.
- **A draft PR is no longer "waiting to merge".** Each open PR's row now says whether it is a draft and whether it was
  found ready, so the band shows a draft, or a PR still being worked on, as the cloud's work, and only a ready one as
  yours to merge.

## 1.11.0

- **You hear when a blocked PR is ready again.** After a conflict or a failed CI was reported (and the hub asked the
  cloud session to fix it), the fix used to arrive in silence: the session that heard "conflict" learned nothing more
  until "stalled" an hour later, while the PR already waited to be merged. Now it gets `conflict-resolved` once the
  conflict is gone, or `ci-fixed` once CI passes again.
- **A branch a cloud session pushes beside its own reaches the session that started it.** A cloud session sometimes
  opens a second branch and PR for part of its task. The repository watch found those branches and held their news
  for the watching session, so the session that had started the cloud session never heard of the PR it was waiting
  for. Claude Code ends each PR body with the link of the session that wrote it; when that link names a cloud session
  the hub already follows, the branch now counts as that session's own, together with any news already waiting for it.
  Only the session id is read from the PR, and only a session the hub already follows can be matched.
- **`doctor` no longer reports gh as missing when gh is only slow to start** (a cold machine or a virus scan can take
  longer than 15 seconds the first time): a timeout is asked once more with more time.

## 1.10.1

- **A session replaced by `/clear` is followed even when the old one had left news unread.** Before, unread news made
  the hub treat the old session as gone, so it kept the news there or told you, instead of passing it to the new session
  running in the same window. After a handover to another account, the hub also looks up the new session in that
  account's own folder.

## 1.10.0

- **A cloud session is no longer left unheard when the local session that followed it has ended.** Its news (a PR
  waiting for review, a conflict, a question) now moves to another Claude session open on the same repository, even
  without a new event, together with what was already waiting for the session that ended. Before, a PR could wait for
  days while the hub kept its news for a closed session.
  - Sessions whose repository watch is on (the kit-cloud band does this by itself) count as listening, not only a
    running `cloud-pilot wait`; a running wait is still asked first.
  - With no session of the cloud session's own account open, a session of another account hears it. Replies and
    nudges still go out as the account that owns the cloud session.
  - A session that `/clear` or a resume replaced inside the same process is followed to the new session, so its band
    reads the news (read from Claude Code's own session record when there is one; otherwise nothing changes).
  - News handed over this way is shown even for a branch the repository watch found by itself.

## 1.9.1

- **Easier to report a problem or ask a question:** issue forms for bugs and ideas, and a link to Discussions for
  questions and setups. Nothing changes in the tool itself.

## 1.9.0

- **`start --environment <env_id>` runs the session in the cloud environment you name.** Without it, `claude --cloud`
  uses the account's default environment, not the one named after the repository: a session then gets another
  project's variables (found by an end-to-end check: two repositories both ran with a third one's 13 variables). The id
  goes to claude as a `--settings` file that sets `remote.defaultEnvironmentId`; the session record shows the chosen
  `environment_id`. The JSON line now has `environment`: the id asked for, or `default` when none was given.
- **Claude prefers the cloud for work that fits it**, above all work that would load your machine (long builds, test
  suites, browsers). When you asked for cloud work or your instructions make it the default, Claude starts it without
  asking; otherwise it offers once. A secret missing from the cloud environment is no longer a reason to keep a whole
  task local: Claude asks for it to be added and keeps only the step that needs it here. Without a known environment
  for a repo whose variables the work needs, Claude asks once instead of starting in the account's default.
- **A config folder that never ran `claude` fails at once** with what to do (`prompt: "setup"`), instead of waiting
  for the timeout at claude's first-run questions.

## 1.8.1

- **Messages reach desktop app sessions when only another config folder is signed in.** When a send fails because
  the session belongs to another account or a login has expired, the hub now also tries the other Claude config
  folders in your home folder (`~/.claude-<name>` with a `.claude.json`; only their names are read), not just the
  ones its tracks recorded. Up to 8 accounts are tried.

## 1.8.0

- **A question from a cloud session always reaches someone.** A question on a branch that a repository watch found
  (a session started from the desktop app or the web) now wakes the session watching that repository, like the
  sessions it started itself. Before, such a question could wait unread for a day.
- **Unanswered questions are told again.** `question_waiting` (urgent) comes 20 minutes after a question was first
  seen and then every hour, at most 8 times, until it has an answer; the person also gets a desktop notification each
  time (and a phone alert when alerts are on).
- **A session that stopped listening counts as gone.** A local session whose process still runs but that has left an
  urgent event unread for 15 minutes hands its tracks to another waiting session, or the person is told.
- **A question is never held back by the toast limit**: a notification shown for a conflict a minute earlier no
  longer hides the question that follows it.
- **Messages to sessions of the desktop app's account work.** A track of the account `default` sends with no
  `CLAUDE_CONFIG_DIR` instead of the hub's own; when an account answers "Session not found" or its login has
  expired, the other known accounts are tried, and a failed send says what to do (sign in again, or open the session).

## 1.7.0

- **Alerts on your phone, off by default.** Set `CLOUD_PILOT_NOTIFY_CMD` (a command of your own) or
  `CLOUD_PILOT_NTFY_TOPIC` (built-in ntfy) and the hub tells you when a session asks a question, CI fails, a PR has
  conflicts, nothing was pushed, a PR merges or a track is abandoned (`CLOUD_PILOT_NOTIFY_KINDS` picks the kinds). Only
  the kind, repository, branch, PR number and a link are sent, never GitHub text. The public ntfy.sh is readable by
  anyone who knows the topic: pick a long random one or self-host (`CLOUD_PILOT_NTFY_URL`).
- **New event `conflict`** (urgent): an open PR of a tracked branch has merge conflicts with its base. Once per commit.
- **Failed CI and conflicts go back to the session that made them.** The hub sends it one short notice (fix, run the
  checks, push, do not merge), at most twice per commit and kind. The event's `autofix` field says whether it was sent
  and, if not, why, so the local session knows when to step in. Off: `CLOUD_PILOT_AUTOFIX=0`.
- **`cloud-pilot nudge`** sends a message (by default a status check) to a tracked cloud session now.
- Self-handling stops by itself: at most 2 notices per commit, 4 per session in all, and none within 30 minutes
  of the last, so a check the session cannot fix never turns into a loop.
- Alerts carry only plain links (the query of a session link is dropped), so a shell command such as
  `curl %CLOUD_PILOT_EVENT_URL%` cannot be tricked into running more; on Windows a hung command is ended with its
  children and no console window opens.

## 1.6.1

- **Answers reach sessions started anywhere.** A cloud session that cloud-pilot did not start (the desktop app, the
  web, a plain `claude --cloud`) is now found through the session link Claude Code puts at the end of its pull
  request, and told to read its answer as the current account. One account or several, with or without
  `CLAUDE_CONFIG_DIR`, Remote Control on or off: the notice goes the same way.
- **Watching with a `Monitor` tool:** the skill runs `wait --max-min 25` under it, so the wait ends before the watch
  expires (about 30 minutes) and is started again, instead of going quiet.

## 1.6.0

- **Answers reach a cloud session that stopped looking.** A cloud session that asked a question and then ended its
  turn never read the PR again, so a posted answer could sit unread for hours. `cloud-pilot answer` now also tells
  the session that asked (found among the tracked sessions) to read it, with `claude -p "<notice>" --cloud <session>`
  as the account that started it (tracks registered from 1.6.0 on record it; older ones use the current account). The notice holds no answer and approves nothing: the session still acts only on the
  signed answer its own `wait` prints. The result is in the output's `nudge` field (with the `notice` to send by
  hand when it could not be sent); the answer never fails because of it. Off: `CLOUD_PILOT_NUDGE=0`.
- The skill says how to see what a silent session is doing (`RemoteTrigger`'s `get_run_log` with its session id)
  and that `claude -p … --cloud` is the dependable way to message one; Claude Code's own `SendMessage` reaches cloud
  sessions only while Remote Control is on.
- **Windows:** the hub waits longer (up to about 4 s) for a file a scanner holds before a state write fails.

## 1.5.1

- **Fix:** on macOS and Linux, `cloud-pilot start` failed when its data folder could not be read (1.5.0's check for
  accounts set aside). An unreadable folder never blocks a start again, as before 1.5.0.

## 1.5.0

- **No more cloud sessions where they cannot push.** When a started session pushes nothing (`no-push`), its account is
  set aside: `cloud-pilot start` refuses it, with what to do, instead of sending another session that cannot reach
  GitHub. It comes back by itself when a session of that account pushes after all, or when you reconnect GitHub
  (https://claude.ai/connect-github) and run `cloud-pilot account --ok <account>`. `cloud-pilot account` lists them.
- **Taking the work over locally:** `start` keeps a private copy of each brief (deleted with its track), and the
  `no-push` event names it (`brief_file`) with the account, so Claude can continue on your machine.
- `CLOUD_PILOT_NO_PUSH_MIN` (5-120, default 20) sets how long a started session may go without a push.

## 1.4.0

- **A session that pushes nothing is reported early.** A started session (one tracked with its link, as `start` does)
  that has no branch, commit or PR on GitHub 20 minutes after it started now gets one urgent `no-push` event, with the
  usual causes in its `note`: the account that started it lost its GitHub connection (reconnect GitHub on
  claude.ai/code, or run `/web-setup` in that account), the Claude GitHub App is missing on the repository, or the
  session waits on a question or a permission on its own page. Before, the first sign was `stalled` after an hour.
- **`cloud-pilot take`**: one look at this session's events, no waiting. The kit-cloud plugin (2.5.0) uses it to hand
  the events to Claude in that session by itself, so they no longer depend on a `wait` that Claude restarted after
  each batch. It takes only the events of sessions the caller registered; those of branches a watch found by itself
  stay for `wait`.
- The skill says to start `wait` again after every batch when kit-cloud is not installed.

## 1.3.2

- **The repository folder is recognized behind links too.** When a program is looked up on PATH, the current folder
  is now skipped even when PATH names it through a link (macOS `/var` is `/private/var`; a junction, symlink or
  `\\?\` path on Windows). 1.3.1 missed that case on macOS.

## 1.3.1

Security fixes from a full review. Update is recommended.

- **No program from the repository folder.** `answer`, `questions` and the `channel` commands started `gh` by its bare
  name from the current folder, so on Windows a `gh.exe` inside a checkout could have run with your login. They now
  start it by its full path from your home folder, as the rest of the tool already did; a test covers every program
  the tool starts.
- **Branch names stay plain.** A repository track ignores pull requests whose branch name breaks the `claude/…` rule,
  so line-break or right-to-left characters in a name never reach the events Claude reads.
- **Merged-branch cleanup is stricter** (only with `CLOUD_PILOT_DELETE_MERGED=1`): a branch is deleted only after a
  merge into the repository's default branch.
- **Private files.** On macOS and Linux the data folder is now `0700` and its files `0600`, existing installs included.
- **Bounded cache.** Very large GitHub answers (a flooded comment thread) are no longer kept in the cache file.
- **Windows terminal helper:** never starts a batch file (whose `&`, `|` or `%` in a brief cmd.exe would run),
  takes Windows PowerShell from its system folder, and reads the brief as UTF-8, so Vietnamese and other non-English
  briefs arrive intact. The Python fallback installs `pywinpty` from wheels only, in isolated mode.

## 1.3.0

- **No Python needed on Windows.** `cloud-pilot start` now gives `claude --cloud` its terminal through Windows' own
  pseudo-console (ConPTY) with the built-in Windows PowerShell, so there is nothing to install and no first-run setup.
  Python with `pywinpty` is kept only as a fallback for Windows older than 10 1809 (or where PowerShell may not compile
  the helper), and when `CLOUD_PILOT_PYTHON` is set. macOS and Linux keep using Python's standard `pty` module.
- **No toast for sessions you never asked to follow.** When GitHub cannot be read, branches the watch found on its own
  no longer raise an error notification; kit-cloud shows the problem in its band instead.

## 1.2.2

- **Works with Code Mode.** When Claude Code's Code Mode is on and the account has not yet answered its one-time
  "turn on Code Mode?" question, `start` used to wait on that question until it timed out. It now recognizes the
  question right away and says how to answer it once; Code Mode itself is never turned off.

## 1.2.1

- **The skill names the CLI path itself.** The plugin no longer adds a system-prompt section: on Team and Enterprise
  accounts Claude Code's built-in security plugin keeps prompt content out of reach of installed plugins, so the
  section was skipped (with a "prompt.compose hook was skipped" notice) and Claude did not learn the path.

## 1.2.0

- **`start --model` and `--effort`** pick the cloud session's lead model and effort level (`claude --model <m>
  --effort <e> --cloud` sends both with the new session). Defaults: `CLOUD_PILOT_MODEL`, `CLOUD_PILOT_EFFORT`; unset,
  the account's default model as before.
- **`CLOUD_PILOT_DENY_MODELS`** (for example `opus,fable`) refuses a start whose model contains a listed word, and a
  start without a model while the list is set, so cloud sessions stay below the model of the session that starts them.
- **`questions --repo --pr`** lists a PR's open channel questions with the `question_sha256` that `answer` needs, for
  when the hub event that carried it is lost (the waiter was killed). `answer` points to it when the hash does not match.
- **A PR merged outside GitHub counts as merged.** A PR closed unmerged whose head commit is in its base branch (merged
  locally and pushed, the branch deleted first) is reported as `merged` with `landed: true`, not `closed`; the hub
  waits up to 15 min after the close for that push.
  The skill now says to push the merged default branch before deleting the PR branch when merging on your machine.

## 1.1.1

- This repository now holds releases only: one commit per release, with its notes here and on the Releases page.
  Pull requests are closed with a pointer to issues (see CONTRIBUTING.md); CI runs on every release.

## 1.1.0

- **A started session follows the branch it really pushes.** A cloud session told `claude/<slug>` usually pushes
  `claude/<slug>-<random>` (`claude/fix-login-a1-968lrs`). A branch track whose own branch never appeared now adopts
  that branch (the newest whose tip is not older than the track, that no other track owns and that no longer
  registered slug claims) within 4 h of its start. The track keeps its id, owner and settings, so it no longer reports
  a false `stalled`, and `CLOUD_PILOT_DELETE_MERGED` deletes the real branch after the merge. A track `watch` made for
  that branch meanwhile ends and hands its memo over (no duplicate events).
- **`answer` reads PRs of more than 300 files.** GitHub's compare lists at most 300 files, on its first page only;
  later pages had no `files` and `answer` refused with "unexpected files response". Compare is now read once; past
  300 files the PR's own file list (up to 3000) is read when the PR's base is the default branch and it lists every
  changed file. Past 3000 files, or on another base, the list counts as truncated and `answer` refuses as before.
- `state.json` now lists the sessions with a live waiter (`waiting`, updated at once by `wait`) and the unread events of
  each owner (`queued`): a band can warn a session whose waiter died (kit-cloud 2.1 does). Queued events stay until a
  new waiter takes them.
- Fixed a test that failed once its fixed date was more than a day old.

## 1.0.0

First release. The hub comes from KIT Hub (kit-cloud 1.x in kit-claude-mods), joined by a cross-platform
`start`, the signed question channel, a Claude Code skill and the `/pilot` command. Settings are `CLOUD_PILOT_*`
(the `KIT_HUB_*` names still work); data lives in `~/.claude/cloud-pilot`.