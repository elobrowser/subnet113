/** The baseline every submission is measured against. Changing the commit starts a new era: stored standings no longer apply. */
import { fileURLToPath } from "node:url";

export const BASELINE_COMMIT = "975690a";
export const baselineRepoDir = fileURLToPath(new URL("../../.work/baseline", import.meta.url));
export const baselineSdkPath = `${baselineRepoDir}/package/elo-browser/dist/out/index.js`;

/**
 * The project's own miner that stands for the baseline. While no entry holds the title, the
 * miner reward goes to it: the baseline is what ships, and it is the mark to beat.
 * If it is not registered on the subnet, the reward falls back to the subnet owner's uid.
 */
export const BASELINE_HOTKEY = "5ECSeN1c84coRtjHoMHnvkfMossjUSi1ZKm3EV8MAjVWF48D";

/**
 * A round lasts twelve days (7200 blocks a day): entries are measured and the title can change
 * hands once per round. Rounds are counted from ROUND_ORIGIN_BLOCK, the block the subnet opens
 * at. During the opening round nothing is measured and the baseline miner holds the reward; the
 * first measurement happens when the second round begins.
 */
export const ROUND_BLOCKS = 12 * 7200;
/** The block subnet 113 opened at. Another chain (a test chain) needs --origin-block. */
export const ROUND_ORIGIN_BLOCK: number | null = 9603049;
