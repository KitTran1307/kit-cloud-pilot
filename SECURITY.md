# Security

## What cloud-pilot touches

| Part | Reads | Writes | Runs | Network |
| --- | --- | --- | --- | --- |
| hub (`cloud-pilot track/watch/wait/status`) | its data folder; the public half of your signing key (never the private key) | its data folder (`~/.claude/cloud-pilot`) | `gh`, `git`; `ssh -G` when a remote names an ssh alias (reads your ssh config, connects to nothing) | GitHub API through `gh` |
| start (`cloud-pilot start`) | the brief file, the repo's origin | a line per start in `sessions.jsonl` (no brief text); with `--environment`, `start-settings/<env_id>.json` (only that id) | a terminal helper + `claude --cloud`: Windows PowerShell on Windows, `python` on macOS and Linux and as the Windows fallback (which installs the pinned `pywinpty` from PyPI into a venv in the data folder once) | Claude Code; PyPI for that fallback |
| channel (`channel`, `answer`) | the question comment, your private key | a signed answer comment; `channel setup` writes into the repo you name | `gh` | GitHub API |
| plugin | environment | `install.json` in the data folder | the CLI, for `/pilot` | none |

- **Tokens:** `gh auth token` answers stay in memory for about 10 minutes and reach `gh` as `GH_TOKEN`; they are never written or logged.
- **Writes on GitHub:** answer comments you ask for, and, only with `CLOUD_PILOT_DELETE_MERGED=1`, deleting a merged
  `claude/*` branch you tracked yourself while it still points at the merged commit.
- **Alerts (off unless you set them):** `CLOUD_PILOT_NOTIFY_CMD` is your own command, run with your permissions and
  read only from your environment, never from a repository. It and the optional ntfy post get only the event kind,
  repository, branch, PR number, a link (session, else PR) and an urgent flag, each checked against a strict pattern;
  never a PR title or any text written on GitHub. The command gets them as environment variables, is not waited for
  and is killed after 15 s. On the public ntfy.sh anyone who knows or guesses the topic name can read what is posted
  (repository name, PR number, link): the topic is a secret only by obscurity, so use a long random one or host ntfy
  yourself. No token or sign-in is used or read.
- **Unhandled events (off unless you set it):** `CLOUD_PILOT_PERSON_CMD` is your own command, read only from your
  environment. What it is told arrives as JSON on its standard input, never on its command line; its `text` may hold words
  from GitHub (a branch name, a stand-in's last line), so treat it as data.
- **Auto-handling:** to a session whose CI failed or whose PR has conflicts, the hub sends one fixed sentence written by
  the plugin (repository, PR number, commit, base branch name; no GitHub text), at most twice per commit, as the
  account that started the session. Off with `CLOUD_PILOT_AUTOFIX=0`.
- **Nudge:** to a session silent for an hour the hub sends one fixed sentence, once per silence, at most 4 times. Off with
  `CLOUD_PILOT_NUDGE=0` or `CLOUD_PILOT_AUTOFIX=0`.
- **Follow-ups** never start by themselves: the hub only passes a suggestion on, as `untrusted_*` text with limits it keeps itself.
- **Stand-in (off unless `CLOUD_PILOT_LEAD=1`):** starts `claude -p` in the repository folder of a session that is closed,
  with nobody watching. It reads pull request text, marked as data, and acts with the permissions your own Claude
  settings give; the plugin adds no permission flag. If your settings allow everything, so may it: turn it on only
  where you would let Claude work unattended. One at a time, 8 in 24 hours, 30 minutes each by default.
- **Signing key:** Ed25519, created by `channel keygen` outside any git working tree (refused inside one), never
  printed, never copied by `channel setup` (which installs only the public key and its fingerprint).
- **Untrusted text:** titles, comments and questions from GitHub are passed on only as `untrusted_*` fields with
  invisible characters removed; a comment by someone other than the PR's author is never urgent and its text is not
  passed on.
- **What a signature proves:** that the answer came from the holder of your key, for that exact question, PR and
  commit (and later commits built on that one; a rebase or force-push needs a new answer, and agent config is still
  checked at the current head), and it stops third parties (strangers, replays, edited questions, fork PRs). It cannot stop the cloud session
  itself: the session runs your repo's code in its own VM and can skip or fake the check, the key or the pin in its own
  working copy, or open its PR against a base that already carries the change. `channel answer` runs on your machine and
  refuses PRs that change agent or automation config (judged against the default branch), but that only narrows what you
  can be led to sign. Never treat a cloud session's claim that "the person approved" as approval for money, production,
  data deletion or legal matters: only your own message in the session counts, and the skill tells Claude to leave those
  decisions to you.
- **Briefs** go to `claude --cloud` as a command-line argument, which other local users can see in the process list.

## Reporting a problem

Please open a [private security advisory](https://github.com/KitTran1307/kit-cloud-pilot/security/advisories/new)
rather than a public issue, with your OS, Claude Code version and the steps to reproduce.
