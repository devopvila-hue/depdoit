import { HttpError, badRequest, conflict, notFound } from './errors.js';
import { LANGS, PRIORITIES, SPRINT_STATES, STATUSES, TYPES } from './store.js';

/**
 * Store de Operations sobre Supabase (PostgREST).
 *
 * Mismo contrato público que el store local sobre SQLite: mismos métodos,
 * mismos argumentos y mismos objetos de salida. La única diferencia es que
 * todo es asíncrono, porque cada operación es una llamada HTTP: la capa HTTP
 * tiene que esperar el resultado (`await store.getIssue(...)`). `meta()` sigue
 * siendo síncrono porque solo devuelve constantes.
 *
 * La RLS de Supabase es la que decide qué filas ve cada persona: por eso se
 * manda el token del usuario final como `Authorization` y no una clave de
 * servicio. El store solo hace CRUD y deja que las políticas filtren.
 */

/** Tablas de Operations en Supabase. */
const T = {
  projects: 'relay_projects',
  sprints: 'relay_sprints',
  issues: 'relay_issues',
  translations: 'relay_issue_translations',
  labels: 'relay_labels',
  issueLabels: 'relay_issue_labels',
  sprintIssues: 'relay_sprint_issues',
  comments: 'relay_comments',
};

/**
 * Tablas con columna `organization_id`. Con una organización explícita
 * (`scopeToOrganization`) toda lectura se filtra por ella: la RLS ya impide ver
 * otras empresas, pero un usuario que pertenece a varias vería las dos mezcladas
 * y `WEB-1` podría resolver contra el proyecto equivocado.
 */
const ORG_SCOPED_TABLES = new Set([T.projects, T.sprints, T.issues, T.labels]);

/** En la nube los identificadores son uuid, nunca enteros. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Los miembros cambian muy rara vez: se cachean un momento para no repetir el RPC. */
const MEMBERS_TTL_MS = 30_000;

const now = () => new Date().toISOString();

/*
 * Las validaciones se replican del store local (que es la referencia del modo
 * disco) para no tocarlo: son las mismas reglas, no reglas nuevas.
 */
function text(value, field, { max = 2000, required = true } = {}) {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`Falta el campo "${field}"`);
    return '';
  }
  if (typeof value !== 'string') throw badRequest(`"${field}" debe ser texto`);
  const trimmed = value.trim();
  if (required && !trimmed) throw badRequest(`"${field}" no puede estar vacío`);
  if (trimmed.length > max) throw badRequest(`"${field}" supera los ${max} caracteres`);
  return trimmed;
}

function oneOf(value, list, field, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw badRequest(`Falta el campo "${field}"`);
  }
  if (!list.includes(value)) {
    throw badRequest(`"${field}" debe ser uno de: ${list.join(', ')}`);
  }
  return value;
}

function optionalDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw badRequest(`"${field}" debe tener formato AAAA-MM-DD`);
  if (Number.isNaN(Date.parse(raw))) throw badRequest(`"${field}" no es una fecha válida`);
  return raw;
}

/**
 * Fecha opcional que distingue "no informado" (undefined → se conserva el
 * valor actual) de "sin fecha" (null → se borra). Cierra con las fechas de
 * inicio y fin.
 */
function dateField(value, field, fallback) {
  if (value === undefined) return fallback;
  return optionalDate(value, field);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function addDays(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.round(ms / 86400000);
}

/**
 * Escapa el texto buscado para usarlo dentro de un filtro `ilike`.
 * La barra invertida es el carácter de escape de Postgres: sin ella, un `*`,
 * un `%` o un `_` del texto se convertirían en comodines. Las comas y los
 * paréntesis se escapan también para no romper el grupo `or=(...)`; además el
 * codificador de la URL los percenta, así que nunca llegan a separar filtros.
 */
function escapeIlike(value) {
  return String(value)
    .trim()
    .replace(/\\/g, '\\\\')
    .replace(/([*%_])/g, '\\$1')
    .replace(/([,()])/g, '\\$1');
}

/** Filtro `in.(a,b,c)` de PostgREST. */
function inFilter(values) {
  const list = values.filter(Boolean);
  if (!list.length) return null;
  return `in.(${list.join(',')})`;
}

/** Ordenación de etiquetas sin distinguir mayúsculas, como el `COLLATE NOCASE` local. */
function sortLabels(names) {
  return [...names].sort((a, b) => {
    const left = String(a).toLowerCase();
    const right = String(b).toLowerCase();
    if (left !== right) return left < right ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Mapea defensivamente un miembro: el RPC de la app de tareas puede devolver
 * el id como `id` o como `user_id`, y el nombre como `display_name`, `name` o
 * `full_name`.
 */
function shapeMember(row) {
  if (!row) return null;
  const id = row.id ?? row.user_id ?? row.userId ?? null;
  const displayName = row.display_name ?? row.name ?? row.full_name ?? row.displayName ?? null;
  const email = row.email ?? null;
  return { id, displayName, email };
}

/**
 * Convierte un error de PostgREST en el mismo tipo de error de dominio que
 * usa el store local: 404 → notFound, 409/23505 → conflict, 400/22P02 →
 * badRequest y el resto a un error interno con el mensaje del servidor.
 */
async function toDomainError(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const message = payload?.message || payload?.error || `Supabase respondió ${response.status}`;
  const code = payload?.code ?? null;
  if (response.status === 404) return notFound(message);
  if (response.status === 409 || code === '23505') return conflict(message);
  if (response.status === 400 || code === '22P02') return badRequest(message);
  return new HttpError(500, message, { upstreamStatus: response.status, code, ...(payload ?? {}) });
}

/**
 * Crea el store de Operations sobre Supabase.
 *
 * @param {{url: string, anonKey: string, token: string, organizationId?: string, scopeToOrganization?: boolean, fetchImpl?: Function}} options
 *
 * `scopeToOrganization`: la organización la ha elegido quien llama (el Portal) y
 * NO se da por buena: se comprueba contra la membresía real del usuario (con su
 * propio token, bajo RLS) y todas las lecturas quedan filtradas por ella.
 */
export function createSupabaseStore({ url, anonKey, token, organizationId, scopeToOrganization = false, fetchImpl = fetch } = {}) {
  const base = String(url || '').replace(/\/+$/, '');
  const anon = String(anonKey || '');
  const bearer = String(token || '');

  let organizationPromise = null;
  let membersCache = null;

  /* ------------------------------------------------------------------ *
   * Capa HTTP
   * ------------------------------------------------------------------ */

  async function request(table, { method = 'GET', query = {}, body, prefer, onConflict } = {}) {
    if (scopeToOrganization && method === 'GET' && ORG_SCOPED_TABLES.has(table) && !('organization_id' in query)) {
      query = { ...query, organization_id: `eq.${await organization()}` };
    }
    const target = new URL(`${base}/rest/v1/${table}`);
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      target.searchParams.set(name, String(value));
    }
    if (onConflict) target.searchParams.set('on_conflict', onConflict);

    const headers = {
      apikey: anon,
      Authorization: `Bearer ${bearer}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;

    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);

    const response = await fetchImpl(target.toString(), init);
    if (!response.ok) throw await toDomainError(response);

    const raw = await response.text();
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function select(table, query = {}) {
    const rows = await request(table, { query: { select: '*', ...query } });
    return Array.isArray(rows) ? rows : [];
  }

  async function rpc(name, args) {
    return request(`rpc/${name}`, { method: 'POST', body: args });
  }

  /* ------------------------------------------------------------------ *
   * Organización y miembros
   * ------------------------------------------------------------------ */

  /**
   * La organización se puede pasar fija; si no, se deduce de las membresías
   * del usuario y se cachea (es la misma organización en cada petición).
   */
  async function organization() {
    if (organizationId && !scopeToOrganization) return String(organizationId);
    if (organizationId && scopeToOrganization) {
      if (!UUID.test(String(organizationId))) throw badRequest('Organización no válida');
      if (!organizationPromise) {
        organizationPromise = (async () => {
          const wanted = String(organizationId).toLowerCase();
          const rows = await select('organization_memberships', {
            select: 'organization_id',
            organization_id: `eq.${wanted}`,
            limit: 1,
          });
          if (!rows.length) throw new HttpError(403, 'No perteneces a esa organización');
          return wanted;
        })();
        // Un 403 o un fallo puntual no se cachea: se vuelve a comprobar.
        organizationPromise.catch(() => {
          organizationPromise = null;
        });
      }
      return organizationPromise;
    }
    if (!organizationPromise) {
      organizationPromise = (async () => {
        const rows = await select('organization_memberships', { select: 'organization_id', limit: 1 });
        const org = rows[0]?.organization_id;
        if (!org) throw notFound('No perteneces a ninguna organización');
        return String(org);
      })();
      // Si falla, se reintenta la próxima vez: puede ser un fallo puntual.
      organizationPromise.catch(() => {
        organizationPromise = null;
      });
    }
    return organizationPromise;
  }

  /** Miembros de la organización: en la nube se gestionan desde la app de tareas. */
  async function members() {
    const cached = membersCache;
    if (cached && Date.now() - cached.at < MEMBERS_TTL_MS) return cached.list;
    const rows = await rpc('task_list_members', { p_organization_id: await organization() });
    const list = (Array.isArray(rows) ? rows : []).map(shapeMember);
    membersCache = { at: Date.now(), list };
    return list;
  }

  /* ------------------------------------------------------------------ *
   * Consultas de apoyo
   * ------------------------------------------------------------------ */

  async function requireProject(key) {
    const normalized = String(key || '').trim().toUpperCase();
    if (!normalized) throw badRequest('Falta la clave del proyecto');
    const rows = await select(T.projects, { key: `eq.${normalized}`, limit: 1 });
    if (!rows.length) throw notFound(`El proyecto ${normalized} no existe`);
    return rows[0];
  }

  async function requireIssue(key) {
    const normalized = String(key || '').trim().toUpperCase();
    if (!normalized) throw badRequest('Falta la clave de la incidencia');
    const rows = await select(T.issues, { key: `eq.${normalized}`, limit: 1 });
    if (!rows.length) throw notFound(`La incidencia ${normalized} no existe`);
    return rows[0];
  }

  async function requireSprint(id) {
    const raw = String(id ?? '').trim();
    // Un id que no es uuid no puede existir en la nube: se responde como el
    // store local cuando no encuentra el sprint.
    if (!UUID.test(raw)) throw notFound(`El sprint ${id} no existe`);
    const rows = await select(T.sprints, { id: `eq.${raw}`, limit: 1 });
    if (!rows.length) throw notFound(`El sprint ${id} no existe`);
    return rows[0];
  }

  /** Numeración atómica: el RPC lleva la cuenta, no MAX+1. */
  async function nextIssueNumber(projectId) {
    const result = await rpc('relay_next_issue_number', { p_project_id: projectId });
    const value =
      typeof result === 'number'
        ? result
        : Array.isArray(result)
          ? result[0]
          : result;
    const number = typeof value === 'number' ? value : Number(Object.values(value ?? {})[0]);
    if (!Number.isInteger(number)) throw new HttpError(500, 'No se pudo numerar la incidencia');
    return number;
  }

  /**
   * El responsable puede llegar como id (uuid en la nube) o como email. Se
   * resuelve contra la lista de miembros y, si no existe, se responde con el
   * mismo mensaje que el store local.
   */
  async function resolveAssignee(value) {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;

    const list = await members();
    if (typeof value === 'object') {
      const member = list.find((m) => m.id === value.id);
      if (!member) throw badRequest('Ese usuario no existe');
      return member.id;
    }

    const raw = String(value).trim();
    const member =
      list.find((m) => m.id === raw) ??
      list.find((m) => String(m.email ?? '').toLowerCase() === raw.toLowerCase());
    if (!member) {
      if (UUID.test(raw)) throw badRequest('Ese usuario no existe');
      throw badRequest(`No hay ningún usuario con el email ${raw.toLowerCase()}`);
    }
    return member.id;
  }

  /* ------------------------------------------------------------------ *
   * Etiquetas y enlaces
   * ------------------------------------------------------------------ */

  async function ensureLabel(name) {
    const rows = await select(T.labels, { name: `eq.${name}`, limit: 1 });
    if (rows.length) return rows[0];
    const created = await request(T.labels, {
      method: 'POST',
      prefer: 'return=representation',
      body: { organization_id: await organization(), name },
    });
    const row = Array.isArray(created) ? created[0] : created;
    if (!row?.id) throw new HttpError(500, 'No se pudo crear la etiqueta');
    return row;
  }

  async function applyLabels(issueId, labels) {
    await request(T.issueLabels, { method: 'DELETE', query: { issue_id: `eq.${issueId}` } });
    // Se repiten las etiquetas antes de enlazarlas: el store local las ignora
    // por duplicado (INSERT OR IGNORE) y aquí se evita la petición de más.
    const names = [...new Set(labels.map((raw) => String(raw).trim().toLowerCase()).filter(Boolean))];
    for (const name of names) {
      const label = await ensureLabel(name);
      await request(T.issueLabels, {
        method: 'POST',
        query: { on_conflict: 'issue_id,label_id' },
        prefer: 'resolution=ignore-duplicates',
        body: { issue_id: issueId, label_id: label.id },
      });
    }
  }

  async function linkSprintIssue(sprintId, issueId) {
    await request(T.sprintIssues, {
      method: 'POST',
      query: { on_conflict: 'sprint_id,issue_id' },
      prefer: 'resolution=ignore-duplicates',
      body: { sprint_id: sprintId, issue_id: issueId, added_at: now() },
    });
  }

  async function unlinkIssueFromAllSprints(issueId) {
    await request(T.sprintIssues, { method: 'DELETE', query: { issue_id: `eq.${issueId}` } });
  }

  /* ------------------------------------------------------------------ *
   * Formateo de entidades
   * ------------------------------------------------------------------ */

  function shapeSprint(row, projectById) {
    if (!row) return null;
    return {
      id: row.id,
      projectKey: projectById.get(row.project_id)?.key ?? null,
      name: row.name,
      goal: row.goal,
      state: row.state,
      startDate: row.start_date,
      endDate: row.end_date,
      createdAt: row.created_at,
    };
  }

  /**
   * Carga todo lo que hace falta para dar forma a un conjunto de incidencias:
   * proyecto, responsable, etiquetas, sprint, traducciones y comentarios.
   * Se resuelve en un puñado de consultas (no una por incidencia) para no
   * disparar una petición por fila.
   */
  async function loadContext(issueRows, { withComments = false, projects = null } = {}) {
    const ids = issueRows.map((row) => row.id);
    const [projectRows, memberList, labelRows, labelLinks, translationRows, sprintLinkRows, commentRows] =
      await Promise.all([
        projects ?? select(T.projects, {}),
        members(),
        select(T.labels, {}),
        ids.length ? select(T.issueLabels, { issue_id: inFilter(ids) }) : [],
        ids.length ? select(T.translations, { issue_id: inFilter(ids) }) : [],
        ids.length ? select(T.sprintIssues, { issue_id: inFilter(ids) }) : [],
        withComments && ids.length ? select(T.comments, { issue_id: inFilter(ids), order: 'id.asc' }) : [],
      ]);

    const sprintIds = [...new Set(sprintLinkRows.map((link) => link.sprint_id))];
    const sprintRows = sprintIds.length ? await select(T.sprints, { id: inFilter(sprintIds) }) : [];

    const projectById = new Map(projectRows.map((row) => [row.id, row]));
    const memberById = new Map(memberList.filter((m) => m.id).map((m) => [m.id, m]));
    const labelNameById = new Map(labelRows.map((row) => [row.id, row.name]));

    const labelsByIssue = new Map();
    for (const link of labelLinks) {
      const name = labelNameById.get(link.label_id);
      if (!name) continue;
      const list = labelsByIssue.get(link.issue_id) ?? [];
      list.push(name);
      labelsByIssue.set(link.issue_id, list);
    }
    for (const [issueId, names] of labelsByIssue) labelsByIssue.set(issueId, sortLabels(names));

    const translationsByIssue = new Map();
    for (const row of translationRows) {
      const map = translationsByIssue.get(row.issue_id) ?? {};
      map[row.lang] = {
        summary: row.summary,
        description: row.description,
        provider: row.provider,
        updatedAt: row.updated_at,
      };
      translationsByIssue.set(row.issue_id, map);
    }

    const sprintById = new Map(sprintRows.map((row) => [row.id, row]));
    const sprintByIssue = new Map();
    for (const link of sprintLinkRows) {
      const sprint = sprintById.get(link.sprint_id);
      if (!sprint) continue;
      const current = sprintByIssue.get(link.issue_id);
      // Una incidencia solo está en un sprint: si el esquema lo permite, gana el más reciente.
      if (!current || sprint.id > current.id) sprintByIssue.set(link.issue_id, sprint);
    }

    const commentsByIssue = new Map();
    for (const row of commentRows) {
      const list = commentsByIssue.get(row.issue_id) ?? [];
      list.push({
        id: row.id,
        body: row.body,
        author: memberById.get(row.author_id)?.displayName ?? null,
        createdAt: row.created_at,
      });
      commentsByIssue.set(row.issue_id, list);
    }

    return { projectById, memberById, labelsByIssue, translationsByIssue, sprintByIssue, commentsByIssue };
  }

  function shapeIssue(row, ctx, { withComments = false } = {}) {
    if (!row) return null;
    const issue = {
      id: row.id,
      key: row.key,
      number: row.number,
      projectKey: ctx.projectById.get(row.project_id)?.key ?? null,
      type: row.type,
      summary: row.summary,
      description: row.description,
      status: row.status,
      priority: row.priority,
      assignee: row.assignee_id ? ctx.memberById.get(row.assignee_id) ?? null : null,
      labels: ctx.labelsByIssue.get(row.id) ?? [],
      sprint: shapeSprint(ctx.sprintByIssue.get(row.id), ctx.projectById),
      startDate: row.start_date ?? null,
      dueDate: row.due_date ?? null,
      sourceLang: row.source_lang ?? 'es',
      translations: ctx.translationsByIssue.get(row.id) ?? {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (withComments) issue.comments = ctx.commentsByIssue.get(row.id) ?? [];
    return issue;
  }

  /**
   * Construye los filtros de PostgREST.
   *
   * PostgREST no permite mezclar un grupo lógico (`or=(...)`) con filtros
   * normales: si hay alguna condición lógica, todas caben dentro de un único
   * `and=(...)`. Si no hay ninguna, se emiten filtros sueltos (`status=eq.todo`).
   */
  function buildFilter(conditions) {
    if (!conditions.length) return {};
    const logical = conditions.some((c) => c.startsWith('or=') || c.startsWith('and='));
    if (!logical || conditions.length === 1) {
      const query = {};
      for (const condition of conditions) {
        const index = condition.indexOf('=');
        query[condition.slice(0, index)] = condition.slice(index + 1);
      }
      return query;
    }
    return { and: `(${conditions.join(',')})` };
  }

  /* ------------------------------------------------------------------ *
   * API pública (misma forma que createStore)
   * ------------------------------------------------------------------ */

  return {
    meta() {
      return { statuses: STATUSES, types: TYPES, priorities: PRIORITIES, sprintStates: SPRINT_STATES };
    },

    async listUsers() {
      return members();
    },

    /**
     * En la nube no se crean usuarios: las invitaciones salen desde la app de
     * tareas (Equipo), que es quien conoce las políticas de la organización.
     */
    async createUser() {
      throw conflict('En la nube los miembros no se crean aquí: invítalos desde Equipo, en la app de tareas');
    },

    async listProjects() {
      const [projectRows, issueRows, sprintRows] = await Promise.all([
        select(T.projects, { order: 'key.asc' }),
        select(T.issues, { select: 'id,project_id,status' }),
        select(T.sprints, {}),
      ]);

      const counts = new Map();
      for (const issue of issueRows) {
        const entry = counts.get(issue.project_id) ?? { total: 0, open: 0 };
        entry.total += 1;
        if (issue.status !== 'done') entry.open += 1;
        counts.set(issue.project_id, entry);
      }

      const projectById = new Map(projectRows.map((row) => [row.id, row]));
      const activeByProject = new Map();
      for (const sprint of sprintRows) {
        if (sprint.state !== 'active') continue;
        const current = activeByProject.get(sprint.project_id);
        if (!current || sprint.id > current.id) activeByProject.set(sprint.project_id, sprint);
      }

      return projectRows.map((project) => {
        const entry = counts.get(project.id) ?? { total: 0, open: 0 };
        return {
          key: project.key,
          name: project.name,
          description: project.description,
          createdAt: project.created_at,
          issueCount: entry.total,
          openCount: entry.open,
          activeSprint: shapeSprint(activeByProject.get(project.id) ?? null, projectById),
        };
      });
    },

    async getProject(key) {
      const project = await requireProject(key);
      const [issueRows, sprintRows] = await Promise.all([
        select(T.issues, { project_id: `eq.${project.id}`, order: 'number.asc' }),
        select(T.sprints, { project_id: `eq.${project.id}`, order: 'id.desc' }),
      ]);
      const ctx = await loadContext(issueRows, { projects: [project] });
      return {
        key: project.key,
        name: project.name,
        description: project.description,
        createdAt: project.created_at,
        issues: issueRows.map((row) => shapeIssue(row, ctx)),
        sprints: sprintRows.map((row) => shapeSprint(row, ctx.projectById)),
      };
    },

    async createProject(body = {}) {
      const key = text(body.key, 'key', { max: 12 }).toUpperCase();
      if (!/^[A-Z][A-Z0-9]{1,11}$/.test(key)) {
        throw badRequest('La clave debe empezar por letra y tener entre 2 y 12 caracteres (A-Z, 0-9)');
      }
      const name = text(body.name, 'name', { max: 120 });
      const description = text(body.description, 'description', { max: 1000, required: false });

      const existing = await select(T.projects, { key: `eq.${key}`, limit: 1 });
      if (existing.length) throw conflict(`Ya existe un proyecto con la clave ${key}`);

      const created = await request(T.projects, {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          organization_id: await organization(),
          key,
          name,
          description,
          created_at: now(),
        },
      });
      const row = Array.isArray(created) ? created[0] : created;
      return this.getProject(row?.key ?? key);
    },

    async updateProject(key, body = {}) {
      const project = await requireProject(key);
      const name = body.name === undefined ? project.name : text(body.name, 'name', { max: 120 });
      const description =
        body.description === undefined
          ? project.description
          : text(body.description, 'description', { max: 1000, required: false });

      await request(T.projects, {
        method: 'PATCH',
        query: { id: `eq.${project.id}` },
        prefer: 'return=representation',
        body: { name, description },
      });
      return this.getProject(project.key);
    },

    async listIssues(filters = {}) {
      const conditions = [];
      if (filters.project) {
        const project = await requireProject(filters.project);
        conditions.push(`project_id=eq.${project.id}`);
      }
      if (filters.status) {
        oneOf(filters.status, STATUSES, 'status');
        conditions.push(`status=eq.${filters.status}`);
      }
      if (filters.type) {
        oneOf(filters.type, TYPES, 'type');
        conditions.push(`type=eq.${filters.type}`);
      }
      if (filters.priority) {
        oneOf(filters.priority, PRIORITIES, 'priority');
        conditions.push(`priority=eq.${filters.priority}`);
      }
      if (filters.assignee) {
        const assigneeId = await resolveAssignee(filters.assignee);
        conditions.push(`assignee_id=eq.${assigneeId}`);
      }
      if (filters.sprint) {
        const sprint = await requireSprint(filters.sprint);
        const links = await select(T.sprintIssues, { sprint_id: `eq.${sprint.id}`, select: 'issue_id' });
        const issueIds = links.map((link) => link.issue_id);
        if (!issueIds.length) return [];
        conditions.push(`id=${inFilter(issueIds)}`);
      }
      if (filters.q) {
        const needle = escapeIlike(filters.q);
        conditions.push(`or=(summary.ilike.*${needle}*,description.ilike.*${needle}*,key.ilike.*${needle}*)`);
      }
      // Rango de fechas: la incidencia se incluye si su periodo solapa con el.
      if (filters.from) {
        const from = optionalDate(filters.from, 'from');
        conditions.push(`or=(due_date.is.null,due_date.gte.${from})`);
      }
      if (filters.to) {
        const to = optionalDate(filters.to, 'to');
        conditions.push(`or=(start_date.is.null,start_date.lte.${to})`);
      }

      const limit = Math.min(Number(filters.limit) || 200, 500);
      const rows = await select(T.issues, {
        ...buildFilter(conditions),
        order: 'number.desc',
        limit,
      });
      const ctx = await loadContext(rows);
      return rows.map((row) => shapeIssue(row, ctx));
    },

    async getIssue(key) {
      const issue = await requireIssue(key);
      const ctx = await loadContext([issue], { withComments: true });
      return shapeIssue(issue, ctx, { withComments: true });
    },

    async createIssue(body = {}) {
      const project = await requireProject(body.projectKey ?? body.project);
      const type = oneOf(body.type, TYPES, 'type', 'task');
      const summary = text(body.summary, 'summary', { max: 300 });
      const description = text(body.description, 'description', { max: 20000, required: false });
      const status = oneOf(body.status, STATUSES, 'status', 'todo');
      const priority = oneOf(body.priority, PRIORITIES, 'priority', 'medium');
      const assigneeId = await resolveAssignee(body.assignee);
      const labels = Array.isArray(body.labels) ? body.labels : [];
      const startDate = dateField(body.startDate, 'startDate', today());
      const dueDate = dateField(body.dueDate, 'dueDate', startDate ? addDays(startDate, 7) : null);
      const sourceLang = oneOf(body.sourceLang, LANGS, 'sourceLang', 'es');
      if (startDate && dueDate && daysBetween(startDate, dueDate) < 0) {
        throw badRequest('"dueDate" no puede ser anterior a "startDate"');
      }

      const number = await nextIssueNumber(project.id);
      const issueKey = `${project.key}-${number}`;
      const stamp = now();

      // El sprint se valida antes de insertar: en la nube no hay
      // transacción y una incidencia huérfana no se puede deshacer.
      let sprint = null;
      if (body.sprintId) {
        sprint = await requireSprint(body.sprintId);
        if (sprint.project_id !== project.id) throw badRequest('El sprint pertenece a otro proyecto');
      }

      const created = await request(T.issues, {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          organization_id: await organization(),
          project_id: project.id,
          number,
          key: issueKey,
          type,
          summary,
          description,
          status,
          priority,
          assignee_id: assigneeId ?? null,
          start_date: startDate,
          due_date: dueDate,
          source_lang: sourceLang,
          created_at: stamp,
          updated_at: stamp,
        },
      });
      const row = Array.isArray(created) ? created[0] : created;
      if (!row?.id) throw new HttpError(500, 'No se pudo crear la incidencia');

      await applyLabels(row.id, labels);
      if (sprint) {
        await unlinkIssueFromAllSprints(row.id);
        await linkSprintIssue(sprint.id, row.id);
      }

      const ctx = await loadContext([row], { withComments: true });
      return shapeIssue(row, ctx, { withComments: true });
    },

    async updateIssue(key, body = {}) {
      const issue = await requireIssue(key);
      const type = body.type === undefined ? issue.type : oneOf(body.type, TYPES, 'type');
      const summary = body.summary === undefined ? issue.summary : text(body.summary, 'summary', { max: 300 });
      const description =
        body.description === undefined
          ? issue.description
          : text(body.description, 'description', { max: 20000, required: false });
      const status = body.status === undefined ? issue.status : oneOf(body.status, STATUSES, 'status');
      const priority =
        body.priority === undefined ? issue.priority : oneOf(body.priority, PRIORITIES, 'priority');
      const assigneeId = body.assignee === undefined ? issue.assignee_id : await resolveAssignee(body.assignee);
      const startDate = dateField(body.startDate, 'startDate', issue.start_date ?? null);
      const dueDate = dateField(body.dueDate, 'dueDate', issue.due_date ?? null);
      const sourceLang = oneOf(body.sourceLang, LANGS, 'sourceLang', issue.source_lang ?? 'es');
      if (startDate && dueDate && daysBetween(startDate, dueDate) < 0) {
        throw badRequest('"dueDate" no puede ser anterior a "startDate"');
      }

      // El sprint se resuelve antes de tocar nada: sin transacción, un
      // error a mitad de camino dejaría la incidencia medio actualizada.
      let sprint = null;
      if (body.sprintId !== undefined && body.sprintId) {
        sprint = await requireSprint(body.sprintId);
        if (sprint.project_id !== issue.project_id) throw badRequest('El sprint pertenece a otro proyecto');
      }

      // Solo se manda lo que llega en el cuerpo: lo demás se conserva.
      const patch = { updated_at: now() };
      if (body.type !== undefined) patch.type = type;
      if (body.summary !== undefined) patch.summary = summary;
      if (body.description !== undefined) patch.description = description;
      if (body.status !== undefined) patch.status = status;
      if (body.priority !== undefined) patch.priority = priority;
      if (body.assignee !== undefined) patch.assignee_id = assigneeId ?? null;
      if (body.startDate !== undefined) patch.start_date = startDate;
      if (body.dueDate !== undefined) patch.due_date = dueDate;
      if (body.sourceLang !== undefined) patch.source_lang = sourceLang;

      await request(T.issues, {
        method: 'PATCH',
        query: { id: `eq.${issue.id}` },
        prefer: 'return=representation',
        body: patch,
      });

      if (Array.isArray(body.labels)) await applyLabels(issue.id, body.labels);
      if (body.sprintId !== undefined) {
        await unlinkIssueFromAllSprints(issue.id);
        if (sprint) await linkSprintIssue(sprint.id, issue.id);
      }

      const fresh = await requireIssue(issue.key);
      const ctx = await loadContext([fresh], { withComments: true });
      return shapeIssue(fresh, ctx, { withComments: true });
    },

    async deleteIssue(key) {
      const issue = await requireIssue(key);
      // Se limpian las tablas hijas explícitamente: el esquema puede no
      // declarar ON DELETE CASCADE en todas ellas.
      await request(T.translations, { method: 'DELETE', query: { issue_id: `eq.${issue.id}` } });
      await request(T.issueLabels, { method: 'DELETE', query: { issue_id: `eq.${issue.id}` } });
      await request(T.comments, { method: 'DELETE', query: { issue_id: `eq.${issue.id}` } });
      await request(T.sprintIssues, { method: 'DELETE', query: { issue_id: `eq.${issue.id}` } });
      await request(T.issues, { method: 'DELETE', query: { id: `eq.${issue.id}` } });
      return { deleted: true, key: issue.key };
    },

    /** Guarda una traducción de la incidencia para un idioma concreto. */
    async setTranslation(key, lang, body = {}, provider = 'manual') {
      const issue = await requireIssue(key);
      const target = oneOf(lang, LANGS, 'lang');
      const summary = text(body.summary, 'summary', { max: 300, required: false });
      const description = text(body.description, 'description', { max: 20000, required: false });

      await request(T.translations, {
        method: 'POST',
        query: { on_conflict: 'issue_id,lang' },
        prefer: 'resolution=merge-duplicates',
        body: {
          issue_id: issue.id,
          lang: target,
          summary,
          description,
          provider,
          updated_at: now(),
        },
      });
      return this.getIssue(key);
    },

    async deleteTranslation(key, lang) {
      const issue = await requireIssue(key);
      const target = oneOf(lang, LANGS, 'lang');
      await request(T.translations, {
        method: 'DELETE',
        query: { issue_id: `eq.${issue.id}`, lang: `eq.${target}` },
      });
      return this.getIssue(key);
    },

    async listTranslations(key) {
      const issue = await requireIssue(key);
      const rows = await select(T.translations, { issue_id: `eq.${issue.id}` });
      const result = {};
      for (const row of rows) {
        result[row.lang] = {
          summary: row.summary,
          description: row.description,
          provider: row.provider,
          updatedAt: row.updated_at,
        };
      }
      return result;
    },

    async addComment(key, body = {}) {
      const issue = await requireIssue(key);
      const textBody = text(body.body, 'body', { max: 5000 });
      const authorId = body.authorId === undefined ? null : await resolveAssignee({ id: body.authorId });

      await request(T.comments, {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          issue_id: issue.id,
          author_id: authorId,
          body: textBody,
          created_at: now(),
        },
      });
      return this.getIssue(key);
    },

    async listSprints(filters = {}) {
      const query = {};
      if (filters.project) {
        const project = await requireProject(filters.project);
        query.project_id = `eq.${project.id}`;
      }
      const rows = await select(T.sprints, { ...query, order: 'id.desc' });
      const filtered = filters.state ? rows.filter((sprint) => sprint.state === filters.state) : rows;

      const links = await select(T.sprintIssues, { select: 'sprint_id,issue_id' });
      const counts = new Map();
      for (const link of links) counts.set(link.sprint_id, (counts.get(link.sprint_id) ?? 0) + 1);

      const projectRows = await select(T.projects, {});
      const projectById = new Map(projectRows.map((row) => [row.id, row]));

      return filtered.map((sprint) => ({
        ...shapeSprint(sprint, projectById),
        issueCount: counts.get(sprint.id) ?? 0,
      }));
    },

    async getSprint(id) {
      const sprint = await requireSprint(id);
      const links = await select(T.sprintIssues, { sprint_id: `eq.${sprint.id}`, select: 'issue_id' });
      const issueIds = links.map((link) => link.issue_id);
      const issueRows = issueIds.length
        ? await select(T.issues, { id: inFilter(issueIds), order: 'number.asc' })
        : [];
      const done = issueRows.filter((issue) => issue.status === 'done').length;
      const ctx = await loadContext(issueRows);
      return {
        ...shapeSprint(sprint, ctx.projectById),
        issues: issueRows.map((row) => shapeIssue(row, ctx)),
        stats: { total: issueRows.length, done, remaining: issueRows.length - done },
      };
    },

    async createSprint(body = {}) {
      const project = await requireProject(body.projectKey ?? body.project);
      const name = text(body.name, 'name', { max: 120 });
      const goal = text(body.goal, 'goal', { max: 1000, required: false });
      const startDate = optionalDate(body.startDate, 'startDate');
      const endDate = optionalDate(body.endDate, 'endDate');
      if (startDate && endDate && endDate < startDate) {
        throw badRequest('La fecha de fin no puede ser anterior a la de inicio');
      }

      const created = await request(T.sprints, {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          organization_id: await organization(),
          project_id: project.id,
          name,
          goal,
          state: 'planned',
          start_date: startDate,
          end_date: endDate,
          created_at: now(),
        },
      });
      const row = Array.isArray(created) ? created[0] : created;
      return this.getSprint(row?.id);
    },

    async updateSprint(id, body = {}) {
      const sprint = await requireSprint(id);
      const patch = {};
      if (body.name !== undefined) patch.name = text(body.name, 'name', { max: 120 });
      if (body.goal !== undefined) patch.goal = text(body.goal, 'goal', { max: 1000, required: false });
      if (body.startDate !== undefined) patch.start_date = optionalDate(body.startDate, 'startDate');
      if (body.endDate !== undefined) patch.end_date = optionalDate(body.endDate, 'endDate');

      await request(T.sprints, {
        method: 'PATCH',
        query: { id: `eq.${sprint.id}` },
        prefer: 'return=representation',
        body: patch,
      });
      return this.getSprint(sprint.id);
    },

    async setSprintState(id, state) {
      const sprint = await requireSprint(id);
      const next = oneOf(state, SPRINT_STATES, 'state');
      if (next === 'active') {
        const siblings = await select(T.sprints, {
          project_id: `eq.${sprint.project_id}`,
          state: 'eq.active',
        });
        const alreadyActive = siblings.find((row) => row.id !== sprint.id);
        if (alreadyActive) {
          throw conflict(`El sprint "${alreadyActive.name}" ya está activo en este proyecto`);
        }
      }
      await request(T.sprints, {
        method: 'PATCH',
        query: { id: `eq.${sprint.id}` },
        prefer: 'return=representation',
        body: { state: next },
      });
      return this.getSprint(sprint.id);
    },

    async deleteSprint(id) {
      const sprint = await requireSprint(id);
      await request(T.sprintIssues, { method: 'DELETE', query: { sprint_id: `eq.${sprint.id}` } });
      await request(T.sprints, { method: 'DELETE', query: { id: `eq.${sprint.id}` } });
      return { deleted: true, id: sprint.id };
    },

    async addIssueToSprint(id, issueKey) {
      const sprint = await requireSprint(id);
      const issue = await requireIssue(issueKey);
      if (issue.project_id !== sprint.project_id) {
        throw badRequest('La incidencia pertenece a otro proyecto');
      }
      await unlinkIssueFromAllSprints(issue.id);
      await linkSprintIssue(sprint.id, issue.id);
      return this.getSprint(sprint.id);
    },

    async removeIssueFromSprint(id, issueKey) {
      const sprint = await requireSprint(id);
      const issue = await requireIssue(issueKey);
      await request(T.sprintIssues, {
        method: 'DELETE',
        query: { sprint_id: `eq.${sprint.id}`, issue_id: `eq.${issue.id}` },
      });
      return this.getSprint(sprint.id);
    },

    /** Tablero por estados de un proyecto, con sprint activo y backlog. */
    async board(projectKey) {
      const project = await requireProject(projectKey);
      const [issueRows, sprintRows] = await Promise.all([
        select(T.issues, { project_id: `eq.${project.id}`, order: 'number.asc' }),
        select(T.sprints, { project_id: `eq.${project.id}`, order: 'id.desc' }),
      ]);

      const sprintIds = sprintRows.map((row) => row.id);
      const links = sprintIds.length
        ? await select(T.sprintIssues, { sprint_id: inFilter(sprintIds), select: 'issue_id' })
        : [];
      const inSprint = new Set(links.map((link) => link.issue_id));

      const ctx = await loadContext(issueRows, { projects: [project] });
      const columns = STATUSES.map((status) => ({
        status,
        issues: issueRows.filter((issue) => issue.status === status).map((row) => shapeIssue(row, ctx)),
      }));
      const active = sprintRows.find((sprint) => sprint.state === 'active') ?? null;

      return {
        project: { key: project.key, name: project.name, description: project.description },
        columns,
        activeSprint: shapeSprint(active, ctx.projectById),
        sprints: sprintRows.map((row) => shapeSprint(row, ctx.projectById)),
        backlog: issueRows.filter((issue) => !inSprint.has(issue.id)).map((row) => shapeIssue(row, ctx)),
        users: await members(),
      };
    },
  };
}
