import { field, form, link, radios, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createAccountSettingsSite(): TaskSite {
  return site("account-settings", (r, prefix) => {
    const pages = r.shuffle(["Profile", "Notifications", "Privacy"]);
    const settings = r.shuffle([
      { page: "Profile", name: "display", label: "Display name", type: "text", options: ["Eden", "Rowan", "Mira"].map(n => n + " " + r.code()) },
      { page: "Profile", name: "zone", label: "Time zone", type: "select", options: ["Europe/Berlin", "Asia/Tokyo", "America/Chicago"] },
      ...[["email", "Email updates"], ["digest", "Weekly digest"], ["alerts", "Event alerts"]].map(([name, label]) =>
        ({ page: "Notifications", name: name!, label: label!, type: "checkbox", options: ["On", "Off"] })),
      { page: "Privacy", name: "visibility", label: "Profile visibility", type: "radio", options: ["Public", "Private", "Contacts"] },
    ]).map(s => ({ ...s, options: r.shuffle(s.options), initial: r.pick(s.options) }));
    const selected = pages.map(page => r.pick(settings.filter(s => s.page === page)));
    if (r.int(0, 1)) selected.push(r.pick(settings.filter(s => !selected.includes(s))));
    const changes = r.shuffle(selected).map(s => ({
      ...s, target: r.pick(s.options.filter(v => v !== s.initial)),
    }));
    const saved = new Map(settings.map(s => [s.name, s.initial]));
    const nav = "<nav>" + pages.map(p => link("/" + p.toLowerCase(), p)).join(" · ") + "</nav>";
    function control(s: typeof settings[number]) {
      const id = prefix + "-" + s.name;
      const value = saved.get(s.name)!;
      if (s.type === "radio") return radios(id, s.name, s.label, s.options, value);
      if (s.type === "checkbox") return `<p><input type="checkbox" id="${id}" name="${s.name}" value="On"${value === "On" ? " checked" : ""}><label for="${id}">${s.label}</label></p>`;
      return field(id, s.name, s.label, s.type === "select" ? s.options : "text", value);
    }
    return {
      instruction: `Change only these account settings: ${changes.map(s => s.label + ": " + s.target).join("; ")}. Save each page you change.`,
      handle({ method, path, data }) {
        if (method === "GET" && path === "/") return { title: "Account settings", html: nav };
        const page = pages.find(p => "/" + p.toLowerCase() === path);
        if (!page) return;
        const group = settings.filter(s => s.page === page);
        if (method === "GET") return { title: page, html: nav + form(path, group.map(control).join(""), "Save changes") };
        if (method === "POST") {
          for (const s of group) saved.set(s.name, data.get(s.name) ?? (s.type === "checkbox" ? "Off" : ""));
          return { redirect: path };
        }
      },
      reason() {
        if (changes.some(s => saved.get(s.name) !== s.target)) return "setting_not_changed";
        return settings.some(s => !changes.some(c => c.name === s.name) && saved.get(s.name) !== s.initial)
          ? "unrelated_setting_changed" : "ok";
      },
    };
  });
}
