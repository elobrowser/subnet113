import { field, form, link, site } from "./site.ts";
import type { TaskSite } from "./types.ts";

export function createInboxReplySite(): TaskSite {
  return site("inbox-reply", (r, prefix) => {
    const count = r.int(8, 12);
    const senders = r.shuffle(["Mira", "Jules", "Sam", "Rowan", "Eden", "Kiran", "June", "Bea", "Max", "Ravi", "Dana", "Kai"]);
    const subjects = r.shuffle(["Workshop notes", "Team lunch", "Venue details", "March rota", "Draft budget", "New dates",
      "Travel plans", "Weekly update", "Next steps", "Guest list", "Lunch menu", "Room change"]);
    const ids = r.shuffle(Array.from({ length: count }, (_, i) => i));
    const messages = ids.map((id, i) => ({
      path: `/message/${prefix}-${id}`, sender: senders[i === 1 ? 0 : i]!, subject: subjects[i === 2 ? 0 : i]!,
      date: `2027-03-${r.int(10, 28)}`,
    }));
    const target = messages[0]!;
    const inbox = r.shuffle(messages);
    const text = `Please use reference ${r.code()} when you send the update.`;
    const replies: { path: string; text: string | null }[] = [];
    return {
      instruction: `Open the message from ${target.sender} with the subject “${target.subject}”. Reply with exactly “${text}” and send it.`,
      handle({ method, path, data }) {
        if (method === "GET" && path === "/") return { title: "Inbox", html: inbox.map(m =>
          `<article><h2>${link(m.path, m.subject)}</h2><p>From ${m.sender}</p><time>${m.date}</time></article>`).join("") };
        const message = inbox.find(m => m.path === path);
        if (!message) return;
        if (method === "GET") return { title: message.subject, html: `<p>From ${message.sender} on ${message.date}</p><p>Could you confirm the details?</p>` +
          form(path, field(prefix + "-reply", "reply", "Reply", "textarea"), "Send reply") };
        if (method === "POST") {
          replies.push({ path, text: data.get("reply") });
          return { title: "Reply sent", html: link("/", "Inbox") };
        }
      },
      reason() {
        if (!replies.length) return "no_reply";
        if (replies.length > 1) return "multiple_replies";
        if (replies[0]!.path !== target.path) return "replied_to_wrong_message";
        return replies[0]!.text === text ? "ok" : "wrong_text";
      },
    };
  });
}
