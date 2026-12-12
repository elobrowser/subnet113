import { field, form, link, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createTableReservationSite(): TaskSite {
  return site("table-reservation", (r, prefix) => {
    const date = `2027-0${r.int(1, 9)}-${r.int(10, 28)}`;
    const sizes = r.shuffle(["2", "3", "4", "5", "6"]);
    const party = r.pick(sizes);
    const slots = r.shuffle(["17:00", "17:30", "18:00", "18:30", "19:00", "19:30", "20:00"]);
    const available = r.shuffle(slots).slice(2);
    const time = r.pick(available);
    const slotPath = (t: string) => "/slot/" + t.replace(":", "");
    const name = r.pick(["Ari Bell", "Sam Brook", "Ada Pike", "June Hale"]);
    const phone = "555-" + r.int(1000, 9999);
    const search = r.shuffle([field(prefix + "-date", "date", "Date", "date"), field(prefix + "-party", "party", "Party size", sizes)]).join("");
    const contact = r.shuffle([field(prefix + "-name", "name", "Full name"), field(prefix + "-phone", "phone", "Phone", "tel")]).join("");
    let searchData: URLSearchParams | undefined;
    const bookings: { search: URLSearchParams; time: string; contact: URLSearchParams }[] = [];
    return {
      instruction: `Reserve a table for ${party} on ${date} at ${time}. Book under ${name} with phone number ${phone} and confirm the reservation.`,
      handle({ method, path, data }) {
        if (method === "GET" && path === "/") return { title: "Table reservations", html: form("/availability", search, "Check availability") };
        if (method === "POST" && path === "/availability") {
          searchData = data;
          return { redirect: "/slots" };
        }
        if (!searchData) return;
        if (method === "GET" && path === "/slots") return { title: "Time slots", html: slots.map(t =>
          `<p>${available.includes(t) ? link(slotPath(t), t) : t + " — unavailable"}</p>`).join("") };
        const chosen = available.find(t => slotPath(t) === path);
        if (!chosen) return;
        if (method === "GET") return { title: "Reservation at " + chosen, html: form(path, contact, "Confirm reservation") };
        if (method === "POST") {
          bookings.push({ search: searchData, time: chosen, contact: data });
          return { title: "Reservation confirmed", html: link("/", "Reservations") };
        }
      },
      reason() {
        const b = bookings[0];
        if (!b) return "no_booking";
        if (bookings.length > 1) return "multiple_bookings";
        if (b.search.get("date") !== date) return "wrong_date";
        if (b.search.get("party") !== party) return "wrong_party_size";
        if (b.time !== time) return "wrong_time";
        return b.contact.get("name") === name && b.contact.get("phone") === phone ? "ok" : "contact_mismatch";
      },
    };
  });
}
