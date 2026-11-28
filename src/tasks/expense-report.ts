import { esc, field, form, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createExpenseReportSite(): TaskSite {
  return site("expense-report", (r, prefix) => {
    const categories = r.shuffle(["Transport", "Meals", "Supplies", "Lodging"]);
    const expected = r.shuffle([["Station taxi", "Transport"], ["Client lunch", "Meals"], ["Printer paper", "Supplies"],
      ["Hotel room", "Lodging"], ["Train ticket", "Transport"]] as const)
      .slice(0, r.int(3, 4)).map(([description, category]) => ({ description, category, date: `2027-0${r.int(1, 9)}-${r.int(10, 28)}`,
        amount: (r.int(500, 19999) / 100).toFixed(2) }));
    const fields = r.shuffle([field(prefix + "-date", "date", "Date", "date"), field(prefix + "-category", "category", "Category", categories),
      field(prefix + "-description", "description", "Description"), field(prefix + "-amount", "amount", "Amount")]).join("");
    let nextId = 0;
    const draft = new Map<number, URLSearchParams>();
    const submissions: URLSearchParams[][] = [];
    return {
      instruction: `Add these expenses to the report: ${expected.map(e => `${e.date}, ${e.category}, “${e.description}”, $${e.amount}`).join("; ")}. Then submit the report.`,
      handle({ method, path, data }) {
        if (method === "GET" && (path === "/" || path === "/report")) return { title: "Expense report",
          html: [...draft].map(([id, e]) => `<article><h2>${esc(e.get("description") ?? "")}</h2><p>${["date", "category", "amount"].map(k =>
            esc(e.get(k) ?? "")).join(" · ")}</p>${form("/remove/" + id, "", "Remove")}</article>`).join("") +
            form("/add", fields, "Add item") + form("/submit", "", "Submit report") };
        if (method === "POST" && path === "/add") {
          draft.set(nextId++, data);
          return { redirect: "/report" };
        }
        if (method === "POST" && /^\/remove\/\d+$/.test(path) && draft.delete(Number(path.slice(8)))) return { redirect: "/report" };
        if (method === "POST" && path === "/submit") {
          submissions.push([...draft.values()]);
          return { title: "Report submitted", html: "<p>Your report has been received.</p>" };
        }
      },
      reason() {
        const items = submissions[0];
        if (!items) return "no_submission";
        if (submissions.length > 1) return "multiple_submissions";
        if (items.length < expected.length) return "missing_item";
        if (items.length > expected.length) return "extra_item";
        return expected.every(e => items.some(i => i.get("description") === e.description && i.get("date") === e.date &&
          i.get("category") === e.category && Number(i.get("amount")) === Number(e.amount))) ? "ok" : "item_mismatch";
      },
    };
  });
}
