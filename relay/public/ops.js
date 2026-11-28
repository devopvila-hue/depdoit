/**
 * src/kpis.js — la aritmética de una pantalla de operaciones.
 *
 * Todo aquí es puro: entra un conjunto de incidencias y sale lo que se pinta.
 * Sin DOM, sin red, sin reloj interno (la fecha se pasa siempre como
 * argumento) para que se pueda testear y para que el módulo se comporte igual
 * en cualquier zona horaria.
 */

export const STATUSES = ['todo', 'in_progress', 'in_review', 'blocked', 'done'];
export const PRIORITIES = ['highest', 'high', 'medium', 'low', 'lowest'];
export const STATUS_LABELS = {
  todo: 'Por hacer',
  in_progress: 'En curso',
  in_review: 'En revisión',
  blocked: 'Bloqueada',
  done: 'Hecha',
};
export const PRIORITY_LABELS = {
  highest: 'Crítica',
  high: 'Alta',
  medium: 'Media',
  low: 'Baja',
  lowest: 'Mínima',
};

const DAY = 86400000;

/** Fecha ISO (YYYY-MM-DD) de hace `days` días respecto a `today`. */
export function isoOffset(today, days) {
  const base = new Date(`${today}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

/** Días completos entre dos fechas ISO. */
export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
}

/**
 * Convierte el dataset de demostración en incidencias con fechas reales.
 *
 * Las fechas del dataset son offsets en días ("-4" = hace cuatro días) para
 * que la demo se vea siempre actual: abierta en un mes, el Gantt sigue
 * teniendo su línea de "hoy" en el sitio correcto y el aging no miente.
 */
export function materialize(dataset, today) {
  const people = dataset.people ?? [];
  const personById = new Map(people.map((p) => [p.id, p]));
  const sprintById = new Map((dataset.sprints ?? []).map((s) => [s.id, s]));

  const issues = (dataset.issues ?? []).map((issue) => {
    const sprint = issue.sprint ? sprintById.get(issue.sprint) : null;
    return {
      ...issue,
      createdAt: isoOffset(today, issue.createdOffset ?? 0),
      startAt: issue.startOffset === undefined ? null : isoOffset(today, issue.startOffset),
      dueAt: issue.dueOffset === undefined ? null : isoOffset(today, issue.dueOffset),
      resolvedAt: issue.resolvedOffset === undefined ? null : isoOffset(today, issue.resolvedOffset),
      sprintName: sprint?.name ?? null,
      assigneeName: issue.assignee ? personById.get(issue.assignee)?.name ?? null : null,
      points: issue.points ?? 0,
      labels: issue.labels ?? [],
      ageDays: issue.createdOffset === undefined ? 0 : -issue.createdOffset,
    };
  });

  const sprints = (dataset.sprints ?? []).map((sprint) => ({
    ...sprint,
    start: isoOffset(today, sprint.startOffset),
    end: isoOffset(today, sprint.endOffset),
    daysLeft: daysBetween(today, isoOffset(today, sprint.endOffset)),
    totalDays: Math.max(1, daysBetween(isoOffset(today, sprint.startOffset), isoOffset(today, sprint.endOffset)) + 1),
  }));

  return { ...dataset, people, sprints, issues, today };
}

/** Recuento por estado. */
export function statusCounts(issues) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const issue of issues) {
    if (counts[issue.status] === undefined) continue;
    counts[issue.status] += 1;
  }
  return counts;
}

/** Recuento por prioridad (solo lo que no está hecho). */
export function priorityCounts(issues) {
  const counts = Object.fromEntries(PRIORITIES.map((p) => [p, 0]));
  for (const issue of issues) {
    if (issue.status === 'done') continue;
    if (counts[issue.priority] === undefined) continue;
    counts[issue.priority] += 1;
  }
  return counts;
}

/**
 * Antigüedad de lo que sigue abierto: 0-2, 3-7, 8-14, 15+.
 * Es la métrica que más duele en una consola de operaciones.
 */
export function agingBuckets(issues, today) {
  const buckets = [
    { id: '0-2', label: '0–2 días', max: 2, count: 0, issues: [] },
    { id: '3-7', label: '3–7 días', max: 7, count: 0, issues: [] },
    { id: '8-14', label: '8–14 días', max: 14, count: 0, issues: [] },
    { id: '15+', label: '15+ días', max: Infinity, count: 0, issues: [] },
  ];
  for (const issue of issues) {
    if (issue.status === 'done') continue;
    const age = daysBetween(issue.createdAt, today);
    const bucket = buckets.find((b) => age <= b.max);
    bucket.count += 1;
    bucket.issues.push(issue);
  }
  return buckets;
}

/**
 * Carga por persona: puntos asignados frente a capacidad del sprint.
 * `ratio` es el porcentaje de capacidad consumido.
 */
export function loadByPerson(issues, people, sprintId = null) {
  return people.map((person) => {
    const assigned = issues.filter(
      (issue) => issue.assignee === person.id && (sprintId ? issue.sprint === sprintId : true)
    );
    const points = assigned
      .filter((issue) => issue.status !== 'done')
      .reduce((total, issue) => total + (issue.points ?? 0), 0);
    const capacity = person.capacity ?? 0;
    return {
      ...person,
      assigned: assigned.length,
      open: assigned.filter((issue) => issue.status !== 'done').length,
      points,
      capacity,
      ratio: capacity ? Math.round((points / capacity) * 100) : 0,
      overloaded: capacity > 0 && points > capacity,
    };
  });
}

/**
 * Burndown del sprint: ideal (lineal) frente a real (puntos por cerrar).
 * `history` se reconstruye con las incidencias ya resueltas.
 */
export function burndown(sprint, issues, today) {
  if (!sprint) return [];
  const sprintIssues = issues.filter((issue) => issue.sprint === sprint.id);
  const total = sprintIssues.reduce((sum, issue) => sum + (issue.points ?? 0), 0);
  const series = [];
  let remaining = total;
  let remainingPoints = total;
  for (let day = 0; day <= sprint.totalDays; day += 1) {
    const date = isoOffset(sprint.start, day);
    const ideal = Math.max(0, total * (1 - day / sprint.totalDays));
    if (day > 0) {
      const closedThatDay = sprintIssues
        .filter((issue) => issue.resolvedAt === date)
        .reduce((sum, issue) => sum + (issue.points ?? 0), 0);
      remainingPoints = Math.max(0, remainingPoints - closedThatDay);
    }
    series.push({
      date,
      day,
      ideal: Math.round(ideal * 10) / 10,
      remaining: Math.round(remainingPoints * 10) / 10,
      isFuture: date > today,
    });
    remaining = remainingPoints;
  }
  return series;
}

/**
 * Riesgo del sprint. Devuelve un veredicto y las razones, no solo un número:
 * una consola de operaciones explica, no solo avisa.
 */
export function sprintRisk(sprint, issues, today) {
  if (!sprint) {
    return { level: 'none', score: 0, risks: [], remainingPoints: 0, daysLeft: 0, velocity: 0 };
  }
  const sprintIssues = issues.filter((issue) => issue.sprint === sprint.id);
  const open = sprintIssues.filter((issue) => issue.status !== 'done');
  const remainingPoints = open.reduce((sum, issue) => sum + (issue.points ?? 0), 0);
  const daysLeft = sprint.daysLeft;
  const risks = [];

  const blocked = open.filter((issue) => issue.status === 'blocked');
  if (blocked.length) {
    risks.push({
      code: 'blocked',
      severity: blocked.length >= 3 ? 'high' : 'medium',
      issueIds: blocked.map((issue) => issue.id),
      message: `${blocked.length} incidencia${blocked.length === 1 ? '' : 's'} bloqueada${blocked.length === 1 ? '' : 's'} sin desbloquear`,
    });
  }

  const overdue = open.filter((issue) => issue.dueAt && issue.dueAt < today);
  if (overdue.length) {
    risks.push({
      code: 'overdue',
      severity: 'high',
      issueIds: overdue.map((issue) => issue.id),
      message: `${overdue.length} vencida${overdue.length === 1 ? '' : 's'} con fecha superada`,
    });
  }

  // Ritmo necesario: puntos por día restante contra lo que se suele cerrar.
  const elapsed = Math.max(1, sprint.totalDays - daysLeft);
  const closedPoints = sprintIssues
    .filter((issue) => issue.status === 'done')
    .reduce((sum, issue) => sum + (issue.points ?? 0), 0);
  const velocity = closedPoints / elapsed;
  const needed = daysLeft > 0 ? remainingPoints / daysLeft : remainingPoints;
  if (daysLeft > 0 && needed > velocity * 1.15) {
    risks.push({
      code: 'pace',
      severity: needed > velocity * 1.6 ? 'high' : 'medium',
      message: `Se necesitan ${needed.toFixed(1)} pts/día y el ritmo es ${velocity.toFixed(1)} pts/día`,
    });
  }

  const noOwner = open.filter((issue) => !issue.assignee);
  if (noOwner.length) {
    risks.push({
      code: 'unassigned',
      severity: 'low',
      issueIds: noOwner.map((issue) => issue.id),
      message: `${noOwner.length} sin responsable asignado`,
    });
  }

  const severityWeight = { high: 34, medium: 18, low: 8 };
  const score = Math.min(100, risks.reduce((sum, risk) => sum + (severityWeight[risk.severity] ?? 0), 0));
  const level = score >= 60 ? 'critical' : score >= 30 ? 'elevated' : score > 0 ? 'watch' : 'healthy';
  return { level, score, risks, remainingPoints, daysLeft, velocity: Math.round(velocity * 10) / 10 };
}

/** Cifras de cabecera: lo que se mira de un vistazo en una ops review. */
export function computeSummary(issues, { today, sprint } = {}) {
  const open = issues.filter((issue) => issue.status !== 'done');
  const counts = statusCounts(issues);
  const overdue = open.filter((issue) => issue.dueAt && issue.dueAt < today);
  const dueThisWeek = open.filter(
    (issue) => issue.dueAt && issue.dueAt >= today && daysBetween(today, issue.dueAt) <= 7
  );

  const closed = issues.filter((issue) => issue.status === 'done' && issue.resolvedAt);
  const cycleDays = closed.length
    ? Math.round(
        closed.reduce((sum, issue) => sum + daysBetween(issue.createdAt, issue.resolvedAt), 0) / closed.length
      )
    : 0;

  const throughput = issues.filter(
    (issue) => issue.status === 'done' && issue.resolvedAt && daysBetween(issue.resolvedAt, today) <= 7
  ).length;

  const risk = sprintRisk(sprint, issues, today);

  return {
    total: issues.length,
    open: open.length,
    inProgress: counts.in_progress,
    blocked: counts.blocked,
    inReview: counts.in_review,
    done: counts.done,
    overdue: overdue.length,
    dueThisWeek: dueThisWeek.length,
    cycleDays,
    throughput,
    critical: open.filter((issue) => issue.priority === 'highest').length,
    risk,
  };
}

/**
 * Throughput por día de los últimos `days` días: incidencias cerradas por día.
 * Es la curva que de verdad explica el rendimiento de un equipo.
 */
export function throughputSeries(issues, today, days = 14) {
  const series = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = isoOffset(today, -offset);
    const closed = issues.filter((issue) => issue.status === 'done' && issue.resolvedAt === date);
    const opened = issues.filter((issue) => issue.createdAt === date);
    series.push({ date, closed: closed.length, opened: opened.length, points: closed.reduce((s, i) => s + (i.points ?? 0), 0) });
  }
  return series;
}

/** Fila del panel de señales: texto corto + peso, para ordenar por urgencia. */
export function operationSignals(issues, { today, sprint }) {
  const signals = [];
  const risk = sprintRisk(sprint, issues, today);
  for (const item of risk.risks) {
    signals.push({
      id: `risk-${item.code}`,
      kind: 'risk',
      severity: item.severity,
      title: item.message,
      issueIds: item.issueIds ?? [],
    });
  }

  const stale = issues.filter((issue) => issue.status === 'in_review' && issue.ageDays >= 6);
  if (stale.length) {
    signals.push({
      id: 'stale-review',
      kind: 'risk',
      severity: 'medium',
      title: `${stale.length} en revisión desde hace más de 6 días`,
      issueIds: stale.map((issue) => issue.id),
    });
  }

  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  signals.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
  return signals;
}
