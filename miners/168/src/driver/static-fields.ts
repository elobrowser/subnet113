import { fieldDocument } from "../browser-runtime.js";
import { runtimeValue } from "../cdp-eval.js";

type Services = {
  actionDeadline?: number;
  now?: () => number;
  cdp(
    method: string,
    params: Record<string, unknown>,
    sessionId: string,
    timeoutMs?: number,
  ): Promise<any>;
  markPossibleInput?: () => void;
  onFillVerified?: (sessionId: string) => void;
};

// The only cached value is a renderer-local program handle. Document
// changes invalidate its weak key. Selectors, values and elements are
// private to each call and never included in an evaluation expression.
type StagedHandle = { id: string; installed: boolean; shared?: boolean };
const handles = new WeakMap<object, string | StagedHandle | null>();

// A delayed wait gets one opportunity to prepare code in the renderer.
// The CDP object is private to the attached document, never a page property.
export const CLICK = 1, FILL = 2, SELECT = 4;
export const LANE = 8;
export const ALL_ACTIONS = CLICK | FILL | SELECT;
// What every document is given on commit. The pointer click program stays
// out of it: the lane takes the clicks that need no pointer, and the rest
// bring their own program in the one request they make anyway.
export const PRIMED = FILL | SELECT | LANE;
export const PREPARED_SELECT = "function preparedSelect(selector,choices){return this(selector,choices,2)}";
const prepared = new WeakMap<object, { id: string; kinds: number }>();
const preparing = new WeakSet<object>();

export function preparedAction(sessionId: string, kind = CLICK) {
  const key = fieldDocument(sessionId);
  const item = key && prepared.get(key);
  return item && (item.kinds & kind) !== 0 ? item.id : undefined;
}

// A document is primed as soon as it commits: the program text never
// changes, so the renderer keeps its compiled form from one document to the
// next and only hands out a fresh closure.
const priming = new WeakMap<object, Promise<void>>();
export function primeDocument(
  services: Services,
  sessionId: string,
  source: (kinds: number) => string,
): void {
  const key = fieldDocument(sessionId);
  if (!key || prepared.has(key) || preparing.has(key) || priming.has(key)) return;
  priming.set(key, prepareForDocument(services, sessionId, source, PRIMED, key));
}

/** The primed program of the current document, once its priming settled. */
export async function primedAction(sessionId: string, kind = CLICK) {
  const key = fieldDocument(sessionId);
  const pending = key && priming.get(key);
  if (pending) await pending;
  return fieldDocument(sessionId) === key ? preparedAction(sessionId, kind) : undefined;
}

export function preparedClickCall(before = "") {
  return `function preparedClick(selector,paint){${before}
return this(selector,paint,true)}`;
}
export const PREPARED_CLICK = preparedClickCall();

export function warmDuringWait(
  services: Services,
  sessionId: string,
  source: (kinds: number) => string,
  kinds = PRIMED,
) {
  const key = fieldDocument(sessionId);
  if (!key || prepared.has(key) || preparing.has(key)) return;
  const timer = setTimeout(() => {
    void prepareForDocument(services,sessionId,source,kinds,key);
  }, 10);
  return () => clearTimeout(timer);
}

// Prepare only code used earlier in the Page. Never block a normal request
// on compilation or transfer a handle between documents.
export async function prepareForDocument(
  services: Services, sessionId: string, source: (kinds: number) => string,
  kinds: number, key = fieldDocument(sessionId),
) {
    if (!key || !kinds) return;
    if (
      fieldDocument(sessionId) !== key ||
      prepared.has(key) ||
      preparing.has(key)
    )
      return;
    preparing.add(key);
    try {
      const reply = await services.cdp(
        "Runtime.evaluate",
        {
          expression: source(kinds),
          includeCommandLineAPI: true,
          returnByValue: false,
          awaitPromise: false,
          objectGroup: "elo-browser",
        },
        sessionId,
        200,
      );
      const remote = reply?.result;
      if (
        fieldDocument(sessionId) === key &&
        !reply?.exceptionDetails &&
        remote?.type === "function" &&
        typeof remote.objectId === "string" &&
        remote.objectId
      )
        prepared.set(key, { id: remote.objectId, kinds });
    } catch {
      // A discarded document or a missing renderer feature leaves the
      // ordinary action path intact. No input was requested.
    } finally {
      preparing.delete(key);
    }
}

// A successful CSS wait may return a private closure instead of a scalar.
// A warm program already includes an editor factory. For a fast match,
// keep the inspector closure until the first eligible fill instead.
export function stageFieldProgram(sessionId: string) {
  const key = fieldDocument(sessionId);
  if (!key || handles.has(key)) return;
  return (reply: any, release?: (id: string) => void) => {
    if (
      fieldDocument(sessionId) !== key ||
      reply?.exceptionDetails ||
      reply?.result?.type !== "function" ||
      typeof reply.result.objectId !== "string" ||
      !reply.result.objectId ||
      handles.has(key)
    )
      return false;
    const warm = preparedAction(sessionId, FILL);
    if (warm) {
      handles.set(key, { id: warm, installed: true, shared: true });
      if (warm !== reply.result.objectId) release?.(reply.result.objectId);
    } else handles.set(key, { id: reply.result.objectId, installed: false });
    return true;
  };
}

export const FIELD_STAGE_BEGIN = `
  const inspect=typeof getEventListeners==="function"?getEventListeners:undefined;
`;
export const FIELD_STAGE_READY = `
  if(inspect){
    // Leave the actual edit program and all eligibility checks to fill.
    let editor;
    return function prepareField(selector,value,build) {
      if(editor===undefined && build)editor=build(inspect);
      if(!editor)return {miss:true,unsupported:true};
      return editor(selector,value);
    };
  }
`;

// These functions are also embedded in the renderer program. Keep them
// self-contained so no page-global helper or per-field data is needed.
export function nativeFieldGetter(
  field: object,
  proto: object,
  key: string,
): boolean {
  if (Object.hasOwn(field, key)) return false;
  const getter = Object.getOwnPropertyDescriptor(proto, key)?.get;
  if (typeof getter !== "function") return false;
  const code = Function.prototype.toString.call(getter);
  return (
    code.startsWith("function get " + key + "(") &&
    code.includes("[native code]")
  );
}
export function fullFieldSelection(
  field: Pick<HTMLInputElement, "value" | "selectionStart" | "selectionEnd">,
  previous: string,
): boolean {
  return (
    field.value === previous &&
    field.selectionStart === 0 &&
    field.selectionEnd === previous.length
  );
}

// This shortcut handles only a vertical document scroll. Keep nested
// scroll roots, transformed layouts and script-driven pages on the driver.
export function documentFieldScroll(
  field: Element,
  doc: Document,
  viewHeight: number,
  styleOf: (element: Element) => CSSStyleDeclaration,
): boolean {
  const root = doc.scrollingElement;
  if (
    doc.scripts.length ||
    !root ||
    root.scrollHeight <= viewHeight ||
    root.scrollLeft !== 0
  )
    return false;
  for (let node: Element | null = field; node; node = node.parentElement) {
    const style = styleOf(node);
    if (
      style.position === "fixed" ||
      style.position === "sticky" ||
      style.transform !== "none" ||
      style.scrollSnapType !== "none" ||
      (node !== field &&
        (style.overflowY !== "visible" || style.overflowX !== "visible"))
    )
      return false;
  }
  return true;
}

export const STATIC_FORM_PROGRAM = `(() => {
  const doc = document;
  if (typeof getEventListeners !== "function" ||
      !String(getEventListeners).includes("[Command Line API]") ||
      window !== window.top || window.length ||
      doc.querySelector('input[type=password],input[type=file],iframe,frame,[contenteditable]') ||
      !String(doc.execCommand).includes("[native code]") ||
      !doc.queryCommandSupported("insertText")) return null;
  const inspect = getEventListeners;
  const nativeGetter=${nativeFieldGetter.toString()};
  const fullySelected=${fullFieldSelection.toString()};
  const documentScroll=${documentFieldScroll.toString()};
  // A script may render ordinary HTML. Only use the single-turn path on
  // an unmodified native control, with no editable hooks on its event path.
  // Never publish the editing helper or the supplied value on the page.
  const nativeMethod=(receiver,proto,name)=>{
    const fn=proto[name];
    if(Object.hasOwn(receiver,name)||receiver[name]!==fn||typeof fn!=="function")return false;
    const source=Function.prototype.toString.call(fn);
    return source.startsWith("function "+name+"(") && source.includes("[native code]");
  };
  return function edit(selector, value) {
    const miss = {miss:true};
    let el, type, date, numeric, email, old;
    const point = (allowScroll=false) => {
      for(let node=el;node;node=node.parentElement)if(node.assignedSlot)return;
      if (!el.isConnected || el.getRootNode() !== doc || el.type !== type ||
          el.readOnly || el.matches(":disabled") ||
          el.closest("[hidden],[inert],[disabled],[aria-disabled],[role],[autocomplete],[contenteditable]") ||
          getComputedStyle(el).visibility !== "visible") return;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.height>innerHeight || r.left < 0 ||
          r.right > innerWidth) return;
      if(r.top<0 || r.bottom>innerHeight) {
        if(allowScroll && nativeMethod(el,Element.prototype,"scrollIntoView") &&
            documentScroll(el,doc,innerHeight,getComputedStyle))return {scroll:true};
        return;
      }
      const x = r.left + r.width/2, y = r.top + r.height/2;
      if (doc.elementFromPoint(x,y) === el) return {x,y};
    };
    try {
      if (document !== doc || !doc.hasFocus() || doc.visibilityState !== "visible" ||
          doc.readyState !== "complete" || doc.fonts?.status !== "loaded" ||
          window.length || doc.designMode !== "off" ||
          doc.getAnimations().some(a=>a.pending || a.playState==="running") ||
          doc.querySelector('dialog[open],iframe,frame,object,embed,[contenteditable],input[type=password],input[type=file],meta[http-equiv="refresh" i]'))
        return miss;
      const nodes=doc.querySelectorAll(selector);
      if(nodes.length!==1)return miss;
      el=nodes[0];
      if(!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement))return miss;
      type=el.type;
      date=type==="date";
      // Number controls have no readable selection range. Restrict
      // this shortcut to blank controls and unambiguous ASCII numbers.
      numeric=type==="number";
      if(numeric) {
        if(el.value!=="" || el.validity.badInput ||
           !/^-?(?:0|[1-9][0-9]{0,11})(?:[.][0-9]{1,6})?$/.test(value))return miss;
        // Leave locale-dependent decimal editing to the native input route.
        if(value.includes(".")) {
          const lang=el.closest("[lang]")?.lang || navigator.language;
          if(!/^en(?:-|$)/i.test(lang) || new Intl.NumberFormat().format(1.5)!=="1.5")return miss;
        }
      }
      // Like a number, a single email has no readable selection range.
      // Require a truly empty field and text that needs no sanitization.
      email=type==="email";
      if(email && (el.value!=="" || el.multiple || el.validity.badInput ||
          !/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/.test(value)))return miss;
      if(!numeric && !email && !date &&
         !["text","search","textarea","tel"].includes(type))return miss;
      if(date) {
        if(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value))return miss;
        const validator=doc.createElement("input");
        validator.type="date"; validator.value=value;
        if(validator.value!==value)return miss;
      }
      if (doc.scripts.length) {
        const proto=el instanceof HTMLInputElement?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;
        if (Object.getPrototypeOf(el)!==proto ||
            Object.hasOwn(el,"value") || Object.hasOwn(el,"type") ||
            !nativeMethod(el,HTMLElement.prototype,"focus") ||
            !nativeMethod(el,proto,"select") ||
            !nativeMethod(doc,Document.prototype,"execCommand") ||
            !nativeMethod(el,EventTarget.prototype,"addEventListener") ||
            !nativeMethod(el,EventTarget.prototype,"removeEventListener")) return miss;
        // A prefilled text field is eligible only when its selection
        // and original value are directly observable through native APIs.
        // Never try this with an existing picker or number value.
        if (el.value!=="" && (numeric || date || el.value.length>4096 ||
            !nativeGetter(el,proto,"value") || !nativeGetter(el,proto,"type") ||
            !nativeGetter(el,proto,"selectionStart") || !nativeGetter(el,proto,"selectionEnd") ||
            typeof el.selectionStart!=="number" || typeof el.selectionEnd!=="number"))return miss;
      }
      old=el.value;
      if(old===value || el.maxLength>=0 || el.list)return miss;
      const initial=point(true);
      if(!initial)return miss;
      const all=doc.getElementsByTagName("*");
      if(all.length>512)return miss;
      for(const node of all){
        if(node.shadowRoot || node.localName.includes("-") ||
           node.hasAttribute("is") || node.getAttributeNames().some(k=>k.startsWith("on")))return miss;
      }
      const path = new Set([doc,window]);
      for(let node of [el,doc.activeElement,el.form]){
        for(;node;node=node.parentElement)path.add(node);
      }
      for(const node of path)if(Object.keys(inspect(node)).length)return miss;
      if(initial.scroll){
        const previous=doc.activeElement;
        el.scrollIntoView({behavior:"instant",block:"center",inline:"nearest"});
        // Use the same element. Remeasure and hit-test after clamping at
        // either end of the document. No focus or edit has happened yet.
        if(doc.activeElement!==previous || !doc.hasFocus() ||
           doc.getAnimations().some(a=>a.pending || a.playState==="running") ||
           !point())return miss;
      }
      // This last check is still before focus and before any edit. If
      // rendering replaced the node, let the normal resolver find it once.
      if(!el.isConnected || el.getRootNode()!==doc || el.value!==old)return miss;
    } catch { return miss; }

    // Only the pre-focus checks above can request a fallback. Once the
    // renderer might have changed anything, a lost reply must not replay it.
    el.focus({preventScroll:true});
    if(doc.activeElement!==el || !point() || el.value!==old)return {failed:true};
    if(date){
      el.value=value;
      if(el.value!==value)return {failed:true};
      el.dispatchEvent(new Event("input",{bubbles:true,composed:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
    } else {
      if(!numeric && !email)el.select();
      if(doc.activeElement!==el ||
          (numeric || email ? el.value!==old : !fullySelected(el,old)) ||
          !point())return {failed:true};
      let trusted=0;
      const record=e=>{if(e.target===el && e.isTrusted)trusted++};
      el.addEventListener("input",record,true);
      try {
        if(!doc.execCommand("insertText",false,value) || trusted!==1)return {failed:true};
      } finally {el.removeEventListener("input",record,true)}
    }
    const cursor=point();
    if(doc.activeElement!==el || !cursor || el.value!==value)return {failed:true};
    return cursor;
  };
})()`;

const FIRST_STAGED_EDIT = `function editStaticField(selector,value) {
  return this(selector,value,getEventListeners => ${STATIC_FORM_PROGRAM});
}`;

export async function tryStaticFill(
  s: Services,
  id: string,
  selector: string,
  value: string,
  fallback?: {
    expression: () => string;
    accept: (probe: { result: any }) => void;
  },
) {
  const key = fieldDocument(id);
  if (
    !key ||
    !s.markPossibleInput ||
    !s.onFillVerified ||
    !value ||
    value.length > 512 ||
    /[\0\r\n]/.test(value)
  )
    return;
  let handle = handles.get(key);
  const warm = handle === undefined && (await primedAction(id, FILL));
  if (fieldDocument(id) !== key) return;
  if (warm) {
    handle = { id: warm, installed: true, shared: true };
    handles.set(key, handle);
  }
  if (handle === undefined) {
    // Resolve the first native field in this very turn when the page
    // disallows the static helper. The fallback receives no input value.
    const expression = fallback
      ? STATIC_FORM_PROGRAM + " ?? (" + fallback.expression() + ")"
      : STATIC_FORM_PROGRAM;
    let response;
    try {
      response = await s.cdp(
        "Runtime.evaluate",
        {
          expression,
          includeCommandLineAPI: true,
          returnByValue: false,
          awaitPromise: !!fallback,
          ...(fallback ? { generatePreview: true } : {}),
          objectGroup: "elo-browser",
        },
        id,
      );
      if (fieldDocument(id) !== key) {
        if (fallback)
          throw new Error(
            "page.fill lost its document while preparing the field",
          );
        return;
      }
      if (fallback) {
        if (response?.exceptionDetails || response?.result?.subtype === "error")
          runtimeValue(response, expression);
        if (!response?.result)
          throw new Error("page.fill could not verify its field preparation");
      }
    } catch (error) {
      // The fallback may already have run focus handlers before transport
      // loss. Treat this as a possible interaction to prevent a replay.
      if (fallback) s.markPossibleInput();
      throw error;
    }
    handle =
      response?.result?.type === "function" ? response.result.objectId : null;
    handles.set(key, handle || null);
    if (!handle && fallback && response?.result) {
      if (
        s.now &&
        s.actionDeadline !== undefined &&
        s.now() >= s.actionDeadline
      ) {
        if (response.result.objectId)
          void s
            .cdp(
              "Runtime.releaseObject",
              { objectId: response.result.objectId },
              id,
            )
            .catch(() => {});
        throw new Error("page.fill timed out while preparing the field");
      }
      fallback.accept(response);
      return;
    }
  }
  if (s.now && s.actionDeadline !== undefined && s.now() >= s.actionDeadline)
    throw new Error("page.fill timed out while preparing the field");
  if (!handle) return;
  const staged = typeof handle === "string" ? undefined : handle;
  const invoke =
    staged && !staged.installed
      ? FIRST_STAGED_EDIT
      : "function editStaticField(selector,value) {return this(selector,value)}";
  // Mark an ambiguous response as input before surfacing an error. A
  // confirmed pre-focus miss must preserve the resolver’s retry budget.
  let outcome;
  try {
    const result = await s.cdp(
      "Runtime.callFunctionOn",
      {
        objectId: staged ? staged.id : handle,
        functionDeclaration: invoke,
        arguments: [{ value: selector }, { value }],
        returnByValue: true,
        awaitPromise: false,
      },
      id,
    );
    outcome = runtimeValue(result, invoke);
  } finally {
    if (outcome?.miss !== true) s.markPossibleInput();
  }
  if (staged) {
    if (outcome?.miss === true && outcome.unsupported === true) {
      handles.set(key, null);
      if (!staged.shared)
        void s
          .cdp("Runtime.releaseObject", { objectId: staged.id }, id)
          .catch(() => {});
    } else if (
      outcome?.miss === true ||
      (Number.isFinite(outcome?.x) && Number.isFinite(outcome?.y))
    )
      staged.installed = true;
  }
  if (outcome?.miss === true) return;
  if (!Number.isFinite(outcome?.x) || !Number.isFinite(outcome?.y))
    throw new Error(
      "page.fill could not verify the edit; inspect the field before retrying",
    );
  s.onFillVerified(id);
  return { x: outcome.x as number, y: outcome.y as number };
}
