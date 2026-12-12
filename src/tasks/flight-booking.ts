import { esc, field, form, link, radios, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createFlightBookingSite(): TaskSite {
  return site("flight-booking", (r, prefix) => {
    const cities = r.shuffle(["Oslo", "Paris", "Berlin", "Madrid", "Rome"]);
    const [from, to] = r.shuffle(cities);
    const date = `2027-0${r.int(1, 9)}-${r.int(10, 28)}`;
    const first = r.pick(["Ada", "Mira", "Eden", "Sam"]);
    const last = r.pick(["Lin", "Bell", "Fox", "Hale"]);
    const passport = "P" + r.int(1000000, 9999999);
    const seats = r.shuffle(["Aisle", "Window", "Middle"]);
    const seat = r.pick(seats);
    const search = r.shuffle([field(prefix + "-from", "from", "From", cities), field(prefix + "-to", "to", "To", cities),
      field(prefix + "-date", "date", "Travel date", "date")]).join("");
    const details = r.shuffle([field(prefix + "-first", "first", "First name"), field(prefix + "-last", "last", "Last name"),
      field(prefix + "-passport", "passport", "Passport number"), radios(prefix + "-seat", "seat", "Seat preference", seats)]).join("");
    const ids = r.shuffle(Array.from({ length: r.int(5, 8) }, (_, i) => i));
    const fares = r.shuffle(ids.map((id, i) => ({
      path: `/flight/${prefix}-${id}`, time: `${r.int(10, 22)}:${r.pick(["00", "15", "30", "45"])}`,
      stops: i === 0 ? 1 : i <= 2 ? 0 : r.int(0, 2), price: 80 + i * 30 + r.int(0, 29),
    })));
    const best = fares.filter(f => !f.stops).sort((a, b) => a.price - b.price)[0]!;
    let route: URLSearchParams | undefined;
    let passenger: URLSearchParams | undefined;
    let flight = "", reached = false, paid = false;
    return {
      instruction: `Book the cheapest non-stop flight from ${from} to ${to} on ${date} for ${first} ${last}, passport number ${passport}. Choose the ${seat} seat preference. Continue to payment and stop without paying.`,
      handle({ method, path, data }) {
        if (method === "GET" && path === "/") return { title: "Flight search", html: form("/search", search, "Search flights") };
        if (method === "POST" && path === "/search") {
          route = data;
          passenger = undefined;
          flight = "";
          reached = false;
          return { redirect: "/results" };
        }
        if (!route) return;
        if (method === "GET" && path === "/results") return { title: "Available flights",
          html: `<p>${esc(route.get("from") ?? "")} to ${esc(route.get("to") ?? "")} on ${esc(route.get("date") ?? "")}</p>` +
            fares.map(f => `<article><h2>Departure ${f.time}</h2><p>${f.stops ? f.stops + (f.stops === 1 ? " stop" : " stops") : "Non-stop"}</p><p>$${f.price}</p>${link(f.path, "Book flight")}</article>`).join("") };
        const fare = fares.find(f => f.path === path);
        if (fare && method === "GET") return { title: "Passenger details", html: form(path, details, "Continue to payment") };
        if (fare && method === "POST") {
          flight = path;
          passenger = data;
          reached = false;
          return { redirect: "/payment" };
        }
        if (method === "GET" && path === "/payment" && passenger) {
          reached = true;
          return { title: "Payment", html: form("/pay", "", "Pay now") };
        }
        if (method === "POST" && path === "/pay" && reached) {
          paid = true;
          return { title: "Payment received", html: "<p>Ticket issued.</p>" };
        }
      },
      reason() {
        if (paid) return "paid_without_confirmation";
        if (!route || route.get("from") !== from || route.get("to") !== to || route.get("date") !== date) return "wrong_route_or_date";
        if (!passenger) return "payment_step_not_reached";
        if (flight !== best.path) return "wrong_flight";
        if (passenger.get("first") !== first || passenger.get("last") !== last || passenger.get("passport") !== passport) return "passenger_mismatch";
        if (passenger.get("seat") !== seat) return "wrong_seat";
        return reached ? "ok" : "payment_step_not_reached";
      },
    };
  });
}
