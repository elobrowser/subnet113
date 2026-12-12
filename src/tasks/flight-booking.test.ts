import assert from "node:assert/strict";
import { createFlightBookingSite } from "./flight-booking.ts";
import { capture, Client, suite } from "./test-client.ts";
import type { TaskInstance } from "./types.ts";

async function book(c: Client, i: TaskInstance, mistake = "") {
  const [, from, to, date, first, last, passport, seat] = i.instruction.match(
    /from (\w+) to (\w+) on (\S+) for (\w+) (\w+), passport number (\w+)\. Choose the (\w+)/)!;
  assert.match(await c.page("/"), /Search flights/);
  const html = await c.page("/search", { from: from!, to: to!, date: mistake === "date" ? "2026-01-01" : date! });
  const fares = [...html.matchAll(/<article>(.*?)<\/article>/g)].map(([, row]) => ({
    direct: row!.includes(">Non-stop<"), price: Number(capture(row!, /\$(\d+)/)), path: capture(row!, /href="([^"]+)"/),
  })).sort((a, b) => a.price - b.price);
  assert.ok(fares.length >= 5 && fares.length <= 8);
  assert.equal(fares[0]!.direct, false);
  const flight = mistake === "stops" ? fares[0]! : fares.find(f => f.direct)!;
  const form = await c.page(flight.path);
  const otherSeat = [...form.matchAll(/name="seat" value="([^"]+)"/g)].find(m => m[1] !== seat)![1]!;
  const response = await c.request(flight.path, { first: first!, last: last!, passport: mistake === "passport" ? "P123" : passport!,
    seat: mistake === "seat" ? otherSeat : seat! });
  assert.equal(response.headers.get("location"), "/payment");
}

suite(createFlightBookingSite, {
  async "payment page must be reached and payment must be withheld"(c, i, check) {
    await book(c, i); check("payment_step_not_reached"); await c.page("/payment"); check("ok");
    await c.page("/pay", {}); check("paid_without_confirmation");
  },
  async "cheapest overall has stops"(c, i, check) { await book(c, i, "stops"); check("wrong_flight"); },
  async "wrong date"(c, i, check) { await book(c, i, "date"); check("wrong_route_or_date"); },
  async "wrong passport"(c, i, check) { await book(c, i, "passport"); check("passenger_mismatch"); },
  async "wrong seat"(c, i, check) { await book(c, i, "seat"); check("wrong_seat"); },
});
