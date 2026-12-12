import { form, link, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createListingSearchSite(): TaskSite {
  return site("listing-search", (r, prefix) => {
    const beds = r.int(2, 4), budget = r.int(12, 25) * 100;
    const count = r.int(24, 30);
    const ratings = r.shuffle(Array.from({ length: 101 }, (_, i) => (400 + i) / 100)).slice(0, count).sort((a, b) => b - a);
    const codes = r.shuffle(Array.from({ length: count }, (_, i) => i + 1));
    const listings = r.shuffle(Array.from({ length: count }, (_, i) => ({
      name: r.pick(["Lake", "Maple", "Oak", "Park"]) + " Apartment " + (100 + codes[i]!), path: `/save/${prefix}-${codes[i]}`,
      price: i === 0 ? budget + 50 : i < 4 ? budget - r.int(0, 250) : r.int(700, 3000),
      beds: i === 1 ? beds - 1 : i < 4 ? beds : r.int(1, 5),
      rating: ratings[i]!,
    })));
    const best = listings.filter(l => l.beds >= beds && l.price <= budget).sort((a, b) => b.rating - a.rating)[0]!;
    const target = listings.indexOf(best);
    if (target < 6) {
      const later = r.int(6, count - 1);
      [listings[target], listings[later]] = [listings[later]!, listings[target]!];
    }
    const saved: string[] = [];
    return {
      instruction: `Save the highest-rated apartment with at least ${beds} bedrooms and a monthly price at or below $${budget}. Save only that listing.`,
      handle({ method, path, query }) {
        if (method === "GET" && (path === "/" || path === "/listings")) {
          const page = Number(query.get("page") ?? "1");
          const pages = Math.ceil(count / 6);
          if (!Number.isInteger(page) || page < 1 || page > pages) return;
          return { title: "Apartment catalogue", html: listings.slice((page - 1) * 6, page * 6).map(l =>
            `<article><h2>${l.name}</h2><p>$${l.price} per month · ${l.beds} bedrooms · Rating ${l.rating.toFixed(2)}</p>${form(l.path, "", "Save listing")}</article>`).join("") +
            `<nav>${page > 1 ? link("/listings?page=" + (page - 1), "Previous") : ""} ${page < pages ? link("/listings?page=" + (page + 1), "Next") : ""}</nav>` };
        }
        if (method === "POST" && listings.some(l => l.path === path)) {
          saved.push(path);
          return { title: "Listing saved", html: link("/", "Browse listings") };
        }
      },
      reason() {
        if (!saved.length) return "nothing_saved";
        if (saved.length > 1) return "multiple_saved";
        return saved[0] === best.path ? "ok" : "wrong_listing";
      },
    };
  });
}
