import { prepareActionSource } from "./action-target.js";
import type { PageSelectOption } from "./page-actions.js";

// A declarative index addresses exactly one option, even with repeated
// values. Other choices still match the first option in document order.
export function singleOptionIndex(
  options: ArrayLike<Pick<HTMLOptionElement, "label" | "value">>,
  choice: PageSelectOption,
): number {
  const fixed = typeof choice === "string" ? undefined : choice.index;
  if (
    fixed !== undefined &&
    (!Number.isInteger(fixed) || fixed < 0 || fixed >= options.length)
  )
    return -1;
  for (let i = fixed ?? 0; i < options.length; i++) {
    const option = options[i];
    if (
      typeof choice === "string"
        ? option.value === choice || option.label === choice
        : (choice.value === undefined || option.value === choice.value) &&
          (choice.label === undefined || option.label === choice.label)
    )
      return i;
    if (fixed !== undefined) break;
  }
  return -1;
}

// Reuse source strings only. Options and text stay per-call CDP arguments.
export const SELECT_OPTIONS_BODY = `
    const single = !select.multiple && choices.length === 1;
    const options = single ? select.options : Array.from(select.options);
    const selected = [];
    const selectedOptions = [];
    const selectedIndex = single
      ? (${singleOptionIndex.toString()})(options, choices[0])
      : -1;
    let remaining = selectedIndex >= 0 ? [] : choices.slice();
    const matches = (choice, candidate, index) =>
      typeof choice === "string"
        ? candidate.value === choice || candidate.label === choice
        : (choice.value === undefined || candidate.value === choice.value) &&
          (choice.label === undefined || candidate.label === choice.label) &&
          (choice.index === undefined || index === choice.index);
    if (!single) for (let index = 0; index < options.length; index += 1) {
      const option = options[index];
      const matchingChoice = remaining.find((choice) =>
        matches(choice, option, index)
      );
      if (matchingChoice === undefined) continue;
      selectedOptions.push(option);
      if (!select.multiple) {
        remaining = [];
        break;
      }
      remaining = remaining.filter(
        (choice) => !matches(choice, option, index),
      );
    }
    if (remaining.length > 0) {
      const available = Array.from(options)
        .map((candidate, index) =>
          index + ': value=' + JSON.stringify(candidate.value) +
          ', label=' + JSON.stringify(candidate.label),
        )
        .join('; ');
      return {
        error:
          'option ' + JSON.stringify(remaining[0]) +
          ' was not found; available options: ' + (available || '(none)'),
      };
    }
    if (single) {
      // The native setter updates the previous selection in one step,
      // including when two options have the same value.
      select.selectedIndex = selectedIndex;
    } else {
      for (const option of options) option.selected = false;
      for (const option of selectedOptions) option.selected = true;
    }
    for (const option of select.selectedOptions) selected.push(option.value);
    select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected };
`;
let nativeSelectSource: string | undefined;
export function nativeSelectProgram() {
  return (nativeSelectSource ??=
    prepareActionSource(`function selectNative(choices) {
  const select = this;
  const box = select.getBoundingClientRect();
  const style = getComputedStyle(select);
  if (box.width <= 0 || box.height <= 0 ||
      style.display === "none" || style.visibility === "hidden")
    return {error:"element is not visible"};
  ${SELECT_OPTIONS_BODY}
}`));
}

// Both execution routes use the same uniqueness, visibility and disabled checks.
export function selectionBody(query: string, choices: string) {
    return `(() => {
      let nodes;
      try {nodes = ${query}} catch {return {miss:true}}
      if(nodes.length !== 1) return {miss:true};
      const el = nodes[0];
      if(!(el instanceof HTMLSelectElement) || el.getRootNode() !== document ||
         !el.isConnected || el.matches(":disabled") ||
         el.closest("[hidden],[inert],[disabled],[aria-disabled]")) return {miss:true};
      for (let parent = el; parent; parent = parent.parentElement) {
        if (parent.assignedSlot) return {miss:true};
      }
      return (${nativeSelectProgram()}).call(el,${choices});
    })()`;
}
