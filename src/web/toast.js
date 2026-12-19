// Toasts: short messages that appear in the corner and go away by themselves.
// toast("Saved 3 photos", { action: { label: "Open folder", run } }) shows one;
// { sticky: true } keeps it until closed, for work in progress, and the
// returned handle's update() changes its text as the work goes on.

let stack = null;
function container() {
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "toasts";
    stack.setAttribute("role", "status");
    stack.setAttribute("aria-live", "polite");
  }
  toastHome();
  return stack;
}

/** Puts the toasts in the open window, if there is one (it covers everything outside it), else on the page. */
export function toastHome() {
  const home = document.querySelector("dialog[open]") ?? document.body;
  if (stack && stack.parentNode !== home) home.append(stack);
}

/**
 * Shows `text`. Options: `error` (red, and stays longer), `sticky` (stays until
 * closed or updated with a timeout), `action` ({ label, run }), `ms` (how long).
 * Returns { update(text, options), close() }.
 */
export function toast(text, options = {}) {
  const el = document.createElement("div");
  const msg = document.createElement("span");
  msg.className = "toast-text";
  const actions = document.createElement("span");
  actions.className = "toast-actions";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  el.append(msg, actions, close);
  container().append(el);

  let timer = null;
  let hovered = false;
  let ms = 0;
  const dismiss = () => {
    clearTimeout(timer);
    el.classList.add("is-leaving");
    setTimeout(() => el.remove(), 200);
  };
  const arm = () => {
    clearTimeout(timer);
    if (ms && !hovered) timer = setTimeout(dismiss, ms);
  };
  el.addEventListener("mouseenter", () => {
    hovered = true;
    clearTimeout(timer);
  });
  el.addEventListener("mouseleave", () => {
    hovered = false;
    arm();
  });
  close.addEventListener("click", dismiss);

  const show = (t, o = {}) => {
    msg.textContent = t;
    el.className = `toast${o.error ? " is-error" : ""}`;
    actions.replaceChildren();
    if (o.action) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "toast-action";
      b.textContent = o.action.label;
      b.addEventListener("click", () => {
        o.action.run();
        dismiss();
      });
      actions.append(b);
    }
    ms = o.sticky ? 0 : (o.ms ?? (o.error ? 10000 : 5000));
    arm();
  };
  show(text, options);
  return { update: show, close: dismiss };
}
