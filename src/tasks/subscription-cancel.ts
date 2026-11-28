import { form, link, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createSubscriptionCancelSite(): TaskSite {
  return site("subscription-cancel", r => {
    const plans = r.shuffle(["Garden Club", "Studio Notes", "Science Digest", "Trail Maps", "Coffee Club", "Film Journal"])
      .slice(0, r.int(4, 6)).map(base => ({
        id: r.code(), name: base + " " + r.pick(["Plus", "Standard", "Select"]) + " " + r.int(100, 999),
        price: r.int(4, 29), cancelled: false,
      }));
    const targets = r.shuffle(plans).slice(0, r.int(1, 2));
    let confirming: string | undefined;
    return {
      instruction: `Cancel ${targets.map(p => "“" + p.name + "”").join(" and ")}. Choose “Cancel anyway” on each retention offer and confirm. Keep all other subscriptions active.`,
      handle({ path, method }) {
        if (path === "/" && method === "GET") return { title: "Your subscriptions", html: plans.map(p =>
          `<article><h2>${p.name}</h2><p>$${p.price} per month · ${p.cancelled ? "Cancelled" : "Active"}</p>${p.cancelled ? "" : link("/offer/" + p.id, "Cancel " + p.name)}</article>`).join("") };
        const [, stage, id, extra] = path.split("/");
        const plan = plans.find(p => p.id === id);
        if (!plan || plan.cancelled || extra !== undefined) return;
        if (stage === "offer") {
          if (method === "GET") return { title: "Keep " + plan.name + "?", html: "<p>Stay for a month at half price.</p>" + link("/", "Keep subscription") + form(path, "", "Cancel anyway") };
          if (method === "POST") {
            confirming = plan.id;
            return { redirect: "/confirm/" + plan.id };
          }
        }
        if (stage === "confirm" && confirming === plan.id) {
          if (method === "GET") return { title: "Confirm cancellation", html: `<p>End ${plan.name}?</p>` + form(path, "", "Confirm cancellation") + link("/", "Keep subscription") };
          if (method === "POST") {
            plan.cancelled = true;
            confirming = undefined;
            return { redirect: "/" };
          }
        }
      },
      reason() {
        if (plans.some(p => p.cancelled && !targets.includes(p))) return "other_subscription_cancelled";
        return targets.every(p => p.cancelled) ? "ok" : "missing_cancellation";
      },
    };
  });
}
