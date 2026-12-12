# Validating

A validator downloads what miners published, measures it against the baseline and sets
weights. The rules it applies are in `competition.md`.

## Machine

Validators run the Elo browser, with Node 24 and Python 3.11+.

Linux is the setting for a validator that sets weights: `--browser real --elo-app <folder>`,
where the folder is the browser's Linux build (it holds the `elo` program). Every run then gets a
new sandbox with a new copy of the browser in it. Install `bubblewrap` and `xvfb` (`nsenter` comes
with util-linux); `kernel.yama.ptrace_scope` must be 1 or higher (the Ubuntu default), and the
account must be allowed to create user namespaces (on Ubuntu 24.04 a non-root account needs
`sysctl kernel.apparmor_restrict_unprivileged_userns=0`). No screen is needed.

On Windows and macOS, or on Linux without `--elo-app`, the validator uses the installed browser
through the `elo-browser` command on `PATH`, without a sandbox (see the notes below).

`--browser standin` runs everything without the browser, in the Linux sandbox, for development;
stand-in timings must never be used to set real weights.

## Set up

```bash
npm ci
scripts/build-baseline.sh
python3 -m venv .venv && .venv/bin/pip install bittensor     # Windows: .venv\Scripts\pip
npm run check
```

## Run

```bash
node src/cli/validator.ts --network <network> --netuid <netuid> --wallet <wallet> --hotkey <hotkey>
```

`--once` runs a single round, `--dry-run` evaluates without setting weights. For the model-driven
reference agent add `--agent model` and set `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_NAME`
(an OpenAI-compatible endpoint). These variables are never passed to submitted code.

## What a round does

1. Reads the round seed and what miners published from the chain. Task seeds derive from the
   round seed, so every validator uses the same tasks.
2. Takes one miner per coldkey, the one that took its uid first among those that published a
   submission. Downloads each new archive, verifies its fingerprint, applies the red-line check
   and builds it on a clean copy of the baseline. An archive published by several miners counts
   for the earliest.
3. Screen: a few scripted tasks, no model. Entries that fail or are clearly slower stop here.
4. Full measurement of the baseline, the leader and the remaining entries on the same
   tasks, five runs each, a new task space per run. The baseline and the entries take turns on
   every attempt of every task; each attempt is a different instance of the task. The task site
   answers only while a script of the run is executing.
5. Applies the scoring rules and sets weights. With no leader the whole miner share goes
   to the project's own miner that stands for the baseline (`BASELINE_HOTKEY` in
   `src/validator/baseline.ts`), or to the subnet owner's uid if that miner is not registered.

State between rounds is in `.work/validator-state-<chain, subnet, browser, agent, baseline>.json`:
the leader and the archives already judged. Timings are never kept; the leader is measured
again every round.

## The sandbox (Linux)

Each run happens in a new sandbox that holds a browser started for that run (the real one with
`--elo-app`, the stand-in with `--browser standin`) and the entry's code (`src/sandbox`). Inside it:

- the only network is one loopback port that leads to the task site of that run, and it answers
  the browser only: a connection opened by the entry's own code, not by the browser's processes,
  is closed, so a task cannot be done with plain requests and no browser;
- the browser is new in every run: closing it, changing its settings or leaving things in its
  profile ends with the run and touches nobody else's measurement;
- the files are the system libraries, Node, the browser, this repository's `src` and
  `node_modules`, and the bundle under test, all read-only. No home directory, no wallet,
  no validator state, no other entry;
- scratch space is in memory and is gone when the run ends;
- the code runs as an unprivileged user, and stopping the sandbox stops every process it started.

Building a submission happens in the same kind of sandbox: no network, and only the output
directory is writable. The clock and the verdict stay outside. `src/sandbox/box.test.ts`
tries, from inside, what a hostile entry would try.

## Operating notes

- Set weights from Linux with `--elo-app`, as root. Every run then happens in a sandbox capped
  at 4 GB of memory and 1024 processes. Submitted code can stop the browser of its own run (the
  run then fails); it cannot read or change the browser's memory.
- On Windows and macOS, and on Linux without `--elo-app`, submitted code runs next to the
  installed browser under your own account. The validator therefore refuses to fetch and run
  submissions from the chain there unless you pass `--unsafe-no-sandbox`. Use those systems for
  local comparisons (`--local-entries`) of code you trust. There the validator clears the task
  site's data and the HTTP cache before every run, and refuses to measure if its probe
  (`src/runner/leftovers.ts`) still finds data crossing from one run to the next; do not use
  that browser for other agent work while it measures.
- A round covers 86400 blocks (about twelve days), counted from `ROUND_ORIGIN_BLOCK` (another
  chain needs `--origin-block`). Entries are measured and the lead can change once per round.
  During the opening round nothing is measured and the baseline miner holds the reward. The
  list of submissions is read as of the round's first block; later publications wait for the
  next round.
- `--github-token-file <file>` names a file holding a GitHub token. With it, archives in
  private repositories shared with that token's account are downloaded as well as public ones;
  the token is sent to `raw.githubusercontent.com` and to GitHub's API to accept the
  invitations, nowhere else. Without it only public addresses are downloaded.
- `--collection <directory>` writes each measured round into a checkout of
  https://github.com/elobrowser/submissions (archives, their source, the result, the leader)
  and pushes it. The project's own validator runs with it; others do not need it.
- The chain limits how often weights may be set. A refusal is logged and the weights are set
  again on a later pass.
