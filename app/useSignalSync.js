"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// The legacy archive is deliberately never replaced by a cloud snapshot.
const LOCAL_KEY = "luca-trading-signal-rules:v1";
const BACKUP_KEY = "luca-trading-signal-rules:before-cloud:v1";
const CACHE_KEY = "luca-trading-signal-sync:session:v1";
const LINKED_KEY = "luca-trading-signal-sync:linked:v1";
const ENDPOINT = "/api/signals";
const POLL_MS = 15_000;

function visibleSignals(signals) {
  return signals.filter(r => r && typeof r === "object" && typeof r.id === "string"
    && ["buy", "sell"].includes(r.side) && Number.isFinite(Date.parse(r.start))
    && Number.isFinite(Number(r.entryMin)) && Number.isFinite(Number(r.entryMax)));
}

function readLocalArchive() {
  const raw = window.localStorage.getItem(LOCAL_KEY);
  const signals = JSON.parse(raw || "[]");
  if (!Array.isArray(signals)) throw new Error("L'archivio locale non è un elenco di segnali.");
  return { raw: raw || "[]", signals };
}

function validSnapshot(data) {
  return data?.ok === true && Number.isSafeInteger(data.revision) && data.revision >= 0
    && Array.isArray(data.signals) && visibleSignals(data.signals).length === data.signals.length
    && data.signals.every(r => Number.isSafeInteger(r.version) && r.version > 0)
    && new Set(data.signals.map(r => r.id)).size === data.signals.length;
}

async function apiRequest(body, controller, etag = "") {
  let timedOut = false;
  const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, 28_000);
  try {
    const response = await fetch(ENDPOINT, {
      method: body ? "POST" : "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(!body && etag ? { "If-None-Match": etag } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (response.status === 304) return { unchanged: true, etag: response.headers.get("ETag") || etag };
    let data;
    try { data = await response.json(); }
    catch { throw new Error("Il server non ha restituito dati validi. Riprova la sincronizzazione."); }
    if (!response.ok || data?.ok !== true) {
      const error = new Error(data?.error || "Sincronizzazione non riuscita. Riprova.");
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }
    return { data, etag: response.headers.get("ETag") || "" };
  } catch (error) {
    if (timedOut) {
      const timeout = new Error(body
        ? "Il server non ha confermato la modifica in tempo. Sincronizza prima di riprovare: la richiesta potrebbe essere già stata salvata."
        : "Il server non risponde. L'ultima copia disponibile è rimasta visibile.");
      timeout.code = "TIMEOUT";
      throw timeout;
    }
    if (error.name === "TypeError") {
      throw new Error("Connessione non disponibile. Nessuna conferma ricevuta: sincronizza prima di riprovare. I dati e il testo inserito sono conservati.");
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

export default function useSignalSync() {
  const [signalRules, setSignalRules] = useState([]);
  const [source, setSource] = useState("none");
  const [localSignals, setLocalSignals] = useState([]);
  const [authenticated, setAuthenticated] = useState(false);
  const [cloudLoaded, setCloudLoaded] = useState(false);
  const [phase, setPhase] = useState("checking");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastSynced, setLastSynced] = useState(null);
  const [syncError, setSyncError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [localWarning, setLocalWarning] = useState("");

  const mounted = useRef(false);
  const epoch = useRef(0);
  const mutationBusy = useRef(false);
  const auth = useRef(false);
  const loaded = useRef(false);
  const ready = useRef(false);
  const revision = useRef(-1);
  const etag = useRef("");
  const errors = useRef(0);
  const activeRead = useRef(null);
  const controllers = useRef(new Set());
  const localArchive = useRef({ raw: "[]", signals: [] });
  const linked = useRef(false);
  const refreshRef = useRef(null);

  const setAuth = useCallback(value => { auth.current = value; setAuthenticated(value); }, []);

  const applySnapshot = useCallback((data, responseEtag) => {
    if (!validSnapshot(data)) throw new Error("Archivio cloud non valido. I segnali visibili non sono stati sostituiti.");
    // A slow request must never undo a newer response from the same session.
    if (data.revision < revision.current) return;
    revision.current = data.revision;
    etag.current = responseEtag || "";
    loaded.current = true;
    setCloudLoaded(true);
    setSignalRules(data.signals);
    setSource("cloud");
    linked.current = true;
    try { window.localStorage.setItem(LINKED_KEY, "1"); } catch { /* optional mode marker */ }
    try { window.sessionStorage.setItem(CACHE_KEY, JSON.stringify(data)); }
    catch { /* Cloud persistence does not depend on browser cache availability. */ }
  }, []);

  const refresh = useCallback(async () => {
    if (!mounted.current || mutationBusy.current) return false;
    if (activeRead.current) return activeRead.current.promise;
    const currentEpoch = epoch.current;
    const controller = new AbortController();
    const task = { controller, promise: null };
    controllers.current.add(controller);
    setRefreshing(true);
    task.promise = (async () => {
      try {
        const response = await apiRequest(null, controller, etag.current);
        if (!mounted.current || currentEpoch !== epoch.current || controller.signal.aborted) return false;
        if (!response.unchanged) applySnapshot(response.data, response.etag);
        else if (!loaded.current) throw new Error("È necessario rileggere l'archivio cloud.");
        setAuth(true);
        ready.current = true;
        errors.current = 0;
        setPhase("ready");
        setSyncError("");
        setLastSynced(new Date());
        return true;
      } catch (error) {
        if (!mounted.current || currentEpoch !== epoch.current || (controller.signal.aborted && error.code !== "TIMEOUT")) return false;
        ready.current = false;
        if (error.status === 401) {
          setAuth(false);
          setPhase("locked");
          setSyncError("");
          etag.current = "";
        } else {
          errors.current += 1;
          setPhase("error");
          setSyncError(error.message);
        }
        return false;
      } finally {
        controllers.current.delete(controller);
        if (activeRead.current === task) {
          activeRead.current = null;
          if (mounted.current && currentEpoch === epoch.current) setRefreshing(false);
        }
      }
    })();
    activeRead.current = task;
    return task.promise;
  }, [applySnapshot, setAuth]);
  refreshRef.current = refresh;

  const cancelRead = useCallback(() => {
    activeRead.current?.controller.abort();
    activeRead.current = null;
    setRefreshing(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    try {
      localArchive.current = readLocalArchive();
      linked.current = window.localStorage.getItem(LINKED_KEY) === "1";
      setLocalSignals(localArchive.current.signals);
      if (!linked.current) {
        setSignalRules(visibleSignals(localArchive.current.signals));
        setSource("local");
      }
    } catch {
      setLocalWarning("Non riesco a leggere l'archivio locale. Il suo contenuto non è stato modificato; usa Esporta backup locale per conservarlo.");
    }
    try {
      const cached = JSON.parse(window.sessionStorage.getItem(CACHE_KEY) || "null");
      if (validSnapshot(cached)) {
        setSignalRules(cached.signals);
        setSource("cache");
        linked.current = true;
      }
    } catch { /* A damaged cache is never uploaded. */ }
    refreshRef.current();
    let timer;
    let stopped = false;
    const schedule = () => {
      timer = window.setTimeout(async () => {
        if (document.visibilityState !== "hidden" && (auth.current || errors.current > 0)) await refreshRef.current();
        if (!stopped) schedule();
      }, Math.min(POLL_MS * (2 ** Math.min(errors.current, 3)), 120_000));
    };
    schedule();
    const wake = () => { if (document.visibilityState !== "hidden") refreshRef.current(); };
    const storage = event => {
      if (event.key !== LOCAL_KEY) return;
      try {
        localArchive.current = readLocalArchive();
        setLocalSignals(localArchive.current.signals);
        if (!loaded.current && !linked.current) setSignalRules(visibleSignals(localArchive.current.signals));
      } catch { setLocalWarning("L'archivio locale è cambiato ma non è leggibile. Nessun dato cloud è stato sostituito."); }
    };
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    window.addEventListener("storage", storage);
    document.addEventListener("visibilitychange", wake);
    return () => {
      mounted.current = false;
      epoch.current += 1;
      stopped = true;
      window.clearTimeout(timer);
      controllers.current.forEach(controller => controller.abort());
      controllers.current.clear();
      activeRead.current = null;
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("storage", storage);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);

  const login = useCallback(async password => {
    if (mutationBusy.current) return false;
    mutationBusy.current = true;
    cancelRead();
    const currentEpoch = ++epoch.current;
    const controller = new AbortController();
    controllers.current.add(controller);
    setBusy(true);
    setActionError("");
    setSyncError("");
    setNotice("");
    setPhase("checking");
    ready.current = false;
    let success = false;
    try {
      await apiRequest({ action: "login", password }, controller);
      if (!mounted.current || currentEpoch !== epoch.current) return false;
      setAuth(true);
      revision.current = -1;
      etag.current = "";
      success = true;
    } catch (error) {
      if (mounted.current && currentEpoch === epoch.current) {
        setAuth(false);
        setPhase("locked");
        setActionError(error.message);
      }
    } finally {
      mutationBusy.current = false;
      controllers.current.delete(controller);
      if (mounted.current && currentEpoch === epoch.current) setBusy(false);
    }
    if (success) return refreshRef.current();
    return false;
  }, [cancelRead, setAuth]);

  const logout = useCallback(async () => {
    if (mutationBusy.current) return;
    mutationBusy.current = true;
    cancelRead();
    const currentEpoch = ++epoch.current;
    const controller = new AbortController();
    controllers.current.add(controller);
    setBusy(true);
    setActionError("");
    try {
      await apiRequest({ action: "logout" }, controller);
      if (!mounted.current || currentEpoch !== epoch.current) return;
      setAuth(false);
      ready.current = false;
      loaded.current = false;
      errors.current = 0;
      revision.current = -1;
      etag.current = "";
      setCloudLoaded(false);
      setLastSynced(null);
      setPhase("locked");
      setNotice("");
      setSyncError("");
      // Legacy copies stay available for import, not as active cloud records.
      // In particular, logout must not reactivate a cloud-deleted signal.
      setSignalRules([]);
      setSource("none");
      try { window.sessionStorage.removeItem(CACHE_KEY); } catch { /* optional cache */ }
    } catch (error) {
      if (mounted.current && currentEpoch === epoch.current) setActionError("Disconnessione non confermata. " + error.message);
    } finally {
      mutationBusy.current = false;
      controllers.current.delete(controller);
      if (mounted.current && currentEpoch === epoch.current) setBusy(false);
    }
  }, [cancelRead, setAuth]);

  const runMutation = useCallback(async (operation, successMessage) => {
    if (mutationBusy.current) return false;
    if (!auth.current || !loaded.current || !ready.current) {
      setActionError("Accedi e completa la sincronizzazione prima di modificare i segnali.");
      return false;
    }
    mutationBusy.current = true;
    cancelRead();
    const currentEpoch = epoch.current;
    setBusy(true);
    setActionError("");
    setNotice("");
    let failure;
    let result;
    const send = async body => {
      const controller = new AbortController();
      controllers.current.add(controller);
      try {
        const response = await apiRequest(body, controller);
        if (!mounted.current || currentEpoch !== epoch.current) throw new Error("Richiesta interrotta.");
        applySnapshot(response.data, response.etag);
        setLastSynced(new Date());
        return response.data.result || {};
      } finally { controllers.current.delete(controller); }
    };
    try {
      result = await operation(send);
      if (mounted.current && currentEpoch === epoch.current) {
        setNotice(successMessage(result));
        setPhase("ready");
        setSyncError("");
        ready.current = true;
        errors.current = 0;
      }
    } catch (error) {
      failure = error;
      if (mounted.current && currentEpoch === epoch.current) {
        setActionError(error.message);
        if (error.status === 401) { setAuth(false); setPhase("locked"); ready.current = false; }
        else if (!error.status || error.status >= 500) { setPhase("error"); ready.current = false; }
      }
    } finally {
      mutationBusy.current = false;
      if (mounted.current && currentEpoch === epoch.current) setBusy(false);
    }
    // Fetch the current record after conflicts or uncertain network outcomes.
    // Never retry an entire stale client snapshot as a write.
    if (failure && failure.status !== 401 && mounted.current && currentEpoch === epoch.current) await refreshRef.current();
    return !failure;
  }, [applySnapshot, cancelRead, setAuth]);

  const createSignal = useCallback(signal => runMutation(
    send => send({ action: "create", signal }),
    result => result.duplicates ? "Il segnale era già presente: nessun duplicato creato." : "Segnale salvato nel cloud."
  ), [runMutation]);
  const closeSignal = useCallback((rule, end) => runMutation(
    send => send({ action: "close", id: rule.id, expectedVersion: rule.version, end }),
    () => "Chiusura salvata nel cloud."
  ), [runMutation]);
  const deleteSignal = useCallback(rule => runMutation(
    send => send({ action: "delete", id: rule.id, expectedVersion: rule.version }),
    () => "Segnale eliminato da tutti i dispositivi collegati."
  ), [runMutation]);

  const importLocalSignals = useCallback(() => runMutation(async send => {
    let archive;
    try { archive = readLocalArchive(); }
    catch { throw new Error("Impossibile leggere i segnali locali: l'archivio è rimasto intatto."); }
    // A separate safety copy plus the original key survive migration and logout.
    try {
      if (!window.localStorage.getItem(BACKUP_KEY)) window.localStorage.setItem(BACKUP_KEY, archive.raw);
    } catch { throw new Error("Non riesco a creare il backup locale. Esporta il backup e libera spazio nel browser prima di importare."); }
    localArchive.current = archive;
    setLocalSignals(archive.signals);
    const totals = { created: 0, duplicates: 0, deleted: 0, conflicts: 0, invalid: 0, details: [] };
    const encoder = new TextEncoder();
    let batch = [];
    let indexes = [];
    let bytes = 64;
    const flush = async () => {
      if (!batch.length) return;
      const result = await send({ action: "import", signals: batch });
      for (const name of ["created", "duplicates", "deleted", "conflicts", "invalid"]) totals[name] += Number(result[name] || 0);
      totals.details.push(...(result.details || []).map(detail => ({ ...detail, index: indexes[detail.index] })));
      batch = [];
      indexes = [];
      bytes = 64;
    };
    try {
      for (let index = 0; index < archive.signals.length; index++) {
        const signal = archive.signals[index];
        const size = encoder.encode(JSON.stringify(signal)).byteLength + 1;
        if (size > 450 * 1024) {
          totals.invalid++;
          totals.details.push({ index, code: "INVALID_SIGNAL", message: "Testo troppo grande: il segnale resta nel backup locale." });
          continue;
        }
        if (batch.length >= 100 || bytes + size > 450 * 1024) await flush();
        batch.push(signal);
        indexes.push(index);
        bytes += size;
      }
      await flush();
    } catch (error) {
      error.message = `Importazione interrotta: ${totals.created} segnali già aggiunti. Puoi riprovare senza duplicarli; la copia locale è intatta. ${error.message}`;
      throw error;
    }
    return totals;
  }, totals => {
    const summary = `Importazione completata: ${totals.created} aggiunti, ${totals.duplicates} già presenti, ${totals.deleted} già eliminati, ${totals.conflicts} in conflitto, ${totals.invalid} non validi. L'archivio locale originale è conservato.`;
    const problems = totals.details.filter(d => !["DUPLICATE", "DELETED_SIGNAL"].includes(d.code)).slice(0, 5);
    return summary + (problems.length ? " Dettagli: " + problems.map(d => `segnale ${d.index + 1}: ${d.message}`).join("; ") : "");
  }), [runMutation]);

  const exportLocalBackup = useCallback(() => {
    try {
      const raw = window.localStorage.getItem(LOCAL_KEY) || "[]";
      const url = URL.createObjectURL(new Blob([raw], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "luca_segnali_locali_backup.json";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch { setActionError("Il browser non consente di esportare il backup locale."); }
  }, []);

  return {
    signalRules, source, localSignals, authenticated, cloudLoaded, phase, busy, refreshing,
    lastSynced, syncError, actionError, notice, localWarning,
    canWrite: authenticated && cloudLoaded && phase === "ready" && !busy,
    login, logout, refresh, createSignal, closeSignal, deleteSignal, importLocalSignals, exportLocalBackup
  };
}
