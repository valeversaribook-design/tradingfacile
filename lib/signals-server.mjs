import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { get, put, BlobPreconditionFailedError } from "@vercel/blob";

// Only this server module knows the Blob credential. Never import it in a client component.
export const SIGNALS_BLOB_PATH = "tradingfacile/segnali-operativi-v1.json";
export const SESSION_COOKIE = "luca_signals_session";
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const MAX_REQUEST_BYTES = 512 * 1024;
// Leave room for JSON result metadata below Vercel's 4.5 MB response limit.
const MAX_STORE_BYTES = 3 * 1024 * 1024;
const MAX_RECORDS = 10000;
const EMPTY_ETAG = '"signals-empty-v1"';

class SignalsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "SignalsError";
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new SignalsError(status, code, message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1e9) {
    fail(400, "INVALID_SIGNAL", label + " non valido.");
  }
  return value;
}

function isoDate(value, label) {
  // Saved signals already use ISO UTC. Require an explicit timezone: a server's
  // locale must never change the date/time supplied by the browser.
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) {
    fail(400, "INVALID_SIGNAL", label + " non valida.");
  }
  const components = value.slice(0, 19).split(/[-T:]/).map(Number);
  const calendar = new Date(value.slice(0, 10) + "T00:00:00.000Z");
  if (calendar.getUTCFullYear() !== components[0] ||
      calendar.getUTCMonth() + 1 !== components[1] ||
      calendar.getUTCDate() !== components[2] || components[3] > 23 ||
      components[4] > 59 || components[5] > 59) {
    fail(400, "INVALID_SIGNAL", label + " non valida.");
  }
  return new Date(value).toISOString();
}

export function normalizeSignal(value) {
  if (!isObject(value)) fail(400, "INVALID_SIGNAL", "Formato del segnale non valido.");
  const side = String(value.side || "").toLowerCase();
  if (side !== "buy" && side !== "sell") fail(400, "INVALID_SIGNAL", "Indica BUY oppure SELL.");
  if (typeof value.text !== "string" || !value.text.trim() || value.text.length > 12000) {
    fail(400, "INVALID_SIGNAL", "Il testo del segnale è vuoto o troppo lungo.");
  }
  const text = value.text.trim();
  const start = isoDate(value.start, "Data di inizio");
  const end = value.end === null || value.end === undefined || value.end === ""
    ? null : isoDate(value.end, "Data di chiusura");
  if (end && end <= start) fail(400, "INVALID_SIGNAL", "La chiusura deve essere successiva all'inizio.");
  const entryMin = positiveNumber(value.entryMin, "Entry minima");
  const entryMax = positiveNumber(value.entryMax, "Entry massima");
  if (entryMax < entryMin) fail(400, "INVALID_SIGNAL", "Il range Entry non è valido.");
  const sl = value.sl === null || value.sl === undefined ? null : positiveNumber(value.sl, "Stop loss");
  if (!Array.isArray(value.tps) || value.tps.length > 32) {
    fail(400, "INVALID_SIGNAL", "Elenco take profit non valido.");
  }
  const tps = value.tps.map(n => positiveNumber(n, "Take profit"));

  // A local id, wording/emoji and a later closing date do not identify a new
  // signal. Identical signals from different devices map to the same record.
  const identity = JSON.stringify(["XAUUSD", side, start, entryMin, entryMax, sl, tps]);
  const id = "sig_" + createHash("sha256").update(identity).digest("hex");
  return { id, text, start, end, side, entryMin, entryMax, sl, tps };
}

function emptyStore() {
  return { schemaVersion: 1, revision: 0, updatedAt: null, signals: [], tombstones: [] };
}

function checkedStore(value) {
  if (!isObject(value) || value.schemaVersion !== 1 ||
      !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      !Array.isArray(value.signals) || !Array.isArray(value.tombstones) ||
      value.signals.length + value.tombstones.length > MAX_RECORDS ||
      (value.updatedAt !== null && (typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))))) {
    fail(503, "STORE_INVALID", "L'archivio dei segnali non è leggibile. Non è stato sovrascritto.");
  }
  const ids = new Set();
  try {
    for (const signal of value.signals) {
      const normalized = normalizeSignal(signal);
      if (normalized.id !== signal.id || !Number.isSafeInteger(signal.version) ||
          signal.version < 1 || ids.has(signal.id)) throw new Error("Invalid record");
      ids.add(signal.id);
    }
    for (const tombstone of value.tombstones) {
      if (!isObject(tombstone) || !/^sig_[a-f0-9]{64}$/.test(tombstone.id) ||
          !Number.isSafeInteger(tombstone.version) || tombstone.version < 2 ||
          typeof tombstone.deletedAt !== "string" ||
          !Number.isFinite(Date.parse(tombstone.deletedAt)) || ids.has(tombstone.id)) {
        throw new Error("Invalid tombstone");
      }
      ids.add(tombstone.id);
    }
  } catch {
    fail(503, "STORE_INVALID", "L'archivio contiene dati non validi. Non è stato sovrascritto.");
  }
  return value;
}

function publicSnapshot(store) {
  return {
    ok: true,
    authenticated: true,
    revision: store.revision,
    updatedAt: store.updatedAt,
    signals: store.signals.map(signal => ({
      ...normalizeSignal(signal), version: signal.version
    })).sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id))
  };
}

async function readLimited(stream, maxBytes, code, status) {
  if (!stream) fail(status, code, "Contenuto mancante.");
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        fail(status, code, "Contenuto troppo grande. Dividi l'importazione in gruppi più piccoli.");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

function resultCounts() {
  return { created: 0, duplicates: 0, deleted: 0, conflicts: 0, invalid: 0, details: [] };
}

function applyCommand(store, command, timestamp) {
  const next = structuredClone(store);
  const records = new Map(next.signals.map(s => [s.id, s]));
  const deleted = new Map(next.tombstones.map(s => [s.id, s]));
  const result = resultCounts();
  let changed = false;

  function insert(signal, index, importing) {
    const detail = (code, message) => result.details.push({ index, id: signal.id, code, message });
    if (deleted.has(signal.id)) {
      if (!importing) fail(409, "DELETED_SIGNAL", "Questo segnale è già stato eliminato. L'importazione non lo può ripristinare.");
      result.deleted++;
      detail("DELETED_SIGNAL", "Già eliminato nel cloud: non ripristinato.");
      return;
    }
    const current = records.get(signal.id);
    if (current) {
      if (current.end !== signal.end) {
        if (!importing) fail(409, "SIGNAL_CONFLICT", "Il segnale esiste già con una chiusura diversa. Sincronizza e controlla il segnale salvato.");
        result.conflicts++;
        detail("SIGNAL_CONFLICT", "Chiusura diversa: conservata la versione già presente nel cloud.");
      } else {
        result.duplicates++;
        detail("DUPLICATE", "Segnale già presente: nessun duplicato aggiunto.");
      }
      return;
    }
    records.set(signal.id, { ...signal, version: 1 });
    result.created++;
    changed = true;
  }

  if (command.action === "create") {
    insert(command.signal, 0, false);
  } else if (command.action === "import") {
    for (let i = 0; i < command.signals.length; i++) {
      const item = command.signals[i];
      if (item.invalid) {
        result.invalid++;
        result.details.push({ index: i, code: "INVALID_SIGNAL", message: item.message });
      } else insert(item.signal, i, true);
    }
  } else {
    const current = records.get(command.id);
    if (deleted.has(command.id)) {
      if (command.action === "delete") {
        result.duplicates++;
        return { store, result, changed: false };
      }
      fail(409, "DELETED_SIGNAL", "Il segnale è stato eliminato da un altro dispositivo.");
    }
    if (!current) fail(404, "SIGNAL_NOT_FOUND", "Segnale non trovato. Sincronizza l'elenco.");
    // A response lost after a successful close can safely be retried.
    if (command.action === "close" && current.end === command.end) {
      result.duplicates++;
      return { store, result, changed: false };
    }
    if (current.version !== command.expectedVersion) {
      fail(409, "STALE_SIGNAL", "Il segnale è cambiato su un altro dispositivo. Sincronizza e controlla prima di riprovare.");
    }
    if (command.action === "close") {
      if (current.end !== null) fail(409, "SIGNAL_CONFLICT", "Questo segnale è già chiuso con un altro orario.");
      if (command.end <= current.start) fail(400, "INVALID_SIGNAL", "La chiusura deve essere successiva all'inizio.");
      records.set(command.id, { ...current, end: command.end, version: current.version + 1 });
    } else {
      records.delete(command.id);
      // Keep the fingerprint forever; otherwise an old browser could recreate
      // a deleted signal when importing its local copy.
      deleted.set(command.id, { id: command.id, version: current.version + 1, deletedAt: timestamp });
      result.deleted++;
    }
    changed = true;
  }

  if (!changed) return { store, result, changed: false };
  if (records.size + deleted.size > MAX_RECORDS) {
    fail(422, "STORE_LIMIT", "Archivio pieno: il salvataggio non è stato eseguito.");
  }
  next.signals = Array.from(records.values());
  next.tombstones = Array.from(deleted.values());
  next.revision++;
  next.updatedAt = timestamp;
  return { store: next, result, changed: true };
}

function parseCommand(body) {
  if (!isObject(body)) fail(400, "INVALID_REQUEST", "Richiesta non valida.");
  if (body.action === "create") return { action: "create", signal: normalizeSignal(body.signal) };
  if (body.action === "import") {
    if (!Array.isArray(body.signals) || !body.signals.length || body.signals.length > 500) {
      fail(400, "INVALID_REQUEST", "Importa da 1 a 500 segnali per richiesta.");
    }
    return {
      action: "import",
      signals: body.signals.map(signal => {
        try { return { signal: normalizeSignal(signal) }; }
        catch (error) { return { invalid: true, message: error.message }; }
      })
    };
  }
  if (body.action !== "close" && body.action !== "delete") fail(400, "INVALID_REQUEST", "Azione non supportata.");
  if (typeof body.id !== "string" || !/^sig_[a-f0-9]{64}$/.test(body.id) ||
      !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) {
    fail(400, "INVALID_REQUEST", "Manca la versione del segnale. Sincronizza prima di riprovare.");
  }
  return {
    action: body.action, id: body.id, expectedVersion: body.expectedVersion,
    ...(body.action === "close" ? { end: isoDate(body.end, "Data di chiusura") } : {})
  };
}

function safeEqual(a, b) {
  const first = createHash("sha256").update(a).digest();
  const second = createHash("sha256").update(b).digest();
  return timingSafeEqual(first, second);
}

function sessionKey(config) {
  return createHmac("sha256", config.token).update("luca-signals-session-v1\0" + config.password).digest();
}

function signSession(config, now) {
  const payload = Buffer.from(JSON.stringify({
    v: 1, exp: Math.floor(now / 1000) + SESSION_SECONDS, nonce: randomBytes(16).toString("hex")
  })).toString("base64url");
  return payload + "." + createHmac("sha256", sessionKey(config)).update(payload).digest("base64url");
}

function validSession(request, config, now) {
  const rawCookie = request.headers.get("cookie") || "";
  const cookie = rawCookie.split(";").map(s => s.trim()).find(s => s.startsWith(SESSION_COOKIE + "="));
  if (!cookie) return false;
  const value = cookie.slice(SESSION_COOKIE.length + 1);
  if (value.length > 1024) return false;
  const parts = value.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return false;
  const signature = createHmac("sha256", sessionKey(config)).update(parts[0]).digest("base64url");
  if (!safeEqual(parts[1], signature)) return false;
  try {
    const data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return data.v === 1 && Number.isSafeInteger(data.exp) &&
      data.exp > Math.floor(now / 1000) &&
      data.exp <= Math.floor(now / 1000) + SESSION_SECONDS + 300;
  } catch { return false; }
}

function cookieHeader(request, value, maxAge, config = {}) {
  const secure = new URL(request.url).protocol === "https:" || config.production;
  return SESSION_COOKIE + "=" + value + "; Path=/api/signals; HttpOnly; SameSite=Strict; Max-Age=" + maxAge +
    (secure ? "; Secure" : "");
}

function response(data, status = 200, extraHeaders = {}) {
  return new Response(status === 304 ? null : JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store, max-age=0",
      "Vercel-CDN-Cache-Control": "no-store",
      "CDN-Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Vary": "Cookie",
      ...extraHeaders
    }
  });
}

export function createSignalsService({
  blob = { get, put },
  env = () => process.env,
  now = () => Date.now(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  // This limit is per server process, deliberately not a pretend distributed lock.
  // Persistent data concurrency is handled by Blob's atomic ifMatch, below.
  const loginAttempts = new Map();

  function config() {
    const values = env();
    if (!values.SIGNALS_SYNC_PASSWORD || !values.BLOB_READ_WRITE_TOKEN) {
      fail(503, "SYNC_NOT_CONFIGURED", "Sincronizzazione non configurata: controlla SIGNALS_SYNC_PASSWORD e BLOB_READ_WRITE_TOKEN su Vercel.");
    }
    return {
      password: values.SIGNALS_SYNC_PASSWORD,
      token: values.BLOB_READ_WRITE_TOKEN,
      production: values.NODE_ENV === "production"
    };
  }

  function remainingTimeout(deadline) {
    const remaining = deadline - now();
    if (remaining <= 0) fail(409, "SYNC_BUSY", "Il salvataggio richiede più tempo. Sincronizza prima di riprovare.");
    return Math.min(12000, remaining);
  }

  async function readStore(settings, etag, deadline = now() + 12000) {
    const data = await blob.get(SIGNALS_BLOB_PATH, {
      access: "private", token: settings.token, useCache: false,
headers: { "Accept-Encoding": "identity" },
      ...(etag && etag !== EMPTY_ETAG ? { ifNoneMatch: etag } : {}),
      abortSignal: AbortSignal.timeout(remainingTimeout(deadline))
    });
    if (data === null) return { store: emptyStore(), etag: null, notModified: etag === EMPTY_ETAG };
    if (data.statusCode === 304) return { notModified: true, etag: data.blob.etag };
    if (data.statusCode !== 200 || !data.blob || typeof data.blob.etag !== "string" || !data.blob.etag) {
      fail(503, "STORE_INVALID", "Risposta archivio non valida. Nessun dato è stato sovrascritto.");
    }
    if (data.blob.size > MAX_STORE_BYTES) fail(503, "STORE_LIMIT", "L'archivio è troppo grande per questa versione.");
    const raw = await readLimited(data.stream, MAX_STORE_BYTES, "STORE_LIMIT", 503);
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { fail(503, "STORE_INVALID", "L'archivio non contiene JSON valido. Nessun dato è stato sovrascritto."); }
    return { store: checkedStore(parsed), etag: data.blob.etag };
  }

  async function mutate(command, settings) {
    const deadline = now() + 23000;
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await readStore(settings, undefined, deadline);
      const change = applyCommand(current.store, command, new Date(now()).toISOString());
      if (!change.changed) return { ...change, etag: current.etag || EMPTY_ETAG };
      const content = JSON.stringify(change.store);
      if (Buffer.byteLength(content) > MAX_STORE_BYTES) fail(422, "STORE_LIMIT", "Archivio pieno: salvataggio non eseguito.");
      try {
        const written = await blob.put(SIGNALS_BLOB_PATH, content, {
          access: "private",
          token: settings.token,
          addRandomSuffix: false,
          contentType: "application/json",
          cacheControlMaxAge: 60,
          allowOverwrite: Boolean(current.etag),
          ...(current.etag ? { ifMatch: current.etag } : {}),
          abortSignal: AbortSignal.timeout(remainingTimeout(deadline))
        });
        return { ...change, etag: written.etag };
      } catch (error) {
        let raced = error instanceof BlobPreconditionFailedError || error?.name === "BlobPreconditionFailedError";
        if (!current.etag) {
          // Two instances can both observe a missing archive. Neither may
          // unconditionally overwrite the first successful creator.
          const afterCreate = await readStore(settings, undefined, deadline);
          raced = Boolean(afterCreate.etag);
        }
        if (!raced) throw error;
        if (attempt === 7 || now() >= deadline) break;
        await wait(20 + Math.floor(Math.random() * 60));
      }
    }
    fail(409, "SYNC_BUSY", "Un altro dispositivo sta salvando. Sincronizza e riprova: nessuna modifica altrui è stata sovrascritta.");
  }

  function requireSameOrigin(request) {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin ||
        request.headers.get("sec-fetch-site") === "cross-site") {
      fail(403, "ORIGIN_NOT_ALLOWED", "Richiesta non autorizzata da questo sito.");
    }
    if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
      fail(415, "JSON_REQUIRED", "La richiesta deve contenere JSON.");
    }
  }

  async function login(request, body, settings) {
    const attemptTime = now();
    if (loginAttempts.size > 2000) {
      for (const [key, value] of loginAttempts) if (value.until <= attemptTime) loginAttempts.delete(key);
    }
    const ip = (request.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim().slice(0, 128);
    const key = createHmac("sha256", settings.token).update(ip).digest("hex");
    const recent = loginAttempts.get(key);
    const entry = recent && recent.until > attemptTime ? recent : { count: 0, until: attemptTime + 600000 };
    if (entry.count >= 10) {
      return response({ ok: false, code: "LOGIN_RATE_LIMIT", error: "Troppi tentativi. Attendi qualche minuto prima di riprovare." }, 429, {
        "Retry-After": String(Math.max(1, Math.ceil((entry.until - attemptTime) / 1000)))
      });
    }
    entry.count++;
    if (loginAttempts.size < 5000 || loginAttempts.has(key)) loginAttempts.set(key, entry);
    if (typeof body.password !== "string" || body.password.length > 1024 || !safeEqual(body.password, settings.password)) {
      await wait(300);
      fail(401, "INVALID_PASSWORD", "Password non corretta.");
    }
    loginAttempts.delete(key);
    return response({ ok: true, authenticated: true }, 200, {
      "Set-Cookie": cookieHeader(request, signSession(settings, attemptTime), SESSION_SECONDS, settings)
    });
  }

  async function handle(request) {
    try {
      if (request.method === "GET") {
        const settings = config();
        if (!validSession(request, settings, now())) fail(401, "UNAUTHORIZED", "Inserisci la password per sincronizzare i segnali.");
        const requestedEtag = request.headers.get("if-none-match");
        const etag = requestedEtag && /^"[^"\x00-\x20]{1,180}"$/.test(requestedEtag) ? requestedEtag : undefined;
        const current = await readStore(settings, etag);
        if (current.notModified) return response(null, 304, { ETag: current.etag || EMPTY_ETAG });
        return response(publicSnapshot(current.store), 200, { ETag: current.etag || EMPTY_ETAG });
      }
      if (request.method !== "POST") return response({ ok: false, error: "Metodo non consentito.", code: "METHOD_NOT_ALLOWED" }, 405, { Allow: "GET, POST" });
      requireSameOrigin(request);
      const length = Number(request.headers.get("content-length"));
      if (length > MAX_REQUEST_BYTES) fail(413, "BODY_TOO_LARGE", "Richiesta troppo grande. Importa meno segnali per volta.");
      const raw = await readLimited(request.body, MAX_REQUEST_BYTES, "BODY_TOO_LARGE", 413);
      let body;
      try { body = JSON.parse(raw); }
      catch { fail(400, "INVALID_JSON", "Richiesta JSON non valida."); }
      if (!isObject(body)) fail(400, "INVALID_REQUEST", "Richiesta non valida.");
      if (body.action === "logout") {
        return response({ ok: true, authenticated: false }, 200, {
          "Set-Cookie": cookieHeader(request, "", 0, { production: env().NODE_ENV === "production" })
        });
      }
      const settings = config();
      if (body.action === "login") return await login(request, body, settings);
      if (!validSession(request, settings, now())) fail(401, "UNAUTHORIZED", "Sessione scaduta. Inserisci di nuovo la password.");
      const command = parseCommand(body);
      const saved = await mutate(command, settings);
      return response({ ...publicSnapshot(saved.store), result: saved.result }, 200, { ETag: saved.etag });
    } catch (error) {
      if (error instanceof SignalsError) return response({ ok: false, code: error.code, error: error.message }, error.status);
      // Do not expose Blob URLs, credentials or SDK diagnostics in a browser.
      return response({
        ok: false, code: "SYNC_UNAVAILABLE",
        error: "Archivio temporaneamente non disponibile. Il salvataggio non è confermato; aggiorna l'elenco prima di riprovare. I dati già presenti non sono stati cancellati."
      }, 503);
    }
  }

  return { handle };
}
