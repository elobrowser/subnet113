import { createHash } from "node:crypto";

// A SHA-256 counter stream. What a page shows of it (names, numbers) does not give away the rest:
// an entry must not be able to work out an instance's answers from its first page.
// Draw only while preparing an instance.
export class Random {
  private readonly seed: string;
  private counter = 0;

  constructor(seed: string) {
    this.seed = seed;
  }

  private next(): number {
    return createHash("sha256").update(`${this.seed}\n${this.counter++}`).digest().readUInt32BE(0);
  }

  int(min: number, max: number): number {
    return min + Math.floor((this.next() / 4294967296) * (max - min + 1));
  }

  pick<T>(values: readonly T[]): T {
    return values[this.int(0, values.length - 1)]!;
  }

  shuffle<T>(values: readonly T[]): T[] {
    const copy = [...values];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  }

  code(): string {
    return this.int(0, 0xffffffff).toString(36);
  }
}
