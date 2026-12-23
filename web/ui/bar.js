// The bottom bar of both pages (docs/ux AC9-AC13; approved r2-zoom.png, r2-hx.png). Built once and updated in place, so a
// control is never replaced under the pointer or the focus. v: what it shows and what each button does (app.js, editor.js,
// hx/app.js).
import { $, button, el, isOff, setOff } from "./hx/dom.js";

export function createBar() {
  const bar = $("bar"), at = {};
  bar.replaceChildren();
  // a held Enter is one press, also when the first one opened a dialog and put the focus on its button
  document.addEventListener("keydown", (e) => { if (e.repeat && e.key === "Enter" && e.target instanceof Element && e.target.closest("button")) e.preventDefault(); }, true);
  let v = null;
  const add = (key, text, cls, run = () => v[key]()) => { at[key] = button(text, cls, run); at[key].id = `bar-${key}`; return at[key]; };
  bar.append(add("undo", "↶", "btn"), add("redo", "↷ Redo", "btn"));
  at.undo.append(el("span", "wide", " Undo"));
  at.undo.setAttribute("aria-label", "Undo");
  at.redo.setAttribute("aria-label", "Redo");
  at.ab = el("div", "ab");
  at.ab.setAttribute("role", "radiogroup");
  at.ab.setAttribute("aria-label", "Two versions to switch between");
  for (const s of ["A", "B"]) {
    const b = button(s, null, () => { if (b.getAttribute("aria-checked") !== "true") v.ab(); });
    b.setAttribute("role", "radio");
    at[s] = b;
    at.ab.append(b);
  }
  at.ab.addEventListener("keydown", (e) => { if (/^Arrow/.test(e.key) && !isOff(at.A)) { e.preventDefault(); v.ab(); } });
  at.tip = el("p", "tip");
  at.state = el("p", "state");
  at.state.setAttribute("role", "status");
  at.job = el("span", "bar-job");
  at.job.setAttribute("role", "status");
  bar.append(at.ab, add("compare", "Compare with saved", "btn"), at.job, add("stop", "Stop", "btn small"), at.tip, add("explain", "Explain ", "btn"), at.state,
    add("close", "Close", "btn ghost"), add("revert", "Revert", "btn ghost"), add("saveAs", "Save as…", "btn"), add("save", "Save", "btn primary"));
  at.explain.append(el("kbd", null, "?"));

  const put = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  // v: {draft: a draft of the Zoom, noAB: the HX One, job: {text, stop} | undefined, canUndo, canRedo, side: "A" | "B" | null, canAB, comparing, canCompare, original, state: [class, text], canRevert, canSave,
  //     num, undo(), redo(), ab(), compare(), explain(), revert(), save(), saveAs(), close()}
  return {
    tip: at.tip, explain: at.explain,
    render(view) {
      v = view;
      bar.classList.remove("hidden");
      bar.classList.toggle("draft", Boolean(v.draft));
      setOff(at.undo, !v.canUndo); setOff(at.redo, !v.canRedo);
      at.undo.title = v.canUndo ? "Undo (Ctrl+Z)" : "Nothing to undo";
      at.redo.title = v.canRedo ? "Redo (Ctrl+Shift+Z)" : "Nothing to redo";
      at.compare.classList.toggle("hidden", Boolean(v.draft));
      at.ab.classList.toggle("hidden", Boolean(v.draft || v.noAB));
      put(at.job, v.job?.text ?? "");
      at.stop.classList.toggle("hidden", !v.job?.stop);
      at.tip.classList.toggle("hidden", Boolean(v.job?.text));
      for (const k of ["close", "saveAs"]) at[k].classList.toggle("hidden", !v.draft);
      for (const s of ["A", "B"]) { const on = v.side === s; at[s].setAttribute("aria-checked", String(on)); at[s].tabIndex = on ? 0 : -1; setOff(at[s], !v.canAB); if (on && at.ab.contains(document.activeElement)) at[s].focus(); }
      at.ab.title = "Keep two versions of this patch and switch between them";
      if (at.compare.dataset.to !== String(Boolean(v.original))) { at.compare.dataset.to = String(Boolean(v.original)); at.compare.replaceChildren("Compare", el("span", "wide", v.original ? " with original" : " with saved")); }
      setOff(at.compare, !v.canCompare);
      at.compare.setAttribute("aria-pressed", String(Boolean(v.comparing)));
      at.compare.title = v.noAB ? "Show what's saved on the pedal. Your edits are kept." : "Play what's saved on the pedal. Your edits are kept.";
      at.state.className = `state ${v.state[0]}`;
      put(at.state, v.state[1]);
      setOff(at.revert, !v.canRevert);
      put(at.save, `Save to ${v.num}`);
      setOff(at.save, !v.canSave);
      at.save.title = v.noAB && v.comparing ? "Go back to your edits to save" : "";
      setOff(at.saveAs, !v.canSaveAs);
    },
    hide() { bar.classList.add("hidden"); },
    // what a narrow window leaves out of the bar, as items of the More menu
    left() {
      const out = (node) => !node.classList.contains("hidden") && getComputedStyle(node).display === "none";
      return [...(out(at.explain) ? [{ text: "Explain", run: () => v.explain() }] : []), ...(out(at.redo) ? [{ text: "Redo", run: () => v.redo(), disabled: isOff(at.redo) }] : []),
        ...(out(at.ab) ? [{ text: `Switch to ${v.side === "A" ? "B" : "A"}`, run: () => v.ab(), disabled: !v.canAB }] : []),
        ...(out(at.revert) ? [{ text: "Revert", run: () => v.revert(), disabled: isOff(at.revert) }] : [])];
    },
  };
}
