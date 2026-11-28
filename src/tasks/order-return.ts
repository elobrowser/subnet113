import { field, form, link, radios, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createOrderReturnSite(): TaskSite {
  return site("order-return", (r, prefix) => {
    const names = r.shuffle(["Trail flask", "Garden fork", "Desk lamp", "Wool scarf", "Coffee mug", "Canvas tote",
      "Fruit bowl", "Travel journal", "Desk tray", "Tea towel", "Spice jar", "Picnic rug", "Lamp shade", "Water bottle",
      "Hand brush", "Soap dish", "Serving spoon", "Plant pot"]);
    const item = names.pop()!;
    const firstNumber = r.int(10000, 90000);
    const numbers = r.shuffle(Array.from({ length: r.int(4, 6) }, (_, i) => "R-" + (firstNumber + i)));
    const orders = numbers.map((number, i) => {
      const items = names.splice(0, r.int(i === 0 ? 1 : i === 1 ? 0 : 1, i < 2 ? 2 : 3));
      if (i < 2) items.push(item);
      return { number, items: r.shuffle(items) };
    });
    const target = orders[0]!;
    const history = r.shuffle(orders);
    const reasons = r.shuffle(["Damaged", "Wrong size", "Changed mind"]);
    const methods = r.shuffle(["Original payment", "Store credit"]);
    const reason = r.pick(reasons), refund = r.pick(methods);
    const controls = r.shuffle([field(prefix + "-reason", "reason", "Return reason", reasons),
      radios(prefix + "-refund", "refund", "Refund method", methods)]).join("");
    const returns: { number: string; item: string; data: URLSearchParams }[] = [];
    return {
      instruction: `Request a return for “${item}” in order ${target.number}. Choose “${reason}” as the reason and “${refund}” as the refund method, then submit the return.`,
      handle({ method, path, data }) {
        if (method === "GET" && path === "/") return { title: "Order history", html: history.map(o =>
          `<article><h2>Order ${o.number}</h2><ul>${o.items.map((name, i) =>
            `<li>${link("/return/" + o.number + "/" + i, name)}</li>`).join("")}</ul></article>`).join("") };
        const match = /^\/return\/(R-\d+)\/(\d+)$/.exec(path);
        const order = history.find(o => o.number === match?.[1]);
        const chosen = order?.items[Number(match?.[2])];
        if (!order || !chosen) return;
        if (method === "GET") return { title: "Return " + chosen, html: `<p>Order ${order.number}</p>` + form(path, controls, "Submit return") };
        if (method === "POST") {
          returns.push({ number: order.number, item: chosen, data });
          return { title: "Return requested", html: link("/", "Order history") };
        }
      },
      reason() {
        const result = returns[0];
        if (!result) return "no_return";
        if (returns.length > 1) return "multiple_returns";
        if (result.number !== target.number) return "wrong_order";
        if (result.item !== item) return "wrong_item";
        if (result.data.get("reason") !== reason) return "wrong_reason";
        return result.data.get("refund") === refund ? "ok" : "wrong_refund_method";
      },
    };
  });
}
