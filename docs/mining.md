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

The address has to answer with the archive itself, byte for byte, **without a redirect**:
validators refuse redirects. A file committed to a GitHub repository works through its raw
address (`https://raw.githubusercontent.com/<account>/<repository>/<commit>/submission.tgz`),
and so does a file on your own server or in a bucket with public read access. A release asset
on GitHub does not, because GitHub redirects those downloads.

If you would rather not host the file, the project keeps it for you, up to 1 MB. This is for
miners registered on the subnet: the upload is signed with your hotkey. Publish with `--upload`
in place of `--url` and the tool signs, uploads and publishes in one step:

```bash
node src/cli/miner.ts publish submission.tgz --upload --network <network> --netuid <netuid> --wallet <wallet> --hotkey <hotkey>
```

Or use the page at https://elobrowser.com/submit/: it asks for what
`node src/cli/miner.ts sign submission.tgz --wallet <wallet> --hotkey <hotkey>` prints, and
gives back the publish command, with the address for `--url` and a `--receipt` that ties it to
your file. An uploaded file is stored as sent and is never
unpacked or run there. Only the project's validator can download it; to anyone else, `fetch`
included, its address answers "not found". The line on chain for an uploaded file is
`elo1 <address> <id>`, with the same random id in both places: the fingerprint is not published,
so the chain says nothing about the file. It becomes public with the round's results, like
every measured submission.

You may keep the repository private while you work and even after you publish the line on
chain: the fingerprint already fixes what you entered. From the first block of the round you
want to be measured in, the archive has to be downloadable in one of three ways:

- you uploaded it to the project as above; or
- the address is public, answering anyone without a login; or
- the file is in a private GitHub repository that you shared with the project's account,
  https://github.com/elobrowser (in the repository: Settings, Collaborators, Add people,
  `elobrowser`), before that block, published under its raw address as above.

A submission that is none of these is out of that round and can enter the next one. `fetch` below
downloads as a validator does from a public address, so running it on your own uid after
publishing shows whether a public address is accepted; it cannot read a repository you shared.

One miner per coldkey is measured: of the miners your coldkey has registered, the one that
took its uid first among those that published a submission, or the one that holds the lead
if one of them does. Lines published by your other miners are not measured, so publish from
that one.

## Seeing what others have published

Every submission that has been measured is copied, after its round, into
https://github.com/elobrowser/submissions: the archive, its source unpacked, the round's result,
and `leader.json` naming the current leader. That is the easiest place to read the leader's
code. It starts with the baseline, entered by the project's own miner. The chain shows what
has been published since:

```bash
node src/cli/miner.ts list --network <network> --netuid <netuid>
```

`submissions` is every line on chain: the miner's uid, its coldkey and the block it took its
uid at, the block the line was published at, the address and the fingerprint. `paid` is who receives the miner share right now, largest first.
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
  statistically significant difference. While nobody holds the lead, as in the first measured
  round, the fastest submission wins whenever it was published, and the earlier publication
  wins only between exactly equal scores. Against a leader, challengers are taken in the order
  they were published, so of two close ones the earlier wins. An archive published by several
  miners counts for the first who serves it.

The leader receives the miner reward. An overtaken leader keeps a share that falls to zero
over seven days.
