// Floorscape online tours, part 1: link, download, decryption, checks and texts (no page code).
// Tests: tools/tour-tests/core.test.mjs

export class TourError extends Error {
  /** @param code link | gone | expired | offline | newer */
  constructor(code, cause) { super(code, { cause }); this.code = code; }
}

// ---------- Link and decryption ----------

/**
 * "#<tour>.<key>" → { id, key, neutral } or null. Browsers never send this part of an address anywhere.
 * With ".n" at the end the page does not show who offers the tour, for portals that want it that way.
 */
export function parseLink(hash) {
  const m = /^#([a-z0-9]{10,40})\.([A-Za-z0-9_-]{43})(\.n)?$/.exec(hash || "");
  return m && { id: m[1], key: fromBase64(m[2].replace(/-/g, "+").replace(/_/g, "/")), neutral: !!m[3] };
}

export function fromBase64(text) {
  const letters = atob(text), bytes = new Uint8Array(letters.length);
  for (let i = 0; i < letters.length; i++) bytes[i] = letters.charCodeAt(i);
  return bytes;
}

/** Opens a file sealed by the app: 12 bytes nonce, ciphertext, 16 bytes tag; its name is authenticated. */
export async function open(sealed, key, name) {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: new TextEncoder().encode(name) },
    k, sealed.subarray(12));
}

// ---------- iCloud ----------

/** Reads records of the app's public iCloud database (CloudKit Web Services). */
export class Cloud {
  constructor({ container, environment, token, pause = 1200 }, fetcher = (...a) => fetch(...a)) {
    this.url = `https://api.apple-cloudkit.com/database/1/${container}/${environment}/public/records/lookup?ckAPIToken=${encodeURIComponent(token)}`;
    this.fetcher = fetcher;
    this.pause = pause;
    this.prepared = new Map(); // answers to prepare(), by record name
  }

  /** Fields of the records in the same order, null for those that do not exist. */
  async records(names) {
    const response = await this.request(this.url, {
      method: "POST",
      // text/plain keeps this a simple request, so the browser does not have to ask first.
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ records: names.map(recordName => ({ recordName })) }),
    });
    const found = (await response.json()).records;
    return names.map((name, i) => {
      if (found?.[i]?.fields) return found[i].fields;
      if (["NOT_FOUND", "UNKNOWN_ITEM"].includes(found?.[i]?.serverErrorCode)) return null;
      throw new TourError("offline");
    });
  }

  /** Looks up pictures ahead of time, so that showing one later takes a single request. */
  prepare(names) {
    const all = this.records(names).catch(() => []);
    names.forEach((name, i) => this.prepared.set(name, all.then(records => records[i])));
  }

  /** Decrypted content of a file field. */
  async file(field, name, key) {
    let sealed;
    if (typeof field?.value === "string") sealed = fromBase64(field.value);
    else if (field?.value?.downloadURL) {
      const response = await this.request(field.value.downloadURL.replace("${f}", "tour"));
      sealed = new Uint8Array(await response.arrayBuffer());
    } else throw new TourError("gone");
    try { return await open(sealed, key, name); } catch (e) { throw new TourError("link", e); }
  }

  async picture(name, key) { return new Blob([await this.content(name, key)], { type: "image/jpeg" }); }

  /** Decrypted content of a stop's file. */
  async content(name, key) {
    const prepared = await this.prepared.get(name);
    this.prepared.delete(name);
    // Download addresses only work for a while; then the second way gets a new one.
    let content = prepared && await this.file(prepared.data, name, key).catch(() => null);
    if (!content) {
      const [fields] = await this.records([name]);
      if (!fields) throw new TourError("gone");
      content = await this.file(fields.data, name, key);
    }
    return content;
  }

  /** One more try after a moment: phones often lose the connection for a second. */
  async request(url, init) {
    for (let attempt = 0; ; attempt++) {
      let cause, final = false;
      try {
        const response = await this.fetcher(url, init);
        if (response.ok) return response;
        cause = new Error(`HTTP ${response.status}`);
        final = [401, 403, 404, 410].includes(response.status);
      } catch (e) { cause = e; }
      if (attempt || final) throw new TourError("offline", cause);
      await new Promise(done => setTimeout(done, this.pause));
    }
  }
}

/** A tour that was shared as a file: the app has put the description and all pictures into the page (`TourExporter`). */
export class Embedded {
  /** @param text text of the element with an id, or undefined */
  constructor(text) { this.text = text; }

  tour() { return clean(JSON.parse(this.text("tour-data")), "tour"); }

  async picture(name) { return new Blob([await this.content(name)], { type: "image/jpeg" }); }

  async content(name) {
    const text = this.text(name);
    if (!text) throw new TourError("gone");
    return fromBase64(text);
  }
}

export async function loadTour(cloud, link, now = Date.now()) {
  const [fields] = await cloud.records([link.id]);
  if (!fields) throw new TourError("gone");
  if (!(fields.expires?.value > now)) throw new TourError("expired");
  const json = new TextDecoder().decode(await cloud.file(fields.manifest, link.id, link.key));
  let data;
  try { data = JSON.parse(json); } catch (e) { throw new TourError("link", e); }
  const tour = clean(data, link.id);
  cloud.prepare(tour.stops.map(s => s.image));
  return tour;
}

// ---------- Checks ----------

/** Anyone can publish a tour, so nothing in it is trusted: wrong types, foreign pictures and dead ends are dropped. */
export function clean(data, id) {
  if (Number.isFinite(data?.version) && data.version > 1) throw new TourError("newer");
  const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []).filter(x => x && typeof x === "object");
  // Without halves of symbols: a cut may leave one, and no address can hold it.
  const text = (v, max) => (typeof v === "string" ? v.slice(0, max).replace(/[\ud800-\udfff]/gu, "") : "");
  const plans = list(data?.plans, 20)
    .filter(p => typeof p.svg === "string" && p.svg.length < 4e6 && p.svg.includes("<svg"))
    .map(p => ({ name: text(p.name, 80), svg: text(p.svg, 4e6) }));
  const seen = new Set(), file = name => typeof name === "string" && name.startsWith(id + "-") && /^[a-z0-9-]{1,120}$/.test(name);
  const stops = list(data?.stops, 200).filter(s => {
    const ok = typeof s.id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(s.id) && !seen.has(s.id)
      && file(s.image);
    if (ok) seen.add(s.id);
    return ok;
  }).map(s => ({
    id: s.id,
    name: text(s.name, 120),
    image: s.image,
    preview: typeof s.preview === "string" && s.preview.length < 3e5 && /^[A-Za-z0-9+/]+={0,2}$/.test(s.preview) ? s.preview : "",
    links: list(s.links, 20).map(l => ({ id: l.id, bearing: l.bearing, distance: l.distance })),
    spot: spot(s.spot, plans.length),
    notes: list(s.notes, 20).map(n => ({ yaw: n.yaw, pitch: n.pitch, title: text(n.title, 120).trim(), text: text(n.text, 1000) }))
      .filter(n => Number.isFinite(n.yaw) && Number.isFinite(n.pitch) && Math.abs(n.pitch) <= Math.PI / 2 && n.title),
    distances: file(s.distances) ? s.distances : "",
  }));
  for (const s of stops)
    s.links = s.links.filter(l => l.id !== s.id && seen.has(l.id) && Number.isFinite(l.bearing) && Number.isFinite(l.distance));
  if (!stops.length) throw new TourError("link");
  return { title: text(data.title, 120), subtitle: text(data.subtitle, 200), stops, plans, contact: contact(data.contact, text) };
}

const EMAIL = /^(?=.{1,64}@.{4,190}$)[A-Za-z0-9_+-]+(\.[A-Za-z0-9_+-]+)*@([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

/**
 * Who shows the tour, or null. Phone and e-mail become links, so they may contain nothing but a number and one address.
 * The app has the same rules (`AgentProfile`).
 */
function contact(c, text) {
  const line = v => text(v, 120).trim(), phone = line(c?.phone), email = text(c?.email, 260), logo = text(c?.logo, 3e5);
  // The zero in "+49 (0) 171" is only dialled without the country code.
  const dial = /^\+?[\d(][\d ()/.-]{3,29}$/.test(phone) ? phone.replace(/^(\+|00)([^(]*)\(0\)/, "$1$2").replace(/[^+\d]/g, "") : "";
  const callable = /^\+?\d{5,17}$/.test(dial);
  const card = { name: line(c?.name), company: line(c?.company), phone: callable ? phone : "", dial: callable ? dial : "",
    email: EMAIL.test(email) ? email : "", logo: /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(logo) && logo.length < 3e5 ? logo : "" };
  return Object.values(card).some(Boolean) ? card : null;
}

function spot(s, plans) {
  const inside = v => Number.isFinite(v) && v >= 0 && v <= 1;
  return s && Number.isInteger(s.plan) && s.plan >= 0 && s.plan < plans && inside(s.x) && inside(s.y)
    ? { plan: s.plan, x: s.x, y: s.y, turn: Number.isFinite(s.turn) ? s.turn : null } : null;
}

// ---------- Geometry ----------

const half = degrees => Math.tan(degrees / 2 * Math.PI / 180);

/**
 * Vertical field of view that shows as much of a room as possible without stretching it: 80° across, but never more than
 * 100° from floor to ceiling. Wide windows show at least 64° from floor to ceiling, up to 96° across. As in the app.
 */
export const field = (width, height, zoom = 1) => 2 * Math.atan(zoom
  * Math.min(half(100), Math.max(half(80) * height / width, Math.min(half(64.4), half(96) * height / width))));

const EYE = 1.58;            // height of the camera above a ring while recording, metres

/** A ring on the floor: how far away it is and how far below the horizon, a little closer than in reality so that rings in one direction do not overlap. */
export function ring(distance) {
  const r = Math.min(Math.max(distance * 0.8, 1.2), 5);
  return { away: Math.hypot(r, EYE), down: Math.atan2(EYE, r), flat: EYE / Math.hypot(r, EYE) };
}

/**
 * Where the view rests: slightly down, and further down if the next ring would otherwise be below the picture or behind
 * the names of the rooms, which cover the lower part of it. Never so far that the room is out of sight.
 */
export function restingPitch(links, { yaw, fov, height, covered }) {
  const beside = l => Math.abs(Math.atan2(Math.sin(l.bearing - yaw), Math.cos(l.bearing - yaw)));
  const near = Math.min(...links.filter(l => beside(l) < 0.6).map(l => l.distance));
  if (near === Infinity) return -0.25;
  return Math.max(-0.5, Math.min(-0.25, Math.atan((1 - 2 * covered / height) * Math.tan(fov / 2)) - ring(near).down));
}

/**
 * How high an info point is shown: where it was put, but never on a ring or its name. Then it is right above them.
 * `fov` is the one without zoom, so the point stays in its place when people look closer. As in the app.
 */
export function notePitch({ yaw, pitch }, rings, { fov, height }) {
  const scale = height / (2 * Math.tan(fov / 2)); // pixels per radian
  // From the lowest ring upwards: above one there can be the next.
  for (const { bearing, distance, name } of [...rings].sort((a, b) => a.distance - b.distance)) {
    const { down } = ring(distance), turned = yaw - bearing;
    const aside = Math.abs(Math.atan2(Math.sin(turned), Math.cos(turned))) * Math.cos(down) * scale, above = (pitch + down) * scale;
    if (aside < Math.max(78, 26 + 4 * name.length) && above > -66 && above < 76) pitch = 76 / scale - down;
  }
  return pitch;
}

/**
 * How far the visitor has stepped out of the middle of the old and the new panorama, as a part of their radius.
 * Halfway both show what is ahead at about the same size, so it feels like walking. The app does the same (`TourMotion`).
 */
export const steps = progress => [0.6 * progress, -0.7 * (1 - progress)];

/**
 * Where a direction appears on screen, or null if it is behind the visitor.
 * Longitude 0 looks along −z and grows clockwise, as in the app; `fov` is the vertical angle.
 */
export function toScreen(lon, lat, { yaw, pitch, fov, width, height }) {
  const a = lon - yaw, x = Math.cos(lat) * Math.sin(a), y0 = Math.sin(lat), z0 = -Math.cos(lat) * Math.cos(a);
  const c = Math.cos(pitch), s = Math.sin(pitch);
  const y = y0 * c + z0 * s, z = z0 * c - y0 * s;
  if (z > -0.05) return null;
  const t = Math.tan(fov / 2);
  return [(x / -z / (t * width / height) + 1) / 2 * width, (1 - y / -z / t) / 2 * height];
}

/** Which direction is at a place on screen, as a vector: x to the right, y up, −z ahead at longitude 0. */
export function fromScreen(px, py, { yaw, pitch, fov, width, height }) {
  const t = Math.tan(fov / 2), x = (2 * px / width - 1) * t * width / height, y = (1 - 2 * py / height) * t, l = Math.hypot(x, y, 1);
  const up = (y * Math.cos(pitch) + Math.sin(pitch)) / l, ahead = (Math.cos(pitch) - y * Math.sin(pitch)) / l;
  return [ahead * Math.sin(yaw) + x / l * Math.cos(yaw), up, x / l * Math.sin(yaw) - ahead * Math.cos(yaw)];
}

export const towards = (lon, lat) => [Math.cos(lat) * Math.sin(lon), Math.sin(lat), -Math.cos(lat) * Math.cos(lon)];
export const longitude = d => Math.atan2(d[0], -d[2]);
export const latitude = d => Math.asin(Math.max(-1, Math.min(1, d[1])));

// ---------- Measuring ----------

const UNKNOWN = 0, COVERED = 65535, UNIT = 1 / 2000; // 1/m

/**
 * How far away everything around a stop is. The app has written the file and explains the rules (`PanoramaDepth.swift`);
 * both sides have to give the same answers (`depth.json`).
 */
export class Depth {
  constructor(width, reach, values) { Object.assign(this, { width, height: width / 2, reach, values }); }

  /** Whether this browser can unpack the file. */
  static supported() { try { return !!new DecompressionStream("deflate-raw"); } catch (e) { return false; } }

  /** Null if the file is damaged. It comes from strangers, so it may not grow without an end. */
  static async open(file) {
    const raw = await inflate(file, 4 + 2048 * 1024 * 2).catch(() => null);
    if (!raw || raw.length < 4) return null;
    const width = raw[0] | raw[1] << 8, count = width * width / 2;
    const reach = (raw[2] | raw[3] << 8) / 1000;
    if (width < 64 || width > 2048 || width % 2 || raw.length !== 4 + count * 2 || reach > 2) return null;
    const values = new Uint16Array(count);
    for (let i = 0; i < count; i++) values[i] = (raw[4 + i] | raw[4 + count + i] << 8) + (i % width ? values[i - 1] : 0);
    return new Depth(width, reach, values);
  }

  cell(d) {
    const x = Math.min(this.width - 1, Math.floor((longitude(d) / (2 * Math.PI) + 0.5) * this.width));
    return [x, Math.min(this.height - 1, Math.floor((0.5 - latitude(d) / Math.PI) * this.height))];
  }

  /** The place in the room, or why it cannot be measured: "edge" or "unknown". */
  spot(d, finger) {
    const { width, height, values } = this, [x, y] = this.cell(d), here = values[y * width + x], level = Math.sqrt(Math.max(0, 1 - d[1] * d[1]));
    if (here === UNKNOWN || here === COVERED || level <= 0.2) return "unknown";
    const near = finger / Math.PI * height, down = Math.ceil(near), across = Math.ceil(near / level);
    for (let j = Math.max(0, y - down); j <= Math.min(height - 1, y + down); j++) for (let i = x - across; i <= x + across; i++) {
      const c = (i + width) % width, [a, b, e] = towards(((c + 0.5) / width * 2 - 1) * Math.PI, (0.5 - (j + 0.5) / height) * Math.PI);
      if (a * d[0] + b * d[1] + e * d[2] < Math.cos(finger)) continue;
      const value = values[j * width + c];
      if (value === COVERED || Math.abs(value - here) >= 0.15 * here) return "edge";
    }
    const away = 1 / (here * UNIT);
    return { direction: d, place: [d[0] * (this.reach + away), d[1] * away, d[2] * (this.reach + away)] };
  }

  /** Directions along the straight line between two places. */
  line(a, b) {
    return Array.from({ length: 49 }, (_, step) => {
      const p = a.place.map((v, i) => v + (b.place[i] - v) * step / 48), across = Math.hypot(p[0], p[2]);
      let lat = Math.atan2(p[1], across);
      for (let i = 0; i < 4; i++) lat = Math.atan2(p[1], Math.max(0.01, across - this.reach * Math.cos(lat)));
      return towards(longitude(p), lat);
    });
  }

  /** Metres, or null if something covered lies between the two places. */
  length(a, b) {
    const free = this.line(a, b).every(d => { const [x, y] = this.cell(d); return this.values[y * this.width + x] !== COVERED; });
    return free ? Math.hypot(...a.place.map((v, i) => v - b.place[i])) : null;
  }
}

async function inflate(file, max) {
  const reader = new Blob([file]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader(), parts = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    length += value.length;
    if (length > max) { reader.cancel().catch(() => {}); return null; }
  }
  const all = new Uint8Array(length);
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

/** Two places and the length between them, as in the app (`TourRuler`). */
export class Ruler {
  constructor(depth) { Object.assign(this, { depth, spots: [], problem: "", length: null }); }

  /** The first place, the second one, and then the first one of the next length. `problem` says why a tap changed nothing. */
  tap(d, finger) {
    const spot = this.depth.spot(d, finger);
    this.problem = typeof spot === "string" ? spot : "";
    if (this.problem) return;
    if (this.spots.length !== 1) { this.spots = [spot]; this.length = null; return; }
    const length = this.depth.length(this.spots[0], spot);
    if (length === null) this.problem = "covered";
    else if (length < 0.1) this.problem = "short";
    else { this.spots.push(spot); this.length = length; }
  }
}

/** How far around a tap everything has to be known, in radians. As in the app. */
export const fingertip = (zoom, radiansPerPixel) => Math.max(1.2 * Math.PI / 180 * zoom, 6 * radiansPerPixel);

/** "1,84 m" or "6′ 0″", as people write it where the visitor comes from. */
export function size(metres, locale) {
  if (/-(US|LR|MM)\b/i.test(locale)) {
    const inches = Math.round(metres / 0.0254);
    return `${Math.floor(inches / 12)}′ ${inches % 12}″`;
  }
  const write = l => metres.toLocaleString(l, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " m";
  try { return write(locale); } catch (e) { return write("en"); }
}

// ---------- Texts ----------

const row = (hint, plan, rooms, close, fullscreen, loading, gone, goneText, expired, expiredText, link, linkText, offline, offlineText,
  newer, nogl, retry, made, about, app, report, privacy, imprint, tour, note, contact, call, mail, start,
  measure, first, aim, second, edge, unknown, covered, short, roughly) =>
  ({ hint, plan, rooms, close, fullscreen, loading, gone, goneText, expired, expiredText, link, linkText, offline, offlineText,
    newer, nogl, retry, made, about, app, report, privacy, imprint, tour, note, contact, call, mail, start,
    measure, first, aim, second, edge, unknown, covered, short, roughly });

export const languages = {
  de: row("Ziehen zum Umschauen, Kreise antippen zum Weitergehen", "Grundriss", "Räume", "Schließen", "Vollbild", "Rundgang wird geladen …",
    "Dieser Rundgang ist nicht mehr online.", "Er wurde gelöscht, oder der Link stimmt nicht.",
    "Dieser Link ist abgelaufen.", "Bitten Sie den Absender um einen neuen Link.",
    "Der Link ist unvollständig.", "Öffnen Sie ihn noch einmal aus der Nachricht, in der Sie ihn bekommen haben.",
    "Keine Verbindung.", "Prüfen Sie Ihr Internet und versuchen Sie es noch einmal.",
    "Bitte laden Sie die Seite neu.", "Dieser Browser kann den Rundgang nicht anzeigen.", "Erneut versuchen", "Erstellt mit Floorscape",
    "Die Aufnahmen sind verschlüsselt. Nur wer den Link hat, kann sie sehen.", "Floorscape im App Store", "Inhalt melden", "Datenschutz", "Impressum", "360°-Rundgang", "Infopunkt", "Kontakt", "Anrufen", "E-Mail schreiben", "Rundgang starten",
    "Messen", "Tippen Sie auf zwei Stellen.", "Zielen Sie mit den Pfeiltasten und drücken Sie die Eingabetaste.", "Und jetzt auf die zweite.", "Hier ist eine Kante. Zoomen Sie näher heran oder tippen Sie daneben.", "Diese Stelle lässt sich nicht messen.", "Dazwischen ist etwas verdeckt. Das lässt sich nicht messen.", "Das ist zu kurz zum Messen.", "ca. %"),
  en: row("Drag to look around, tap a circle to move on", "Floor plan", "Rooms", "Close", "Full screen", "Loading tour …",
    "This tour is no longer online.", "It was deleted, or the link is wrong.",
    "This link has expired.", "Ask the sender for a new link.",
    "The link is incomplete.", "Open it again from the message you received.",
    "No connection.", "Check your internet connection and try again.",
    "Please reload the page.", "This browser cannot show the tour.", "Try again", "Made with Floorscape",
    "The pictures are encrypted. Only people with the link can see them.", "Floorscape on the App Store", "Report content", "Privacy", "Legal notice", "360° tour", "Info point", "Contact", "Call", "Send e-mail", "Start tour",
    "Measure", "Tap two places.", "Aim with the arrow keys and press Enter.", "Now the second one.", "There is an edge here. Zoom in or tap beside it.", "This place cannot be measured.", "Something in between is covered. This cannot be measured.", "This is too short to measure.", "approx. %"),
  fr: row("Faites glisser pour regarder autour, touchez un cercle pour avancer", "Plan", "Pièces", "Fermer", "Plein écran", "Chargement de la visite…",
    "Cette visite n’est plus en ligne.", "Elle a été supprimée ou le lien est incorrect.",
    "Ce lien a expiré.", "Demandez un nouveau lien à l’expéditeur.",
    "Le lien est incomplet.", "Ouvrez-le à nouveau depuis le message que vous avez reçu.",
    "Pas de connexion.", "Vérifiez votre connexion internet et réessayez.",
    "Veuillez recharger la page.", "Ce navigateur ne peut pas afficher la visite.", "Réessayer", "Créé avec Floorscape",
    "Les images sont chiffrées. Seules les personnes qui ont le lien peuvent les voir.", "Floorscape sur l’App Store", "Signaler un contenu", "Confidentialité", "Mentions légales", "Visite à 360°", "Point d’info", "Contact", "Appeler", "Envoyer un e-mail", "Lancer la visite",
    "Mesurer", "Touchez deux endroits.", "Visez avec les touches fléchées et appuyez sur Entrée.", "Et maintenant le second.", "Il y a un bord ici. Zoomez ou touchez juste à côté.", "Cet endroit ne peut pas être mesuré.", "Quelque chose est masqué entre les deux. Impossible de mesurer.", "C’est trop court pour être mesuré.", "env. %"),
  es: row("Arrastra para mirar alrededor, toca un círculo para avanzar", "Plano", "Estancias", "Cerrar", "Pantalla completa", "Cargando recorrido…",
    "Este recorrido ya no está en línea.", "Se ha eliminado o el enlace no es correcto.",
    "Este enlace ha caducado.", "Pide un enlace nuevo a quien te lo envió.",
    "El enlace está incompleto.", "Ábrelo de nuevo desde el mensaje que recibiste.",
    "Sin conexión.", "Comprueba tu conexión a internet e inténtalo de nuevo.",
    "Vuelve a cargar la página.", "Este navegador no puede mostrar el recorrido.", "Reintentar", "Creado con Floorscape",
    "Las imágenes están cifradas. Solo pueden verlas quienes tengan el enlace.", "Floorscape en el App Store", "Denunciar contenido", "Privacidad", "Aviso legal", "Recorrido de 360°", "Punto de información", "Contacto", "Llamar", "Enviar correo", "Iniciar recorrido",
    "Medir", "Toca dos puntos.", "Apunta con las teclas de flecha y pulsa Intro.", "Y ahora el segundo.", "Aquí hay un borde. Acerca la imagen o toca al lado.", "Este punto no se puede medir.", "Hay algo tapado en medio. No se puede medir.", "Es demasiado corto para medirlo.", "aprox. %"),
  it: row("Trascina per guardarti intorno, tocca un cerchio per proseguire", "Planimetria", "Locali", "Chiudi", "Schermo intero", "Caricamento del tour…",
    "Questo tour non è più online.", "È stato eliminato oppure il link non è corretto.",
    "Questo link è scaduto.", "Chiedi un nuovo link a chi te lo ha inviato.",
    "Il link è incompleto.", "Aprilo di nuovo dal messaggio che hai ricevuto.",
    "Nessuna connessione.", "Controlla la connessione a internet e riprova.",
    "Ricarica la pagina.", "Questo browser non può mostrare il tour.", "Riprova", "Creato con Floorscape",
    "Le immagini sono crittografate. Può vederle solo chi ha il link.", "Floorscape sull’App Store", "Segnala contenuto", "Privacy", "Note legali", "Tour a 360°", "Punto informativo", "Contatti", "Chiama", "Scrivi un’e-mail", "Avvia il tour",
    "Misura", "Tocca due punti.", "Mira con i tasti freccia e premi Invio.", "E ora il secondo.", "Qui c’è un bordo. Ingrandisci o tocca accanto.", "Questo punto non si può misurare.", "In mezzo c’è qualcosa di coperto. Non si può misurare.", "È troppo corto per essere misurato.", "ca. %"),
  nl: row("Sleep om rond te kijken, tik op een cirkel om verder te gaan", "Plattegrond", "Ruimtes", "Sluiten", "Volledig scherm", "Rondleiding wordt geladen…",
    "Deze rondleiding is niet meer online.", "De rondleiding is verwijderd of de link klopt niet.",
    "Deze link is verlopen.", "Vraag de afzender om een nieuwe link.",
    "De link is onvolledig.", "Open de link opnieuw vanuit het bericht dat je hebt gekregen.",
    "Geen verbinding.", "Controleer je internetverbinding en probeer het opnieuw.",
    "Laad de pagina opnieuw.", "Deze browser kan de rondleiding niet tonen.", "Opnieuw proberen", "Gemaakt met Floorscape",
    "De beelden zijn versleuteld. Alleen mensen met de link kunnen ze zien.", "Floorscape in de App Store", "Inhoud melden", "Privacy", "Colofon", "360°-rondleiding", "Infopunt", "Contact", "Bellen", "E-mail sturen", "Rondleiding starten",
    "Meten", "Tik op twee plekken.", "Richt met de pijltoetsen en druk op Enter.", "En nu op de tweede.", "Hier is een rand. Zoom in of tik ernaast.", "Deze plek kan niet worden gemeten.", "Er is iets afgedekt tussen de twee plekken. Meten kan hier niet.", "Dit is te kort om te meten.", "ca. %"),
  "pt-BR": row("Arraste para olhar ao redor, toque em um círculo para avançar", "Planta", "Cômodos", "Fechar", "Tela cheia", "Carregando o tour…",
    "Este tour não está mais online.", "Ele foi apagado ou o link está incorreto.",
    "Este link expirou.", "Peça um novo link a quem enviou.",
    "O link está incompleto.", "Abra-o de novo pela mensagem que você recebeu.",
    "Sem conexão.", "Verifique sua internet e tente de novo.",
    "Recarregue a página.", "Este navegador não consegue mostrar o tour.", "Tentar de novo", "Criado com o Floorscape",
    "As imagens são criptografadas. Só quem tem o link pode vê-las.", "Floorscape na App Store", "Denunciar conteúdo", "Privacidade", "Informações legais", "Tour 360°", "Ponto de informação", "Contato", "Ligar", "Enviar e-mail", "Iniciar tour",
    "Medir", "Toque em dois pontos.", "Mire com as setas do teclado e pressione Enter.", "Agora o segundo.", "Há uma borda aqui. Aproxime a imagem ou toque ao lado.", "Não é possível medir este ponto.", "Há algo coberto no meio. Não é possível medir.", "É curto demais para medir.", "aprox. %"),
  pl: row("Przeciągnij, aby się rozejrzeć, stuknij okrąg, aby iść dalej", "Plan", "Pomieszczenia", "Zamknij", "Pełny ekran", "Wczytywanie spaceru…",
    "Ten spacer nie jest już dostępny.", "Został usunięty albo link jest nieprawidłowy.",
    "Ten link wygasł.", "Poproś nadawcę o nowy link.",
    "Link jest niepełny.", "Otwórz go ponownie z otrzymanej wiadomości.",
    "Brak połączenia.", "Sprawdź połączenie z internetem i spróbuj ponownie.",
    "Odśwież stronę.", "Ta przeglądarka nie może wyświetlić spaceru.", "Spróbuj ponownie", "Utworzono w Floorscape",
    "Zdjęcia są zaszyfrowane. Widzą je tylko osoby, które mają link.", "Floorscape w App Store", "Zgłoś treść", "Prywatność", "Nota prawna", "Spacer 360°", "Punkt z opisem", "Kontakt", "Zadzwoń", "Napisz e-mail", "Rozpocznij spacer",
    "Zmierz", "Stuknij dwa miejsca.", "Celuj strzałkami i naciśnij Enter.", "A teraz drugie.", "Tu jest krawędź. Przybliż obraz lub stuknij obok.", "Tego miejsca nie da się zmierzyć.", "Pomiędzy jest coś zakrytego. Nie da się tego zmierzyć.", "To za krótki odcinek, aby go zmierzyć.", "ok. %"),
  tr: row("Etrafa bakmak için sürükleyin, ilerlemek için bir daireye dokunun", "Kat planı", "Odalar", "Kapat", "Tam ekran", "Tur yükleniyor…",
    "Bu tur artık çevrimiçi değil.", "Silinmiş veya bağlantı yanlış olabilir.",
    "Bu bağlantının süresi doldu.", "Gönderenden yeni bir bağlantı isteyin.",
    "Bağlantı eksik.", "Aldığınız mesajdan yeniden açın.",
    "Bağlantı yok.", "İnternet bağlantınızı kontrol edip yeniden deneyin.",
    "Lütfen sayfayı yenileyin.", "Bu tarayıcı turu gösteremiyor.", "Yeniden dene", "Floorscape ile oluşturuldu",
    "Görüntüler şifrelidir. Yalnızca bağlantıya sahip olanlar görebilir.", "App Store’da Floorscape", "İçeriği bildir", "Gizlilik", "Yasal bilgiler", "360° tur", "Bilgi noktası", "İletişim", "Ara", "E-posta gönder", "Turu başlat",
    "Ölç", "İki noktaya dokunun.", "Ok tuşlarıyla nişan alın ve Enter tuşuna basın.", "Şimdi de ikincisine.", "Burada bir kenar var. Yakınlaştırın veya yanına dokunun.", "Bu nokta ölçülemiyor.", "Arada gizlenmiş bir yer var. Bu ölçülemiyor.", "Ölçmek için çok kısa.", "yakl. %"),
  ja: row("ドラッグで見回し、円をタップして移動します", "間取り図", "部屋", "閉じる", "全画面", "ツアーを読み込み中…",
    "このツアーは公開されていません。", "削除されたか、リンクが正しくありません。",
    "このリンクは期限切れです。", "送信者に新しいリンクを依頼してください。",
    "リンクが不完全です。", "受け取ったメッセージからもう一度開いてください。",
    "接続できません。", "インターネット接続を確認して、もう一度お試しください。",
    "ページを再読み込みしてください。", "このブラウザではツアーを表示できません。", "再試行", "Floorscapeで作成",
    "画像は暗号化されています。リンクを知っている人だけが見られます。", "App StoreのFloorscape", "内容を報告", "プライバシー", "運営者情報", "360°ツアー", "情報ポイント", "お問い合わせ", "電話をかける", "メールを送る", "ツアーを始める",
    "計測", "2か所をタップしてください。", "矢印キーで狙いを定め、Enterキーを押してください。", "次に2か所目をタップしてください。", "ここは物の端です。拡大するか、すぐ横をタップしてください。", "この場所は計測できません。", "間に隠された部分があるため、計測できません。", "短すぎて計測できません。", "約%"),
  ko: row("드래그해 둘러보고 원을 탭해 이동하세요", "평면도", "방", "닫기", "전체 화면", "투어 불러오는 중…",
    "이 투어는 더 이상 온라인에 없습니다.", "삭제되었거나 링크가 올바르지 않습니다.",
    "이 링크는 만료되었습니다.", "보낸 사람에게 새 링크를 요청하세요.",
    "링크가 완전하지 않습니다.", "받은 메시지에서 다시 여세요.",
    "연결되지 않았습니다.", "인터넷 연결을 확인하고 다시 시도하세요.",
    "페이지를 새로 고치세요.", "이 브라우저에서는 투어를 표시할 수 없습니다.", "다시 시도", "Floorscape로 제작",
    "이미지는 암호화되어 있습니다. 링크가 있는 사람만 볼 수 있습니다.", "App Store의 Floorscape", "콘텐츠 신고", "개인정보 보호", "법적 고지", "360° 투어", "정보 포인트", "문의", "전화하기", "이메일 보내기", "투어 시작",
    "측정", "두 곳을 탭하세요.", "화살표 키로 조준하고 Enter 키를 누르세요.", "이제 두 번째 곳을 탭하세요.", "여기는 가장자리입니다. 확대하거나 바로 옆을 탭하세요.", "이곳은 측정할 수 없습니다.", "사이에 가려진 부분이 있어 측정할 수 없습니다.", "너무 짧아서 측정할 수 없습니다.", "약 %"),
  "zh-Hans": row("拖动环顾四周，轻点圆圈继续前进", "平面图", "房间", "关闭", "全屏", "正在载入漫游…",
    "此漫游已不在线。", "它已被删除，或链接不正确。",
    "此链接已过期。", "请向发送者索取新链接。",
    "链接不完整。", "请从收到的消息中重新打开。",
    "没有网络连接。", "请检查网络连接后重试。",
    "请重新载入页面。", "此浏览器无法显示漫游。", "重试", "使用 Floorscape 制作",
    "图片已加密，只有拥有链接的人才能查看。", "App Store 上的 Floorscape", "举报内容", "隐私", "法律声明", "360° 漫游", "信息点", "联系方式", "拨打电话", "发送邮件", "开始漫游",
    "测量", "请轻点两个位置。", "用方向键瞄准，然后按回车键。", "再轻点第二个位置。", "这里是边缘。请放大，或轻点旁边的位置。", "此处无法测量。", "中间有被遮盖的部分，无法测量。", "距离太短，无法测量。", "约 %"),
};

/** Texts in the first of the visitor's languages that we speak. */
export function texts(preferred) {
  for (const wanted of preferred || []) {
    const base = String(wanted).toLowerCase().split("-")[0];
    const lang = { pt: "pt-BR", zh: "zh-Hans" }[base] || base;
    if (Object.keys(languages).includes(lang)) return { lang, ...languages[lang] };
  }
  return { lang: "en", ...languages.en };
}
