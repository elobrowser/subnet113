# Mining

A miner makes the Elo browser's agent layer faster without breaking it. The agent layer is
`package/elo-browser` in https://github.com/elobrowser/browser. The browser around it is fixed.
The full rules are in `competition.md`.

## From clone to chain

```bash
git clone https://github.com/elobrowser/browser && cd browser && git checkout 975690a
# edit package/elo-browser/src and package/elo-browser/skill-body
```

Pack your work and run the validator's own checks and build on it:

```bash
node src/cli/miner.ts pack /path/to/browser/package/elo-browser --out submission.tgz
node src/cli/miner.ts check submission.tgz
```

`pack` prints the fingerprint, `check` prints where the built bundle is (`sdkPath`). Compare
yourself with the baseline before publishing. On Linux without the browser this uses the
stand-in, whose timings are a rough guide only:

```bash
echo '[{"uid":1,"commitBlock":1,"fingerprint":"<from pack>","sdkPath":"<from check>"}]' > entries.json
node src/cli/validator.ts --local-entries entries.json --state /tmp/state.json
```

Put `submission.tgz` at an https address that serves exactly those bytes, then publish:

```bash
node src/cli/miner.ts publish submission.tgz --url https://... --network <network> --netuid <netuid> --wallet <wallet> --hotkey <hotkey>
```

This writes one line on chain, `elo1 <address> <fingerprint>`. Keep the file reachable: a
submission that cannot be downloaded is not measured.

The address has to answer with the archive itself, byte for byte, to anyone, without a login
and **without a redirect**: validators refuse redirects. A file committed to a public GitHub repository works through its raw address
(`https://raw.githubusercontent.com/<account>/<repository>/<commit>/submission.tgz`), and so
does a file on your own server or in a bucket with public read access. A release asset on
GitHub does not, because GitHub redirects those downloads.

You may keep the repository private while you work and even after you publish the line on
chain: the fingerprint already fixes what you entered. It has to be public from the first block
of the round you want to be measured in; an archive a validator cannot download is not measured
in that round. `fetch` below downloads exactly as a validator does, so running it
on your own uid after publishing shows whether your address is accepted.

## Seeing what others have published

Every submission that has been measured is copied, after its round, into
https://github.com/elobrowser/submissions: the archive, its source unpacked, the round's result,
and `leader.json` naming the current leader. That is the easiest place to read the leader's
code. It starts with the baseline, entered by the project's own miner. The chain shows what
has been published since:

```bash
node src/cli/miner.ts list --network <network> --netuid <netuid>
```

`submissions` is every line on chain: the miner's uid, the block it was published at, the
address and the fingerprint. `paid` is who receives the miner share right now, largest first.
The miner at the top of `paid` is the leader; while nobody leads, that is the project's
baseline miner or the subnet owner's uid, and their code is the baseline you already have.

`submissions` shows each miner's latest line. A line published after the current round began
is measured in the next round, so if the leader's `commitBlock` is later than the round's first
block, what you see is its next entry, not the one that took the lead.

To build on a submission:

```bash
node src/cli/miner.ts fetch <uid> --network <network> --netuid <netuid> --out leader
```

This downloads the archive, refuses it unless it matches the fingerprint on chain and passes
the same unpacking checks a validator applies, and writes its `src/` and `skill-body/` into the
new directory `leader`. Nothing of yours is touched; copy over what you want to start from.

## What a submission may contain

Two directories of the package and nothing else:

- `src/`: code, in `.ts`, `.mts` and `.mjs` files;
- `skill-body/`: the guide the agent reads, Markdown only, 100 kB in total at most. A guide
  that gets the agent there in fewer steps is a fair improvement.

Dependencies, the lockfile and the build belong to the baseline. The validator builds your
submission itself.

Turned away before any measurement:

- reaching the network, starting processes, loading code at run time or changing the clock,
  beyond what the baseline file at the same path already does;
- files outside the two directories;
- a licence other than MIT or Apache-2.0. Publishing makes your work public and lets the
  project ship it in the browser.

The scripted screening tasks call the public Page API (`taskSpace`, `page.goto`, `fill`,
`click`, `selectOption`, `evaluate`, `waitForSelector`, `waitForLoadState`). Keep it working.

## What decides the result

- **Qualifying.** At least 80% of runs completed and at most two points fewer than the
  baseline, with crashes and timeouts inside their limits. Otherwise you are not ranked.
- **Speed.** A run's standard time is the time in the browser and the agent layer plus the
  model's usage at fixed rates. A failed run counts as the full time limit. Each of a task's
  five runs is compared with the baseline's run on the same instance; the median ratio is the
  task's speed-up, capped at 1.0 if you failed the task more often than the baseline. The
  score is the average over all tasks.
- **Taking the lead.** At least 2.5% faster than the leader and than the baseline, with a
  statistically significant difference. Between close submissions the earlier publication
  wins, and an archive published by several miners counts for the first who serves it.

The leader receives the miner reward. An overtaken leader keeps a share that falls to zero
over seven days.
