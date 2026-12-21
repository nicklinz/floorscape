// Floorscape online tours, part 1: link, download, decryption, checks and texts (no page code).
// Tests: tools/tour-tests/core.test.mjs

export class TourError extends Error {
  /** @param code link | gone | expired | offline | newer */
  constructor(code, cause) { super(code, { cause }); this.code = code; }
}

// ---------- Link and decryption ----------

/** "#<tour>.<key>" → { id, key } or null. Browsers never send this part of an address anywhere. */
export function parseLink(hash) {
  const m = /^#([a-z0-9]{10,40})\.([A-Za-z0-9_-]{43})$/.exec(hash || "");
  return m && { id: m[1], key: fromBase64(m[2].replace(/-/g, "+").replace(/_/g, "/")) };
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

  async picture(name, key) {
    const prepared = await this.prepared.get(name);
    this.prepared.delete(name);
    // Download addresses only work for a while; then the second way gets a new one.
    let content = prepared && await this.file(prepared.data, name, key).catch(() => null);
    if (!content) {
      const [fields] = await this.records([name]);
      if (!fields) throw new TourError("gone");
      content = await this.file(fields.data, name, key);
    }
    return new Blob([content], { type: "image/jpeg" });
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
  /** @param content text of the element with an id, or undefined */
  constructor(content) { this.content = content; }

  tour() { return clean(JSON.parse(this.content("tour-data")), "tour"); }

  async picture(name) {
    const text = this.content(name);
    if (!text) throw new TourError("gone");
    return new Blob([fromBase64(text)], { type: "image/jpeg" });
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
  if (data?.version > 1) throw new TourError("newer");
  const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []).filter(x => x && typeof x === "object");
  const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
  const plans = list(data?.plans, 20)
    .filter(p => typeof p.svg === "string" && p.svg.length < 4e6 && p.svg.includes("<svg"))
    .map(p => ({ name: text(p.name, 80), svg: p.svg }));
  const seen = new Set();
  const stops = list(data?.stops, 200).filter(s => {
    const ok = /^[A-Za-z0-9-]{1,64}$/.test(s.id) && !seen.has(s.id)
      && typeof s.image === "string" && s.image.startsWith(id + "-") && /^[a-z0-9-]{1,120}$/.test(s.image);
    if (ok) seen.add(s.id);
    return ok;
  }).map(s => ({
    id: s.id,
    name: text(s.name, 120),
    image: s.image,
    preview: typeof s.preview === "string" && s.preview.length < 3e5 && /^[A-Za-z0-9+/]+={0,2}$/.test(s.preview) ? s.preview : "",
    links: list(s.links, 20).map(l => ({ id: l.id, bearing: l.bearing, distance: l.distance })),
    spot: spot(s.spot, plans.length),
  }));
  for (const s of stops)
    s.links = s.links.filter(l => l.id !== s.id && seen.has(l.id) && Number.isFinite(l.bearing) && Number.isFinite(l.distance));
  if (!stops.length) throw new TourError("link");
  return { title: text(data.title, 120), subtitle: text(data.subtitle, 200), stops, plans };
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

// ---------- Texts ----------

const row = (hint, plan, rooms, close, fullscreen, loading, gone, goneText, expired, expiredText, link, linkText, offline, offlineText,
  newer, nogl, retry, made, about, app, report, privacy, imprint, tour) =>
  ({ hint, plan, rooms, close, fullscreen, loading, gone, goneText, expired, expiredText, link, linkText, offline, offlineText,
    newer, nogl, retry, made, about, app, report, privacy, imprint, tour });

export const languages = {
  de: row("Ziehen zum Umschauen, Kreise antippen zum Weitergehen", "Grundriss", "Räume", "Schließen", "Vollbild", "Rundgang wird geladen …",
    "Dieser Rundgang ist nicht mehr online.", "Er wurde gelöscht, oder der Link stimmt nicht.",
    "Dieser Link ist abgelaufen.", "Bitten Sie den Absender um einen neuen Link.",
    "Der Link ist unvollständig.", "Öffnen Sie ihn noch einmal aus der Nachricht, in der Sie ihn bekommen haben.",
    "Keine Verbindung.", "Prüfen Sie Ihr Internet und versuchen Sie es noch einmal.",
    "Bitte laden Sie die Seite neu.", "Dieser Browser kann den Rundgang nicht anzeigen.", "Erneut versuchen", "Erstellt mit Floorscape",
    "Die Aufnahmen sind verschlüsselt. Nur wer den Link hat, kann sie sehen.", "Floorscape im App Store", "Inhalt melden", "Datenschutz", "Impressum", "360°-Rundgang"),
  en: row("Drag to look around, tap a circle to move on", "Floor plan", "Rooms", "Close", "Full screen", "Loading tour …",
    "This tour is no longer online.", "It was deleted, or the link is wrong.",
    "This link has expired.", "Ask the sender for a new link.",
    "The link is incomplete.", "Open it again from the message you received.",
    "No connection.", "Check your internet connection and try again.",
    "Please reload the page.", "This browser cannot show the tour.", "Try again", "Made with Floorscape",
    "The pictures are encrypted. Only people with the link can see them.", "Floorscape on the App Store", "Report content", "Privacy", "Legal notice", "360° tour"),
  fr: row("Faites glisser pour regarder autour, touchez un cercle pour avancer", "Plan", "Pièces", "Fermer", "Plein écran", "Chargement de la visite…",
    "Cette visite n’est plus en ligne.", "Elle a été supprimée ou le lien est incorrect.",
    "Ce lien a expiré.", "Demandez un nouveau lien à l’expéditeur.",
    "Le lien est incomplet.", "Ouvrez-le à nouveau depuis le message que vous avez reçu.",
    "Pas de connexion.", "Vérifiez votre connexion internet et réessayez.",
    "Veuillez recharger la page.", "Ce navigateur ne peut pas afficher la visite.", "Réessayer", "Créé avec Floorscape",
    "Les images sont chiffrées. Seules les personnes qui ont le lien peuvent les voir.", "Floorscape sur l’App Store", "Signaler un contenu", "Confidentialité", "Mentions légales", "Visite à 360°"),
  es: row("Arrastra para mirar alrededor, toca un círculo para avanzar", "Plano", "Estancias", "Cerrar", "Pantalla completa", "Cargando recorrido…",
    "Este recorrido ya no está en línea.", "Se ha eliminado o el enlace no es correcto.",
    "Este enlace ha caducado.", "Pide un enlace nuevo a quien te lo envió.",
    "El enlace está incompleto.", "Ábrelo de nuevo desde el mensaje que recibiste.",
    "Sin conexión.", "Comprueba tu conexión a internet e inténtalo de nuevo.",
    "Vuelve a cargar la página.", "Este navegador no puede mostrar el recorrido.", "Reintentar", "Creado con Floorscape",
    "Las imágenes están cifradas. Solo pueden verlas quienes tengan el enlace.", "Floorscape en el App Store", "Denunciar contenido", "Privacidad", "Aviso legal", "Recorrido de 360°"),
  it: row("Trascina per guardarti intorno, tocca un cerchio per proseguire", "Planimetria", "Locali", "Chiudi", "Schermo intero", "Caricamento del tour…",
    "Questo tour non è più online.", "È stato eliminato oppure il link non è corretto.",
    "Questo link è scaduto.", "Chiedi un nuovo link a chi te lo ha inviato.",
    "Il link è incompleto.", "Aprilo di nuovo dal messaggio che hai ricevuto.",
    "Nessuna connessione.", "Controlla la connessione a internet e riprova.",
    "Ricarica la pagina.", "Questo browser non può mostrare il tour.", "Riprova", "Creato con Floorscape",
    "Le immagini sono crittografate. Può vederle solo chi ha il link.", "Floorscape sull’App Store", "Segnala contenuto", "Privacy", "Note legali", "Tour a 360°"),
  nl: row("Sleep om rond te kijken, tik op een cirkel om verder te gaan", "Plattegrond", "Ruimtes", "Sluiten", "Volledig scherm", "Rondleiding wordt geladen…",
    "Deze rondleiding is niet meer online.", "De rondleiding is verwijderd of de link klopt niet.",
    "Deze link is verlopen.", "Vraag de afzender om een nieuwe link.",
    "De link is onvolledig.", "Open de link opnieuw vanuit het bericht dat je hebt gekregen.",
    "Geen verbinding.", "Controleer je internetverbinding en probeer het opnieuw.",
    "Laad de pagina opnieuw.", "Deze browser kan de rondleiding niet tonen.", "Opnieuw proberen", "Gemaakt met Floorscape",
    "De beelden zijn versleuteld. Alleen mensen met de link kunnen ze zien.", "Floorscape in de App Store", "Inhoud melden", "Privacy", "Colofon", "360°-rondleiding"),
  "pt-BR": row("Arraste para olhar ao redor, toque em um círculo para avançar", "Planta", "Cômodos", "Fechar", "Tela cheia", "Carregando o tour…",
    "Este tour não está mais online.", "Ele foi apagado ou o link está incorreto.",
    "Este link expirou.", "Peça um novo link a quem enviou.",
    "O link está incompleto.", "Abra-o de novo pela mensagem que você recebeu.",
    "Sem conexão.", "Verifique sua internet e tente de novo.",
    "Recarregue a página.", "Este navegador não consegue mostrar o tour.", "Tentar de novo", "Criado com o Floorscape",
    "As imagens são criptografadas. Só quem tem o link pode vê-las.", "Floorscape na App Store", "Denunciar conteúdo", "Privacidade", "Informações legais", "Tour 360°"),
  pl: row("Przeciągnij, aby się rozejrzeć, stuknij okrąg, aby iść dalej", "Plan", "Pomieszczenia", "Zamknij", "Pełny ekran", "Wczytywanie spaceru…",
    "Ten spacer nie jest już dostępny.", "Został usunięty albo link jest nieprawidłowy.",
    "Ten link wygasł.", "Poproś nadawcę o nowy link.",
    "Link jest niepełny.", "Otwórz go ponownie z otrzymanej wiadomości.",
    "Brak połączenia.", "Sprawdź połączenie z internetem i spróbuj ponownie.",
    "Odśwież stronę.", "Ta przeglądarka nie może wyświetlić spaceru.", "Spróbuj ponownie", "Utworzono w Floorscape",
    "Zdjęcia są zaszyfrowane. Widzą je tylko osoby, które mają link.", "Floorscape w App Store", "Zgłoś treść", "Prywatność", "Nota prawna", "Spacer 360°"),
  tr: row("Etrafa bakmak için sürükleyin, ilerlemek için bir daireye dokunun", "Kat planı", "Odalar", "Kapat", "Tam ekran", "Tur yükleniyor…",
    "Bu tur artık çevrimiçi değil.", "Silinmiş veya bağlantı yanlış olabilir.",
    "Bu bağlantının süresi doldu.", "Gönderenden yeni bir bağlantı isteyin.",
    "Bağlantı eksik.", "Aldığınız mesajdan yeniden açın.",
    "Bağlantı yok.", "İnternet bağlantınızı kontrol edip yeniden deneyin.",
    "Lütfen sayfayı yenileyin.", "Bu tarayıcı turu gösteremiyor.", "Yeniden dene", "Floorscape ile oluşturuldu",
    "Görüntüler şifrelidir. Yalnızca bağlantıya sahip olanlar görebilir.", "App Store’da Floorscape", "İçeriği bildir", "Gizlilik", "Yasal bilgiler", "360° tur"),
  ja: row("ドラッグで見回し、円をタップして移動します", "間取り図", "部屋", "閉じる", "全画面", "ツアーを読み込み中…",
    "このツアーは公開されていません。", "削除されたか、リンクが正しくありません。",
    "このリンクは期限切れです。", "送信者に新しいリンクを依頼してください。",
    "リンクが不完全です。", "受け取ったメッセージからもう一度開いてください。",
    "接続できません。", "インターネット接続を確認して、もう一度お試しください。",
    "ページを再読み込みしてください。", "このブラウザではツアーを表示できません。", "再試行", "Floorscapeで作成",
    "画像は暗号化されています。リンクを知っている人だけが見られます。", "App StoreのFloorscape", "内容を報告", "プライバシー", "運営者情報", "360°ツアー"),
  ko: row("드래그해 둘러보고 원을 탭해 이동하세요", "평면도", "방", "닫기", "전체 화면", "투어 불러오는 중…",
    "이 투어는 더 이상 온라인에 없습니다.", "삭제되었거나 링크가 올바르지 않습니다.",
    "이 링크는 만료되었습니다.", "보낸 사람에게 새 링크를 요청하세요.",
    "링크가 완전하지 않습니다.", "받은 메시지에서 다시 여세요.",
    "연결되지 않았습니다.", "인터넷 연결을 확인하고 다시 시도하세요.",
    "페이지를 새로 고치세요.", "이 브라우저에서는 투어를 표시할 수 없습니다.", "다시 시도", "Floorscape로 제작",
    "이미지는 암호화되어 있습니다. 링크가 있는 사람만 볼 수 있습니다.", "App Store의 Floorscape", "콘텐츠 신고", "개인정보 보호", "법적 고지", "360° 투어"),
  "zh-Hans": row("拖动环顾四周，轻点圆圈继续前进", "平面图", "房间", "关闭", "全屏", "正在载入漫游…",
    "此漫游已不在线。", "它已被删除，或链接不正确。",
    "此链接已过期。", "请向发送者索取新链接。",
    "链接不完整。", "请从收到的消息中重新打开。",
    "没有网络连接。", "请检查网络连接后重试。",
    "请重新载入页面。", "此浏览器无法显示漫游。", "重试", "使用 Floorscape 制作",
    "图片已加密，只有拥有链接的人才能查看。", "App Store 上的 Floorscape", "举报内容", "隐私", "法律声明", "360° 漫游"),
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
