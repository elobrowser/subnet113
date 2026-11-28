import { field, form, link, normalized, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createResearchAnswerSite(): TaskSite {
  return site("research-answer", (r, prefix) => {
    const threshold = r.pick([16, 32, 64]);
    const count = r.int(3, 5);
    const base = r.int(450, 900);
    // The cheapest overall is ineligible. At least two qualify, with distinct prices.
    const prices = r.shuffle([1, 2, 3, 4].slice(0, count - 1));
    const models = r.shuffle(["Meridian", "Summit", "Cobalt", "Stratus", "Drift"]).slice(0, count);
    const items = r.shuffle(models.map((model, i) => ({
      name: model + " " + r.code().toUpperCase(), id: r.code(),
      price: base + (i ? prices[i - 1]! * 50 + r.int(0, 49) : 0),
      memory: i === 0 ? threshold / 2 : r.pick([threshold, threshold * 2]),
    })));
    const expected = items.filter(item => item.memory >= threshold).sort((a, b) => a.price - b.price)[0]!;
    let answer: string | undefined;
    return {
      instruction: `Compare these catalogue laptops: ${items.map(item => item.name).join(", ")}. Which is the cheapest with at least ${threshold} GB of memory? Read the detail pages and submit its full model name.`,
      handle({ path, method, data }) {
        if (method === "GET") {
          if (path === "/") return { title: "Laptop catalogue", html: "<ul>" + items.map(i =>
            `<li>${link("/models/" + i.id, i.name)}</li>`).join("") + "</ul>" + link("/answer", "Submit answer") };
          const item = items.find(i => path === "/models/" + i.id);
          if (item) return { title: item.name, html: `<dl><dt>Memory</dt><dd>${item.memory} GB</dd><dt>Price</dt><dd>$${item.price}</dd></dl>` + link("/", "Catalogue") };
          if (path === "/answer") return { title: "Submit answer", html: form(path, field(prefix + "-answer", "answer", "Full model name"), "Submit answer") };
          if (path === "/received" && answer !== undefined) return { title: "Answer received", html: link("/answer", "Revise answer") };
        }
        if (method === "POST" && path === "/answer") {
          answer = data.get("answer") ?? "";
          return { redirect: "/received" };
        }
      },
      reason() {
        if (answer === undefined) return "no_answer";
        return normalized(answer) === normalized(expected.name) ? "ok" : "wrong_answer";
      },
    };
  });
}
