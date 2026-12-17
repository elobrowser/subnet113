// The direct lane: one small renderer call for the clicks that need no
// pointer at all.
//
// A pointer click and an HTML activation differ only in what a listener can
// see of them: the pointer events themselves, the hover they leave behind and
// the trusted flag. Where nothing listens on any node those events would
// visit, and the control's default action is one of three plain ones (follow
// a link in this tab, submit a form in this tab, flip a checkbox or radio),
// the two are the same thing to the page. Then the lane activates the control
// in place. Everything else is declined before the page is touched and takes
// the full pointer route.

/** The renderer half. `inspect` is the inspector's listener reader. */
export const DIRECT_LANE = `(inspect, queryAll) => {
  const sourceOf = Function.prototype.toString;
  const builtin = (owner, name) => {
    const fn = owner[name];
    return typeof fn === "function" &&
      sourceOf.call(fn) === "function " + name + "() { [native code] }";
  };
  const chain = (from, into) => {
    for (let at = from; at; at = at.parentElement) into.add(at);
  };
  // Nothing may listen where the pointer sequence or the activation would
  // be seen. The click probe of this driver is the one known exception.
  const silent = (nodes) => {
    const own = window.__eloBrowserFileInputProbe?.handler;
    for (const node of nodes) {
      const heard = inspect(node);
      for (const type in heard) {
        if (node !== document || type !== "click" || typeof own !== "function" ||
            heard[type].some((entry) => entry.listener !== own)) return false;
      }
    }
    return true;
  };
  const sameSite = (address) => {
    const url = new URL(address, document.baseURI);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.origin === location.origin && !url.username && !url.password && !url.hash;
  };
  // What the default action of this control is, or nothing when it is not
  // one of the three plain ones.
  const role = (node) => {
    if (node instanceof HTMLAnchorElement) {
      if (!node.hasAttribute("href") || node.target || node.hasAttribute("download") ||
          node.hasAttribute("ping") || node.hasAttribute("attributionsrc") ||
          node.isContentEditable || !sameSite(node.href)) return;
      return "link";
    }
    const button = node instanceof HTMLButtonElement;
    if (!button && !(node instanceof HTMLInputElement)) return;
    for (const name of ["popovertarget", "commandfor", "formtarget", "formaction", "formmethod", "formenctype"])
      if (node.hasAttribute(name)) return;
    const form = node.form;
    if (node.type === "submit") {
      if (!form || form.target || form.elements.length > 64 ||
          (form.method !== "get" && form.method !== "post") ||
          !builtin(HTMLFormElement.prototype, "checkValidity") ||
          form.checkValidity !== HTMLFormElement.prototype.checkValidity ||
          !sameSite(form.action)) return;
      return "submit";
    }
    if (button) return;
    if ((node.type === "checkbox" || node.type === "radio") && !node.indeterminate &&
        (!form || form.elements.length <= 64)) return "toggle";
  };
  // A control that stays on screen keeps the hover of a real pointer. Only
  // style rules without state selectors make that hover invisible.
  const stateless = () => {
    if (document.adoptedStyleSheets.length || document.styleSheets.length > 16) return false;
    for (const sheet of document.styleSheets) {
      if (sheet.cssRules.length > 256) return false;
      for (const rule of sheet.cssRules) {
        if (rule.cssRules?.length || (rule.selectorText &&
            rule.selectorText.replace(/::[a-z-]+/gi, "").includes(":"))) return false;
      }
    }
    return true;
  };
  const centre = (node) => {
    const boxes = node.getClientRects();
    if (boxes.length !== 1) return;
    const box = boxes[0];
    if (box.width < 2 || box.height < 2) return;
    return { x: box.left + box.width / 2, y: box.top + box.height / 2,
      shown: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight };
  };
  return (selector) => {
    try {
      if (!inspect || window !== window.top || document.readyState !== "complete" ||
          document.visibilityState !== "visible" || !document.hasFocus() ||
          document.querySelector("base[target]")) return null;
      const found = queryAll(selector);
      if (found.length !== 1) return null;
      const node = found[0];
      if (!node.isConnected || node.getRootNode() !== document || node.matches(":disabled") ||
          node.closest("[inert],[aria-disabled],[role],[draggable],[aria-haspopup]") ||
          getComputedStyle(node).visibility !== "visible" ||
          node.click !== HTMLElement.prototype.click || node.focus !== HTMLElement.prototype.focus ||
          !builtin(HTMLElement.prototype, "click") || !builtin(HTMLElement.prototype, "focus")) return null;
      // A slotted control is drawn and heard inside a tree not walked here.
      for (let at = node; at; at = at.parentElement) if (at.assignedSlot) return null;
      const kind = role(node);
      if (!kind || (kind === "toggle" && !stateless())) return null;
      // Listeners first: bringing the control into view is itself an event.
      const heard = new Set([window, document]);
      chain(node, heard);
      chain(document.activeElement, heard);
      for (const under of document.querySelectorAll(":hover")) heard.add(under);
      if (node.form) for (const control of node.form.elements) heard.add(control);
      if (!silent(heard)) return null;
      let at = centre(node);
      if (!at) return null;
      if (!at.shown) {
        if (node.scrollIntoView !== Element.prototype.scrollIntoView ||
            !builtin(Element.prototype, "scrollIntoView")) return null;
        node.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
        at = centre(node);
        if (!at?.shown) return null;
      }
      // The pointer would land on the topmost node at the centre. That node
      // must be the control or part of it, and equally unheard.
      const top = document.elementFromPoint(at.x, at.y);
      if (!top || (top !== node && (kind === "toggle" || !node.contains(top)))) return null;
      if (top !== node) {
        const inner = new Set();
        for (let part = top; part && part !== node; part = part.parentElement) inner.add(part);
        if (!silent(inner)) return null;
      }
      if (kind === "toggle") {
        const want = node.type === "radio" || !node.checked;
        node.focus({ preventScroll: true });
        node.click();
        return node.checked === want ? { x: at.x, y: at.y, leaving: false } : { x: at.x, y: at.y, unsure: true };
      }
      // An invalid form shows its own message, moves the focus to the first
      // offending field and stays: there the press comes first, as by hand.
      const leaving = kind === "link" || node.formNoValidate || node.form.noValidate ||
        node.form.checkValidity();
      if (!leaving) {
        node.focus({ preventScroll: true });
        node.click();
        return { x: at.x, y: at.y, leaving };
      }
      // The browser is on its way to the next document from here on. The
      // focus of the page being left is settled while the request travels.
      node.click();
      node.focus({ preventScroll: true });
      return { x: at.x, y: at.y, leaving };
    } catch {
      return { unsure: true };
    }
  };
}`;

export const DIRECT_CLICK_CALL =
  "function directClick(selector){return this(selector,undefined,3)}";

export type DirectClick = { x: number; y: number; leaving: boolean };

/** Read the renderer's answer: a click, a decline, or neither for certain. */
export function readDirectClick(value: any): DirectClick | null | undefined {
  if (value === null) return null;
  if (
    value && value.unsure !== true &&
    Number.isFinite(value.x) && Number.isFinite(value.y) &&
    typeof value.leaving === "boolean"
  )
    return { x: value.x, y: value.y, leaving: value.leaving };
  return undefined;
}
