import { esc, field, form, link, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

interface Question {
  name: string;
  label: string;
  type: string;
  expected: string;
  choices?: string[];
}

export function createLongFormSite(): TaskSite {
  return site("long-form", (r, prefix) => {
    const first = r.pick(["Amara", "Silas", "Kiran", "June", "Ada"]);
    const last = r.pick(["Finch", "Brook", "Lin", "Diaz", "Bell"]);
    const choice = (name: string, label: string, type: string, options: string[]): Question => ({
      name, label, type, choices: r.shuffle(options), expected: r.pick(options),
    });
    const groups: Question[][] = [
      [
        { name: "first", label: "First name", type: "text", expected: first },
        { name: "last", label: "Last name", type: "text", expected: last },
        { name: "email", label: "Email", type: "email", expected: `${first.toLowerCase()}.${r.code()}@example.org` },
        { name: "city", label: "Home city", type: "text", expected: r.pick(["York", "Oslo", "Lima", "Bern"]) },
        { name: "reference", label: "Application reference", type: "text", expected: "WS-" + r.code() },
      ],
      [
        { name: "date", label: "Start date", type: "date", expected: `2027-0${r.int(1, 9)}-${r.int(10, 28)}` },
        choice("workshop", "Workshop", "select", ["Ceramics", "Bookbinding", "Printmaking"]),
        choice("time", "Session", "radio", ["Morning", "Afternoon", "Evening"]),
        choice("level", "Experience", "select", ["Beginner", "Intermediate", "Advanced"]),
        { name: "updates", label: "Email updates", type: "checkbox", expected: r.pick(["Yes", "No"]) },
        { name: "notes", label: "Learning goal", type: "textarea", expected: r.pick(["Prepare a portfolio.", "Learn a new technique.", "Complete a first project."]) },
      ],
    ];
    const steps = groups.map(group => r.shuffle(group));
    const questions = steps.flat();
    const draft = new Map<string, string>();
    const submissions: Map<string, string>[] = [];
    let completedSteps = 0;
    function control(q: Question) {
      const id = prefix + "-" + q.name;
      const value = draft.get(q.name) ?? "";
      if (q.type === "checkbox") return `<p><input type="checkbox" id="${id}" name="${q.name}" value="Yes"${value === "Yes" ? " checked" : ""}> <label for="${id}">${q.label}</label></p>`;
      if (q.type === "radio") return `<fieldset><legend>${q.label}</legend>${q.choices!.map((v, i) =>
        `<input type="radio" id="${id}-${i}" name="${q.name}" value="${v}"${v === value ? " checked" : ""} required><label for="${id}-${i}">${v}</label>`).join(" ")}</fieldset>`;
      return field(id, q.name, q.label, q.choices ?? q.type, value);
    }
    return {
      instruction: `Complete the workshop application using these details: ${questions.map(q => q.label + ": " + q.expected).join("; ")} Review it and submit exactly once.`,
      handle({ path, method, data }) {
        const step = path === "/" ? 0 : path === "/preferences" ? 1 : -1;
        if (step >= 0 && step <= completedSteps) {
          const group = steps[step]!;
          if (method === "GET") return { title: step === 0 ? "Workshop application" : "Workshop preferences", html: form(path, group.map(control).join(""), step === 0 ? "Continue" : "Review application") };
          if (method === "POST") {
            for (const q of group) draft.set(q.name, data.get(q.name) ?? (q.type === "checkbox" ? "No" : ""));
            completedSteps = step + 1;
            return { redirect: step === 0 ? "/preferences" : "/review" };
          }
        }
        if (completedSteps === 2) {
          if (method === "GET" && path === "/review") return { title: "Review application", html: "<dl>" + questions.map(q =>
            `<dt>${q.label}</dt><dd>${esc(draft.get(q.name) ?? "")}</dd>`).join("") + "</dl>" + link("/", "Edit application") + form("/submit", "", "Submit application") };
          if (method === "POST" && path === "/submit") {
            submissions.push(new Map(draft));
            return { redirect: "/submitted" };
          }
        }
        if (path === "/submitted" && method === "GET" && submissions.length) return { title: "Application submitted", html: "<p>Thank you for applying.</p>" };
      },
      reason() {
        if (!submissions.length) return "no_submission";
        if (submissions.length !== 1) return "multiple_submissions";
        return questions.every(q => submissions[0]!.get(q.name) === q.expected) ? "ok" : "field_mismatch";
      },
    };
  });
}
