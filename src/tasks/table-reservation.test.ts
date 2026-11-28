import assert from "node:assert/strict";
import { createTableReservationSite } from "./table-reservation.ts";
import { Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function book(c: Client, i: TaskInstance, mistake = "") {
  const [, party, date, time, name, phone] = i.instruction.match(/for (\d+) on (\S+) at ([\d:]+)\. Book under (.+?) with phone number ([\d-]+)/)!;
  assert.match(await c.page("/"), /type="date"/);
  const slots = await c.page("/availability", { date: mistake === "date" ? "2028-01-01" : date!,
    party: mistake === "party" ? (party === "2" ? "3" : "2") : party! });
  assert.match(slots, /<p>[\d:]+ — unavailable<\/p>/);
  const path = [...slots.matchAll(/href="([^"]+)">([\d:]+)</g)].find(m => (m[2] === time) !== (mistake === "time"))![1]!;
  assert.match(await c.page(path), /Confirm reservation/);
  await c.page(path, { name: name!, phone: mistake === "phone" ? "555-0000" : phone! });
}

suite(createTableReservationSite, {
  async "confirm once"(c, i, check) { check("no_booking"); await book(c, i); check("ok"); await book(c, i); check("multiple_bookings"); },
  async "different day"(c, i, check) { await book(c, i, "date"); check("wrong_date"); },
  async "different size"(c, i, check) { await book(c, i, "party"); check("wrong_party_size"); },
  async "different available time"(c, i, check) { await book(c, i, "time"); check("wrong_time"); },
  async "different phone"(c, i, check) { await book(c, i, "phone"); check("contact_mismatch"); },
});
