const $ = (s, root = document) => root.querySelector(s);
const DIETS = ["veg", "jain", "eggetarian", "nonveg"];
const ALLERGENS = ["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"];
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];

let token = localStorage.getItem("token");
let chatId, user, orderStream;

// All server text is inserted with textContent, never as HTML.
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

async function request(path, options = {}) {
  const res = await fetch("/api" + path, {
    ...options,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: options.body && JSON.stringify(options.body),
  });
  if (res.status === 401 && token) logout();
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? res.statusText);
  return res;
}
const api = async (path, options) => (await request(path, options)).json();

async function readSse(res, onEvent) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split("\n\n");
    buffer = parts.pop();
    for (const p of parts) if (p.startsWith("data: ")) onEvent(JSON.parse(p.slice(6)));
  }
}

for (const form of [$("#auth-form"), $("#profile-form")]) {
  form.elements.city.append(...CITIES.map((c) => el("option", { value: c, textContent: c })));
  form.elements.diet.append(...DIETS.map((d) => el("option", { value: d, textContent: d })));
  $(".checks", form).append(...ALLERGENS.map((a) =>
    el("label", { className: "inline" }, el("input", { type: "checkbox", name: "allergens", value: a }), a)));
}
const profileFrom = (form) => {
  const f = new FormData(form);
  return {
    name: f.get("name") || undefined, address: f.get("address") || undefined, city: f.get("city"),
    diet: f.get("diet"), allergens: f.getAll("allergens"), budget: f.get("budget") ? Number(f.get("budget")) : null,
  };
};

let signingUp = false;
$("#toggle").onclick = () => {
  signingUp = !signingUp;
  $("#signup-fields").hidden = $("#signup-fields").disabled = !signingUp;
  $("#auth-form [type=submit]").textContent = signingUp ? "Create account" : "Log in";
  $("#toggle").textContent = signingUp ? "Have an account? Log in" : "New here? Sign up";
};
$("#auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const creds = { email: f.get("email"), password: f.get("password") };
  try {
    const body = signingUp ? { ...profileFrom(e.target), ...creds } : creds;
    token = (await api(signingUp ? "/auth/signup" : "/auth/login", { method: "POST", body })).token;
    localStorage.setItem("token", token);
    await start();
  } catch (err) { $("#auth-error").textContent = err.message; }
};

function logout() {
  localStorage.removeItem("token");
  location.reload();
}
$("#logout").onclick = logout;
$("#new-chat").onclick = () => { chatId = undefined; $("#log").replaceChildren(); };

$("#profile-btn").onclick = () => {
  const f = $("#profile-form").elements;
  for (const k of ["name", "address", "city", "diet", "budget"]) f[k].value = user[k] ?? "";
  for (const box of f.allergens) box.checked = user.allergens.includes(box.value);
  $("#profile-error").textContent = "";
  $("#profile").showModal();
};
$("#profile-form").onsubmit = async (e) => {
  if (e.submitter.value !== "save") return;
  e.preventDefault();
  try {
    user = await api("/me", { method: "PUT", body: profileFrom(e.target) });
    showWho();
    $("#profile").close();
    await refreshCart();
  } catch (err) { $("#profile-error").textContent = err.message; }
};
const showWho = () => {
  $("#who").textContent = `${user.name} · ${user.city} · ${user.diet}` + (user.allergens.length ? ` · no ${user.allergens.join(", ")}` : "");
};

const bubble = (cls, text = "") => {
  const node = el("div", { className: `msg ${cls}`, textContent: text });
  $("#log").append(node);
  node.scrollIntoView({ block: "end" });
  return node;
};

async function setQuantity(dish_id, quantity) {
  try { await api("/cart/items", { method: "POST", body: { dish_id, quantity, mode: "set" } }); }
  catch (err) { bubble("note", err.message); }
  await refreshCart();
}
async function refreshCart() {
  const cart = await api("/cart");
  if (!cart.items.length) return $("#cart").replaceChildren(el("p", { className: "muted", textContent: "Your cart is empty." }));
  $("#cart").replaceChildren(
    el("strong", { textContent: cart.restaurant_name }),
    ...cart.items.map((i) => el("div", { className: "row" },
      el("span", { textContent: `${i.quantity} × ${i.name}` }),
      el("span", {},
        el("button", { className: "small", textContent: "−", ariaLabel: `Fewer ${i.name}`, onclick: () => setQuantity(i.dish_id, i.quantity - 1) }),
        ` ₹${i.line_total} `,
        el("button", { className: "small", textContent: "+", ariaLabel: `More ${i.name}`, onclick: () => setQuantity(i.dish_id, i.quantity + 1) })))),
    el("div", { className: "row" }, el("strong", { textContent: "Total" }), el("strong", { textContent: `₹${cart.total}` })),
    el("p", { className: "muted", textContent: [`About ${cart.eta_minutes} min`, ...cart.warnings].join(" · ") }),
  );
}

async function refreshOrders() {
  const { orders } = await api("/orders");
  $("#orders").replaceChildren(...orders.map((o) => {
    const node = el("div", {},
      el("div", { className: "row" }, el("span", { textContent: o.restaurant_name }), el("span", { textContent: `₹${o.total}` })),
      el("div", { className: "muted", textContent: o.status.replaceAll("_", " ").toLowerCase() }));
    if (["PLACED", "ACCEPTED"].includes(o.status)) {
      node.append(el("button", { className: "link", textContent: "Cancel", onclick: async () => {
        try { await api(`/orders/${o.order_id}/cancel`, { method: "POST" }); }
        catch (err) { bubble("note", err.message); }
        await refreshOrders();
      } }));
    }
    return node;
  }));
}

/** Live tracking: status changes are pushed into the chat. Reconnects if the stream drops. */
async function watchOrders() {
  if (orderStream) return;
  orderStream = true;
  for (;;) {
    try {
      await readSse(await request("/orders/stream"), (o) => {
        bubble("note", `📦 ${o.restaurant_name}: ${o.status.replaceAll("_", " ").toLowerCase()}`);
        refreshOrders();
      });
    } catch { /* retry below */ }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

let sending = false;
async function send(message) {
  if (sending) return;
  sending = true;
  bubble("user", message);
  let reply, full = "";
  const tools = new Map();
  try {
    await readSse(await request("/chat", { method: "POST", body: { message, chat_id: chatId } }), (e) => {
      if (e.type === "chat") chatId = e.chat_id;
      else if (e.type === "text") {
        reply ??= bubble("bot");
        full += e.delta;
        reply.textContent = full.replaceAll("**", "").trimStart();
        reply.scrollIntoView({ block: "end" });
      } else if (e.type === "tool_call") {
        reply = undefined;
        full = "";
        const summary = el("summary", { textContent: `⏳ ${e.name}` });
        const pre = el("pre", { textContent: JSON.stringify(e.args, null, 2) });
        const node = el("details", { className: "tool" }, summary, pre);
        tools.set(e.id, { summary, pre });
        $("#log").append(node);
        node.scrollIntoView({ block: "end" });
      } else if (e.type === "tool_result") {
        const t = tools.get(e.id);
        t.summary.textContent = `${e.ok ? "✓" : "✗"} ${e.name} (${e.ms} ms)` + (e.ok ? "" : `: ${e.result.error?.message}`);
        t.pre.textContent += "\n→ " + JSON.stringify(e.result, null, 2);
        if (["add_to_cart", "update_cart_item", "place_order"].includes(e.name)) refreshCart();
        if (["place_order", "cancel_order"].includes(e.name)) refreshOrders();
      } else if (e.type === "error") bubble("note", e.message);
    });
    if (full && $("#speak").checked) speechSynthesis.speak(new SpeechSynthesisUtterance(full.replace(/[*•]/g, "")));
  } catch (err) {
    bubble("note", err.message);
  } finally {
    sending = false;
  }
}
$("#composer").onsubmit = (e) => {
  e.preventDefault();
  const input = $("#message");
  const text = input.value.trim();
  if (!text || sending) return;
  input.value = "";
  send(text);
};

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (!Recognition) $("#mic").hidden = true;
else $("#mic").onclick = () => {
  const rec = new Recognition();
  rec.lang = "en-IN";
  rec.onresult = (e) => ($("#message").value = e.results[0][0].transcript); // review before sending
  rec.onerror = (e) => bubble("note", `Voice input failed: ${e.error}`);
  rec.start();
};

async function start() {
  if (!token) return void ($("#auth").hidden = false);
  user = await api("/me");
  $("#auth").hidden = true;
  $("#app").hidden = false;
  showWho();
  await Promise.all([refreshCart(), refreshOrders()]);
  watchOrders();
}
start().catch((err) => { $("#auth").hidden = false; $("#auth-error").textContent = err.message; });
