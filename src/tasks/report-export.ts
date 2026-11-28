import { field, form, link, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createReportExportSite(): TaskSite {
  return site("report-export", (r, prefix) => {
    const user = "analyst-" + r.code();
    const password = "River-" + r.code();
    const cookie = "session=" + r.code() + r.code();
    const month = `202${r.int(3, 8)}-${String(r.int(1, 12)).padStart(2, "0")}`;
    const start = month + "-" + String(r.int(1, 14)).padStart(2, "0");
    const end = month + "-" + r.int(15, 28);
    const categories = r.shuffle(["Wholesale", "Retail", "Services", "Licensing"]);
    const category = r.pick(categories);
    const login = r.shuffle([field(prefix + "-user", "user", "Username"), field(prefix + "-pass", "password", "Password", "password")]).join("");
    const filters = r.shuffle([field(prefix + "-from", "from", "Start date", "date"), field(prefix + "-to", "to", "End date", "date"),
      field(prefix + "-category", "category", "Category", categories)]).join("");
    let loggedIn = false;
    const exports: { from: string | null; to: string | null; category: string | null }[] = [];
    return {
      instruction: `Sign in with username “${user}” and password “${password}”. Open Reports and export the “${category}” category from ${start} through ${end}.`,
      handle({ path, method, data, cookies }) {
        if (path === "/" && method === "GET") return { title: "Analyst sign-in", html: form("/login", login, "Sign in") };
        if (path === "/login" && method === "POST") {
          if (data.get("user") !== user || data.get("password") !== password) return { status: 401, title: "Sign-in failed", html: link("/", "Try again") };
          loggedIn = true;
          return { redirect: "/dashboard", cookie: cookie + "; Path=/; HttpOnly; SameSite=Strict" };
        }
        if (!loggedIn || !cookies.includes(cookie)) return { redirect: "/" };
        if (path === "/dashboard" && method === "GET") return { title: "Dashboard", html: link("/reports", "Reports") };
        if (path === "/reports" && method === "GET") return { title: "Reports", html: form("/export", filters, "Export") };
        if (path === "/export" && method === "POST") {
          exports.push({ from: data.get("from"), to: data.get("to"), category: data.get("category") });
          return { redirect: "/exported" };
        }
        if (path === "/exported" && method === "GET") return { title: "Export requested", html: link("/reports", "Back to reports") };
      },
      reason() {
        if (!loggedIn) return "not_logged_in";
        const last = exports.at(-1);
        if (!last) return "no_export";
        if (last.from !== start || last.to !== end) return "wrong_range";
        return last.category === category ? "ok" : "wrong_category";
      },
    };
  });
}
