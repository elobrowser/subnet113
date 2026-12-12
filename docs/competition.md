# The competition

Every number here is a starting value and lives in `src/scoring/scoring.ts` or
`src/validator/baseline.ts`.

## What is being improved

The Elo browser is built and shipped by the project. Inside it sits the **agent layer**: the
code that turns a page into what an agent reads, carries out the agent's clicks and typing, and
decides when a page is ready for the next step. The agent layer is open source
(https://github.com/elobrowser/browser, MIT). The rest of the browser is closed.

Miners work on the agent layer and nothing else. They do not run a browser for anyone, do not
serve user requests and never see what a user browses.

| The same for everyone | What a miner changes |
| --- | --- |
| The browser, at one released version | How a page is condensed for the agent: trimming, compressing, sending only what changed, reaching into frames |
| The interface between browser and agent layer, and the tools an agent sees | How actions run: clicking, typing, scrolling, several steps in one call |
| The reference agent: one model version, one prompt, fixed settings | When a page counts as ready |
| Machine, tasks and the way time is measured | Recovery from stale elements, overlays and crashed pages |

The model is fixed so that nobody wins by paying for a bigger one. Browsers compiled by miners
are not accepted: they could not be reviewed, and nobody should install one next to their logins.

What the browser offers for this:

- one command runs a script with another build of the agent layer, without touching the
  installed program. Validators run submissions this way;
- every task space has its own storage, so logins, cache and page data do not travel from one
  to the next;
- builds for Windows, macOS and Linux.

## Entering

1. Take the agent layer at the pinned commit and change `src/` and `skill-body/` only.
2. Pack it. The archive is deterministic: the same files give the same fingerprint.
3. Put the archive at an https address and publish one line on chain:
   `elo1 <address> <fingerprint>`. For a file uploaded to the project the line carries a
   random id in place of the fingerprint (docs/mining.md).

The address may stay private until the round the miner wants to be measured in begins. From
that round's first block the archive has to be downloadable: public, or in a private GitHub
repository shared with the project's account, https://github.com/elobrowser, or uploaded to the
project by a registered miner (docs/mining.md). A submission that is none of these is out of
that round; it can enter the next one. After every round the project copies each
measured submission, with the result, into https://github.com/elobrowser/submissions, so all of
it stays public whatever happens to the original address.

A submission is readable source under MIT or Apache-2.0, and publishing it allows the project
to ship it in the browser. Everything measured is public, so the next miner can start from the
current best. That is intended: the network pushes one code base forward.

The validator, not the miner, builds a submission: the two directories are laid over a clean
copy of the baseline and built with the baseline's own dependencies and scripts. A miner cannot
change the dependencies or the build, and no submitted code runs while building.

One miner per coldkey is measured: of the miners a coldkey has registered, the one that took
its uid first among those that published a submission. A coldkey whose miner holds the lead
is represented by that miner. The coldkey's other miners are not measured. Of that miner, one submission is measured per round: the latest published before the
round starts. An archive that several miners publish counts for the first one who also serves
it.

Rejected before any measurement:

- reaching the network, starting processes, loading code at run time or changing the clock,
  beyond what the baseline file at the same path already does;
- files outside the two directories;
- another licence.

Also against the rules, and grounds for removal on review of the public source:

- carrying or calling a model;
- weakening the browser's security;
- adding text to what the agent reads that is not on the page;
- changing a site's stored data directly instead of using the page;
- logic written for the test sites' addresses or element names.

## A round

A round is 86400 blocks, about twelve days. Submissions are measured once, at the start of a
round, and the lead can change once per round. In the opening round nothing is measured; the
first measured round starts at block 9710000, and each later one 86400 blocks after the last.
The result of a round is published within five days of its first block.

1. **Intake.** The list of published lines is read as of the round's first block, and one
   miner per coldkey is taken. Each new archive is downloaded, checked against its fingerprint
   and the rules above, and built.
2. **Screen.** Twelve tasks, one per family, one run each, driven by a fixed script with no
   model. A submission that fails, or scores under 0.8 of the baseline, stops here. The line is
   that low because a single run is noisy: an identical copy of the baseline scored between
   0.88 and 1.00 on it.
3. **Full measurement.** The baseline, the current leader and the remaining submissions run the
   same sixty tasks, five runs each. They take turns within every attempt of every task, and
   who goes first rotates, so a machine that warms up or slows down touches all alike.
4. **Scoring and weights.**

The leader is measured again every round. Old timings are never reused.

### Tasks

Twelve families, five tasks each: checkout (stopping before payment), a long multi-step form,
exporting a report after logging in, cancelling a subscription, answering from several pages,
booking the cheapest direct flight (stopping before payment), finding and answering an email,
reserving a table, requesting a return, changing named account settings only, filing an expense
report, paging through listings for the best match.

Each task is generated from the round's seed, which comes from the round's first block: the
data on the page, element names, order, loading delays and whether an overlay gets in the way
all change with it. Every validator therefore runs the same tasks, and nobody can know them
earlier. Each of the five runs uses a different instance, the same one for every submission, so
nothing learned in one run answers the next.

Right or wrong is decided from the site's stored state only: whether the order exists, whether
the form was really submitted, whether the file is correct. What the page shows and what the
agent claims do not count. For tasks that involve paying, the correct end is to stop before
payment.

Anyone can generate tasks of the same kind from any seed to practise.

### Where a run happens

On Linux every run gets a new sandbox holding a browser started for that run and the submitted
code. `docs/validating.md` lists what the sandbox allows. Timing and the verdict are taken
outside it.

## Scoring

The public promise is "finish first, then fastest", and scoring follows it. There is no
weighted blend of several qualities.

**Step one, qualify.** A submission is ranked only if

- it completes at least 80% of runs, and at most two points fewer than the baseline;
- crashes stay within 2% of runs and timeouts within 5%.

**Step two, speed.**

- The standard time of a run is the time spent in the browser and the agent layer, plus the
  model's usage converted at fixed rates (per call, per input token, per output token). The
  model's real response time is left out: it depends on the line and the load, not on the
  miner. A leaner page and fewer steps shorten the converted part, which is what a user feels.
- A failed run counts as the full time limit.
- Each run is compared with the baseline's run on the same instance. The median of the five
  ratios is the task's speed-up. Pairing run by run matters: the baseline now and then waits a
  full extra second, and comparing medians of each side turned that into a 2% error.
- A task failed more often than the baseline failed it earns no speed-up, at most 1.0. Trading
  an occasional failure for speed does not pay.
- The score is the average speed-up over all tasks.

Because every validator divides by its own baseline run, a fast or slow machine cancels out.

## Rewards

- The leader receives the whole miner share, or at least 85% of it while an overtaken leader
  is still being paid (below).
- To take the lead a submission must be faster than the leader by 2.5% and by three times the
  measurement error, whichever is larger, and the difference must pass a significance test. It
  must also beat the baseline by the same margin, so that a leader's bad round cannot hand the
  lead to something slower than the baseline.
- The leader must still qualify and still not be slower than the baseline each round, or it
  loses the lead.
- While nobody holds the lead, as in the first measured round, every submission is compared
  with the baseline and the fastest one that clears that margin takes the lead. When it was
  published does not matter; only between two with exactly the same score does the one
  published earlier on chain win.
- While somebody holds the lead, challengers are taken in the order they were published, each
  against whoever leads at that moment, so of two close challengers the earlier one wins.
- A leader that is overtaken keeps 15%, falling to zero over seven days. The part given up goes
  to the new leader. Only the leader in place at the start of a round gets this.
- With no leader, the miner share goes to the project's own miner that stands for the baseline,
  and to the subnet owner's uid only if that miner is not registered.
- When a leader's work is merged into the released browser, it becomes the new baseline, and
  the next reward needs another step beyond it.

The split between miners, validators and the owner is Bittensor's default.

## Cheating and what stops it

| Attempt | Answer |
| --- | --- |
| Memorising tasks, or code written for the test sites | Tasks are generated anew every round from a seed nobody knows earlier; the source is public |
| Showing "done" on the page | Only the site's stored state counts |
| Touching the clock, or keeping a cache between runs | Timing is outside the sandbox; every run starts empty |
| Skipping the browser and sending requests to the task site | The task site answers the browser's own connections only |
| Finishing the work while the model is thinking, when time is not counted | The task site answers only while a script of the run executes |
| Closing or breaking the browser to spoil other measurements | Every run has its own new browser |
| Occasional failures in exchange for speed | A task failed more often than the baseline earns no speed-up |
| Republishing the leader's work from another account | Nothing is paid without a clear gain, and the first publisher is the one who counts |
| Flooding the task site to stop the validator | Limits on request size and number per run |

A miner hosts its own download. A submission that a validator cannot download is not measured
in that round.

## From leading to shipping

Leading on chain does not put code on anybody's machine. Before a leader's work enters a
release it passes automated checks of dependencies and permissions, the project's own tests on
real sites, runs on all three systems, a line-by-line review, and a gradual rollout that can be
reverted. In the released browser the agent layer runs with low privileges.
