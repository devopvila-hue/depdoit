/* Operations · Departify — modo embebido en el Portal.
 *
 * Contrato (lado Portal: apps/portal/src/routes/operations/OperationsWorkspaceHost.tsx
 * y apps/portal/src/app/iframe-theme.ts). Todo viaja por postMessage con origen
 * explícito: nunca "*", nunca por la URL.
 *
 *   Relay → Portal   { type: 'departify:session-request', version: 1 }
 *   Portal → Relay   { type: 'departify:session', version: 1,
 *                      session: { access_token, refresh_token, expires_at, user, organizationId } }
 *   Relay → Portal   { type: 'departify:theme-request', version: 1, source: 'departify-app' }
 *   Portal → Relay   { type: 'departify:theme', version: 1, preference, resolved,
 *                      source: 'departify-portal' }
 *
 * Decisiones de seguridad:
 *   - Solo se aceptan mensajes de `window.parent` y de un origen de la lista
 *     blanca. Fuera de localhost, la lista es solo el Portal de producción.
 *   - La sesión vive SOLO en memoria. No se escribe en localStorage (otro
 *     origen, otra pestaña o un cambio de empresa no deben heredarla) y no se
 *     guarda el refresh_token: el dueño de la sesión es el Portal, y cuando el
 *     token caduca Relay se lo vuelve a pedir.
 *   - La organización activa la fija el Portal; Relay la envía en cada petición
 *     y el servidor la verifica contra la membresía real del usuario.
 *
 * Este fichero no toca el DOM: recibe sus dependencias, así que se prueba con
 * node:test sin navegador.
 */

export const SESSION_MESSAGE = 'departify:session';
export const SESSION_REQUEST = 'departify:session-request';
export const THEME_MESSAGE = 'departify:theme';
export const THEME_REQUEST = 'departify:theme-request';
export const BRIDGE_VERSION = 1;
export const THEME_SOURCE = 'departify-portal';
export const THEME_REQUEST_SOURCE = 'departify-app';

export const PRODUCTION_PORTAL_ORIGIN = 'https://app.departify.app';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Margen para no usar un token a punto de caducar. */
const EXPIRY_SKEW_MS = 30_000;

/** `?embedded=1` y un padre distinto de la propia ventana. */
export function isEmbeddedRequest(search, hasParentFrame) {
  if (!hasParentFrame) return false;
  try {
    return new URLSearchParams(search).get('embedded') === '1';
  } catch {
    return false;
  }
}

/**
 * Orígenes de Portal aceptados.
 *
 * Producción: solo app.departify.app. Si el propio Relay corre en localhost
 * (desarrollo o preview aislado) también se aceptan otros orígenes locales y
 * los que pase `extra` (p. ej. `RELAY_PORTAL_ORIGIN`).
 */
export function allowedPortalOrigins({ hostname, extra = [] } = {}) {
  const origins = new Set([PRODUCTION_PORTAL_ORIGIN]);
  const local = LOCAL_HOSTS.has(String(hostname || '').toLowerCase());
  for (const candidate of extra) {
    const origin = normalizeOrigin(candidate);
    if (!origin) continue;
    if (origin === PRODUCTION_PORTAL_ORIGIN) continue;
    if (local) origins.add(origin);
  }
  return origins;
}

export function normalizeOrigin(value) {
  try {
    const { origin } = new URL(String(value));
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** Valida un `departify:session`. Devuelve una sesión mínima o null. */
export function parseSessionMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.type !== SESSION_MESSAGE || data.version !== BRIDGE_VERSION) return null;
  const session = data.session;
  if (!session || typeof session !== 'object') return null;
  if (typeof session.access_token !== 'string' || session.access_token.length < 20) return null;
  if (typeof session.organizationId !== 'string' || !UUID.test(session.organizationId)) return null;
  const expiresAt = session.expires_at == null ? null : normalizeExpiry(session.expires_at);
  if (session.expires_at != null && expiresAt === null) return null;
  return {
    accessToken: session.access_token,
    expiresAt,
    userId: typeof session.user?.id === 'string' ? session.user.id : null,
    organizationId: session.organizationId.toLowerCase(),
  };
}

/** Supabase entrega segundos; el resto del código usa milisegundos. */
function normalizeExpiry(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1e12 ? number * 1000 : number;
}

/** Valida un `departify:theme`. Devuelve 'light' | 'dark' | null. */
export function parseThemeMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.type !== THEME_MESSAGE || data.version !== BRIDGE_VERSION) return null;
  if (data.source !== THEME_SOURCE) return null;
  return data.resolved === 'light' || data.resolved === 'dark' ? data.resolved : null;
}

/** Presets del portal que Operations pinta con su propio material. */
export const APP_THEME_PRESETS = ['default-black', 'default-white'];
const PORTAL_THEME_PREFERENCES = ['light', 'dark', 'system', 'departify', 'glass', 'glass-white', 'default-black', 'default-white'];

/**
 * Preset del portal en un `departify:theme` válido («default-white»…), o null.
 * Solo se lee si el mensaje entero es válido (mismo contrato que el tema).
 */
export function parseThemePreference(data) {
  if (!parseThemeMessage(data)) return null;
  return PORTAL_THEME_PREFERENCES.includes(data.preference) ? data.preference : null;
}

/** Preset inicial que el Portal pone en la URL (`?themePreference=default-white`). */
export function themePreferenceFromSearch(search) {
  try {
    const value = new URLSearchParams(search).get('themePreference');
    return PORTAL_THEME_PREFERENCES.includes(value) ? value : null;
  } catch {
    return null;
  }
}

/** Tema inicial que el Portal pone en la URL (`?theme=light|dark`). */
export function themeFromSearch(search) {
  try {
    const value = new URLSearchParams(search).get('theme');
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Enlaces profundos: `?project=WEB&view=board&issue=WEB-12`.
 *
 * Es lo que usa el Portal para «Abre este proyecto» o un objeto devuelto por el
 * chat de Operaciones. Solo se aceptan valores con la forma exacta de una clave
 * y una vista conocida; cualquier otra cosa se ignora.
 */
export const DEEP_LINK_VIEWS = ['resumen', 'board', 'list', 'sprint', 'gantt', 'backlog'];
export function readDeepLink(search) {
  const params = new URLSearchParams(search);
  const project = (params.get('project') || '').toUpperCase();
  const view = params.get('view') || '';
  const issue = (params.get('issue') || '').toUpperCase();
  return {
    project: /^[A-Z][A-Z0-9]{1,11}$/.test(project) ? project : null,
    view: DEEP_LINK_VIEWS.includes(view) ? view : null,
    issue: /^[A-Z][A-Z0-9]{1,11}-\d+$/.test(issue) ? issue : null,
  };
}

/**
 * Puente con el Portal.
 *
 * @param {object} deps
 * @param {{addEventListener: Function, setTimeout?: Function, clearTimeout?: Function}} deps.win
 * @param {{postMessage: Function}} deps.parent    ventana padre (el Portal)
 * @param {Set<string>|string[]} deps.origins     orígenes aceptados
 * @param {(theme: 'light'|'dark', preference: string|null) => void} [deps.onTheme]
 * @param {(change: {organizationId: string, previousOrganizationId: string|null}) => void} [deps.onOrganizationChange]
 * @param {() => number} [deps.now]
 * @param {number} [deps.timeoutMs]
 */
export function createEmbeddedBridge({
  win,
  parent,
  origins,
  onTheme = () => {},
  onOrganizationChange = () => {},
  now = Date.now,
  timeoutMs = 8000,
}) {
  const allowed = new Set(origins);
  let session = null;
  let portalOrigin = null;
  let waiters = [];
  const setTimer = win.setTimeout ? win.setTimeout.bind(win) : setTimeout;
  const clearTimer = win.clearTimeout ? win.clearTimeout.bind(win) : clearTimeout;

  const usable = () => session && (session.expiresAt === null || now() < session.expiresAt - EXPIRY_SKEW_MS);

  function post(message) {
    // Antes de oír al Portal solo se sabe que su origen es uno de la lista:
    // se le habla a cada uno, y solo el que de verdad es el padre lo recibe.
    const targets = portalOrigin ? [portalOrigin] : [...allowed];
    for (const origin of targets) {
      try {
        parent.postMessage(message, origin);
      } catch {
        /* origen que no coincide con el padre real: el navegador lo descarta */
      }
    }
  }

  function requestSession() {
    post({ type: SESSION_REQUEST, version: BRIDGE_VERSION });
  }

  function requestTheme() {
    post({ type: THEME_REQUEST, version: BRIDGE_VERSION, source: THEME_REQUEST_SOURCE });
  }

  win.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    if (!allowed.has(event.origin)) return;
    const data = event.data;

    const next = parseSessionMessage(data);
    if (next) {
      portalOrigin = event.origin;
      const previous = session?.organizationId ?? null;
      session = next;
      const pending = waiters;
      waiters = [];
      for (const waiter of pending) waiter.resolve(next.accessToken);
      if (previous && previous !== next.organizationId) {
        onOrganizationChange({ organizationId: next.organizationId, previousOrganizationId: previous });
      }
      return;
    }

    const theme = parseThemeMessage(data);
    if (theme) {
      portalOrigin = portalOrigin ?? event.origin;
      onTheme(theme, parseThemePreference(data));
    }
  });

  return {
    requestSession,
    requestTheme,
    /** Organización activa fijada por el Portal (null hasta recibir sesión). */
    organizationId: () => session?.organizationId ?? null,
    /**
     * Token vigente. Si no lo hay (primer arranque, caducado, cambio de
     * empresa) se lo pide al Portal y espera; si no llega a tiempo, falla con
     * un error explicable en vez de dejar la pantalla en blanco.
     */
    getToken() {
      if (usable()) return Promise.resolve(session.accessToken);
      return new Promise((resolve, reject) => {
        const waiter = { resolve };
        // El primer request puede cruzarse con el arranque del Portal (su listener
        // llega después del launch). Se repite la petición mientras se espera:
        // el mensaje es idempotente y el Portal responde a cada uno.
        const repeats = setTimer(function repeat() { requestSession(); setTimer(repeat, 2000); }, 2000);
        waiter.timer = setTimer(() => {
          clearTimer(repeats);
          waiters = waiters.filter((item) => item !== waiter);
          const error = new Error('El Portal no entregó la sesión de Departify');
          error.status = 401;
          reject(error);
        }, timeoutMs);
        const done = waiter.resolve;
        waiter.resolve = (value) => {
          clearTimer(repeats);
          clearTimer(waiter.timer);
          done(value);
        };
        waiters.push(waiter);
        requestSession();
      });
    },
    /** Descarta el token (p. ej. tras un 401) para forzar una petición nueva. */
    invalidate() {
      if (session) session = { ...session, expiresAt: 0 };
    },
  };
}
