// Floorscape online tours, part 2: the page. Shows panoramas with WebGL and moves from stop to stop.
import config from "./config.js";
import { Cloud, Embedded, field, loadTour, parseLink, restingPitch, ring, steps, texts, toScreen, TourError, fromBase64 } from "./core.js";

const $ = id => document.getElementById(id);
$("old").remove();           // the program runs, so this browser is not too old
const T = texts(navigator.languages);
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const file = $("tour-data") ? new Embedded(id => $(id)?.textContent) : null; // the tour is in the page, not in iCloud
const RING = 0.46;           // diameter of a floor marker, metres

document.documentElement.lang = T.lang;
document.title = `${T.tour} · Floorscape`;
$("info-title").textContent = T.made;
$("info-text").textContent = T.about;
$("link-app").textContent = T.app;
$("link-report").textContent = T.report;
$("link-privacy").textContent = T.privacy;
$("link-imprint").textContent = T.imprint;
$("info-close").textContent = T.close;
// Only for tours on our website.
for (const id of ["info-text", "link-report", "link-privacy", "link-imprint"]) $(id).hidden = !!file;
$("retry").textContent = T.retry;
$("hint").textContent = T.hint;
$("rooms").setAttribute("aria-label", T.rooms);
for (const [id, label] of [["plan-button", T.plan], ["fullscreen", T.fullscreen], ["info-button", T.made]]) {
  $(id).setAttribute("aria-label", label);
  $(id).title = label;
}

// ---------- Panorama ----------

const canvas = $("view");
canvas.setAttribute("aria-label", T.tour);
const gl = canvas.getContext("webgl", { antialias: false, alpha: false });

/** Two pictures can be visible at once while walking from one stop to the next. */
const FRAGMENT = `precision highp float;
varying vec2 p;
uniform sampler2D from, to;
uniform float yaw, pitch, aspect, mixing, field;
uniform vec2 steps;
vec4 look(sampler2D picture, float ahead) {
  vec3 d = normalize(vec3(p.x * field * aspect, p.y * field, -1.));
  float c = cos(pitch), s = sin(pitch);
  d = vec3(d.x, d.y * c - d.z * s, d.y * s + d.z * c);
  // The visitor has stepped forward inside the panorama: where does the line of sight meet it?
  vec3 eye = vec3(0., 0., -ahead);
  float b = dot(eye, d);
  d = eye + d * (sqrt(b * b + 1. - ahead * ahead) - b);
  c = cos(yaw); s = sin(yaw);
  d = vec3(d.x * c - d.z * s, d.y, d.x * s + d.z * c);
  return texture2D(picture, vec2(atan(d.x, -d.z) / 6.2831853 + .5, .5 - asin(clamp(d.y, -1., 1.)) / 3.1415927));
}
void main() { gl_FragColor = mix(look(from, steps.x), look(to, steps.y), mixing); }`;
const VERTEX = "attribute vec2 a; varying vec2 p; void main() { p = a; gl_Position = vec4(a, 0., 1.); }";

let uniform, layers;

function setUpGraphics() {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  uniform = Object.fromEntries(["from", "to", "yaw", "pitch", "aspect", "mixing", "field", "steps"].map(n => [n, gl.getUniformLocation(program, n)]));
  gl.uniform1i(uniform.from, 0);
  gl.uniform1i(uniform.to, 1);
  layers = [0, 1].map(unit => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 1, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(3));
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    for (const f of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, f, gl.LINEAR);
    return texture;
  });
}

function setPicture(layer, picture) {
  gl.activeTexture(gl.TEXTURE0 + layer);
  gl.bindTexture(gl.TEXTURE_2D, layers[layer]);
  const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (picture.width > max) {
    const small = document.createElement("canvas");
    small.width = max; small.height = Math.round(picture.height * max / picture.width);
    small.getContext("2d").drawImage(picture, 0, 0, small.width, small.height);
    picture = small;
  }
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, picture);
}

/** An unpacked panorama takes 32 MB. The browser would only free that much later. */
const free = picture => picture?.close?.();

async function decode(blob) {
  if ("createImageBitmap" in window) return createImageBitmap(blob);
  const image = new Image(), url = URL.createObjectURL(blob);
  try { image.src = url; await image.decode(); return image; } finally { URL.revokeObjectURL(url); }
}

// ---------- View ----------

const view = { yaw: 0, pitch: -0.25, zoom: 1, spinYaw: 0, spinPitch: 0 };
let front = 0;               // layer with the current picture
let walk = null;             // { start, duration, forward } while two pictures are visible
let drifting = !calm;        // slow turn until the visitor takes over
let resting = true;          // nobody has turned the view since it was put where the next ring is visible
let current = null, tour = null, lastFrame = 0, queued = false;

const fieldOfView = () => field(innerWidth, innerHeight, view.zoom);
/** The middle of the next ring is where the names of the rooms begin to fade in, so all of it is above them. */
const rest = yaw => restingPitch(current.stop.links, { yaw, fov: fieldOfView(), height: innerHeight, covered: $("rooms").offsetHeight });

function redraw() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(frame);
}

function frame(now) {
  queued = false;
  const dt = Math.min(0.05, (now - lastFrame) / 1000 || 0);
  lastFrame = now;
  if (drifting && current && !walk) view.yaw += dt * 0.03;
  if (Math.abs(view.spinYaw) + Math.abs(view.spinPitch) > 0.002) {
    turn(view.spinYaw * dt, view.spinPitch * dt);
    const slow = Math.exp(-dt * 5);
    view.spinYaw *= slow; view.spinPitch *= slow;
  } else view.spinYaw = view.spinPitch = 0;

  let k = 0, near = 0, far = 0;
  if (walk) {
    const t = Math.min(1, (now - walk.start) / walk.duration), ease = t * t * (3 - 2 * t);
    k = ease;
    if (walk.forward) [near, far] = steps(ease);
    if (walk.turn) {
      const s = Math.min(1, ease * 1.6);
      view.yaw = walk.turn.yaw + walk.turn.by * s;
      view.pitch = walk.turn.pitch + (walk.turn.rest - walk.turn.pitch) * s;
    }
    if (t === 1) { front = 1 - front; k = near = far = 0; const done = walk.done; walk = null; done(); }
  }
  gl.uniform1f(uniform.yaw, view.yaw);
  gl.uniform1f(uniform.pitch, view.pitch);
  gl.uniform1f(uniform.aspect, canvas.width / canvas.height);
  gl.uniform1f(uniform.mixing, front ? 1 - k : k);
  gl.uniform1f(uniform.field, Math.tan(fieldOfView() / 2));
  gl.uniform2f(uniform.steps, front ? far : near, front ? near : far);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  placeSpots();
  pointPlan();
  if (walk || drifting || view.spinYaw || view.spinPitch) redraw();
}

function turn(byYaw, byPitch) {
  view.yaw += byYaw;
  view.pitch = Math.max(-1.35, Math.min(1.35, view.pitch + byPitch));
}

/** Brings a new picture in front of the current one. With a `heading` the visitor turns that way and looks ahead. */
function blend(picture, { forward = false, heading = null, duration = 500 } = {}) {
  if (walk) { front = 1 - front; walk.done(); walk = null; }
  setPicture(1 - front, picture);
  free(picture);
  if (calm) duration = 1;
  return new Promise(done => {
    let by = heading === null ? 0 : (heading - view.yaw) % (2 * Math.PI);
    if (by > Math.PI) by -= 2 * Math.PI;
    if (by < -Math.PI) by += 2 * Math.PI;
    view.spinYaw = view.spinPitch = 0;
    walk = { start: performance.now(), duration, forward, done, turn: heading === null ? null : { yaw: view.yaw, by, pitch: view.pitch, rest: rest(heading) } };
    if (walk.turn) resting = true;
    redraw();
  });
}

function resize() {
  const ratio = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(innerWidth * ratio);
  canvas.height = Math.round(innerHeight * ratio);
  gl.viewport(0, 0, canvas.width, canvas.height);
  if (resting && current && !walk) view.pitch = rest(view.yaw);
  redraw();
}

// ---------- Floor markers ----------

function placeSpots() {
  if (!current) return;
  const fov = fieldOfView(), size = { yaw: view.yaw, pitch: view.pitch, fov, width: innerWidth, height: innerHeight };
  for (const { link, button, circle } of current.spots) {
    const { away, down, flat } = ring(link.distance), at = toScreen(link.bearing, -down, size);
    const seen = at && at[0] > -40 && at[0] < innerWidth + 40 && at[1] > -40 && at[1] < innerHeight + 40;
    button.hidden = !seen || !!walk;
    if (button.hidden) continue;
    const width = Math.min(110, Math.max(38, RING / away / (2 * Math.tan(fov / 2)) * innerHeight));
    circle.style.width = `${width}px`;
    circle.style.height = `${width * Math.max(0.42, flat)}px`;
    button.style.transform = `translate(${at[0]}px, ${at[1]}px)`;
  }
}

// ---------- Moving through the tour ----------

let cloud, link, move = 0;
const pictures = new Map();

/** Encrypted panoramas are fetched once and kept as JPEG; decoding happens when they are shown. */
function picture(stop) {
  if (!pictures.has(stop.id)) {
    const loading = (file || cloud).picture(stop.image, link?.key);
    loading.catch(() => pictures.delete(stop.id));
    pictures.set(stop.id, loading);
  }
  return pictures.get(stop.id);
}

async function go(stop, { heading = null, forward = false } = {}) {
  if (!stop || stop === current?.stop) return;
  const ticket = ++move, sharp = picture(stop).then(decode);
  const ready = await Promise.race([sharp.catch(() => null), new Promise(r => setTimeout(r, file ? 2000 : 120))]);
  if (ticket !== move) return sharp.then(free, () => {});
  const blurred = !ready && stop.preview ? await decode(new Blob([fromBase64(stop.preview)], { type: "image/jpeg" })).catch(() => null) : null;
  if (ticket !== move) { free(blurred); return sharp.then(free, () => {}); }

  busy(false); // whatever was said about the last room
  enter(stop);
  if (ready || blurred) await blend(ready || blurred, { heading: heading ?? view.yaw, forward, duration: forward ? 850 : 400 });
  if (ready) prefetch(stop); else await sharpen(stop, ticket, sharp);
}

/** Replaces the blurry preview as soon as the panorama has arrived. */
async function sharpen(stop, ticket, loading = picture(stop).then(decode)) {
  if (ticket === move) busy(true);
  try {
    const sharp = await loading;
    if (ticket !== move) return free(sharp);
    busy(false);
    await blend(sharp, { duration: 260 });
    prefetch(stop);
  } catch (e) {
    if (ticket === move) fail(e, () => sharpen(stop, ticket));
  }
}

/** Neighbours are the likely next step. */
function prefetch(stop) {
  if (navigator.connection?.saveData) return;
  for (const l of stop.links.slice(0, 3)) picture(tour.stops.find(s => s.id === l.id)).catch(() => {});
}

function enter(stop) {
  const walked = $("spots").contains(document.activeElement); // with the keyboard, on a ring that is about to go
  $("spots").textContent = "";
  const spots = stop.links.map(l => {
    const target = tour.stops.find(s => s.id === l.id);
    const button = document.createElement("button"), circle = document.createElement("i"), name = document.createElement("span");
    button.className = "spot";
    button.hidden = true;
    button.setAttribute("aria-label", target.name);
    name.textContent = target.name;
    button.append(circle, name);
    button.onclick = () => { touched(); go(target, { heading: l.bearing, forward: true }); };
    $("spots").append(button);
    return { link: l, button, circle };
  });
  current = { stop, spots };
  canvas.setAttribute("aria-label", `${T.tour}: ${stop.name}`);
  for (const b of $("rooms").children) {
    b.setAttribute("aria-current", b.dataset.id === stop.id);
    if (b.dataset.id !== stop.id) continue;
    if (walked) b.focus({ preventScroll: true }); // a screen reader says the room's name
    b.scrollIntoView({ block: "nearest", inline: "center", behavior: calm ? "auto" : "smooth" });
  }
  if (stop.spot) showPlan(stop.spot.plan); else markPlan();
}

// ---------- Floor plan ----------

let shownPlan = -1;

function showPlan(index) {
  if (shownPlan !== index) {
    shownPlan = index;
    // As a picture, so nothing inside the drawing can run.
    $("plan-image").src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(tour.plans[index].svg);
    $("plan-image").alt = `${T.plan} ${tour.plans[index].name}`;
    $("plan-map").querySelectorAll("button").forEach(b => b.remove());
    for (const stop of tour.stops.filter(s => s.spot?.plan === index)) {
      const button = document.createElement("button");
      button.dataset.id = stop.id;
      button.title = stop.name;
      button.setAttribute("aria-label", stop.name);
      button.style.left = `${stop.spot.x * 100}%`;
      button.style.top = `${stop.spot.y * 100}%`;
      button.onclick = () => { touched(); go(stop); };
      $("plan-map").append(button);
    }
    [...$("plan-tabs").children].forEach((b, i) => b.setAttribute("aria-current", i === index));
  }
  markPlan();
}

function markPlan() {
  $("plan-map").querySelectorAll("button").forEach(b => b.setAttribute("aria-current", b.dataset.id === current?.stop.id));
  const spot = current?.stop.spot, light = $("plan-view");
  light.hidden = !spot || spot.turn === null || spot.plan !== shownPlan;
  if (light.hidden) return;
  light.style.left = `${spot.x * 100}%`;
  light.style.top = `${spot.y * 100}%`;
  pointPlan();
}

/** The light on the plan shows which way the visitor looks. */
function pointPlan() {
  if (!$("plan").hidden && !$("plan-view").hidden) $("plan-view").style.transform = `rotate(${view.yaw + current.stop.spot.turn}rad)`;
}

function togglePlan(open = $("plan").hidden) {
  $("plan").hidden = !open;
  $("plan-button").setAttribute("aria-expanded", open);
  pointPlan();
}

// ---------- Input ----------

const fingers = new Map();
let spread = 0, moved = 0, speed = [0, 0];

function touched() {
  drifting = resting = false;
  $("hint").classList.add("gone");
}

canvas.addEventListener("pointerdown", e => {
  touched();
  fingers.set(e.pointerId, e);
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add("dragging");
  view.spinYaw = view.spinPitch = 0;
  speed = [0, 0];
  spread = 0;
});
canvas.addEventListener("pointermove", e => {
  const before = fingers.get(e.pointerId);
  if (!before) return;
  fingers.set(e.pointerId, e);
  if (fingers.size === 2) {
    const [a, b] = [...fingers.values()], now = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (spread) zoom(spread / now);
    spread = now;
    return;
  }
  // The point under the finger follows it.
  const k = 2 * Math.tan(fieldOfView() / 2) / innerHeight;
  const dx = -(e.clientX - before.clientX) * k, dy = (e.clientY - before.clientY) * k;
  turn(dx, dy);
  const dt = Math.max(4, e.timeStamp - before.timeStamp) / 1000;
  speed = [0.6 * speed[0] + 0.4 * dx / dt, 0.6 * speed[1] + 0.4 * dy / dt];
  moved = e.timeStamp;
  redraw();
});
for (const type of ["pointerup", "pointercancel"]) canvas.addEventListener(type, e => {
  if (!fingers.delete(e.pointerId) || fingers.size) return;
  canvas.classList.remove("dragging");
  // Let go while moving: the view swings on and slows down.
  if (!calm && e.timeStamp - moved < 60) [view.spinYaw, view.spinPitch] = [[speed[0], 4], [speed[1], 1.2]].map(([v, max]) => Math.max(-max, Math.min(max, v)));
  redraw();
});
canvas.addEventListener("wheel", e => {
  e.preventDefault();
  touched();
  zoom(Math.exp(e.deltaY * 0.0012));
}, { passive: false });
canvas.addEventListener("dblclick", () => { view.zoom = view.zoom < 0.8 ? 1 : 0.55; redraw(); });

function zoom(factor) {
  view.zoom = Math.max(0.35, Math.min(1.3, view.zoom * factor));
  redraw();
}

addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || $("info").open || !tour) return;
  const step = { ArrowLeft: [-0.16, 0], ArrowRight: [0.16, 0], ArrowUp: [0, 0.12], ArrowDown: [0, -0.12] }[e.key];
  if (step) { touched(); turn(...step); redraw(); e.preventDefault(); }
  else if (e.key === "+" || e.key === "=") { touched(); zoom(0.85); }
  else if (e.key === "-") { touched(); zoom(1.18); }
  else if (e.key === "Escape" && !$("plan").hidden) togglePlan(false);
});

$("plan-button").onclick = () => { touched(); togglePlan(); };
$("info-button").onclick = () => ($("info").showModal ? $("info").showModal() : $("info").setAttribute("open", ""));
$("info").querySelector("form").onsubmit = e => { if (!$("info").showModal) { e.preventDefault(); $("info").removeAttribute("open"); } };
$("fullscreen").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
canvas.addEventListener("webglcontextlost", e => e.preventDefault());
canvas.addEventListener("webglcontextrestored", async () => {
  setUpGraphics();
  resize();
  if (current) { const again = await decode(await picture(current.stop)); setPicture(front, again); free(again); }
  redraw();
});
addEventListener("hashchange", () => location.reload());
addEventListener("resize", () => uniform && resize());
addEventListener("online", () => { if (!$("status").hidden && !$("retry").hidden) $("retry").click(); });

// ---------- Start ----------

function status(title, text, { spinner = false, retry = false, solid = true } = {}) {
  $("status").hidden = false;
  $("status").classList.toggle("solid", solid);
  $("status").classList.toggle("card", !solid && !spinner);
  $("spinner").hidden = !spinner;
  $("status-title").textContent = title;
  $("status-text").textContent = text;
  $("retry").hidden = !retry;
}

function busy(on) {
  if (on) status("", "", { spinner: true, solid: false }); else $("status").hidden = true;
}

/** Without `again` the page has nothing to show yet and trying again means loading it anew. */
function fail(error, again) {
  console.error(error);
  const code = error instanceof TourError ? error.code : "offline";
  touched();
  if (code === "newer") status(T.newer, "", { retry: true });
  else status(T[code], T[code + "Text"], { retry: code === "offline", solid: !again });
  $("retry").onclick = again || (() => location.reload());
}

async function start() {
  if (!gl) return status(T.nogl, "");
  status(T.loading, "", { spinner: true });
  try {
    if (file) tour = file.tour();
    else {
      link = parseLink(location.hash);
      if (!link) throw new TourError("link");
      cloud = new Cloud(config);
      tour = await loadTour(cloud, link);
    }
  } catch (e) { return fail(e); }

  setUpGraphics();
  resize();
  document.title = tour.title || document.title;
  $("title").textContent = tour.title;
  $("subtitle").textContent = tour.subtitle;
  // Below long names, too.
  $("hint").style.marginTop = `${Math.max(0, $("title").parentElement.getBoundingClientRect().bottom - 64)}px`;
  // With the whole link, because nobody can check an encrypted tour without its key.
  if (link) $("link-report").href += `?subject=${encodeURIComponent(`Floorscape: ${T.report} (${link.id})`)}&body=${encodeURIComponent(`\n\n${location.href}`)}`;
  for (const stop of tour.stops) {
    const button = document.createElement("button");
    button.textContent = stop.name;
    button.dataset.id = stop.id;
    button.onclick = () => { touched(); go(stop); };
    $("rooms").append(button);
  }
  if (tour.plans.length > 1) tour.plans.forEach((plan, i) => {
    const button = document.createElement("button");
    button.textContent = plan.name;
    button.onclick = () => showPlan(i);
    $("plan-tabs").append(button);
  });
  if (tour.plans.length) showPlan(0);
  $("plan-button").hidden = !tour.plans.length;
  $("fullscreen").hidden = !document.fullscreenEnabled;
  $("info-button").hidden = $("rooms").hidden = $("hint").hidden = false;
  if (tour.plans.length && innerWidth > 900) togglePlan(true);

  // First look towards the nearest neighbour, where the tour continues.
  const first = tour.stops[0];
  if (first.links.length) view.yaw = first.links.reduce((a, b) => (a.distance < b.distance ? a : b)).bearing;
  busy(false);
  await go(first);
}

start();
