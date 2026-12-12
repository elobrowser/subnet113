import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fingerprint } from "./archive.ts";
import { heldId, INTAKE_ARCHIVE_BYTES, publishedLine, receiptFor, uploadArchive } from "./upload.ts";

const proof = { hotkey: "5Miner", signature: "ab".repeat(64) };

async function intake(reply: (body: Buffer, headers: Record<string, unknown>) => { status: number; body: string }): Promise<{ endpoint: string; close: () => void }> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { status, body } = reply(Buffer.concat(chunks), request.headers);
    response.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/submit/upload`, close: () => server.close() };
}

test("upload returns the address the intake gives for exactly these bytes", async () => {
  const archive = Buffer.from("packed archive");
  const seen: Record<string, unknown>[] = [];
  const server = await intake((body, headers) => (seen.push(headers), { status: 200, body: JSON.stringify({ fingerprint: fingerprint(body), receipt: "r".repeat(64), url: `https://example.test/u/${"ab".repeat(32)}.tgz` }) }));
  try {
    assert.deepEqual(await uploadArchive(archive, proof, server.endpoint), { url: `https://example.test/u/${"ab".repeat(32)}.tgz`, receipt: "r".repeat(64) });
    assert.deepEqual([seen[0]?.["x-elo-upload"], seen[0]?.["x-elo-hotkey"], seen[0]?.["x-elo-signature"]], ["2", proof.hotkey, proof.signature]);
  } finally { server.close(); }
});

test("an answer about other bytes, a refusal, or an archive over the limit publishes nothing", async () => {
  const wrong = await intake(() => ({ status: 200, body: JSON.stringify({ fingerprint: "0".repeat(64), url: "https://example.test/s/x.tgz" }) }));
  const refused = await intake(() => ({ status: 429, body: "slow down" }));
  try {
    await assert.rejects(uploadArchive(Buffer.from("a"), proof, wrong.endpoint), /other than this archive/);
    await assert.rejects(uploadArchive(Buffer.from("a"), proof, refused.endpoint), /answered 429/);
    await assert.rejects(uploadArchive(Buffer.alloc(INTAKE_ARCHIVE_BYTES + 1), proof, refused.endpoint), /host it yourself/);
  } finally { wrong.close(); refused.close(); }
});

test("a line for an archive the intake keeps carries its id, any other line the fingerprint", () => {
  const archive = Buffer.from("archive");
  const id = "ab".repeat(32);
  const kept = `https://elobrowser.com/u/${id}.tgz`;
  assert.equal(heldId(kept), id);
  // The address form of archives stored before ids existed is an ordinary address: its line carries the fingerprint.
  for (const other of ["https://example.org/a.tgz", `https://elobrowser.com/s/${id}.tgz`, `https://elobrowser.com.example.org/u/${id}.tgz`, `http://elobrowser.com/u/${id}.tgz`, `${kept}?x`, `https://elobrowser.com/u/${id.toUpperCase()}.tgz`]) assert.equal(heldId(other), null, other);
  assert.equal(publishedLine(archive, kept, receiptFor(id, archive)), `elo1 ${kept} ${id}`);
  assert.equal(publishedLine(archive, "https://example.org/a.tgz"), `elo1 https://example.org/a.tgz ${fingerprint(archive)}`);
  // An id given for another archive, or no receipt at all, publishes nothing: the line would point at the wrong upload.
  assert.throws(() => publishedLine(Buffer.from("another"), kept, receiptFor(id, archive)), /not given for this archive/);
  assert.throws(() => publishedLine(archive, kept), /not given for this archive/);
});
