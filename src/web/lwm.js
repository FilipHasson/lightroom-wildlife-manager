// A photo's LWM ID with a Copy button, for an observation uploaded without one: paste it into
// the observation's notes on iNaturalist, then Sync, and the observation is matched to exactly
// this photo. The ID is worked out on the server (src/core/lwm-id.ts), never here, so it can't drift.

const known = new Map();

async function idOf(global) {
  if (!known.has(global)) {
    const res = await fetch(`/api/lwm-id?photo=${encodeURIComponent(global)}`);
    if (!res.ok) throw new Error("Couldn't work out the LWM ID.");
    known.set(global, (await res.json()).note);
  }
  return known.get(global);
}

/**
 * Puts text on the clipboard. The browser may refuse the clipboard API (no focus, no
 * permission); then a selected text field and the copy command, inside `near` so it works in
 * an open dialog too.
 */
export async function copyText(text, near) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.cssText = "position: fixed; opacity: 0; pointer-events: none";
    near.append(field);
    field.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    field.remove();
    return ok;
  }
}

/** The ID and its button; show(global) switches it to another photo. */
export function lwmChip() {
  const el = document.createElement("span");
  el.className = "lwm-chip";
  el.title = "This photo's LWM ID. Uploaded to iNaturalist before exports had one? Paste it into that observation's notes, then Sync on the iNaturalist page: the observation is then matched to exactly this photo.";
  const text = document.createElement("span");
  text.className = "lwm-text";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "lwm-copy";
  copy.textContent = "Copy";
  el.append(text, copy);
  let note = "";
  let shown = null;
  let timer = null;
  copy.addEventListener("click", async () => {
    if (!note) return;
    copy.textContent = (await copyText(note, el)) ? "Copied" : "Couldn't copy";
    clearTimeout(timer);
    timer = setTimeout(() => (copy.textContent = "Copy"), 1500);
  });
  return {
    el,
    async show(global) {
      shown = global;
      if (!global) {
        el.hidden = true;
        return;
      }
      el.hidden = false;
      const n = await idOf(global).catch(() => "");
      if (shown !== global) return;
      note = n;
      text.textContent = n || "No LWM ID";
      copy.disabled = !n;
    },
  };
}
