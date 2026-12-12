#!/usr/bin/env node
/**
 * Miner tool.
 *
 *   node src/cli/miner.ts pack <agent layer package dir> --out submission.tgz [--license MIT]
 *   node src/cli/miner.ts check submission.tgz
 *   node src/cli/miner.ts publish submission.tgz --url https://... --network N --netuid U --wallet W --hotkey H
 *   node src/cli/miner.ts publish submission.tgz --upload --network N --netuid U --wallet W --hotkey H
 *   node src/cli/miner.ts sign submission.tgz --wallet W --hotkey H
 *   node src/cli/miner.ts publish submission.tgz --url <address the upload page gave> --receipt <its receipt> --network N ...
 *   node src/cli/miner.ts list --network N --netuid U
 *   node src/cli/miner.ts fetch <uid> --network N --netuid U --out <new dir>
 *
 * `pack` takes `src/` and `skill-body/` of your copy of package/elo-browser. `check` does what a
 * validator does before measuring: verifies the archive, applies the red-line check and builds it.
 * Upload the archive yourself to an https address that serves exactly these bytes, then `publish`
 * with `--url`; or let the project's intake keep it (up to 1 MB) with `--upload`. The intake takes
 * archives from registered miners only: `--upload` signs with your hotkey, and `sign` prints the
 * same proof for the upload page.
 * `list` shows every submission on chain with its address, and who is paid the miner share now.
 * `fetch` downloads one of them the way a validator does, checks it against the fingerprint on
 * chain and unpacks it into a new directory.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chainStanding, publish, signMessage } from "../chain/bridge.ts";
import { fingerprint, packDirectory, unpack } from "../submission/archive.ts";
import { buildSubmission } from "../submission/build.ts";
import { publishedLine, uploadArchive, uploadMessage } from "../submission/upload.ts";
import { fetchArchiveOverHttps } from "../validator/intake.ts";
import { BASELINE_COMMIT, baselineRepoDir } from "../validator/baseline.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    license: { type: "string", default: "MIT" },
    url: { type: "string" },
    upload: { type: "boolean", default: false },
    receipt: { type: "string" },
    network: { type: "string" },
    netuid: { type: "string" },
    wallet: { type: "string" },
    hotkey: { type: "string" },
    "wallet-path": { type: "string" },
  },
});
const [command, path] = positionals;
const usage = "usage: miner.ts pack <dir> | check <archive> | publish <archive> --url ... (or --upload) | sign <archive> --wallet ... --hotkey ... | list --network ... --netuid ... | fetch <uid> --network ... --netuid ... --out <new dir>";

if (command === "list") {
  const { network, netuid } = values;
  if (!network || !netuid) throw new Error("list needs --network --netuid");
  process.stdout.write(`${JSON.stringify(await chainStanding({ network, netuid: Number(netuid) }), null, 2)}\n`);
} else if (!command || !path) throw new Error(usage);
else if (command === "fetch") {
  const { network, netuid, out } = values;
  if (!network || !netuid || !out) throw new Error("fetch needs --network --netuid --out");
  if (existsSync(out)) throw new Error(`${out} already exists; name a new directory`);
  const { submissions } = await chainStanding({ network, netuid: Number(netuid) });
  const entry = submissions.find((item) => String(item.uid) === path);
  if (!entry) throw new Error(`uid ${path} has no submission on chain`);
  const archive = await fetchArchiveOverHttps(entry.address);
  if (fingerprint(archive) !== entry.fingerprint) throw new Error("the downloaded file is not the one published on chain");
  const { manifest, files } = unpack(archive);
  for (const file of files) {
    const target = join(out, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.data);
  }
  process.stdout.write(`${JSON.stringify({ ...entry, manifest, dir: resolve(out), files: files.length }, null, 2)}\n`);
} else if (command === "pack") {
  const archive = packDirectory(resolve(path), { baselineCommit: BASELINE_COMMIT, license: values.license });
  const out = values.out ?? "submission.tgz";
  writeFileSync(out, archive);
  process.stdout.write(`${JSON.stringify({ archive: resolve(out), bytes: archive.length, fingerprint: fingerprint(archive) }, null, 2)}\n`);
} else if (command === "check") {
  const archive = readFileSync(path);
  const built = await buildSubmission(archive, fingerprint(archive), { repoDir: baselineRepoDir, commit: BASELINE_COMMIT }, resolve(".work/miner-check"));
  process.stdout.write(`${JSON.stringify({ ok: true, ...built }, null, 2)}\n`);
} else if (command === "publish") {
  const { network, netuid, wallet, hotkey } = values;
  if ((values.url !== undefined) === values.upload || values.url === "" || !network || !netuid || !wallet || !hotkey) throw new Error("publish needs --url or --upload (one of them) and --network --netuid --wallet --hotkey");
  // Checked here as the chain bridge would, so a typo cannot leave an upload that is never published.
  if (!/^\d+$/.test(netuid) || Number(netuid) > 65535) throw new Error("--netuid must be a whole number from 0 to 65535");
  const archive = readFileSync(path);
  const who = { wallet, hotkey, walletPath: values["wallet-path"] };
  // With --upload the project's intake keeps the archive; the line on chain is published the same way.
  const kept = values.url === undefined ? await uploadArchive(archive, await signMessage(who, uploadMessage(archive))) : { url: values.url, receipt: values.receipt };
  // For an archive the intake keeps, the line carries its random id and not the fingerprint.
  const value = publishedLine(archive, kept.url, kept.receipt);
  const result = await publish({ network, netuid: Number(netuid) }, who, value);
  process.stdout.write(`${JSON.stringify({ value, ...result }, null, 2)}\n`);
} else if (command === "sign") {
  const { wallet, hotkey } = values;
  if (!wallet || !hotkey) throw new Error("sign needs --wallet --hotkey");
  const archive = readFileSync(path);
  const proof = await signMessage({ wallet, hotkey, walletPath: values["wallet-path"] }, uploadMessage(archive));
  process.stdout.write(`${JSON.stringify({ fingerprint: fingerprint(archive), ...proof }, null, 2)}\n`);
} else throw new Error(`unknown command ${command}`);
