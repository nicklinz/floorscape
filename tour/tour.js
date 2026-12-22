// Floorscape online tours, part 2: the page. Shows panoramas with WebGL and moves from stop to stop.
import config from "./config.js";
import { Cloud, Depth, Embedded, field, fingertip, fromScreen, latitude, loadTour, longitude, parseLink, notePitch, restingPitch, ring, Ruler, size, steps, texts, toScreen, TourError, fromBase64 } from "./core.js";

const $ = id => document.getElementById(id);
$("old").remove();           // the program runs, so this browser is not too old
const T = texts(navigator.languages);
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const file = $("tour-data") ? new Embedded(id => $(id)?.textContent) : null; // the tour is in the page, not in iCloud
const framed = window !== window.parent; // in somebody's website: waits for a tap and leaves the page alone until then
const RING = 0.46;           // diameter of a floor marker, metres

document.documentElement.lang = T.lang;
document.title = `${T.tour} · Floorscape`;
$("info-title").textContent = T.made;
$("info-text").textContent = T.about;
$("link-app").textContent = T.app;
$("link-report").textContent = T.report;
$("link-privacy").textContent = T.privacy;
$("link-imprint").textContent = T.imprint;
$("info-close").textContent = $("contact-close").textContent = T.close;
$("contact-button").textContent = T.contact;
$("note-close").setAttribute("aria-label", T.close);
$("start").firstElementChild.textContent = T.start;
// Only for tours on our website.
for (const id of ["info-text", "link-report", "link-privacy", "link-imprint"]) $(id).hidden = !!file;
$("retry").textContent = T.retry;
$("hint").textContent = T.hint;
$("rooms").setAttribute("aria-label", T.rooms);
$("ruler-button").lastElementChild.textContent = T.measure;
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
let waiting = framed;        // for a tap on the start button
let drifting = !calm && !waiting; // slow turn until the visitor takes over
let resting = true;          // nobody has turned the view since it was put where the next ring is visible
let seen = null;             // stop whose picture was shown last
let current = null, tour = null, lastFrame = 0, queued = false;

const fieldOfView = () => field(innerWidth, innerHeight, view.zoom);
/** What the visitor sees right now, for `toScreen`. */
const lens = () => ({ yaw: view.yaw, pitch: view.pitch, fov: fieldOfView(), width: innerWidth, height: innerHeight });
/** The middle of the next ring is where the names of the rooms begin to fade in, so all of it is above them. */
const rest = (yaw, zoom = view.zoom) => restingPitch(current.stop.links, { yaw, fov: field(innerWidth, innerHeight, zoom), height: innerHeight, covered: $("rooms").offsetHeight });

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
    if (walk.zoom) view.zoom = walk.zoom + (1 - walk.zoom) * ease;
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
  placeNotes();
  placeMarks();
  pointPlan();
  if (walk || drifting || view.spinYaw || view.spinPitch) redraw();
}

function turn(byYaw, byPitch) {
  view.yaw += byYaw;
  view.pitch = Math.max(-1.35, Math.min(1.35, view.pitch + byPitch));
}

/**
 * Brings a new picture in front of the current one. With a `heading` the visitor turns that way and looks ahead.
 * In another room the zoom goes back to normal.
 */
function blend(picture, { forward = false, heading = null, duration = 500 } = {}) {
  const arriving = seen !== current.stop;
  seen = current.stop;
  if (walk) { front = 1 - front; walk.done(); walk = null; }
  setPicture(1 - front, picture);
  free(picture);
  if (calm) duration = 1;
  return new Promise(done => {
    let by = heading === null ? 0 : (heading - view.yaw) % (2 * Math.PI);
    if (by > Math.PI) by -= 2 * Math.PI;
    if (by < -Math.PI) by += 2 * Math.PI;
    view.spinYaw = view.spinPitch = 0;
    walk = { start: performance.now(), duration, forward, done, zoom: arriving && view.zoom, turn: heading === null ? null : { yaw: view.yaw, by, pitch: view.pitch, rest: rest(heading, 1) } };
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
  // The hint and, on phones, the plan are below long names and a logo, too.
  const bottom = Math.max(...[...document.querySelector("header").children].map(part => part.getBoundingClientRect().bottom));
  document.documentElement.style.setProperty("--head", `${bottom + 12}px`);
  redraw();
}

// ---------- Floor markers ----------

function placeSpots() {
  if (!current) return;
  const fov = fieldOfView(), here = lens();
  for (const { link, button, circle } of current.spots) {
    const { away, down, flat } = ring(link.distance), at = toScreen(link.bearing, -down, here);
    const seen = at && at[0] > -40 && at[0] < innerWidth + 40 && at[1] > -40 && at[1] < innerHeight + 40;
    button.hidden = !seen || !!walk;
    if (button.hidden) continue;
    const width = Math.min(110, Math.max(38, RING / away / (2 * Math.tan(fov / 2)) * innerHeight));
    circle.style.width = `${width}px`;
    circle.style.height = `${width * Math.max(0.42, flat)}px`;
    button.style.transform = `translate(${at[0]}px, ${at[1]}px)`;
  }
}

// ---------- Info points ----------

let reading = null;          // the point whose text is open

function placeNotes() {
  if (!current) return;
  const here = lens();
  const wide = { fov: field(innerWidth, innerHeight), height: innerHeight }, rings = current.spots.map(s => ({ ...s.link, name: s.name }));
  for (const point of current.notes) {
    const at = toScreen(point.note.yaw, notePitch(point.note, rings, wide), here);
    const seen = at && at[0] > 0 && at[0] < innerWidth && at[1] > 0 && at[1] < innerHeight;
    point.button.hidden = !!walk;
    point.button.classList.toggle("away", !seen);
    if (seen) point.button.style.transform = `translate(${at[0]}px, ${at[1]}px)`;
    if (point === reading) seen ? placeCard(at) : closeNote();
  }
}

/** The text is above its point, or below if there is no room, and always between the title and the names of the rooms. */
function placeCard([x, y]) {
  const card = $("note"), w = card.offsetWidth, h = card.offsetHeight, top = y - 28 - h;
  const left = Math.max(16, Math.min(innerWidth - w - 16, x - w / 2));
  card.style.transform = `translate(${left}px, ${top >= 76 ? top : Math.max(16, Math.min(innerHeight - h - 80, y + 28))}px)`;
}

function openNote(point) {
  touched();
  closeNote();
  view.spinYaw = view.spinPitch = 0;
  faceNote(point);
  reading = point;
  point.button.setAttribute("aria-expanded", true);
  $("note-title").textContent = point.note.title;
  $("note-text").textContent = point.note.text;
  $("note").hidden = false;
  $("note-body").scrollTop = 0;
  placeNotes();
  $("note").focus({ preventScroll: true });
}

function closeNote() {
  if (!reading) return;
  const { button } = reading, inside = $("note").contains(document.activeElement);
  reading = null;
  button.setAttribute("aria-expanded", false);
  $("note").hidden = true;
  // A point out of sight would turn the view back to it.
  if (inside) (button.classList.contains("away") ? canvas : button).focus({ preventScroll: true });
}

/** Turns to a point that is out of sight. */
function faceNote({ note, button }) {
  if (!button.classList.contains("away") || walk) return;
  touched();
  view.yaw = note.yaw;
  view.pitch = Math.max(-1.35, Math.min(1.35, note.pitch));
  placeNotes();
  redraw();
}

function noteButton(note) {
  const button = document.createElement("button"), point = { note, button };
  button.className = "note";
  button.hidden = true;
  button.title = note.title;
  button.setAttribute("aria-label", `${T.note}: ${note.title}`);
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", false);
  button.append($("info-button").querySelector("svg").cloneNode(true));
  button.onfocus = () => faceNote(point);
  button.onclick = () => (reading === point ? closeNote() : openNote(point));
  $("notes").append(button);
  return point;
}

// ---------- Measuring ----------

let measuring = null;        // { stop, depth, ruler, aiming } while the ruler is on

const maps = new Map();

/** What is known about the distances in this room. Only loaded for visitors who want to measure. */
function depthOf(stop) {
  if (!maps.has(stop.id)) {
    const loading = (file || cloud).content(stop.distances, link?.key).then(content => Depth.open(new Uint8Array(content)));
    loading.catch(() => maps.delete(stop.id));
    maps.set(stop.id, loading);
  }
  return maps.get(stop.id);
}

function measure(aiming) {
  const m = measuring = { stop: current.stop, depth: depthOf(current.stop), ruler: null, aiming };
  closeNote();
  touched();
  view.spinYaw = view.spinPitch = 0;
  say(aiming ? T.aim : T.first);
  document.body.classList.add("measuring");
  $("marks").classList.toggle("aiming", aiming);
  $("marks").hidden = false;
  $("ruler-button").setAttribute("aria-pressed", true);
  if (aiming) canvas.focus({ preventScroll: true });
  m.depth.then(depth => {
    if (depth) { m.ruler = new Ruler(depth); return; }
    m.stop.distances = ""; // damaged: here is nothing to measure
    if (measuring === m) { putAway(); offerRuler(); }
  }, () => { if (measuring === m) { putAway(); say(T.offline); } });
  redraw();
}

function putAway() {
  measuring = null;
  say("");
  document.body.classList.remove("measuring");
  $("marks").hidden = true;
  $("ruler-button").setAttribute("aria-pressed", false);
}

/** The ruler is only there where something can be measured. */
function offerRuler() { $("ruler").hidden = !current.stop.distances || !Depth.supported(); }

function say(text) {
  $("ruler-text").textContent = text;
  $("ruler-text").classList.remove("quiet");
}

async function mark(x, y) {
  const m = measuring, d = fromScreen(x, y, lens()), finger = fingertip(view.zoom, 2 * Math.tan(fieldOfView() / 2) / innerHeight);
  await m.depth.catch(() => null);
  if (measuring !== m || !m.ruler || walk) return;
  const { ruler } = m;
  ruler.tap(d, finger);
  say(ruler.problem ? T[ruler.problem] : ruler.length ? roughly(ruler.length) : T.second);
  // The length is already in the picture. Screen readers still say it.
  $("ruler-text").classList.toggle("quiet", !ruler.problem && !!ruler.length);
  placeMarks();
}

const roughly = length => T.roughly.replace("%", size(length, navigator.language));

function placeMarks() {
  if (!measuring) return;
  const { ruler } = measuring, here = lens(), spots = ruler?.spots || [], label = $("marks").querySelector("span");
  const place = d => toScreen(longitude(d), latitude(d), here);
  const dots = spots.map(s => place(s.direction));
  $("marks").querySelectorAll("circle").forEach((circle, i) => {
    const at = dots[i];
    circle.style.display = at ? "" : "none";
    if (at) { circle.setAttribute("cx", at[0]); circle.setAttribute("cy", at[1]); }
  });
  const points = spots.length === 2 ? ruler.depth.line(...spots).map(place) : [];
  const way = points.map((p, i) => p && `${points[i - 1] ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).filter(Boolean).join("");
  $("marks").querySelectorAll("path").forEach(path => path.setAttribute("d", way));
  // In the middle of the part of the line that is in sight, a little above it, and above a dot rather than on it.
  const seen = points.filter(p => p && p[0] > 0 && p[0] < innerWidth && p[1] > 0 && p[1] < innerHeight), middle = seen[seen.length >> 1];
  label.hidden = !middle;
  if (!middle) return;
  label.textContent = roughly(ruler.length);
  const half = label.offsetWidth / 2 + 12, x = Math.max(half, Math.min(innerWidth - half, middle[0])), y = middle[1] - 32;
  const hit = dots.filter(d => d && Math.abs(d[0] - x) < half && Math.abs(d[1] - y) < 32).map(d => d[1]);
  label.style.transform = `translate(${x}px, ${Math.max(32, hit.length ? Math.min(...hit) - 32 : y)}px) translate(-50%, -50%)`;
}

$("ruler-button").onclick = e => (measuring ? putAway() : measure(!e.detail)); // no detail: with the keyboard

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
  const first = !current;
  enter(stop);
  if (first && resting) view.pitch = rest(view.yaw);
  if (ready || blurred) await blend(ready || blurred, { heading, forward, duration: forward ? 850 : 400 });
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
  if (waiting || navigator.connection?.saveData) return;
  for (const l of stop.links.slice(0, 3)) picture(tour.stops.find(s => s.id === l.id)).catch(() => {});
}

function enter(stop) {
  const walked = $("spots").contains(document.activeElement); // with the keyboard, on a ring that is about to go
  closeNote();
  const measured = measuring;
  if (measured) putAway();
  $("spots").textContent = $("notes").textContent = "";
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
    return { link: l, button, circle, name: target.name };
  });
  current = { stop, spots, notes: stop.notes.map(noteButton) };
  say("");
  offerRuler();
  if (measured && !$("ruler").hidden) measure(measured.aiming);
  canvas.setAttribute("aria-label", `${T.tour}: ${stop.name}`);
  for (const b of $("rooms").children) {
    b.setAttribute("aria-current", b.dataset.id === stop.id);
    if (b.dataset.id !== stop.id) continue;
    if (walked) b.focus({ preventScroll: true }); // a screen reader says the room's name
    // Not scrollIntoView, which would also scroll the website around the tour.
    $("rooms").scrollTo({ left: b.offsetLeft - ($("rooms").clientWidth - b.offsetWidth) / 2, behavior: calm ? "auto" : "smooth" });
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
let press = null;            // the finger that may become a tap

function touched() {
  drifting = resting = false;
  $("hint").classList.add("gone");
}

canvas.addEventListener("pointerdown", e => {
  touched();
  closeNote();
  fingers.set(e.pointerId, e);
  press = fingers.size === 1 && !e.button ? e : null;
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add("dragging");
  view.spinYaw = view.spinPitch = 0;
  speed = [0, 0];
  spread = 0;
});
canvas.addEventListener("pointermove", e => {
  const before = fingers.get(e.pointerId);
  if (!before) return;
  if (press && Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > 8) press = null;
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
  if (measuring && press && type === "pointerup" && !walk) {
    if (measuring.aiming) { measuring.aiming = false; $("marks").classList.remove("aiming"); }
    mark(press.clientX, press.clientY);
  }
  press = null;
  // Let go while moving: the view swings on and slows down.
  if (!calm && e.timeStamp - moved < 60) [view.spinYaw, view.spinPitch] = [[speed[0], 4], [speed[1], 1.2]].map(([v, max]) => Math.max(-max, Math.min(max, v)));
  redraw();
});
// In somebody's website the wheel belongs to the tour from a click on it until the pointer leaves.
let holding = !framed;
addEventListener("pointerdown", () => { holding = true; }, true);
if (framed) document.documentElement.addEventListener("pointerleave", () => { holding = false; });
for (const part of [canvas, $("spots"), $("notes")]) {
  part.addEventListener("wheel", e => {
    // Two fingers on a trackpad arrive as small steps with the control key.
    if (waiting || !(holding || e.ctrlKey)) return;
    e.preventDefault();
    touched();
    zoom(Math.exp(e.ctrlKey ? Math.max(-25, Math.min(25, e.deltaY)) * 0.01 : e.deltaY * 0.0012));
  }, { passive: false });
  // Safari has events of its own for that. On a touchscreen they come on top of the fingers, which have done it already.
  let scale = 1;
  for (const type of ["gesturestart", "gesturechange"]) part.addEventListener(type, e => {
    if (waiting) return;
    e.preventDefault();
    if (type === "gesturechange" && !fingers.size) { touched(); zoom(scale / e.scale); }
    scale = e.scale;
  });
}
canvas.addEventListener("dblclick", () => { if (measuring) return; view.zoom = view.zoom < 0.8 ? 1 : 0.55; redraw(); });

function zoom(factor) {
  if (walk) walk.zoom = false; // the visitor decides
  view.zoom = Math.max(0.35, Math.min(1.3, view.zoom * factor));
  redraw();
}

addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]") || !tour || waiting) return;
  const step = { ArrowLeft: [-0.16, 0], ArrowRight: [0.16, 0], ArrowUp: [0, 0.12], ArrowDown: [0, -0.12] }[e.key];
  if (step?.[1] && $("note").contains(document.activeElement) && $("note-body").scrollHeight > $("note-body").clientHeight) {
    $("note-body").scrollBy(0, -Math.sign(step[1]) * 60);
    e.preventDefault();
  } else if (step) { touched(); turn(...step); redraw(); e.preventDefault(); }
  else if (e.key === "+" || e.key === "=") { touched(); zoom(0.85); }
  else if (e.key === "-") { touched(); zoom(1.18); }
  else if (e.key === "Escape" && reading) closeNote();
  else if (e.key === "Escape" && measuring) { putAway(); $("ruler-button").focus({ preventScroll: true }); }
  else if ((e.key === "Enter" || e.key === " ") && measuring?.aiming && document.activeElement === canvas) { mark(innerWidth / 2, innerHeight / 2); e.preventDefault(); }
  else if (e.key === "Escape" && !$("plan").hidden) togglePlan(false);
});

$("plan-button").onclick = () => { touched(); togglePlan(); };
$("note-close").onclick = closeNote;
for (const [button, dialog] of [[$("info-button"), $("info")], [$("contact-button"), $("contact")]]) {
  button.onclick = () => (dialog.showModal ? dialog.showModal() : dialog.setAttribute("open", ""));
  dialog.querySelector("form").onsubmit = e => { if (!dialog.showModal) { e.preventDefault(); dialog.removeAttribute("open"); } };
}
$("fullscreen").onclick = () => {
  if (!document.fullscreenEnabled) return ownTab();
  document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
};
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

// ---------- In somebody's website ----------

/** The same tour with the whole window to itself. */
const ownTab = () => window.open(location.href, "_blank", "noopener");
/** A page without https may not decrypt anything, not even in a frame. */
const locked = framed && !file && !isSecureContext;

if (framed) {
  document.body.classList.add("waiting");
  document.documentElement.classList.add("framed");
  for (const id of ["link-app", "link-privacy", "link-imprint"]) $(id).target = "_blank";
}

$("start").onclick = () => {
  if (locked) return ownTab();
  waiting = false;
  drifting = !calm && resting;
  document.body.classList.remove("waiting");
  $("start").hidden = true;
  canvas.focus({ preventScroll: true });
  if (current) prefetch(current.stop);
  redraw();
};

// ---------- Contact ----------

/** Who shows the tour, if they want visitors to know. */
function showContact({ name, company, phone, dial, email, logo }) {
  for (const id of logo ? ["logo", "contact-logo"] : []) {
    const image = $(id);
    image.hidden = false;
    image.onload = resize; // the title moves
    image.onerror = () => { image.hidden = true; resize(); };
    image.src = `data:image/jpeg;base64,${logo}`;
  }
  $("logo").alt = company || name;
  $("contact-button").hidden = !(name || company || phone || email);
  $("contact-company").textContent = company || name;
  $("contact-name").textContent = company && name;
  $("contact").setAttribute("aria-label", T.contact);
  const subject = tour.title && `?subject=${encodeURIComponent(tour.title)}`;
  for (const [id, text, address, label] of [["contact-phone", phone, `tel:${dial}`, T.call], ["contact-mail", email, `mailto:${email}${subject}`, T.mail]]) {
    $(id).hidden = !text;
    if (!text) continue;
    $(id).textContent = text;
    $(id).href = address;
    $(id).setAttribute("aria-label", `${label}: ${text}`);
  }
}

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
  if (locked) {
    $("title").textContent = T.tour;
    $("start").hidden = false;
    return busy(false);
  }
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
  document.title = tour.title || document.title;
  $("title").textContent = tour.title;
  $("subtitle").textContent = tour.subtitle;
  if (tour.contact && !link?.neutral) showContact(tour.contact);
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
  $("fullscreen").hidden = !document.fullscreenEnabled && !framed; // phones may only offer a tab of its own
  $("info-button").hidden = $("rooms").hidden = $("hint").hidden = false;
  resize();
  if (tour.plans.length && innerWidth > 900) togglePlan(true);

  // First look towards the nearest neighbour, where the tour continues.
  const first = tour.stops[0];
  if (first.links.length) view.yaw = first.links.reduce((a, b) => (a.distance < b.distance ? a : b)).bearing;
  busy(false);
  $("start").hidden = !waiting;
  await go(first);
}

start();
