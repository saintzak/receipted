const $ = (id) => document.getElementById(id);
const state = { mode: "replay", config: null, run: null, facts: new Map(), curveSymbol: null, policy: null };

/** Tiny DOM helper: text is always set as text, never as HTML. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(2)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const svg = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
};
async function api(path, body) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await r.json();
  if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
  return data;
}

// ---------- facts, chips, icons ----------
const fact = (id) => state.facts.get(id);
function chip(id, cls = "") {
  const f = fact(id);
  if (!f) return h("span", {}, "?");
  return h("button", { class: `chip ${cls}`, type: "button", title: `${f.label}. Click to see where this number comes from.`, onclick: () => openFact(id) }, f.display);
}
function withChips(line) {
  return line.split(/(\{\{f\d+\}\})/).map((part, i, parts) => {
    const m = part.match(/^\{\{(f\d+)\}\}$/);
    // a chip right after "(" is pulled in so the bracket does not look detached
    return m ? chip(m[1], parts[i - 1]?.endsWith("(") ? "after-paren" : "") : part;
  });
}
const PALETTE = ["#4bcc00", "#f5b547", "#6fb7ff", "#c58bff", "#ff8a7a", "#5fd6c4", "#e6d36b"];
function avatar(symbol) {
  let n = 0;
  for (const c of symbol) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return h("span", { class: "av", style: `background:${PALETTE[n % PALETTE.length]}` }, symbol.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase());
}
/** Icon from Coingecko (image_url stored in the report); a letter avatar when missing or when it fails to load. */
function coin(symbol, address) {
  const url = state.run.bundle.icons?.[address]?.url;
  if (!url || !/^https:\/\/coin-images\.coingecko\.com\//.test(url)) return h("span", { class: "coin" }, avatar(symbol), symbol);
  const img = h("img", { class: "ico", src: url, alt: "", referrerpolicy: "no-referrer" });
  const box = h("span", { class: "coin" }, img, symbol);
  img.addEventListener("error", () => img.replaceWith(avatar(symbol)));
  return box;
}

// ---------- receipt drawer ----------
const drawer = $("drawer");
let drawerOpener = null;
const closeDrawer = () => {
  if (drawer.hidden) return;
  drawer.hidden = true;
  // keyboard users return to the chip they opened the receipt from
  if (drawerOpener?.isConnected) drawerOpener.focus();
  drawerOpener = null;
};
$("drawer-close").onclick = closeDrawer;
drawer.addEventListener("click", (e) => { if (e.target === drawer) closeDrawer(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });

async function openFact(id) {
  const f = fact(id);
  const body = $("drawer-body");
  body.replaceChildren();
  drawerOpener = drawer.hidden ? document.activeElement : drawerOpener;
  drawer.hidden = false;
  $("drawer-close").focus();
  const d = f.derivation;
  body.append(
    state.run.verification.ok ? h("span", { class: "stamp" }, "VERIFIED") : null,
    h("h2", {}, f.label),
    h("div", { class: "big" }, f.display),
    h("dl", {}, h("dt", {}, "Fact"), h("dd", {}, id), h("dt", {}, "Exact value"), h("dd", {}, String(f.value)), h("dt", {}, "Kind"), h("dd", {}, d.kind + (d.fn ? ` (${d.fn})` : ""))),
  );
  if (d.kind === "policy") body.append(h("div", { class: "formula" }, `Your policy setting "${d.key}"${d.scale && d.scale !== 1 ? `, scaled by ${d.scale}` : ""}. The verifier checks it equals the policy stored in the report.`));
  if (d.inputs?.length) body.append(h("div", { class: "formula" }, h("strong", {}, `Calculated by ${d.fn} from:`), h("div", {}, d.inputs.map((i) => [chip(i), " "]))));
  if (d.receipt) {
    const slot = h("div", {}, "Loading receipt...");
    body.append(h("h2", {}, "Stored API response"), slot);
    try {
      const q = d.pointer ? `?pointer=${encodeURIComponent(d.pointer)}` : "";
      const rc = await api(`/api/receipt/${state.run.runId}/${d.receipt}${q}`);
      const pv = rc.pointerValue?.found === false ? "(not found)" : rc.pointerValue?.value ?? rc.pointerValue;
      slot.replaceChildren(
        h("dl", {},
          h("dt", {}, "Receipt"), h("dd", {}, d.receipt),
          h("dt", {}, "Source"), h("dd", {}, rc.meta.source),
          h("dt", {}, "Request"), h("dd", {}, rc.meta.url),
          h("dt", {}, "HTTP status"), h("dd", {}, String(rc.meta.status)),
          h("dt", {}, "Fetched at"), h("dd", {}, rc.meta.fetchedAt),
          h("dt", {}, "SHA-256"), h("dd", {}, rc.meta.sha256),
          h("dt", {}, "Size"), h("dd", {}, `${rc.bytes.toLocaleString()} bytes`),
          d.pointer ? [h("dt", {}, "Field"), h("dd", {}, d.pointer), h("dt", {}, "Value there"), h("dd", {}, JSON.stringify(pv))] : null),
        h("pre", {}, rc.excerpt + (rc.truncated ? "\n... (truncated; the full body is in the report folder)" : "")));
    } catch (e) { slot.textContent = e.message; }
  }
}

// ---------- narrative sections ----------
function sectionsOfNarrative(text) {
  const out = { head: [] };
  let cur = "head";
  for (const line of text.split("\n")) {
    if (/^Largest priced/.test(line)) cur = "positions";
    else if (/^Exposure by group/.test(line)) cur = "exposure";
    else if (/^Exit liquidity/.test(line)) cur = "exits";
    else if (/^Token safety/.test(line)) cur = "safety";
    else if (/^Policy breaches/.test(line)) cur = "breaches";
    else if (/^Rebalance proposal/.test(line)) cur = "proposal";
    else if (/^Data provided by/.test(line)) cur = "foot";
    (out[cur] ??= []).push(line);
  }
  return out;
}
const bullets = (lines) => lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
const li = (text) => h("li", {}, withChips(text));
const when = (iso) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

// ---------- render ----------
// What changed in the breach list since the previous verified run of the same wallet (same rules as the watch command:
// a breach is its type, subject and token address; a breach missing because its token could not be checked this time
// is "not checked", never "cleared").
const EXIT_TYPES = new Set(["ILLIQUID_POSITION", "NO_EXIT_ROUTE"]);
const ROUTE_ERROR = /ROUTE|NOT_TRADABLE|NOT_TRADEABLE/i;
function uncheckedIn(b) {
  const exits = b.exits ?? [];
  const safety = new Set((b.safety ?? []).map((s) => s.address));
  return {
    exit: new Set(exits.filter((x) => x.status === "no-route" && !ROUTE_ERROR.test(String(x.error))).map((x) => x.address)),
    safety: new Set(exits.filter((x) => x.address !== "11111111111111111111111111111111" && !safety.has(x.address)).map((x) => x.address)),
  };
}
function changesSince(prevRun, bundle) {
  if (!prevRun?.verification?.ok || prevRun.bundle.wallet !== bundle.wallet) return null;
  const prev = prevRun.bundle;
  const keys = (b) => new Map((b.breaches ?? []).map((x) => [`${x.type}:${x.subject}:${x.address ?? ""}`, x]));
  const before = keys(prev), after = keys(bundle);
  const name = (x) => `${x.subject} (${x.type.toLowerCase().replace(/_/g, " ")})`;
  const unchecked = (u, x) => Boolean(x.address) && (EXIT_TYPES.has(x.type) ? u.exit : x.type.startsWith("RED_FLAG_") ? u.safety : new Set()).has(x.address);
  const uPrev = uncheckedIn(prev), uNext = uncheckedIn(bundle);
  const out = { appeared: [], cleared: [], notChecked: [], checkedAgain: [] };
  for (const [k, x] of after) if (!before.has(k)) (unchecked(uPrev, x) ? out.checkedAgain : out.appeared).push(name(x));
  for (const [k, x] of before) if (!after.has(k)) (unchecked(uNext, x) ? out.notChecked : out.cleared).push(name(x));
  return out;
}

function render(run) {
  const { bundle, verification } = run;
  const changes = changesSince(state.run, bundle);
  state.run = run;
  state.facts = new Map(bundle.facts.map((f) => [f.id, f]));
  const n = sectionsOfNarrative(bundle.narrative);
  const hl = bundle.headline;

  const limit = bundle.exits[0]?.limitFact;
  $("hero-line").replaceChildren(
    ...(hl?.exitableFact
      ? ["Selling one token at a time, you can exit ", chip(hl.exitableFact, "xl"), " within ", chip(limit, "xl"), " max loss."]
      : hl ? ["No measured position can be sold within ", chip(limit, "xl"), " loss."] : ["No position was measured."]));
  $("hero-sub").replaceChildren(...(hl ? ["Of ", chip(hl.measuredFact), ` held in ${hl.symbols.join(", ")}. Each sale is a live Jupiter quote measured on its own against the Coingecko price, so selling several at once can lose more. Read-only. Verifiable. Receipted.`] : [""]));

  const breachCount = bundle.breaches.length;
  const kpi = (label, node, bad) => h("div", { class: `kpi ${bad ? "bad" : ""}` }, h("small", {}, label), h("div", { class: "v" }, node));
  $("kpis").replaceChildren(
    kpi("Total portfolio", chip(bundle.totalFact)),
    kpi("Sellable within limit", hl?.shareFact ? [chip(hl.exitableFact), h("span", { class: "tail tag ok", title: "share of the measured positions' value" }, `${fact(hl.shareFact).display} of measured`)] : "-"),
    kpi("Policy breaches", String(breachCount), breachCount > 0),
    kpi("Facts verified", h("span", { "data-count": bundle.facts.length }, String(bundle.facts.length))),
    kpi(state.mode === "live" ? "Fetched" : "Recorded", h("span", { style: "font-size:14px" }, when(bundle.createdAt))),
  );

  renderWallet(bundle);
  renderVerdict(verification, bundle);
  renderAsk();
  renderCurve(bundle);
  renderTokens(bundle);

  $("exposure-card").replaceChildren(h("h2", {}, "Exposure by group", h("span", { class: "sub" }, "from Coingecko categories")), h("ul", { class: "lines" }, bullets(n.exposure ?? []).map(li)));

  const lines = bullets(n.breaches ?? []);
  const illiquid = lines.filter((l) => /can be sold within the loss limit/.test(l));
  const other = lines.filter((l) => !illiquid.includes(l));
  $("breaches-card").replaceChildren(h("h2", {}, `Policy breaches (${breachCount})`, h("span", { class: "sub" }, "each is re-computed by the verifier from your policy")),
    lines.length ? h("ul", { class: "lines" },
      other.map(li),
      illiquid.length ? h("li", {}, h("details", {}, h("summary", {}, `${illiquid.length} positions can sell less than the share you require within the loss limit`), h("ul", { class: "lines" }, illiquid.map(li)))) : null)
      : h("p", { class: "note" }, "No breaches under this policy."));

  if (changes && Object.values(changes).some((list) => list.length)) {
    $("breaches-card").querySelector("h2").after(h("div", { class: "since", id: "since" },
      h("b", {}, "Since the previous run: "),
      changes.cleared.map((t) => h("span", { class: "tag ok" }, `cleared: ${t}`)),
      changes.appeared.map((t) => h("span", { class: "tag bad" }, `new: ${t}`)),
      changes.notChecked.map((t) => h("span", { class: "tag warn" }, `not checked this run: ${t}`)),
      changes.checkedAgain.map((t) => h("span", { class: "tag warn" }, `checked again: ${t}`))));
  }

  const pr = bullets(n.proposal ?? []);
  $("proposal-card").replaceChildren(h("h2", {}, "Rebalance proposal", h("span", { class: "sub" }, "a draft for a human to review; nothing is executed")),
    pr.length ? h("ul", { class: "lines" }, pr.map(li)) : h("p", { class: "note" }, "Nothing to rebalance under this policy."));

  renderTamper(bundle);
  renderAnchor(bundle);
  countUp();
  $("run-note").textContent = state.mode === "replay" ? "recorded responses, no network" : "live data";
  $("empty").hidden = true;
  $("out").hidden = false;
}

function renderVerdict(verification, bundle) {
  const cmd = "npm run verify -- receipted-proof.json";
  const copy = h("button", { class: "btn ghost sm", type: "button", onclick: async (e) => { try { await navigator.clipboard.writeText(cmd); e.target.textContent = "Copied"; setTimeout(() => (e.target.textContent = "Copy command"), 1500); } catch { e.target.textContent = "Copy failed"; } } }, "Copy command");
  const node = h("div", { class: `verdict ${verification.ok ? "" : "bad"}`, id: "verdict" },
    h("span", { class: `stamp ${verification.ok ? "" : "bad"}` }, verification.ok ? "VERIFIED" : "INVALID"),
    h("div", { class: "vtext" }, verification.ok ? `${bundle.facts.length} numbers re-derived from ${bundle.receipts.length} stored responses, and the whole report rebuilt from them` : `${verification.errors.length} problem(s) found`, h("code", {}, `sha256 ${bundle.bundleHash}`)),
    h("div", { class: "vact" },
      h("a", { class: "btn ghost sm", href: `/api/export/${state.run.runId}`, download: "receipted-proof.json" }, "Download proof"),
      h("details", { class: "yourself" }, h("summary", {}, "Verify it yourself"), h("div", { class: "popover" }, h("p", {}, "Download the proof file, then run this offline. It re-derives every number from the stored responses and needs no key or network."), h("code", { class: "cmd" }, cmd), copy))));
  const old = $("verdict");
  old ? old.replaceWith(node) : $("out").prepend(node);
}

function renderWallet(bundle) {
  const a = bundle.wallet;
  const copy = h("button", { class: "pillbtn", type: "button", title: "Copy address", "aria-label": "Copy wallet address", onclick: async (e) => { try { await navigator.clipboard.writeText(a); e.target.textContent = "Copied"; setTimeout(() => (e.target.textContent = "Copy"), 1500); } catch { e.target.textContent = "Failed"; } } }, "Copy");
  $("wallet-row").replaceChildren(h("span", { class: "wpill" }, h("span", { class: "dot" }), "Solana wallet", h("code", { title: a }, `${a.slice(0, 4)}...${a.slice(-4)}`), copy), h("span", { class: "dim" }, "read-only"));
}

/** Counts the verified-facts number up once per run (skipped when the user prefers reduced motion). */
function countUp() {
  const el = document.querySelector("[data-count]");
  if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const end = Number(el.dataset.count), t0 = performance.now();
  const tick = (t) => { const k = Math.min(1, (t - t0) / 700); el.textContent = String(Math.round(end * (1 - (1 - k) ** 3))); if (k < 1) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

// ---------- ask ----------
function renderAsk() {
  const card = $("ask-card");
  const out = h("div", { id: "ask-out", class: "ask-out" });
  const ask = async (payload) => {
    out.replaceChildren(h("p", { class: "note" }, "Checking every number against the receipts..."));
    try {
      const r = await api("/api/ask", { runId: state.run.runId, ...payload });
      out.replaceChildren(r.ok
        ? h("div", { class: "answer ok" }, h("p", {}, withChips(r.answer)), h("p", { class: "note" }, h("span", { class: "tag ok" }, "GROUNDED"), ` ${r.refs.length} cited number(s), each a verified fact.${r.source === "model" ? ` Written by the model, accepted on attempt ${r.attempts}.` : " Answered directly from the report."}`))
        : h("div", { class: "answer bad" }, h("p", {}, h("span", { class: "tag bad" }, "WITHHELD"), " The verifier did not accept the model's answer, so it is not shown."), h("ul", {}, (r.errors ?? []).slice(0, 3).map((e) => h("li", {}, e)))));
    } catch (e) { out.replaceChildren(h("div", { class: "answer bad" }, e.message)); }
  };
  const input = h("input", { id: "ask-input", type: "text", maxlength: 400, placeholder: state.config.askAvailable ? "Ask anything about this report..." : "Free-text needs ANTHROPIC_API_KEY on the server. Try a question below.", disabled: !state.config.askAvailable, "aria-label": "Question" });
  const send = h("button", { class: "btn primary", id: "ask-send", type: "button", disabled: !state.config.askAvailable, onclick: () => input.value.trim() && ask({ question: input.value.trim() }) }, "Ask");
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") send.click(); });
  card.replaceChildren(
    h("h2", {}, "Ask Receipted", h("span", { class: "sub" }, "every number in an answer must be a verified fact, or the answer is withheld")),
    h("div", { class: "ask-row" }, input, send),
    h("div", { class: "presets" }, state.config.presets.map((p) => h("button", { class: "pre", type: "button", "data-preset": p.id, onclick: () => ask({ preset: p.id }) }, p.label))),
    out,
    ...(state.config.askAvailable ? [h("p", { class: "fine" }, "Free-text questions send this report's facts and your question to Anthropic using your own key.")] : []));
}

// ---------- exit curve ----------
function curvePoints(x) {
  return (x.curve ?? []).map((c) => ({ usd: fact(c.usdFact).value, loss: fact(c.impactFact).value, usdFact: c.usdFact, impactFact: c.impactFact }))
    .sort((a, b) => a.usd - b.usd);
}
const fmtAxisUsd = (v) => (v >= 1e9 ? `$${+(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `$${+(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${+(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`);

function renderCurve(bundle) {
  const measured = bundle.exits.filter((x) => (x.curve ?? []).length);
  const card = $("curve-card");
  if (!measured.length) { card.replaceChildren(h("h2", {}, "Exit liquidity curve"), h("p", { class: "note" }, "No measured positions.")); return; }
  if (!measured.some((x) => x.symbol === state.curveSymbol)) state.curveSymbol = measured[0].symbol;
  const x = measured.find((m) => m.symbol === state.curveSymbol);
  const pts = curvePoints(x);
  const limit = fact(x.limitFact).value;

  const W = 700, H = 270, L = 52, R = 18, T = 14, B = 34;
  const xs = pts.map((p) => p.usd);
  const lo = Math.max(1, Math.min(...xs) * 0.6), hi = Math.max(...xs) * 1.4;
  const xp = (v) => L + ((Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * (W - L - R);
  // Losses far above the limit are clamped to the top edge (marked as off-scale) so the region around the limit stays readable.
  const yMax = limit * 6;
  const yp = (v) => T + (1 - Math.min(Math.max(0, v), yMax) / yMax) * (H - T - B);
  const s = svg("svg", { class: "curve", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Loss versus sell size for ${x.symbol}` });
  s.append(svg("defs", {}, svg("linearGradient", { id: "cg", x1: 0, y1: 0, x2: 0, y2: 1 }, svg("stop", { offset: "0", "stop-color": "#4bcc00", "stop-opacity": ".35" }), svg("stop", { offset: "1", "stop-color": "#4bcc00", "stop-opacity": "0" }))));
  for (let i = 0; i <= 4; i++) {
    const v = (yMax / 4) * i;
    s.append(svg("line", { class: "grid", x1: L, x2: W - R, y1: yp(v), y2: yp(v) }));
    const t = svg("text", { x: L - 8, y: yp(v) + 4, "text-anchor": "end" }); t.textContent = `${v.toFixed(1)}%`; s.append(t);
  }
  for (let e = Math.ceil(Math.log10(lo)); e <= Math.floor(Math.log10(hi)); e++) {
    const v = 10 ** e;
    s.append(svg("line", { class: "grid", x1: xp(v), x2: xp(v), y1: T, y2: H - B }));
    const t = svg("text", { x: xp(v), y: H - 12, "text-anchor": "middle" }); t.textContent = fmtAxisUsd(v); s.append(t);
  }
  const d = pts.map((p, i) => `${i ? "L" : "M"}${xp(p.usd).toFixed(1)},${yp(p.loss).toFixed(1)}`).join(" ");
  if (pts.length > 1) {
    s.append(svg("path", { class: "area", d: `${d} L${xp(pts.at(-1).usd)},${H - B} L${xp(pts[0].usd)},${H - B} Z` }));
    s.append(svg("path", { class: "line", d }));
  }
  s.append(svg("line", { class: "limit", x1: L, x2: W - R, y1: yp(limit), y2: yp(limit) }));
  const lt = svg("text", { x: W - R - 4, y: yp(limit) - 6, "text-anchor": "end", style: "fill:var(--amber)" }); lt.textContent = `limit ${fact(x.limitFact).display}`; s.append(lt);
  const box = h("div", { class: "curvebox" });
  const tip = h("div", { class: "tip", hidden: true });
  for (const p of pts) {
    const isBest = x.best && p.usdFact === x.best.usdFact;
    const c = svg("circle", { class: `pt ${isBest ? "best" : ""} ${p.loss > limit ? "fail" : ""} ${p.loss > yMax ? "off" : ""}`, cx: xp(p.usd), cy: yp(p.loss), r: 5 });
    c.addEventListener("mouseenter", () => {
      tip.replaceChildren(h("div", {}, `Sell size ${fact(p.usdFact).display}`), h("div", {}, `Loss ${fact(p.impactFact).display}${isBest ? "  (largest within limit)" : ""}${p.loss > yMax ? "  (off the chart)" : ""}`));
      tip.hidden = false;
      tip.style.left = `${(xp(p.usd) / W) * 100}%`; tip.style.top = `${(yp(p.loss) / H) * 100}%`; tip.style.transform = "translate(-50%,-130%)";
    });
    c.addEventListener("mouseleave", () => (tip.hidden = true));
    c.addEventListener("click", () => openFact(p.impactFact));
    s.append(c);
  }
  box.append(s, tip);
  const sel = h("select", { "aria-label": "Token", id: "curve-token", onchange: (e) => { state.curveSymbol = e.target.value; renderCurve(bundle); } }, measured.map((m) => h("option", { value: m.symbol, selected: m.symbol === state.curveSymbol }, m.symbol)));
  card.replaceChildren(
    h("div", { class: "curve-head" }, h("h2", {}, coin(x.symbol, x.address), "Exit liquidity curve", h("span", { class: "sub" }, "loss vs sell size, each dot is a real Jupiter quote")), sel),
    box,
    ...(pts.some((p) => p.loss > yMax) ? [h("p", { class: "note" }, "Dots on the top edge lose more than the chart shows; hover or click one for its exact loss.")] : []),
    h("p", { class: "note" }, ...(x.status === "full" ? ["The whole position can be sold within your limit."] : x.best ? ["Largest size within your limit: ", chip(x.best.usdFact), " (", chip(x.best.impactFact), " loss). Click a dot to see its receipt."] : ["No tested size stays within your limit."])));
}

function renderTokens(bundle) {
  const flags = bundle.breaches.reduce((m, b) => ((m[b.subject] ??= []).push(b), m), {});
  const safety = Object.fromEntries(bundle.safety.map((s) => [s.symbol, s]));
  const rows = bundle.exits.map((x) => {
    const sf = safety[x.symbol];
    const my = flags[x.symbol] ?? [];
    const ratio = x.ratioFact ? fact(x.ratioFact).value : x.status === "full" ? 100 : 0;
    const low = x.ratioFact && ratio < bundle.policy.minExitRatio * 100;
    const risk = my.length ? h("span", { class: `tag ${my.length > 1 ? "bad" : "warn"}`, title: my.map((b) => b.type).join(", ") }, `${my.length} flag${my.length > 1 ? "s" : ""}`) : h("span", { class: "tag ok" }, "OK");
    return h("tr", {},
      h("td", {}, coin(x.symbol, x.address)),
      h("td", { class: "num" }, chip(x.valueFact)),
      h("td", { class: "num" }, x.best ? chip(x.best.usdFact) : "-"),
      h("td", {}, h("div", { class: `bar ${low ? "low" : ""}`, title: `${Math.min(100, ratio).toFixed(1)}% sellable` }, h("i", { style: `width:${Math.max(1.5, Math.min(100, ratio))}%` }))),
      h("td", { class: "num" }, x.ratioFact ? chip(x.ratioFact) : x.status === "full" ? "all" : "-"),
      h("td", { class: "num", title: x.volume ? "Days to sell the whole position at the chosen share of daily volume (rough guide)" : x.status === "no-route" ? "Not measured: no quote" : "No usable one-day volume from Coingecko" }, x.volume ? chip(x.volume.daysFact) : "-"),
      h("td", { class: "num" }, sf?.top10Fact ? chip(sf.top10Fact) : "-"),
      h("td", {}, risk));
  });
  $("tokens-card").replaceChildren(
    h("h2", {}, "Positions and token safety", h("span", { class: "sub" }, "sellable amount is measured, not estimated; stablecoins are not measured")),
    h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Token", "Position", "Sellable now", "", "Share", "Days to exit", "Top-10 hold", "Risk"].map((t, i) => h("th", { class: [1, 2, 4, 5, 6].includes(i) ? "num" : "" }, t)))), h("tbody", {}, rows))),
    h("p", { class: "note" }, `Share is the part of the position sellable within your loss limit. Days to exit is a rough guide, rounded up: the position divided by ${bundle.policy.volumeParticipationPct}% of the token's one-day trading volume in the on-chain pools Coingecko tracks (a token that trades mostly elsewhere looks thin). Top-10 holder share includes liquidity pools and treasuries. Hover a flag count for its type; the breaches list below explains each.`));
}

// ---------- tamper demo ----------
function renderTamper(bundle) {
  const card = $("tamper-card");
  const choices = bundle.exits.filter((x) => x.best).map((x) => ({ symbol: x.symbol, id: x.best.usdFact }));
  if (!choices.length) { card.replaceChildren(h("h2", {}, "Try to cheat the report"), h("p", { class: "note" }, "No measured exits to edit in this run.")); return; }
  const sel = h("select", { id: "t-fact", "aria-label": "Number to forge" }, choices.map((c) => h("option", { value: c.id }, `${c.symbol} sellable now (${fact(c.id).display})`)));
  const val = h("input", { id: "t-val", "aria-label": "Claimed value in USD", type: "number", step: "any", value: String(Math.round(fact(choices[0].id).value * 10)) });
  sel.onchange = () => (val.value = String(Math.round(fact(sel.value).value * 10)));
  const careful = h("input", { type: "checkbox", id: "t-rehash", checked: true });
  const out = h("div", { id: "t-out" });
  const go = h("button", { class: "btn", id: "t-go", type: "button", onclick: async () => {
    const b = JSON.parse(JSON.stringify(state.run.bundle));
    const f = b.facts.find((x) => x.id === sel.value);
    const v = Number(val.value);
    if (!Number.isFinite(v)) return;
    f.value = v;
    f.display = `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
    out.replaceChildren("Checking...");
    try {
      const r = await api("/api/verify", { runId: state.run.runId, bundle: b, rehash: careful.checked });
      out.replaceChildren(h("div", { class: `result ${r.ok ? "ok" : "bad"}` }, r.ok ? "The verifier accepted this edit (it should not have)." : `Caught. REJECTED with ${r.errors.length} problems:`, r.ok ? null : h("ul", {}, r.errors.slice(0, 3).map((e) => h("li", {}, e)))));
    } catch (e) { out.replaceChildren(h("div", { class: "result bad" }, e.message)); }
  } }, "Forge it and verify");
  card.replaceChildren(
    h("h2", {}, "Try to cheat the report"),
    h("p", { class: "note" }, "Edit a number the way a faulty or dishonest agent might. The stored API responses are the judge."),
    h("div", { class: "tamper-row" }, sel, val, go),
    h("label", { class: "chk" }, careful, " Also recompute the report hash"), out);
}

// ---------- anchor on Solana (read-only: the user signs with their own wallet) ----------
function renderAnchor(bundle) {
  const memo = `receipted:v1:${bundle.bundleHash}`;
  const out = h("div", { id: "a-out", "aria-live": "polite" });
  const sig = h("input", { id: "a-sig", "aria-label": "Transaction signature", placeholder: "Paste the transaction signature", autocomplete: "off", spellcheck: "false" });
  const net = h("select", { id: "a-net", "aria-label": "Solana cluster" }, h("option", { value: "devnet" }, "devnet"), h("option", { value: "mainnet-beta" }, "mainnet-beta"));
  const copy = h("button", { class: "btn ghost sm", type: "button", onclick: async (e) => { try { await navigator.clipboard.writeText(memo); e.target.textContent = "Copied"; setTimeout(() => (e.target.textContent = "Copy memo"), 1500); } catch { e.target.textContent = "Copy failed"; } } }, "Copy memo");
  const go = h("button", { class: "btn", id: "a-go", type: "button", onclick: async () => {
    if (!sig.value.trim()) return;
    out.replaceChildren("Reading the transaction...");
    try {
      const r = await api("/api/anchor", { runId: state.run.runId, signature: sig.value.trim(), cluster: net.value });
      out.replaceChildren(h("div", { class: `result ${r.ok ? "ok" : "bad"}` }, r.ok ? `Anchored. Slot ${r.slot}${r.blockTime ? ", " + when(r.blockTime) : ""}: this exact report hash is on ${r.cluster}.` : r.reason));
    } catch (e) { out.replaceChildren(h("div", { class: "result bad" }, e.message)); }
  } }, "Check anchor");
  $("anchor-card").replaceChildren(
    h("h2", {}, "Anchor on Solana", h("span", { class: "sub" }, "optional proof of time")),
    h("p", { class: "note" }, "Send this text as a Memo transaction from your own wallet (devnet is free). Receipted never signs or sends anything; it only reads the transaction back and checks the memo."),
    h("code", { class: "cmd", id: "a-memo" }, memo), copy,
    h("div", { class: "tamper-row" }, net, sig, go), out);
}

// ---------- policy controls ----------
const SLIDERS = [
  { id: "maxSingleAssetPct", label: "Max single asset", min: 5, max: 100, step: 1, unit: "%", get: (p) => p.maxSingleAssetPct, set: (p, v) => (p.maxSingleAssetPct = v) },
  { id: "minStablePct", label: "Min stablecoins", min: 0, max: 60, step: 1, unit: "%", get: (p) => p.minStablePct, set: (p, v) => (p.minStablePct = v) },
  { id: "maxBucket", label: "Max SOL + staked", min: 10, max: 100, step: 1, unit: "%", get: (p) => p.maxBucketPct["sol-and-lst"], set: (p, v) => (p.maxBucketPct["sol-and-lst"] = v) },
  { id: "minExitRatio", label: "Min sellable share", min: 0, max: 100, step: 1, unit: "%", get: (p) => p.minExitRatio * 100, set: (p, v) => (p.minExitRatio = v / 100) },
  { id: "top10", label: "Top-10 holders flag", min: 20, max: 100, step: 1, unit: "%", get: (p) => p.redFlags.top10PctAbove, set: (p, v) => (p.redFlags.top10PctAbove = v) },
  { id: "volumeParticipationPct", label: "Share of daily volume sold", min: 1, max: 100, step: 1, unit: "%", get: (p) => p.volumeParticipationPct, set: (p, v) => (p.volumeParticipationPct = v) },
  { id: "exitSlippagePct", label: "Max loss on exit", min: 0.5, max: 10, step: 0.5, unit: "%", get: (p) => p.exitSlippagePct, set: (p, v) => (p.exitSlippagePct = v), recordedLocked: true },
];
let timer;
const outputs = {};
function buildPolicyControls() {
  $("sliders").replaceChildren(...SLIDERS.map((s) => {
    const out = h("b", {}, "");
    outputs[s.id] = out;
    const input = h("input", { type: "range", id: `s-${s.id}`, min: s.min, max: s.max, step: s.step });
    input.addEventListener("input", () => {
      s.set(state.policy, Number(input.value));
      out.textContent = `${input.value}${s.unit}`;
      if (state.mode === "replay" && state.run) { clearTimeout(timer); timer = setTimeout(run, 180); }
    });
    return h("label", { class: "s" }, h("span", { class: "row" }, h("span", {}, s.label), out), input);
  }));
  for (const [id, key] of [["p-mint", "mintAuthority"], ["p-freeze", "freezeAuthority"]]) {
    $(id).addEventListener("change", () => { state.policy.redFlags[key] = $(id).checked; if (state.mode === "replay" && state.run) run(); });
  }
}
function syncPolicyControls() {
  for (const s of SLIDERS) {
    const input = $(`s-${s.id}`);
    input.value = s.get(state.policy);
    outputs[s.id].textContent = `${input.value}${s.unit}`;
    input.disabled = s.recordedLocked && state.mode === "replay";
  }
  $("p-mint").checked = state.policy.redFlags.mintAuthority;
  $("p-freeze").checked = state.policy.redFlags.freezeAuthority;
  $("slip-note").hidden = state.mode !== "replay";
}
const freshPolicy = () => JSON.parse(JSON.stringify(state.config.defaultPolicy));

function setMode(mode) {
  state.mode = mode;
  $("mode-replay").setAttribute("aria-selected", mode === "replay");
  $("mode-live").setAttribute("aria-selected", mode === "live");
  $("fixture").hidden = mode !== "replay";
  $("wallet").hidden = mode !== "live";
  if (mode === "replay") state.policy.exitSlippagePct = state.config.defaultPolicy.exitSlippagePct;
  syncPolicyControls();
}
function status(msg, err = false) { const s = $("status"); s.hidden = !msg; s.className = `status${err ? " err" : ""}`; s.textContent = msg ?? ""; }

let runSeq = 0;
async function run() {
  const btn = $("run");
  const seq = ++runSeq; // slider re-runs can overlap: only the latest request may update the page
  btn.disabled = true;
  status(state.mode === "live" ? "Running live: balances, categories and Jupiter quotes. This takes 1 to 2 minutes..." : null);
  try {
    const body = { policy: structuredClone(state.policy) };
    const res = state.mode === "live" ? await api("/api/live", { ...body, wallet: $("wallet").value.trim() }) : await api("/api/run", { ...body, fixture: $("fixture").value });
    if (seq !== runSeq) return;
    status(null);
    render(res);
  } catch (e) { if (seq === runSeq) status(e.message, true); }
  finally { if (seq === runSeq) btn.disabled = false; }
}

$("mode-replay").onclick = () => setMode("replay");
$("mode-live").onclick = () => {
  if (!state.config.liveAvailable) { status("Live mode needs COINGECKO_API_KEY in the server's .env. Use the recorded demo instead.", true); return; }
  status(null); setMode("live");
};
$("reset").onclick = () => { state.policy = freshPolicy(); syncPolicyControls(); if (state.mode === "replay" && state.run) run(); };
$("run").onclick = run;
$("run2").onclick = run;

(async function init() {
  state.config = await api("/api/config");
  state.policy = freshPolicy();
  $("fixture").replaceChildren(...state.config.fixtures.map((f) => h("option", { value: f }, f)));
  buildPolicyControls();
  setMode("replay");
  if (!state.config.liveAvailable) $("mode-live").title = "Needs an API key on the server";
  // The recorded demo needs no key and no network, so the first screen already shows a verified report.
  await run();
  if (!state.run) $("empty").hidden = false; // the automatic run failed: offer the manual start
})();
