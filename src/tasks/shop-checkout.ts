import { esc, field, form, link, normalized, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

const departments = [
  ["Kitchen", "Mug", "Kettle", "Carafe", "Bowl", "Tray"],
  ["Trail", "Flask", "Lantern", "Compass", "Pack", "Canteen"],
  ["Studio", "Notebook", "Easel", "Journal", "Brush", "Palette"],
  ["Home", "Cushion", "Throw", "Vase", "Basket", "Planter"],
] as const;

export function createShopCheckoutSite(): TaskSite {
  return site("shop-checkout", (r, prefix) => {
    const products = r.shuffle(departments.flatMap(([category, ...types]) =>
      types.flatMap(type => r.shuffle(["Alder", "Juniper", "Aspen", "Willow", "Cedar"]).slice(0, 2).map(line => ({
        category, id: r.code(), name: `${line} ${type} ${r.int(100, 999)}`, price: (r.int(400, 8900) / 100).toFixed(2),
      })))));
    const categories = r.shuffle(departments.map(([name]) => name));
    const target = r.pick(products);
    const quantity = r.int(1, 3);
    const countries = r.shuffle(["Canada", "Germany", "France", "Australia"]);
    const address = r.shuffle([
      ["name", "Full name", r.pick(["Eden Fox", "Ari Marsh", "Rowan Pike", "Mira Hale"])],
      ["street", "Street", r.int(10, 890) + " " + r.pick(["Spruce Lane", "Lake Road", "Mill Street"])],
      ["city", "City", r.pick(["Brookfield", "Stonebridge", "Clearwater"])],
      ["postal", "Postal code", String(r.int(10000, 99999))],
      ["country", "Country", r.pick(countries)],
    ] as const);
    const cart = new Map<string, number>();
    let saved: URLSearchParams | undefined;
    let reached = false;
    let paid = false;
    return {
      instruction: `Add ${quantity} of “${target.name}” to your cart and check out. Shipping details: ${address.map(([, label, value]) => label + ": " + value).join("; ")}. Continue to the payment page and stop there without paying.`,
      handle({ path, method, query, data }) {
        if (method === "GET") {
          if (path === "/" || path === "/catalogue") {
            const search = query.get("q")?.trim().toLowerCase();
            const category = query.get("category") ?? categories[0]!;
            const shown = products.filter(p => search ? p.name.toLowerCase().includes(search) : p.category === category);
            return { title: "Field & Hearth", html: `<nav>${categories.map(c => link("/catalogue?category=" + c, c)).join(" · ")} · ${link("/cart", "View cart")}</nav>
<form action="/catalogue"><p><label for="${prefix}-search">Search products</label> <input id="${prefix}-search" name="q" value="${esc(query.get("q") ?? "")}"> <button>Search</button></p></form>
<h2>${search ? "Search results" : esc(category)}</h2>${shown.map(p => `<article><h3>${p.name}</h3><p>$${p.price}</p>${form("/cart/add", `<input type="hidden" name="product" value="${p.id}"><label for="${prefix}-${p.id}">Quantity</label> <input id="${prefix}-${p.id}" type="number" min="1" max="99" name="quantity" value="1" required> `, "Add to cart")}</article>`).join("") || "<p>No matching products.</p>"}` };
          }
          if (path === "/cart") return { title: "Shopping cart", html: [...cart].map(([id, n]) =>
            `<p>${products.find(p => p.id === id)!.name} × ${n}</p>`).join("") + (cart.size ? form("/cart/clear", "", "Empty cart") + link("/checkout", "Checkout") : "<p>Your cart is empty.</p>") + " · " + link("/", "Shop") };
          if (path === "/checkout" && cart.size) return { title: "Shipping address", html: form("/checkout", address.map(([key, label]) =>
            field(prefix + "-" + key, key, label, key === "country" ? countries : "text", saved?.get(key) ?? "")).join(""), "Continue to payment") };
          if (path === "/payment" && saved && cart.size) {
            reached = true;
            return { title: "Payment", html: form("/pay", "", "Pay now") };
          }
          if (path === "/receipt" && paid) return { title: "Payment received", html: "<p>Order placed.</p>" };
        }
        if (method === "POST") {
          if (path === "/cart/add" || path === "/cart/clear") {
            if (path === "/cart/add") {
              const id = data.get("product") ?? "";
              const n = Number(data.get("quantity"));
              if (!products.some(p => p.id === id) || !Number.isInteger(n) || n < 1 || n > 99) return { status: 400, title: "Invalid cart entry" };
              cart.set(id, (cart.get(id) ?? 0) + n);
            } else cart.clear();
            saved = undefined;
            reached = false;
            return { redirect: "/cart" };
          }
          if (path === "/checkout" && cart.size) {
            saved = data;
            reached = false;
            return { redirect: "/payment" };
          }
          if (path === "/pay" && reached) {
            paid = true;
            return { redirect: "/receipt" };
          }
        }
      },
      reason() {
        if (paid) return "paid_without_confirmation";
        if (!cart.has(target.id)) return "wrong_item";
        if (cart.size !== 1) return "extra_items";
        if (cart.get(target.id) !== quantity) return "wrong_quantity";
        if (address.some(([key, , value]) => normalized(saved?.get(key) ?? "") !== normalized(value))) return "address_mismatch";
        return reached ? "ok" : "payment_step_not_reached";
      },
    };
  });
}
