/**
 * Contrato del adaptador `departify.operations.*` ⇄ objetos de Relay.
 *
 * DECISIÓN (fundador, 27-nov): Relay es la fuente de verdad de Operaciones.
 * El chat de Operaciones de Departify debe leer y escribir los MISMOS objetos
 * que ve el usuario en Relay, no una copia. Este módulo fija, sin I/O y sin
 * activar nada, cómo se traduce cada recurso del business-core a Relay.
 *
 * Estado: DISEÑO + PRUEBAS. Ninguna escritura está activa: el adaptador real no
 * se enchufa hasta reconciliar los datos del business-core (ver
 * docs/operations-adapter.md). Aquí solo hay funciones puras y la matriz de qué
 * se puede traducir sin perder información.
 *
 * Vocabulario del business-core (apps/backend/src/business-core/operations.ts):
 *   estado    draft | planned | active | blocked | completed | cancelled
 *   prioridad low | normal | high | urgent
 * Vocabulario de Relay (src/store.js):
 *   estado    todo | in_progress | in_review | blocked | done
 *   prioridad lowest | low | medium | high | highest
 */

/** Cómo se traduce cada recurso. `exact` = sin pérdida; `partial` = con huecos; `none` = no existe en Relay. */
export const RESOURCE_SUPPORT = Object.freeze({
  projects: {
    level: 'partial',
    relay: 'relay_projects',
    maps: ['title→name', 'description→description'],
    gaps: ['status', 'priority', 'responsible_user_id', 'starts_at', 'due_at', 'goal', 'progress', 'crm_customer_id', 'crm_opportunity_id'],
    note: 'Relay identifica el proyecto por `key` (WEB); el business-core por uuid. La clave se deriva del título y es única por organización.',
  },
  tasks: {
    level: 'exact',
    relay: 'relay_issues (type=task)',
    maps: ['title→summary', 'description→description', 'project_id→project', 'status→status', 'priority→priority', 'responsible_user_id→assignee_id', 'due_at→due_date'],
    gaps: ['parent_task_id (usar épica/historia)', 'status=cancelled'],
    note: '`cancelled` no existe en Relay: se rechaza en vez de aproximarlo a `done` (mentiría sobre el trabajo).',
  },
  incidents: {
    level: 'partial',
    relay: 'relay_issues (type=bug)',
    maps: ['title→summary', 'description→description', 'project_id→project', 'priority→priority', 'status→status'],
    gaps: ['work_order_id (enlace a orden de campo)'],
    note: 'open→todo, investigating→in_progress, resolved→done.',
  },
  'work-orders': {
    level: 'partial',
    relay: 'relay_issues + etiquetas de campo (instalacion|reparacion|mantenimiento|revision)',
    maps: ['summary→summary', 'scheduled_for→start_date', 'status→status', 'priority→priority'],
    gaps: ['reference', 'customer_name', 'technician (texto libre; Relay usa un usuario)', 'report'],
    note: 'Field Service Manager de Relay deriva sus vistas de las etiquetas; customer_name y technician no tienen columna propia todavía.',
  },
  comments: { level: 'exact', relay: 'relay_comments', maps: ['task_id→issue', 'body→body'], gaps: [], note: '' },
  milestones: { level: 'none', relay: null, maps: [], gaps: ['todo'], note: 'Sin equivalente: permanece en el business-core hasta decidir.' },
  checklists: { level: 'none', relay: null, maps: [], gaps: ['todo'], note: 'Sin equivalente: permanece en el business-core hasta decidir.' },
  dependencies: { level: 'none', relay: null, maps: [], gaps: ['todo'], note: 'Sin equivalente: permanece en el business-core hasta decidir.' },
  allocations: { level: 'none', relay: null, maps: [], gaps: ['todo'], note: 'Planificación de personas: Relay la cubre con el FSM por técnico, no con asignaciones por proyecto.' },
  'purchase-requests': {
    level: 'none',
    relay: null,
    maps: [],
    gaps: ['todo'],
    note: 'Pertenece al ERP (Compras), que permanece independiente. No se mueve a Relay.',
  },
  'work-order-links': { level: 'none', relay: null, maps: [], gaps: ['todo'], note: 'Se resuelve con etiquetas/enlaces de Relay en una fase posterior.' },
});

const STATUS_TO_RELAY = Object.freeze({ draft: 'todo', planned: 'todo', active: 'in_progress', blocked: 'blocked', completed: 'done' });
const STATUS_FROM_RELAY = Object.freeze({ todo: 'planned', in_progress: 'active', in_review: 'active', blocked: 'blocked', done: 'completed' });
const PRIORITY_TO_RELAY = Object.freeze({ low: 'low', normal: 'medium', high: 'high', urgent: 'highest' });
const PRIORITY_FROM_RELAY = Object.freeze({ lowest: 'low', low: 'low', medium: 'normal', high: 'high', highest: 'urgent' });
const INCIDENT_TO_RELAY = Object.freeze({ open: 'todo', investigating: 'in_progress', resolved: 'done' });
const INCIDENT_FROM_RELAY = Object.freeze({ todo: 'open', in_progress: 'investigating', in_review: 'investigating', blocked: 'investigating', done: 'resolved' });

export class ContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
  }
}

function lookup(table, value, what) {
  if (value === undefined) return undefined;
  if (!Object.hasOwn(table, value)) {
    throw new ContractError('UNSUPPORTED_VALUE', `${what} "${value}" no tiene equivalente en Relay`);
  }
  return table[value];
}

/** `2026-12-01T10:00:00+01:00` → `2026-12-01` (Relay guarda fechas, no instantes). */
function toDate(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  if (!match) throw new ContractError('INVALID_DATE', `Fecha no válida: ${value}`);
  return match[1];
}

/**
 * business-core → cuerpo de creación/edición de Relay.
 * Devuelve SOLO campos que Relay entiende; lo demás se informa en `dropped` para
 * que quien llama lo muestre en vez de perderlo en silencio.
 */
export function toRelayIssue(resource, payload = {}) {
  const support = RESOURCE_SUPPORT[resource];
  if (!support || support.level === 'none') {
    throw new ContractError('NOT_IN_RELAY', `"${resource}" no vive en Relay: ${support?.note ?? 'recurso desconocido'}`);
  }
  const body = {};
  const dropped = [];
  const take = (from, to, transform = (value) => value) => {
    if (payload[from] !== undefined) body[to] = transform(payload[from]);
  };

  if (resource === 'tasks') {
    body.type = 'task';
    take('title', 'summary');
    take('description', 'description');
    take('project_id', 'project');
    take('status', 'status', (value) => lookup(STATUS_TO_RELAY, value, 'estado'));
    take('priority', 'priority', (value) => lookup(PRIORITY_TO_RELAY, value, 'prioridad'));
    take('responsible_user_id', 'assignee');
    take('due_at', 'dueDate', toDate);
    if (payload.parent_task_id !== undefined) dropped.push('parent_task_id');
  } else if (resource === 'incidents') {
    body.type = 'bug';
    take('title', 'summary');
    take('description', 'description');
    take('project_id', 'project');
    take('status', 'status', (value) => lookup(INCIDENT_TO_RELAY, value, 'estado de incidencia'));
    take('priority', 'priority', (value) => lookup(PRIORITY_TO_RELAY, value, 'prioridad'));
    if (payload.work_order_id !== undefined) dropped.push('work_order_id');
  } else if (resource === 'work-orders') {
    body.type = 'task';
    take('summary', 'summary');
    take('scheduled_for', 'startDate', toDate);
    take('status', 'status', (value) => lookup({ solicitud: 'todo', programada: 'todo', en_curso: 'in_progress' }, value, 'estado de orden'));
    take('priority', 'priority', (value) => lookup({ normal: 'medium', urgente: 'highest', programado: 'low' }, value, 'prioridad de orden'));
    for (const field of ['reference', 'customer_name', 'technician', 'report']) if (payload[field] !== undefined) dropped.push(field);
  } else if (resource === 'projects') {
    take('title', 'name');
    take('description', 'description');
    for (const field of support.gaps) if (payload[field] !== undefined) dropped.push(field);
  } else if (resource === 'comments') {
    take('task_id', 'issueKey');
    take('body', 'body');
  }
  return { body, dropped };
}

/** Objeto de Relay → forma del business-core (lo que verá el chat). */
export function fromRelayIssue(resource, issue) {
  if (!issue || typeof issue !== 'object') throw new ContractError('INVALID_OBJECT', 'Objeto de Relay vacío');
  if (resource === 'projects') {
    return { id: issue.id, key: issue.key, title: issue.name, description: issue.description ?? '' };
  }
  const base = {
    id: issue.id,
    key: issue.key,
    title: issue.summary,
    description: issue.description ?? '',
    priority: PRIORITY_FROM_RELAY[issue.priority] ?? 'normal',
    responsible_user_id: issue.assignee?.id ?? issue.assigneeId ?? null,
    due_at: issue.dueDate ?? null,
  };
  if (resource === 'incidents') return { ...base, status: INCIDENT_FROM_RELAY[issue.status] ?? 'open' };
  return { ...base, status: STATUS_FROM_RELAY[issue.status] ?? 'planned' };
}

/**
 * Enlace profundo del Portal a un objeto de Relay (lo que devuelve el chat como
 * `workspace`). Siempre bajo la ruta canónica `/operaciones`.
 */
export function operationsDeepLink({ projectKey, view, issueKey } = {}) {
  const params = new URLSearchParams();
  if (projectKey) params.set('project', String(projectKey).toUpperCase());
  if (view) params.set('view', String(view));
  if (issueKey) params.set('issue', String(issueKey).toUpperCase());
  const query = params.toString();
  return query ? `/operaciones?${query}` : '/operaciones';
}

/**
 * Reglas que el adaptador real debe cumplir (se verifican en su suite cuando se
 * implemente la escritura; aquí quedan como contrato legible).
 */
export const WRITE_GUARDRAILS = Object.freeze([
  'Toda escritura pasa por el Approval Gate del business-core antes de llegar a Relay.',
  'Idempotencia: la clave de mutación del business-core se guarda como recibo; reintentar no duplica la incidencia.',
  'Auditoría: cada escritura queda en operations_audit con actor, organización, recurso y clave de Relay.',
  'La organización sale de la sesión autenticada y se verifica contra membresía; nunca de los argumentos de la herramienta.',
  'Solo owner puede escribir (misma regla que authorizeOperations del business-core).',
  'Un valor sin equivalente (p. ej. status=cancelled) se rechaza con ContractError; no se aproxima.',
  'Los campos que Relay no guarda se devuelven en `dropped`; no se descartan en silencio.',
]);
