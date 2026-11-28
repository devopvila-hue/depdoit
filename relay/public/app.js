/* Operations · Departify — frontend local. Sin CDN, sin build, sin red: todo
   contra el servidor local. Interfaz en español, inglés, rumano y húngaro. */

import * as Ops from './ops.js';
import * as Embedded from './embedded.js';

const LANG_STORAGE_KEY = 'relay.lang';
const THEME_STORAGE_KEY = 'relay.theme';

/**
 * Ruta en la que vive Operations dentro de este origen.
 *
 * Vacía cuando se sirve en la raíz (`/`), y algo como `/relay` cuando se
 * monta en un subdirectorio: entonces la API cuelga de `/relay/api` y los
 * ficheros estáticos de `/relay/...`, sin pisar lo que ya haya en la raíz.
 * Se deduce de la URL del propio documento, así que no hay que configurarlo.
 */
const API_BASE = (() => {
  const path = new URL('.', document.baseURI).pathname;
  return path === '/' ? '' : path.replace(/\/+$/, '');
})();

/**
 * Modo embebido: Relay dentro del Portal de Departify (`?embedded=1`).
 *
 * El Portal es dueño de la sesión, de la empresa activa, del idioma y del tema.
 * Aquí Relay solo los recibe por postMessage (ver embedded.js). Fuera del
 * Portal (standalone) nada de esto se activa y todo funciona como siempre.
 */
const EMBEDDED = Embedded.isEmbeddedRequest(window.location.search, window.parent !== window);
const PORTAL_ORIGINS = Embedded.allowedPortalOrigins({
  hostname: window.location.hostname,
  extra: [window.RELAY_PORTAL_ORIGIN, new URLSearchParams(window.location.search).get('portalOrigin')].filter(Boolean),
});
let embeddedBridge = null;
if (EMBEDDED) {
  document.documentElement.dataset.embedded = '1';
  embeddedBridge = Embedded.createEmbeddedBridge({
    win: window,
    parent: window.parent,
    origins: PORTAL_ORIGINS,
    onTheme: (theme, preference) => applyTheme(theme, preference),
    onOrganizationChange: () => {
      // Otra empresa: nada de lo cargado le pertenece. Se descarta y se recarga.
      Object.assign(state, { projects: [], projectKey: null, board: null, issues: [], sprints: [], users: [], activeSprintId: null, search: '' });
      refreshProjects().catch((error) => flash(error.message));
    },
  });
}

const state = {
  lang: 'es',
  projects: [],
  projectKey: null,
  view: 'resumen',
  board: null,
  issues: [],
  sprints: [],
  users: [],
  activeSprintId: null,
  search: '',
  filters: { status: '', type: '', assignee: '' },
  draggedKey: null,
  meta: null,
};

const I18N = window.RELAY_I18N ?? {};
const LANGS = window.RELAY_LANGS ?? [{ code: 'es', label: 'Español', short: 'ES' }];

function t(key, vars) {
  const dict = I18N[state.lang] ?? I18N.es ?? {};
  let text = dict[key] ?? I18N.es?.[key] ?? key;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}

const statusLabel = (status) => t(`status.${status}`);
const typeLabel = (type) => t(`type.${type}`);
const priorityLabel = (priority) => t(`priority.${priority}`);
const sprintStateLabel = (stateName) => t(`sprintState.${stateName}`);
const langShort = (code) => LANGS.find((lang) => lang.code === code)?.short ?? String(code ?? '').toUpperCase();

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function api(path, { method = 'GET', body, retried = false } = {}) {
  const init = { method, headers: {} };
  const token = EMBEDDED ? await embeddedBridge.getToken() : await getAuthToken();
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (EMBEDDED) {
    const organizationId = embeddedBridge.organizationId();
    if (organizationId) init.headers['x-relay-organization'] = organizationId;
  }
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res = await fetch(API_BASE + path, init);
  if (EMBEDDED && res.status === 401 && !retried) {
    // Token caducado o rechazado: se le pide uno nuevo al Portal, una sola vez.
    embeddedBridge.invalidate();
    return api(path, { method, body, retried: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.includes('/api/meta') && !EMBEDDED) askToken();
    const error = new Error(data.error || `Error ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

/* ── acceso: sesión de Supabase compartida o token propio ─── */

/**
 * La app de tareas (tasks.departify.app) guarda su sesión de Supabase en
 * `localStorage['depdoit:session']`. Si Operations se sirve en el mismo origen,
 * lee esa misma sesión: mismo login, mismas invitaciones, sin duplicar nada.
 * El formato es idéntico al suyo (access_token, refresh_token, expires_at, user).
 */
const SESSION_KEY = 'depdoit:session';
const TOKEN_STORAGE_KEY = 'relay.token';

function readSharedSession() {
  try {
    const session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (!session?.access_token) return null;
    if (session.expires_at && Date.now() > session.expires_at - 30000) return { ...session, expired: true };
    return session;
  } catch {
    return null;
  }
}

function writeSharedSession(session) {
  try {
    if (!session) localStorage.removeItem(SESSION_KEY);
    else localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* sin almacenamiento: la sesión dura lo que la pestaña */
  }
}

/** Refresca el token con el mismo endpoint que usa la app de tareas. */
async function refreshSharedSession(session) {
  const config = window.RELAY_CONFIG || {};
  if (!config.supabaseUrl || !session.refresh_token) return null;
  try {
    const res = await fetch(`${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: config.supabaseAnonKey, 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refresh_token }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const next = {
      ...session,
      access_token: data.access_token ?? session.access_token,
      refresh_token: data.refresh_token ?? session.refresh_token,
      expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    };
    writeSharedSession(next);
    return next;
  } catch {
    return null;
  }
}

function getRelayToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function setRelayToken(value) {
  try {
    if (value) localStorage.setItem(TOKEN_STORAGE_KEY, value);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    /* sin almacenamiento: el token dura lo que la sesión */
  }
}

/** Token para la API: primero la sesión compartida, si no, el token propio. */
async function getAuthToken() {
  const session = readSharedSession();
  if (session) {
    if (!session.expired) return session.access_token;
    const refreshed = await refreshSharedSession(session);
    return refreshed?.access_token ?? session.access_token;
  }
  return getRelayToken();
}

/**
 * Carga la configuración de Supabase. Si Operations vive en el mismo origen que la
 * app de tareas, reutiliza su `/config.js` en lugar de duplicar claves.
 *
 * Se prueba primero el config de la propia ruta de Operations y después el de la
 * raíz del origen (que es el de la app de tareas), para que funcione tanto
 * servido en la raíz como montado en un subdirectorio.
 */
async function loadConfig() {
  if (window.RELAY_CONFIG) return window.RELAY_CONFIG;
  if (window.DEPDOIT_CONFIG) {
    window.RELAY_CONFIG = {
      supabaseUrl: window.DEPDOIT_CONFIG.supabaseUrl || '',
      supabaseAnonKey: window.DEPDOIT_CONFIG.supabaseAnonKey || '',
    };
    return window.RELAY_CONFIG;
  }
  const sources = [...new Set([`${API_BASE}/config.js`, '/config.js'])];
  for (const source of sources) {
    await new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = source;
      script.onload = resolve;
      script.onerror = resolve;
      document.head.appendChild(script);
    });
    if (window.DEPDOIT_CONFIG) break;
  }
  window.RELAY_CONFIG = {
    supabaseUrl: window.DEPDOIT_CONFIG?.supabaseUrl || '',
    supabaseAnonKey: window.DEPDOIT_CONFIG?.supabaseAnonKey || '',
  };
  return window.RELAY_CONFIG;
}

function askToken() {
  const modal = $('modal');
  modal.innerHTML = `
    <h3>${escapeHtml(t('auth.title'))}</h3>
    <p style="color:var(--ink-2);font-size:13px;margin:0 0 6px">${escapeHtml(t('auth.hint'))}</p>
    <form id="modal-form">
      <label>${escapeHtml(t('auth.token'))}</label>
      <input name="token" type="password" autocomplete="off" />
      <div class="actions">
        <button type="submit" class="btn btn--primary">${escapeHtml(t('action.save'))}</button>
      </div>
    </form>`;
  $('modal-backdrop').hidden = false;
  $('modal-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = modal.querySelector('input[name=token]').value.trim();
    setRelayToken(value);
    closeModal();
    try {
      await refreshProjects();
    } catch (error) {
      flash(error.message);
    }
  });
  modal.querySelector('input[name=token]')?.focus();
}

let flashTimer = null;
function flash(message, ok = false) {
  const node = $('flash');
  node.textContent = message;
  node.className = ok ? 'flash ok' : 'flash';
  node.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    node.hidden = true;
  }, 3600);
}

function initials(name) {
  return String(name || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0] || '')
    .join('')
    .toUpperCase();
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' });
}

/* ── datos ───────────────────────────────────────────────── */

async function refreshProjects() {
  state.projects = await api('/api/projects');
  const select = $('project-select');
  select.innerHTML = state.projects
    .map((project) => `<option value="${escapeHtml(project.key)}">${escapeHtml(project.key)} · ${escapeHtml(project.name)}</option>`)
    .join('');

  if (!state.projects.length) {
    state.projectKey = null;
    $('view-root').innerHTML = `
      <div class="empty"><p>${escapeHtml(t('empty.noProjects'))}</p><p>${escapeHtml(t('empty.noProjectsHint'))}</p></div>`;
    renderSidebar();
    return;
  }
  if (!state.projectKey || !state.projects.some((project) => project.key === state.projectKey)) {
    // Por defecto, el proyecto con más trabajo abierto: es el que tiene sentido
    // al abrir la consola, no uno vacío.
    const busiest = [...state.projects].sort((a, b) => (b.openCount ?? 0) - (a.openCount ?? 0))[0];
    state.projectKey = busiest.key;
  }
  select.value = state.projectKey;
  await refreshProjectData();
}

async function refreshProjectData() {
  if (!state.projectKey) return;
  const key = encodeURIComponent(state.projectKey);
  const [board, issues, sprints, users] = await Promise.all([
    api(`/api/board?project=${key}`),
    api(`/api/issues?project=${key}&limit=500`),
    api(`/api/sprints?project=${key}`),
    api('/api/users'),
  ]);
  state.board = board;
  state.issues = issues;
  state.sprints = sprints;
  state.users = users;
  if (state.activeSprintId && !sprints.some((sprint) => sprint.id === state.activeSprintId)) {
    state.activeSprintId = null;
  }
  render();
}

function filteredIssues() {
  const needle = state.search.trim().toLowerCase();
  return state.issues.filter((issue) => {
    if (state.filters.status && issue.status !== state.filters.status) return false;
    if (state.filters.type && issue.type !== state.filters.type) return false;
    if (state.filters.assignee && issue.assignee?.id !== Number(state.filters.assignee)) return false;
    if (!needle) return true;
    return (
      issue.key.toLowerCase().includes(needle) ||
      issue.summary.toLowerCase().includes(needle) ||
      (issue.description || '').toLowerCase().includes(needle)
    );
  });
}

/* ── render ──────────────────────────────────────────────── */

function render() {
  renderSidebar();
  const root = $('view-root');
  if (!state.projectKey) return;
  if (state.view === 'resumen') renderResumen(root);
  else if (state.view === 'board') renderBoard(root);
  else if (state.view === 'list') renderList(root);
  else if (state.view === 'sprint') renderSprint(root);
  else if (state.view === 'gantt') renderGantt(root);
  else renderBacklog(root);
}

/* ── operations: resumen ─────────────────────────────────────
   La vista que se lee de un vistazo en una revisión de operaciones:
   cifras de cabecera, salud del sprint, señales y el panel de análisis con IA.
   ─────────────────────────────────────────────────────────── */

const POINTS_BY_TYPE = { epic: 8, story: 5, task: 3, bug: 3 };
const STATUS_COLOR = {
  todo: 'var(--ink-3)',
  in_progress: 'var(--lime)',
  in_review: 'var(--cyan)',
  blocked: 'var(--rose)',
  done: 'var(--green)',
};

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Adapta una incidencia de Operations al formato que entiende el motor de KPIs. */
function toOpsIssue(issue) {
  const created = (issue.createdAt || '').slice(0, 10);
  const closed = issue.status === 'done';
  return {
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    priority: issue.priority,
    type: issue.type,
    points: POINTS_BY_TYPE[issue.type] ?? 3,
    labels: issue.labels ?? [],
    assignee: issue.assignee?.id ?? null,
    assigneeName: issue.assignee?.displayName ?? null,
    sprint: issue.sprint?.id ?? null,
    sprintName: issue.sprint?.name ?? null,
    createdAt: created,
    startAt: issue.startDate ?? null,
    dueAt: issue.dueDate ?? null,
    resolvedAt: closed ? (issue.updatedAt || '').slice(0, 10) : null,
    ageDays: created ? Ops.daysBetween(created, today()) : 0,
  };
}

/** Adapta un sprint de Operations (fechas ISO) al formato del motor de KPIs. */
function toOpsSprint(sprint) {
  if (!sprint) return null;
  const start = (sprint.startDate || '').slice(0, 10);
  const end = (sprint.endDate || '').slice(0, 10);
  return {
    ...sprint,
    start,
    end,
    daysLeft: end ? Ops.daysBetween(today(), end) : 0,
    totalDays: start && end ? Math.max(1, Ops.daysBetween(start, end) + 1) : 1,
  };
}

/** Barras de throughput: abiertas (cian) y cerradas (lima) por día. */
function sparkBars(series) {
  const w = 320;
  const h = 104;
  const pad = 8;
  const labelRoom = 14;
  const max = Math.max(1, ...series.map((d) => Math.max(d.closed, d.opened)));
  const step = (w - pad * 2) / series.length;
  const bars = series
    .map((day, index) => {
      const x = pad + index * step;
      const openedH = (day.opened / max) * (h - pad - labelRoom);
      const closedH = (day.closed / max) * (h - pad - labelRoom);
      return (
        `<rect class="spark-bar" x="${x.toFixed(1)}" y="${(h - pad - labelRoom - openedH).toFixed(1)}" width="${(step - 3).toFixed(1)}" height="${openedH.toFixed(1)}" rx="1.5"></rect>` +
        `<rect class="spark-bar is-lime" x="${x.toFixed(1)}" y="${(h - pad - labelRoom - closedH).toFixed(1)}" width="${(step - 3).toFixed(1)}" height="${closedH.toFixed(1)}" rx="1.5"></rect>`
      );
    })
    .join('');
  const labels = series
    .map((day, index) => {
      if (index % 3 !== 0) return '';
      const x = pad + index * step;
      return `<text class="spark-axis" x="${x.toFixed(1)}" y="${h - 2}">${day.date.slice(8)}</text>`;
    })
    .join('');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Throughput">${bars}${labels}</svg>`;
}

/** Línea de burndown: ideal (línea discontinua) frente a real (lima). */
function sparkBurndown(series) {
  const w = 320;
  const h = 96;
  const pad = 8;
  if (!series.length) return '';
  const max = Math.max(1, ...series.map((d) => Math.max(d.remaining, d.ideal)));
  const step = (w - pad * 2) / Math.max(1, series.length - 1);
  const point = (d, key) => {
    const x = pad + d.day * step;
    const y = h - pad - (d[key] / max) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  };
  const real = series.map((d) => point(d, 'remaining')).join(' ');
  const ideal = series.map((d) => point(d, 'ideal')).join(' ');
  const area = `${pad},${h - pad} ${real} ${(pad + (series.length - 1) * step).toFixed(1)},${h - pad}`;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Burndown">
    <polygon class="spark-area" points="${area}"></polygon>
    <polyline class="spark-line" points="${ideal}" style="stroke:var(--ink-3);stroke-dasharray:3 3;opacity:.55"></polyline>
    <polyline class="spark-line" points="${real}"></polyline>
  </svg>`;
}

function kpiCard({ label, value, foot, tone = '', footTone = '' }) {
  return `<div class="kpi ${tone}">
    <span class="kpi-label">${escapeHtml(label)}</span>
    <span class="kpi-value">${escapeHtml(String(value))}</span>
    ${foot ? `<span class="kpi-foot ${footTone}">${escapeHtml(foot)}</span>` : ''}
  </div>`;
}

function renderResumen(root) {
  const day = today();
  const issues = state.issues.map(toOpsIssue);
  const sprint = toOpsSprint(
    state.board?.activeSprint || state.sprints.find((item) => item.state === 'active') || state.sprints[0]
  );
  const summary = Ops.computeSummary(issues, { today: day, sprint });
  const signals = Ops.operationSignals(issues, { today: day, sprint });
  const aging = Ops.agingBuckets(issues, day);
  const load = Ops.loadByPerson(
    issues,
    state.users.map((user) => ({ id: user.id, name: user.displayName, capacity: 8 })),
    sprint?.id
  );
  const throughput = Ops.throughputSeries(issues, day, 14);
  const burn = Ops.burndown(sprint, issues, day);
  const risk = summary.risk;
  const verdictLabel = {
    healthy: t('ops.verdict.healthy'),
    watch: t('ops.verdict.watch'),
    elevated: t('ops.verdict.elevated'),
    critical: t('ops.verdict.critical'),
  }[risk.level];

  const statusBars = Object.entries(Ops.statusCounts(issues))
    .filter(([, count]) => count > 0)
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count);
  const maxStatus = Math.max(1, ...statusBars.map((s) => s.count));

  const maxLoad = Math.max(1, ...load.map((person) => Math.max(person.points, person.capacity)));

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1 class="view-title">${escapeHtml(t('ops.title'))}</h1>
        <p class="view-sub">${escapeHtml(state.board?.project?.name || state.projectKey || '')} · ${escapeHtml(day)}</p>
      </div>
      <div class="view-head-actions">
        <button class="btn btn--ghost btn-sm" id="btn-ai-summary">${escapeHtml(t('ops.analyze'))}</button>
        <button class="btn btn--primary btn-sm" id="btn-resumen-issue">${escapeHtml(t('action.newIssue'))}</button>
      </div>
    </div>

    <div class="kpi-strip">
      ${kpiCard({ label: t('ops.kpi.open'), value: summary.open, foot: `${summary.critical} ${t('ops.kpi.critical')}`, tone: 'kpi--accent' })}
      ${kpiCard({ label: t('ops.kpi.inProgress'), value: summary.inProgress, foot: t('ops.kpi.inProgressFoot'), tone: 'kpi--info' })}
      ${kpiCard({ label: t('ops.kpi.blocked'), value: summary.blocked, foot: t('ops.kpi.blockedFoot'), tone: summary.blocked ? 'kpi--danger' : '' })}
      ${kpiCard({ label: t('ops.kpi.overdue'), value: summary.overdue, foot: t('ops.kpi.overdueFoot'), tone: summary.overdue ? 'kpi--danger' : '', footTone: summary.overdue ? 'is-danger' : '' })}
      ${kpiCard({ label: t('ops.kpi.cycle'), value: `${summary.cycleDays}d`, foot: t('ops.kpi.cycleFoot'), tone: 'kpi--success' })}
      ${kpiCard({ label: t('ops.kpi.throughput'), value: summary.throughput, foot: t('ops.kpi.throughputFoot'), tone: 'kpi--success', footTone: 'is-success' })}
    </div>

    <div class="ops-grid">
      <section class="panel ops-col-8">
        <h3>${escapeHtml(t('ops.sprintHealth'))}
          <span class="panel-note"><span class="verdict ${risk.level}">${escapeHtml(verdictLabel)}</span></span>
        </h3>
        ${sprint ? sparkBurndown(burn) : `<p class="empty">${escapeHtml(t('ops.noSprint'))}</p>`}
        <div class="stat-row"><span>${escapeHtml(t('ops.remaining'))}</span><strong>${risk.remainingPoints} pts</strong></div>
        <div class="stat-row"><span>${escapeHtml(t('ops.daysLeft'))}</span><strong>${risk.daysLeft} ${escapeHtml(t('ops.days'))}</strong></div>
        <div class="stat-row"><span>${escapeHtml(t('ops.velocity'))}</span><strong>${risk.velocity} pts/${escapeHtml(t('ops.day'))}</strong></div>
        <div class="stat-row"><span>${escapeHtml(t('ops.sprint'))}</span><strong>${escapeHtml(sprint?.name || '—')}</strong></div>
      </section>

      <section class="ai-panel ops-col-4">
        <div class="ai-head">
          <span class="ai-mark">IA</span>
          <span class="ai-title">${escapeHtml(t('ops.aiTitle'))}</span>
          <span class="ai-state" id="ai-state">${escapeHtml(state.meta?.ai?.available ? t('ops.aiReady') : t('ops.aiOffline'))}</span>
        </div>
        <p class="ai-summary${state.meta?.ai?.available ? ' is-pending' : ''}" id="ai-summary">${escapeHtml(t('ops.aiHint'))}</p>
        ${
          signals.length
            ? `<div class="ai-langs" style="flex-direction:column;align-items:stretch;gap:6px">
                ${signals
                  .slice(0, 3)
                  .map(
                    (signal) => `<span class="signal severity-${escapeHtml(signal.severity)} kind-${escapeHtml(signal.kind)}" style="border:0;padding:4px 0">
                      <span class="signal-mark"></span>
                      <span class="signal-title" style="font-size:12px">${escapeHtml(signal.title)}</span>
                    </span>`
                  )
                  .join('')}
              </div>`
            : ''
        }
      </section>

      <section class="panel ops-col-8">
        <h3>${escapeHtml(t('ops.throughputTitle'))}
          <span class="panel-note">${escapeHtml(t('ops.lastDays', { days: 14 }))}</span>
        </h3>
        ${sparkBars(throughput)}
        <div class="spark-legend">
          <span><i style="background:var(--cyan)"></i>${escapeHtml(t('ops.opened'))}</span>
          <span><i style="background:var(--lime)"></i>${escapeHtml(t('ops.closed'))}</span>
        </div>
      </section>

      <section class="panel ops-col-4">
        <h3>${escapeHtml(t('ops.byStatus'))}</h3>
        <div class="dist">
          ${statusBars
            .map(
              (item) => `
            <div class="dist-row">
              <span class="dist-dot" style="background:${STATUS_COLOR[item.status]}"></span>
              <span class="dist-name">${escapeHtml(statusLabel(item.status))}</span>
              <span class="dist-track"><span class="dist-fill" style="width:${Math.round((item.count / maxStatus) * 100)}%;background:${STATUS_COLOR[item.status]}"></span></span>
              <span class="dist-num">${item.count}</span>
            </div>`
            )
            .join('')}
        </div>
      </section>

      <section class="panel ops-col-6">
        <h3>${escapeHtml(t('ops.load'))}</h3>
        <div>
          ${load
            .filter((person) => person.assigned > 0)
            .map(
              (person) => `
            <div class="bar-row">
              <span title="${escapeHtml(person.name)}">${escapeHtml(person.name)}</span>
              <span class="bar-track"><span class="bar-fill ${person.overloaded ? 'is-rose' : person.ratio > 80 ? 'is-amber' : 'is-lime'}" style="width:${Math.min(100, Math.round((person.points / maxLoad) * 100))}%"></span></span>
              <span class="bar-value">${person.points}/${person.capacity}</span>
            </div>`
            )
            .join('') || `<p class="empty">${escapeHtml(t('ops.noLoad'))}</p>`}
        </div>
      </section>

      <section class="panel ops-col-6">
        <h3>${escapeHtml(t('ops.aging'))}</h3>
        <div>
          ${aging
            .map(
              (bucket) => `
            <div class="bar-row">
              <span>${escapeHtml(bucket.label)}</span>
              <span class="bar-track"><span class="bar-fill ${bucket.max <= 2 ? 'is-lime' : bucket.max <= 7 ? 'is-amber' : 'is-rose'}" style="width:${Math.round((bucket.count / Math.max(1, summary.open)) * 100)}%"></span></span>
              <span class="bar-value">${bucket.count}</span>
            </div>`
            )
            .join('')}
        </div>
      </section>

      <section class="panel ops-col-12">
        <h3>${escapeHtml(t('ops.signals'))}
          <span class="panel-note">${escapeHtml(t('ops.signalsFoot'))}</span>
        </h3>
        ${
          signals.length
            ? signals
                .map(
                  (signal) => `
          <div class="signal severity-${escapeHtml(signal.severity)} kind-${escapeHtml(signal.kind)}" data-signal="${escapeHtml(signal.id)}" data-issues="${escapeHtml((signal.issueIds || []).join(','))}">
            <span class="signal-mark"></span>
            <span>
              <span class="signal-title">${escapeHtml(signal.title)}</span>
              <span class="signal-meta">${escapeHtml((signal.issueIds || []).join(' · '))}</span>
            </span>
          </div>`
                )
                .join('')
            : `<p class="empty">${escapeHtml(t('ops.noSignals'))}</p>`
        }
      </section>
    </div>`;

  for (const signal of root.querySelectorAll('.signal[data-issues]')) {
    const first = (signal.dataset.issues || '').split(',')[0];
    if (!first) return;
    signal.addEventListener('click', () => openIssue(first));
  }

  const summaryButton = $('btn-ai-summary');
  if (summaryButton) {
    summaryButton.addEventListener('click', () => requestAiSummary(summaryButton));
  }
  const newIssue = $('btn-resumen-issue');
  if (newIssue) newIssue.addEventListener('click', () => openIssue(null));
}

/**
 * Pide al modelo un resumen ejecutivo del estado actual.
 *
 * Los ids de destino se pueden cambiar para pintar la respuesta en otro panel.
 */
async function requestAiSummary(button, { targetId = 'ai-summary', stateId = 'ai-state' } = {}) {
  const target = $(targetId);
  const stateLabel = $(stateId);
  if (!target) return;
  target.classList.add('is-pending');
  target.textContent = t('ops.aiWorking');
  if (stateLabel) stateLabel.textContent = t('ops.aiWorking');
  button.disabled = true;
  try {
    const data = await api('/api/summary', {
      method: 'POST',
      body: { projectKey: state.projectKey, lang: state.lang },
    });
    target.classList.remove('is-pending');
    target.textContent = data.summary || t('ops.aiEmpty');
    if (stateLabel) stateLabel.textContent = data.provider || t('ops.aiReady');
  } catch (error) {
    target.classList.remove('is-pending');
    target.textContent = error.message;
    if (stateLabel) stateLabel.textContent = t('ops.aiOffline');
  } finally {
    button.disabled = false;
  }
}

function renderSidebar() {
  const sprintList = $('sprint-list');
  sprintList.innerHTML = '';
  if (!state.sprints.length) {
    sprintList.innerHTML = `<p class="empty" style="padding:8px 0;font-size:12px">${escapeHtml(t('sprint.none'))}</p>`;
  }
  for (const sprint of state.sprints) {
    const node = el('div', 'sprint-item' + (state.activeSprintId === sprint.id ? ' is-active' : ''));
    node.innerHTML = `
      <span class="sprint-dot ${sprint.state}"></span>
      <span>${escapeHtml(sprint.name)}</span>
      <span class="sprint-count">${sprint.issueCount ?? 0}</span>`;
    node.addEventListener('click', () => {
      state.activeSprintId = state.activeSprintId === sprint.id ? null : sprint.id;
      state.view = 'sprint';
      syncViewButtons();
      render();
    });
    sprintList.appendChild(node);
  }

  const userList = $('user-list');
  userList.innerHTML = '';
  for (const user of state.users) {
    const chip = el('div', 'user-chip');
    chip.innerHTML = `<span class="avatar">${escapeHtml(initials(user.displayName))}</span>${escapeHtml(user.displayName)}`;
    userList.appendChild(chip);
  }
}

function syncViewButtons() {
  for (const button of document.querySelectorAll('.navitem')) {
    button.classList.toggle('navitem--active', button.dataset.view === state.view);
  }
}

function issueCard(issue) {
  const card = el('div', 'card issue-card');
  card.draggable = true;
  card.dataset.key = issue.key;
  const labels = issue.labels.map((label) => `<span class="label-chip">${escapeHtml(label)}</span>`).join('');
  const avatar = issue.assignee
    ? `<span class="avatar" title="${escapeHtml(issue.assignee.displayName)}">${escapeHtml(initials(issue.assignee.displayName))}</span>`
    : '';
  card.innerHTML = `
    <div class="card-key">${escapeHtml(issue.key)}</div>
    <div class="card-summary">${escapeHtml(issue.summary)}</div>
    <div class="card-meta">
      <span class="tag type-${escapeHtml(issue.type)}">${escapeHtml(typeLabel(issue.type))}</span>
      <span class="prio prio-${escapeHtml(issue.priority)}">${escapeHtml(priorityLabel(issue.priority))}</span>
      ${labels}
      ${avatar}
    </div>`;

  card.addEventListener('click', () => openIssue(issue.key));
  card.addEventListener('dragstart', (event) => {
    state.draggedKey = issue.key;
    card.classList.add('is-dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', issue.key);
  });
  card.addEventListener('dragend', () => {
    card.classList.remove('is-dragging');
    state.draggedKey = null;
  });
  return card;
}

function renderBoard(root) {
  const board = state.board;
  const visible = new Set(filteredIssues().map((issue) => issue.key));
  const sprint = board.activeSprint;

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1 class="view-title">${escapeHtml(board.project.name)}</h1>
        <p class="view-sub">${escapeHtml(board.project.key)} · ${escapeHtml(board.project.description || '')}</p>
      </div>
      <div class="view-head-actions">
        <button class="btn btn--ghost btn-sm" id="btn-legend">${escapeHtml(t('board.columns'))}</button>
        <button class="btn btn--primary btn-sm" id="btn-add-board-issue">${escapeHtml(t('action.newIssue'))}</button>
      </div>
    </div>`;

  const columns = el('div', 'board');
  for (const column of board.columns) {
    const node = el('div', 'column');
    node.dataset.status = column.status;
    const issues = column.issues.filter((issue) => visible.has(issue.key));
    node.innerHTML = `
      <div class="column-head">
        <span class="column-title">${escapeHtml(statusLabel(column.status))}</span>
        <span class="column-count">${issues.length}</span>
      </div>
      <div class="column-body"></div>`;
    const body = node.querySelector('.column-body');
    for (const issue of issues) body.appendChild(issueCard(issue));

    node.addEventListener('dragover', (event) => {
      event.preventDefault();
      node.classList.add('is-drop-target');
    });
    node.addEventListener('dragleave', () => node.classList.remove('is-drop-target'));
    node.addEventListener('drop', async (event) => {
      event.preventDefault();
      node.classList.remove('is-drop-target');
      const key = event.dataTransfer.getData('text/plain') || state.draggedKey;
      if (!key) return;
      await moveIssue(key, column.status);
    });

    columns.appendChild(node);
  }
  root.appendChild(columns);

  if (sprint) {
    const banner = el('div', 'view-sub');
    banner.style.margin = '14px 0 0';
    banner.textContent = `${t('board.activeSprint')}: ${sprint.name} · ${formatDate(sprint.endDate)}`;
    root.appendChild(banner);
  }

  $('btn-add-board-issue').addEventListener('click', () => openIssue(null));
  $('btn-legend').addEventListener('click', () => flash(t('board.dragHint'), true));
}

async function moveIssue(key, status) {
  try {
    await api(`/api/issues/${encodeURIComponent(key)}`, { method: 'PATCH', body: { status } });
    flash(t('flash.moved', { key, status: statusLabel(status) }), true);
    await refreshProjectData();
  } catch (error) {
    flash(error.message);
  }
}

function renderList(root) {
  const issues = filteredIssues();
  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1 class="view-title">${escapeHtml(t('list.title'))}</h1>
        <p class="view-sub">${escapeHtml(t('list.results', { count: issues.length }))}</p>
      </div>
      <div class="view-head-actions">
        <select id="f-status" style="width:auto"></select>
        <select id="f-type" style="width:auto"></select>
        <select id="f-assignee" style="width:auto"></select>
        <button class="btn btn--primary btn-sm" id="btn-add-list-issue">${escapeHtml(t('action.newIssue'))}</button>
      </div>
    </div>`;

  const statusSel = $('f-status');
  statusSel.innerHTML = `<option value="">${escapeHtml(t('list.allStatuses'))}</option>` + (state.meta?.statuses ?? [])
    .map((status) => `<option value="${status}">${escapeHtml(statusLabel(status))}</option>`)
    .join('');
  const typeSel = $('f-type');
  typeSel.innerHTML = `<option value="">${escapeHtml(t('list.allTypes'))}</option>` + (state.meta?.types ?? [])
    .map((type) => `<option value="${type}">${escapeHtml(typeLabel(type))}</option>`)
    .join('');
  const assigneeSel = $('f-assignee');
  assigneeSel.innerHTML = `<option value="">${escapeHtml(t('list.allAssignees'))}</option>`;
  for (const user of state.users) {
    assigneeSel.insertAdjacentHTML('beforeend', `<option value="${user.id}">${escapeHtml(user.displayName)}</option>`);
  }
  statusSel.value = state.filters.status;
  typeSel.value = state.filters.type;
  assigneeSel.value = state.filters.assignee;

  const onFilter = () => {
    state.filters.status = statusSel.value;
    state.filters.type = typeSel.value;
    state.filters.assignee = assigneeSel.value;
    render();
  };
  statusSel.addEventListener('change', onFilter);
  typeSel.addEventListener('change', onFilter);
  assigneeSel.addEventListener('change', onFilter);

  const rows = issues
    .map((issue) => {
      const overdue = issue.dueDate && issue.dueDate.slice(0, 10) < today();
      return `
      <tr data-key="${escapeHtml(issue.key)}">
        <td class="cell-key">${escapeHtml(issue.key)}</td>
        <td class="cell-summary">
          <span class="tag type-${escapeHtml(issue.type)}">${escapeHtml(typeLabel(issue.type))}</span>
          ${escapeHtml(issue.summary)}
          ${(issue.labels || []).length ? ` <span class="label-chip">${escapeHtml(issue.labels.join(' · '))}</span>` : ''}
        </td>
        <td><span class="status-pill ${escapeHtml(issue.status)}">${escapeHtml(statusLabel(issue.status))}</span></td>
        <td class="prio prio-${escapeHtml(issue.priority)}">${escapeHtml(priorityLabel(issue.priority))}</td>
        <td><span class="cell-assignee">${
          issue.assignee
            ? `<span class="avatar">${escapeHtml(initials(issue.assignee.displayName))}</span>${escapeHtml(issue.assignee.displayName)}`
            : `<span style="color:var(--ink-3)">${escapeHtml(t('none.assignee'))}</span>`
        }</span></td>
        <td>${escapeHtml(issue.sprint?.name || t('none.sprint'))}</td>
        <td class="cell-date ${overdue ? 'is-overdue' : ''}">${escapeHtml(issue.dueDate ? issue.dueDate.slice(0, 10) : '—')}</td>
      </tr>`;
    })
    .join('');

  const open = issues.filter((issue) => issue.status !== 'done');
  const blocked = open.filter((issue) => issue.status === 'blocked');
  const overdue = open.filter((issue) => issue.dueDate && issue.dueDate.slice(0, 10) < today());
  const strip = `
    <div class="kpi-strip">
      ${kpiCard({ label: t('ops.kpi.open'), value: open.length, tone: 'kpi--accent' })}
      ${kpiCard({ label: t('ops.kpi.blocked'), value: blocked.length, tone: blocked.length ? 'kpi--danger' : '' })}
      ${kpiCard({ label: t('ops.kpi.overdue'), value: overdue.length, tone: overdue.length ? 'kpi--danger' : '', footTone: overdue.length ? 'is-danger' : '' })}
      ${kpiCard({ label: t('ops.kpi.done'), value: issues.length - open.length, tone: 'kpi--success' })}
    </div>`;

  const wrap = el('div', 'table-wrap');
  wrap.innerHTML = `
    <table>
      <thead><tr>
        <th>${escapeHtml(t('table.key'))}</th>
        <th>${escapeHtml(t('table.summary'))}</th>
        <th>${escapeHtml(t('table.status'))}</th>
        <th>${escapeHtml(t('table.priority'))}</th>
        <th>${escapeHtml(t('table.assignee'))}</th>
        <th>${escapeHtml(t('table.sprint'))}</th>
        <th>${escapeHtml(t('table.due'))}</th>
      </tr></thead>
      <tbody>${rows || `<tr><td colspan="7" class="empty">${escapeHtml(t('list.empty'))}</td></tr>`}</tbody>
    </table>`;
  root.insertAdjacentHTML('beforeend', strip);
  for (const row of wrap.querySelectorAll('tbody tr[data-key]')) {
    row.addEventListener('click', () => openIssue(row.dataset.key));
  }
  root.appendChild(wrap);
  $('btn-add-list-issue').addEventListener('click', () => openIssue(null));
}

function renderSprint(root) {
  const sprint = state.sprints.find((item) => item.id === state.activeSprintId) || state.sprints[0] || null;
  if (!sprint) {
    root.innerHTML = `<div class="empty"><p>${escapeHtml(t('sprint.none'))}</p></div>`;
    return;
  }
  const sprintIssues = state.issues.filter((issue) => issue.sprint?.id === sprint.id);
  const done = sprintIssues.filter((issue) => issue.status === 'done').length;
  const pct = sprintIssues.length ? Math.round((done / sprintIssues.length) * 100) : 0;

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1 class="view-title">${escapeHtml(sprint.name)}</h1>
        <p class="view-sub">${escapeHtml(sprintStateLabel(sprint.state))} · ${escapeHtml(t('sprint.dates', { start: formatDate(sprint.startDate), end: formatDate(sprint.endDate) }))}</p>
      </div>
      <div class="view-head-actions" id="sprint-actions"></div>
    </div>
    <div class="sprint-grid">
      <div class="panel">
        <h3>${escapeHtml(t('sprint.progress'))}</h3>
        <div id="sprint-issues"></div>
      </div>
      <div>
        <div class="panel">
          <h3>${escapeHtml(t('sprint.progress'))}</h3>
          <div class="progress"><span style="width:${pct}%"></span></div>
          <div class="stat-row"><span>${escapeHtml(t('sprint.completed'))}</span><strong>${done}</strong></div>
          <div class="stat-row"><span>${escapeHtml(t('sprint.remaining'))}</span><strong>${sprintIssues.length - done}</strong></div>
          <div class="stat-row"><span>${escapeHtml(t('sprint.total'))}</span><strong>${sprintIssues.length}</strong></div>
        </div>
        <div class="panel" style="margin-top:14px">
          <h3>${escapeHtml(t('sprint.goal'))}</h3>
          <p style="color:var(--ink-2);font-size:13px;margin:0">${escapeHtml(sprint.goal || t('sprint.noGoal'))}</p>
        </div>
        <div class="panel" style="margin-top:14px">
          <h3>${escapeHtml(t('sprint.addToSprint'))}</h3>
          <select id="add-to-sprint"></select>
          <button class="btn btn--ghost btn-block" id="btn-add-to-sprint">${escapeHtml(t('action.add'))}</button>
        </div>
      </div>
    </div>`;

  const list = el('div');
  if (!sprintIssues.length) {
    list.innerHTML = `<p class="empty">${escapeHtml(t('sprint.noIssues'))}</p>`;
  }
  for (const issue of sprintIssues) list.appendChild(issueCard(issue));
  $('sprint-issues').appendChild(list);

  const actions = $('sprint-actions');
  if (sprint.state !== 'active') {
    const start = el('button', 'btn btn--primary btn-sm', t('sprint.start'));
    start.addEventListener('click', async () => {
      try {
        await api(`/api/sprints/${sprint.id}/state`, { method: 'POST', body: { state: 'active' } });
        flash(t('flash.sprintStarted', { name: sprint.name }), true);
        await refreshProjectData();
      } catch (error) {
        flash(error.message);
      }
    });
    actions.appendChild(start);
  } else {
    const finish = el('button', 'btn btn--primary btn-sm', t('sprint.complete'));
    finish.addEventListener('click', async () => {
      try {
        await api(`/api/sprints/${sprint.id}/state`, { method: 'POST', body: { state: 'completed' } });
        flash(t('flash.sprintCompleted', { name: sprint.name }), true);
        await refreshProjectData();
      } catch (error) {
        flash(error.message);
      }
    });
    actions.appendChild(finish);
  }

  const select = $('add-to-sprint');
  const candidates = state.issues.filter((issue) => issue.sprint?.id !== sprint.id);
  select.innerHTML = candidates
    .map((issue) => `<option value="${escapeHtml(issue.key)}">${escapeHtml(issue.key)} · ${escapeHtml(issue.summary)}</option>`)
    .join('');
  $('btn-add-to-sprint').addEventListener('click', async () => {
    if (!select.value) return flash(t('list.empty'));
    try {
      await api(`/api/sprints/${sprint.id}/issues`, { method: 'POST', body: { issueKey: select.value } });
      flash(`${select.value} → ${sprint.name}`, true);
      await refreshProjectData();
    } catch (error) {
      flash(error.message);
    }
  });
}

/* ── gantt ──────────────────────────────────────────────── */

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDate(date);
}

function shortDate(iso, bucket) {
  const date = new Date(`${iso}T00:00:00Z`);
  if (bucket >= 30) {
    return date.toLocaleDateString('es-ES', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  }
  return date.toLocaleDateString('es-ES', { day: '2-digit', month: 'short', timeZone: 'UTC' });
}

function renderGantt(root) {
  const issues = filteredIssues();
  const sprints = state.sprints;

  const dates = [];
  for (const issue of issues) {
    if (issue.startDate) dates.push(issue.startDate);
    if (issue.dueDate) dates.push(issue.dueDate);
  }
  for (const sprint of sprints) {
    if (sprint.startDate) dates.push(sprint.startDate);
    if (sprint.endDate) dates.push(sprint.endDate);
  }

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1 class="view-title">${escapeHtml(t('gantt.title'))}</h1>
        <p class="view-sub" id="gantt-sub"></p>
      </div>
      <div class="view-head-actions">
        <button class="btn btn--ghost btn-sm" id="btn-gantt-legend">${escapeHtml(t('gantt.legend'))}</button>
        <button class="btn btn--primary btn-sm" id="btn-add-gantt-issue">${escapeHtml(t('action.newIssue'))}</button>
      </div>
    </div>`;

  if (!dates.length) {
    const empty = el('div', 'empty');
    empty.innerHTML = `<p>${escapeHtml(t('gantt.empty'))}</p>`;
    root.appendChild(empty);
    $('btn-add-gantt-issue').addEventListener('click', () => openIssue(null));
    $('btn-gantt-legend').addEventListener('click', () => flash(t('gantt.hint'), true));
    return;
  }

  dates.sort();
  const rangeStart = dates[0];
  let rangeEnd = dates[dates.length - 1];
  if (daysBetween(rangeStart, rangeEnd) < 13) rangeEnd = addDays(rangeStart, 13);
  const dayCount = daysBetween(rangeStart, rangeEnd) + 1;
  // Escala legible: por día hasta tres semanas, por semana hasta cinco meses.
  // Con un día por columna, un trimestre son 90 columnas y no se lee nada.
  const bucket = dayCount <= 21 ? 1 : dayCount <= 150 ? 7 : 30;
  const columns = Math.ceil(dayCount / bucket);
  const granularity = t(`gantt.scale.${bucket === 1 ? 'day' : bucket === 7 ? 'week' : 'month'}`);

  $('gantt-sub').textContent = t('gantt.sub', {
    start: formatDate(rangeStart),
    end: formatDate(rangeEnd),
    scale: granularity,
    count: issues.length,
  });

  const groups = sprints.map((sprint) => ({ sprint, issues: issues.filter((issue) => issue.sprint?.id === sprint.id) }));
  const loose = issues.filter((issue) => !issue.sprint);
  if (loose.length) groups.push({ sprint: null, issues: loose });

  const rows = [];
  for (const group of groups) {
    if (group.sprint) {
      rows.push({
        kind: 'sprint',
        label: group.sprint.name,
        sub: sprintStateLabel(group.sprint.state),
        start: group.sprint.startDate,
        end: group.sprint.endDate,
        state: group.sprint.state,
      });
    }
    for (const issue of group.issues) {
      const start = issue.startDate || (issue.createdAt ? issue.createdAt.slice(0, 10) : null);
      rows.push({
        kind: 'issue',
        label: issue.key,
        sub: issue.summary,
        start,
        end: issue.dueDate || start,
        status: issue.status,
        key: issue.key,
      });
    }
  }

  const bucketIndex = (date) => Math.floor(daysBetween(rangeStart, date) / bucket);
  const grid = el('div', 'gantt');
  grid.style.setProperty('--gantt-cols', String(columns));

  const headLabel = el('div', 'gantt-cell gantt-head-label', t('list.title'));
  headLabel.style.gridColumn = '1';
  headLabel.style.gridRow = '1';
  grid.appendChild(headLabel);

  for (let i = 0; i < columns; i++) {
    const date = addDays(rangeStart, i * bucket);
    const cell = el('div', 'gantt-cell gantt-head', shortDate(date, bucket));
    cell.style.gridColumn = String(i + 2);
    cell.style.gridRow = '1';
    grid.appendChild(cell);
  }

  rows.forEach((row, index) => {
    const gridRow = String(index + 2);
    const label = el('div', 'gantt-cell gantt-label' + (row.kind === 'sprint' ? ' is-sprint' : ''));
    label.style.gridColumn = '1';
    label.style.gridRow = gridRow;
    label.innerHTML =
      row.kind === 'sprint'
        ? `<span class="sprint-dot ${escapeHtml(row.state)}"></span><span class="gantt-sum">${escapeHtml(row.label)}</span><span class="gantt-sub">${escapeHtml(row.sub)}</span>`
        : `<span class="gantt-key">${escapeHtml(row.label)}</span><span class="gantt-sum">${escapeHtml(row.sub)}</span>`;
    grid.appendChild(label);

    if (!row.start) return;
    const from = Math.max(0, Math.min(columns - 1, bucketIndex(row.start)));
    const to = Math.max(from, Math.min(columns - 1, bucketIndex(row.end)));
    const bar = el('div', `gantt-bar ${row.kind === 'sprint' ? 'gantt-bar-sprint is-' + row.state : 'gantt-bar-' + row.status}`);
    bar.style.gridColumn = `${from + 2} / ${to + 3}`;
    bar.style.gridRow = gridRow;
    bar.innerHTML = `<span class="gantt-bar-title">${escapeHtml(row.sub)}</span>`;
    if (row.kind === 'issue') {
      bar.title = `${row.key} · ${row.start} → ${row.end}`;
      bar.addEventListener('click', () => openIssue(row.key));
    }
    grid.appendChild(bar);
  });

  const today = isoDate(new Date());
  if (today >= rangeStart && today <= rangeEnd) {
    const line = el('div', 'gantt-today');
    line.style.gridColumn = String(bucketIndex(today) + 2);
    line.style.gridRow = `1 / ${rows.length + 2}`;
    grid.appendChild(line);
  }

  const wrap = el('div', 'gantt-wrap');
  wrap.appendChild(grid);
  root.appendChild(wrap);

  // Abrir el Gantt donde está hoy: es lo que se mira en una revisión.
  const marker = grid.querySelector('.gantt-today');
  if (marker) {
    requestAnimationFrame(() => {
      wrap.scrollLeft = Math.max(0, marker.offsetLeft - wrap.clientWidth / 3);
    });
  }

  $('btn-add-gantt-issue').addEventListener('click', () => openIssue(null));
  $('btn-gantt-legend').addEventListener('click', () => flash(t('gantt.hint'), true));
}

function renderBacklog(root) {
  const inSprint = new Set(state.issues.filter((issue) => issue.sprint).map((issue) => issue.key));
  const backlog = filteredIssues().filter((issue) => !inSprint.has(issue.key));
  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1 class="view-title">${escapeHtml(t('backlog.title'))}</h1>
        <p class="view-sub">${escapeHtml(t('backlog.count', { count: backlog.length }))}</p>
      </div>
      <div class="view-head-actions">
        <button class="btn btn--primary btn-sm" id="btn-add-backlog-issue">${escapeHtml(t('action.newIssue'))}</button>
      </div>
    </div>`;
  const rows = backlog
    .map((issue) => `
      <tr data-key="${escapeHtml(issue.key)}">
        <td style="color:var(--ink-3);font-weight:700">${escapeHtml(issue.key)}</td>
        <td><span class="tag type-${escapeHtml(issue.type)}">${escapeHtml(typeLabel(issue.type))}</span></td>
        <td>${escapeHtml(issue.summary)}</td>
        <td><span class="status-pill">${escapeHtml(statusLabel(issue.status))}</span></td>
        <td class="prio prio-${escapeHtml(issue.priority)}">${escapeHtml(priorityLabel(issue.priority))}</td>
        <td>${escapeHtml(issue.assignee?.displayName || t('none.assignee'))}</td>
      </tr>`)
    .join('');
  const wrap = el('div', 'table-wrap');
  wrap.innerHTML = `
    <table>
      <thead><tr>
        <th>${escapeHtml(t('table.key'))}</th><th>${escapeHtml(t('table.type'))}</th>
        <th>${escapeHtml(t('table.summary'))}</th><th>${escapeHtml(t('table.status'))}</th>
        <th>${escapeHtml(t('table.priority'))}</th><th>${escapeHtml(t('table.assignee'))}</th>
      </tr></thead>
      <tbody>${rows || `<tr><td colspan="6" class="empty">${escapeHtml(t('backlog.empty'))}</td></tr>`}</tbody>
    </table>`;
  for (const row of wrap.querySelectorAll('tbody tr[data-key]')) {
    row.addEventListener('click', () => openIssue(row.dataset.key));
  }
  root.appendChild(wrap);
  $('btn-add-backlog-issue').addEventListener('click', () => openIssue(null));
}

/* ── ficha de incidencia ─────────────────────────────────── */

function languageOptions(selected) {
  return LANGS.map((lang) => `<option value="${lang.code}" ${lang.code === selected ? 'selected' : ''}>${escapeHtml(lang.label)}</option>`).join('');
}

async function openIssue(key) {
  const root = $('drawer-root');
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');

  if (!key) {
    root.innerHTML = issueForm(null);
    drawer.hidden = false;
    backdrop.hidden = false;
    bindIssueForm(null);
    return;
  }

  let issue;
  try {
    issue = await api(`/api/issues/${encodeURIComponent(key)}`);
  } catch (error) {
    flash(error.message);
    return;
  }

  const comments = (issue.comments || [])
    .map(
      (comment) => `
      <div class="comment">
        <div class="comment-author">${escapeHtml(comment.author || '—')}</div>
        <div class="comment-body">${escapeHtml(comment.body)}</div>
        <div class="comment-time">${formatDate(comment.createdAt)}</div>
      </div>`
    )
    .join('');

  root.innerHTML = `
    <div class="drawer-head">
      <span class="drawer-key">${escapeHtml(issue.key)}</span>
      <button class="icon-btn" id="drawer-close">×</button>
    </div>
    <h2 class="drawer-title">${escapeHtml(issue.summary)}</h2>
    <div class="row2">
      <div>
        <label>${escapeHtml(t('drawer.status'))}</label>
        <select id="i-status">${(state.meta?.statuses ?? []).map((status) => `<option value="${status}" ${status === issue.status ? 'selected' : ''}>${escapeHtml(statusLabel(status))}</option>`).join('')}</select>
      </div>
      <div>
        <label>${escapeHtml(t('drawer.type'))}</label>
        <select id="i-type">${(state.meta?.types ?? []).map((type) => `<option value="${type}" ${type === issue.type ? 'selected' : ''}>${escapeHtml(typeLabel(type))}</option>`).join('')}</select>
      </div>
      <div>
        <label>${escapeHtml(t('drawer.priority'))}</label>
        <select id="i-priority">${(state.meta?.priorities ?? []).map((priority) => `<option value="${priority}" ${priority === issue.priority ? 'selected' : ''}>${escapeHtml(priorityLabel(priority))}</option>`).join('')}</select>
      </div>
      <div>
        <label>${escapeHtml(t('drawer.assignee'))}</label>
        <select id="i-assignee">
          <option value="">${escapeHtml(t('none.assignee'))}</option>
          ${state.users.map((user) => `<option value="${user.id}" ${issue.assignee?.id === user.id ? 'selected' : ''}>${escapeHtml(user.displayName)}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="row2">
      <div>
        <label>${escapeHtml(t('drawer.start'))}</label>
        <input id="i-start" type="date" value="${escapeHtml(issue.startDate || '')}" />
      </div>
      <div>
        <label>${escapeHtml(t('drawer.due'))}</label>
        <input id="i-due" type="date" value="${escapeHtml(issue.dueDate || '')}" />
      </div>
    </div>
    <label>${escapeHtml(t('drawer.sprint'))}</label>
    <select id="i-sprint">
      <option value="">${escapeHtml(t('none.sprint'))}</option>
      ${state.sprints.map((sprint) => `<option value="${sprint.id}" ${issue.sprint?.id === sprint.id ? 'selected' : ''}>${escapeHtml(sprint.name)} (${escapeHtml(sprintStateLabel(sprint.state))})</option>`).join('')}
    </select>
    <label>${escapeHtml(t('drawer.labels'))}</label>
    <input id="i-labels" value="${escapeHtml(issue.labels.join(', '))}" />
    <label>${escapeHtml(t('drawer.description'))}</label>
    <textarea id="i-description">${escapeHtml(issue.description)}</textarea>
    <label>${escapeHtml(t('drawer.originalLang'))}</label>
    <select id="i-source-lang">${languageOptions(issue.sourceLang)}</select>
    <div class="actions">
      <button class="btn btn--primary" id="i-save">${escapeHtml(t('action.save'))}</button>
      <button class="btn btn--danger" id="i-delete">${escapeHtml(t('action.delete'))}</button>
    </div>
    <h3 class="section-title">${escapeHtml(t('drawer.comments'))}</h3>
    <div id="i-comments">${comments || `<p class="empty" style="padding:10px 0;font-size:12px">${escapeHtml(t('drawer.noComments'))}</p>`}</div>
    <label>${escapeHtml(t('drawer.newComment'))}</label>
    <textarea id="i-comment-body" style="min-height:64px"></textarea>
    <button class="btn btn--ghost btn-block" id="i-comment-add">${escapeHtml(t('drawer.addComment'))}</button>`;

  drawer.hidden = false;
  backdrop.hidden = false;

  $('drawer-close').addEventListener('click', closeDrawer);
  $('i-save').addEventListener('click', async () => {
    try {
      await api(`/api/issues/${encodeURIComponent(issue.key)}`, {
        method: 'PATCH',
        body: {
          status: $('i-status').value,
          type: $('i-type').value,
          priority: $('i-priority').value,
          assignee: $('i-assignee').value || null,
          sprintId: $('i-sprint').value || null,
          startDate: $('i-start').value || null,
          dueDate: $('i-due').value || null,
          sourceLang: $('i-source-lang').value,
          labels: $('i-labels').value.split(',').map((label) => label.trim()).filter(Boolean),
          description: $('i-description').value,
        },
      });
      flash(t('flash.saved', { key: issue.key }), true);
      closeDrawer();
      await refreshProjectData();
    } catch (error) {
      flash(error.message);
    }
  });
  $('i-delete').addEventListener('click', async () => {
    try {
      await api(`/api/issues/${encodeURIComponent(issue.key)}`, { method: 'DELETE' });
      flash(t('flash.deleted', { key: issue.key }), true);
      closeDrawer();
      await refreshProjectData();
    } catch (error) {
      flash(error.message);
    }
  });
  $('i-comment-add').addEventListener('click', async () => {
    const body = $('i-comment-body').value.trim();
    if (!body) return flash(t('drawer.newComment'));
    try {
      await api(`/api/issues/${encodeURIComponent(issue.key)}/comments`, { method: 'POST', body: { body } });
      await refreshProjectData();
      openIssue(issue.key);
    } catch (error) {
      flash(error.message);
    }
  });
}

function issueForm() {
  return `
    <div class="drawer-head">
      <span class="drawer-key">${escapeHtml(t('drawer.newIssue'))}</span>
      <button class="icon-btn" id="drawer-close">×</button>
    </div>
    <h2 class="drawer-title">${escapeHtml(t('drawer.createIssue'))}</h2>
    <label>${escapeHtml(t('drawer.summary'))}</label>
    <input id="n-summary" placeholder="${escapeHtml(t('placeholder.summary'))}" />
    <div class="row2">
      <div>
        <label>${escapeHtml(t('drawer.type'))}</label>
        <select id="n-type">${(state.meta?.types ?? []).map((type) => `<option value="${type}">${escapeHtml(typeLabel(type))}</option>`).join('')}</select>
      </div>
      <div>
        <label>${escapeHtml(t('drawer.priority'))}</label>
        <select id="n-priority">${(state.meta?.priorities ?? []).map((priority) => `<option value="${priority}">${escapeHtml(priorityLabel(priority))}</option>`).join('')}</select>
      </div>
      <div>
        <label>${escapeHtml(t('drawer.assignee'))}</label>
        <select id="n-assignee"><option value="">${escapeHtml(t('none.assignee'))}</option>${state.users.map((user) => `<option value="${user.id}">${escapeHtml(user.displayName)}</option>`).join('')}</select>
      </div>
      <div>
        <label>${escapeHtml(t('drawer.sprint'))}</label>
        <select id="n-sprint"><option value="">${escapeHtml(t('none.sprint'))}</option>${state.sprints.map((sprint) => `<option value="${sprint.id}">${escapeHtml(sprint.name)}</option>`).join('')}</select>
      </div>
    </div>
    <label>${escapeHtml(t('drawer.labels'))}</label>
    <input id="n-labels" placeholder="${escapeHtml(t('placeholder.labels'))}" />
    <div class="row2">
      <div>
        <label>${escapeHtml(t('drawer.start'))}</label>
        <input id="n-start" type="date" />
      </div>
      <div>
        <label>${escapeHtml(t('drawer.due'))}</label>
        <input id="n-due" type="date" />
      </div>
    </div>
    <label>${escapeHtml(t('drawer.originalLang'))}</label>
    <select id="n-source-lang">${languageOptions(state.lang)}</select>
    <label>${escapeHtml(t('drawer.description'))}</label>
    <textarea id="n-description"></textarea>
    <div class="actions">
      <button class="btn btn--primary" id="n-save">${escapeHtml(t('action.save'))}</button>
      <button class="btn btn--ghost" id="n-cancel">${escapeHtml(t('action.cancel'))}</button>
    </div>`;
}

function bindIssueForm() {
  $('drawer-close').addEventListener('click', closeDrawer);
  $('n-cancel').addEventListener('click', closeDrawer);
  $('n-save').addEventListener('click', async () => {
    try {
      const payload = {
        projectKey: state.projectKey,
        summary: $('n-summary').value,
        type: $('n-type').value,
        priority: $('n-priority').value,
        assignee: $('n-assignee').value || null,
        sprintId: $('n-sprint').value || null,
        sourceLang: $('n-source-lang').value,
        labels: $('n-labels').value.split(',').map((label) => label.trim()).filter(Boolean),
        description: $('n-description').value,
      };
      // Sin fechas informadas se deja que el servidor aplique los valores por defecto.
      if ($('n-start').value) payload.startDate = $('n-start').value;
      if ($('n-due').value) payload.dueDate = $('n-due').value;
      const created = await api('/api/issues', { method: 'POST', body: payload });
      flash(t('flash.created', { key: created.key }), true);
      closeDrawer();
      await refreshProjectData();
    } catch (error) {
      flash(error.message);
    }
  });
}

function closeDrawer() {
  $('drawer').hidden = true;
  $('drawer-backdrop').hidden = true;
}

/* ── modales ─────────────────────────────────────────────── */

function openModal(title, fieldsHtml, onSubmit) {
  const modal = $('modal');
  modal.innerHTML = `
    <h3>${escapeHtml(title)}</h3>
    <form id="modal-form">
      ${fieldsHtml}
      <div class="actions">
        <button type="submit" class="btn btn--primary">${escapeHtml(t('action.save'))}</button>
        <button type="button" class="btn btn--ghost" id="modal-cancel">${escapeHtml(t('action.cancel'))}</button>
      </div>
    </form>`;
  $('modal-backdrop').hidden = false;
  $('modal-cancel').addEventListener('click', closeModal);
  $('modal-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    // Un guardado en curso no admite segundos envíos: cada click extra volvería
    // a lanzar el POST (se han visto sprints duplicados por esto).
    if (modal.dataset.saving === '1') return;
    modal.dataset.saving = '1';
    const submitButtons = modal.querySelectorAll('button[type=submit]');
    submitButtons.forEach((b) => { b.disabled = true; });
    const data = {};
    for (const field of modal.querySelectorAll('input, select, textarea')) {
      data[field.name] = field.value;
    }
    try {
      await onSubmit(data);
      closeModal();
    } catch (error) {
      flash(error.message);
    } finally {
      delete modal.dataset.saving;
      submitButtons.forEach((b) => { b.disabled = false; });
    }
  });
  const first = modal.querySelector('input, select, textarea');
  if (first) first.focus();
}

function closeModal() {
  $('modal-backdrop').hidden = true;
  $('modal').innerHTML = '';
}

/* ── idioma ──────────────────────────────────────────────── */
/* Contrato de idioma con el portal de Departify.
   Relay se embebe en app.departify.app y aparece en la barra lateral: el portal
   es el dueño del idioma. Al cargar llega `?lang=<es|en|ro|hu>`; después el
   portal anuncia cada cambio por postMessage. Sólo se aceptan mensajes del
   frame padre y de su origen: nada de "*". Sin portal (uso local) mandan el
   `?lang=` y la elección guardada. */
const PORTAL_LOCALE_MESSAGE = 'departify:locale';
const PORTAL_LOCALE_REQUEST = 'departify:locale-request';
const PORTAL_LOCALE_VERSION = 1;

function portalOrigin() {
  try {
    const ancestor = window.location.ancestorOrigins && window.location.ancestorOrigins[0];
    if (ancestor && ancestor !== 'null' && PORTAL_ORIGINS.has(ancestor)) return ancestor;
  } catch {
    /* navegador sin ancestorOrigins: se usa el origen configurado */
  }
  return [...PORTAL_ORIGINS].find((origin) => origin !== Embedded.PRODUCTION_PORTAL_ORIGIN) ?? Embedded.PRODUCTION_PORTAL_ORIGIN;
}

function langFromSearch(search) {
  try {
    const value = new URLSearchParams(search).get('lang');
    return value && I18N[value] ? value : null;
  } catch {
    return null;
  }
}

function listenToPortalLocale() {
  const origin = portalOrigin();
  const parent = window.parent;
  if (!parent || parent === window) return; /* no está embebido */

  window.addEventListener('message', (event) => {
    if (event.origin !== origin) return;
    if (event.source !== parent) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.type !== PORTAL_LOCALE_MESSAGE) return;
    if (data.version !== PORTAL_LOCALE_VERSION) return;
    if (typeof data.locale === 'string' && I18N[data.locale]) setLang(data.locale);
  });

  /* El portal pudo hablar antes de que este script escuchara. */
  parent.postMessage({ type: PORTAL_LOCALE_REQUEST, version: PORTAL_LOCALE_VERSION }, origin);
}


function setLang(lang) {
  if (!I18N[lang]) return;
  state.lang = lang;
  document.documentElement.lang = lang;
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    /* almacenamiento no disponible: el idioma dura lo que la sesión */
  }
  const select = $('lang-select');
  if (select) select.value = lang;
  applyStaticLabels();
  render();
}

function applyStaticLabels() {
  $('search').placeholder = t('search.placeholder');
  $('btn-new-issue').textContent = t('action.newIssue');
  $('btn-new-project').textContent = t('action.newProject');
  $('btn-new-sprint').textContent = t('action.newSprint');
  $('btn-new-user').textContent = t('action.newMember');
  $('project-select').setAttribute('aria-label', t('project.label'));
  $('views-title').textContent = t('nav.views');
  $('sprints-title').textContent = t('nav.sprints');
  $('team-title').textContent = t('nav.team');
  for (const button of document.querySelectorAll('.navitem')) {
    button.textContent = t(`nav.${button.dataset.view}`);
  }
}

/* ── eventos ─────────────────────────────────────────────── */

function bindStaticEvents() {
  $('btn-theme')?.addEventListener('click', () => {
    if (EMBEDDED) return; // el tema lo manda el Portal
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next, standalonePreset(next));
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* modo privado: el tema solo vive en esta sesión */
    }
  });

  $('project-select').addEventListener('change', async (event) => {
    state.projectKey = event.target.value;
    state.activeSprintId = null;
    state.search = '';
    $('search').value = '';
    await refreshProjectData();
  });

  $('lang-select').addEventListener('change', (event) => setLang(event.target.value));

  $('search').addEventListener('input', (event) => {
    state.search = event.target.value;
    render();
  });

  for (const button of document.querySelectorAll('.navitem')) {
    button.addEventListener('click', () => {
      state.view = button.dataset.view;
      syncViewButtons();
      render();
    });
  }

  $('btn-new-issue').addEventListener('click', () => openIssue(null));
  $('btn-new-project').addEventListener('click', () => {
    openModal(
      t('modal.newProject'),
      `<label>${escapeHtml(t('modal.key'))}</label><input name="key" placeholder="${escapeHtml(t('placeholder.key'))}" />
       <label>${escapeHtml(t('modal.name'))}</label><input name="name" placeholder="${escapeHtml(t('placeholder.name'))}" />
       <label>${escapeHtml(t('modal.description'))}</label><textarea name="description"></textarea>`,
      async (data) => {
        await api('/api/projects', { method: 'POST', body: data });
        flash(t('flash.projectCreated', { key: data.key.toUpperCase() }), true);
        state.projectKey = data.key.toUpperCase();
        await refreshProjects();
      }
    );
  });

  $('btn-new-sprint').addEventListener('click', () => {
    openModal(
      t('modal.newSprint'),
      `<label>${escapeHtml(t('modal.name'))}</label><input name="name" placeholder="${escapeHtml(t('placeholder.sprint'))}" />
       <label>${escapeHtml(t('modal.goal'))}</label><textarea name="goal"></textarea>
       <label>${escapeHtml(t('modal.start'))}</label><input name="startDate" type="date" />
       <label>${escapeHtml(t('modal.end'))}</label><input name="endDate" type="date" />`,
      async (data) => {
        const sprint = await api('/api/sprints', {
          method: 'POST',
          body: { projectKey: state.projectKey, ...data },
        });
        flash(t('flash.sprintCreated', { name: sprint.name }), true);
        state.activeSprintId = sprint.id;
        await refreshProjectData();
      }
    );
  });

  $('btn-new-user').addEventListener('click', () => {
    openModal(
      t('modal.newMember'),
      `<label>${escapeHtml(t('modal.name'))}</label><input name="displayName" placeholder="${escapeHtml(t('placeholder.person'))}" />
       <label>${escapeHtml(t('modal.email'))}</label><input name="email" type="email" placeholder="${escapeHtml(t('placeholder.email'))}" />`,
      async (data) => {
        await api('/api/users', { method: 'POST', body: data });
        flash(t('flash.memberAdded'), true);
        await refreshProjectData();
      }
    );
  });

  $('drawer-backdrop').addEventListener('click', closeDrawer);
  $('modal-backdrop').addEventListener('click', (event) => {
    if (event.target === $('modal-backdrop')) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeDrawer();
      closeModal();
    }
  });
}

/**
 * Aplica el tema y sincroniza el botón que lo cambia.
 *
 * Los dos temas son ficheros completos y solo puede estar activo uno: el que
 * no se usa va con `disabled`, con lo que el navegador ni siquiera aplica sus
 * reglas. Cambiar de tema es, por tanto, conmutar ese `disabled` (además de la
 * marca en `<html>`, que usan los tokens de cada tema).
 */
function applyTheme(theme, preference = null) {
  const root = document.documentElement;
  // Default White/Black (como el portal): el preset fija también la base clara u oscura.
  const preset = Embedded.APP_THEME_PRESETS.includes(preference) ? preference : null;
  const base = preset ? (preset === 'default-white' ? 'light' : 'dark') : theme;
  root.dataset.theme = base;
  if (preset) root.dataset.themePreference = preset;
  else delete root.dataset.themePreference;
  const dark = $('theme-dark');
  const light = $('theme-light');
  if (dark) dark.disabled = base !== 'dark';
  if (light) light.disabled = base !== 'light';
  const button = $('btn-theme');
  if (button) {
    button.textContent = base === 'light' ? '☀' : '☾';
    button.title = base === 'light' ? 'Tema oscuro' : 'Tema claro';
  }
}

/** Fuera del portal, los dos temas de Operations son los Default del portal. */
function standalonePreset(theme) {
  return theme === 'light' ? 'default-white' : 'default-black';
}

async function init() {
  bindStaticEvents();

  // Tema: negro por defecto (como el portal), blanco a un clic.
  let savedTheme = null;
  try {
    savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    savedTheme = null;
  }
  if (EMBEDDED) {
    // El Portal manda: tema de la URL en el primer pintado y, después, por
    // mensaje en caliente. No se lee ni se guarda la preferencia local.
    applyTheme(
      Embedded.themeFromSearch(window.location.search) ?? 'dark',
      Embedded.themePreferenceFromSearch(window.location.search),
    );
    embeddedBridge.requestTheme();
  } else {
    const theme = savedTheme === 'light' ? 'light' : 'dark';
    applyTheme(theme, standalonePreset(theme));
  }

  const langSelect = $('lang-select');
  langSelect.innerHTML = LANGS.map((lang) => `<option value="${lang.code}">${escapeHtml(lang.label)}</option>`).join('');

  let saved = null;
  try {
    saved = localStorage.getItem(LANG_STORAGE_KEY);
  } catch {
    saved = null;
  }
  /* El idioma que el portal puso en la URL manda: el usuario lo eligió una vez. */
  const fromPortal = langFromSearch(window.location.search);
  state.lang = fromPortal ?? (I18N[saved] ? saved : 'es');
  langSelect.value = state.lang;
  document.documentElement.lang = state.lang;
  applyStaticLabels();
  listenToPortalLocale();

  try {
    if (!EMBEDDED) await loadConfig();
    state.meta = await api('/api/meta');
    const notice = $('notice');
    if (notice) {
      const available = state.meta.ai?.available;
      const shared = !EMBEDDED && Boolean(window.RELAY_CONFIG?.supabaseUrl);
      notice.innerHTML = `<span>${escapeHtml(available ? t('notice.aiOn') : t('notice.aiOff'))}</span>`;
      notice.className = available ? 'notice notice-ok' : 'notice';
      notice.hidden = false;
      const dismiss = document.createElement('button');
      dismiss.className = 'notice-close';
      dismiss.type = 'button';
      dismiss.textContent = '×';
      dismiss.title = 'Cerrar';
      dismiss.addEventListener('click', () => {
        notice.hidden = true;
      });
      notice.append(dismiss);
      if (shared) {
        const sso = el('div', 'notice notice-ok');
        sso.style.margin = '8px 20px 0';
        sso.textContent = t('notice.ssoShared');
        notice.after(sso);
      }
    }
    const deepLink = Embedded.readDeepLink(window.location.search);
    if (deepLink.project) state.projectKey = deepLink.project;
    if (deepLink.view) state.view = deepLink.view;
    syncViewButtons();
    await refreshProjects();
    if (deepLink.issue && state.projects.some((project) => deepLink.issue.startsWith(`${project.key}-`))) {
      await openIssue(deepLink.issue).catch((error) => flash(error.message));
    }
  } catch (error) {
    $('view-root').innerHTML = `<div class="empty"><p>${escapeHtml(error.message)}</p></div>`;
    // Sesión no entregada (embebido): el Portal puede seguir tardando (red lenta,
    // pestaña dormida). Reintentar el arranque entero unas veces antes de rendirse.
    if (EMBEDDED && error.status === 401) {
      const attempts = Number((window.__sessionRetries = (window.__sessionRetries || 0) + 1));
      if (attempts <= 5) setTimeout(init, 2500 * attempts);
    }
  }
}

init();
