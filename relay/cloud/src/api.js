import { HttpError } from './errors.js';
import { LANGS } from './store.js';

/**
 * API REST local de Operations. Sin ninguna llamada externa.
 */
export function createApi(store, { translator } = {}) {
  const routes = [];

  const route = (method, pattern, handler) => {
    const names = [];
    const regex = new RegExp(
      '^' +
        pattern.replace(/:([A-Za-z]+)/g, (_, name) => {
          names.push(name);
          return '([^/]+)';
        }) +
        '$'
    );
    routes.push({ method, regex, names, handler });
  };

  route('GET', '/api/meta', () => ({
    ...store.meta(),
    langs: LANGS,
    ai: {
      available: Boolean(translator?.available),
      provider: translator?.provider ?? 'none',
    },
  }));

  // El store puede ser síncrono (SQLite local) o asíncrono (Supabase): por eso
  // todo lo que devuelve se espera. Await sobre un valor normal lo devuelve tal cual.
  route('GET', '/api/users', () => store.listUsers());
  route('POST', '/api/users', ({ body }) => store.createUser(body));

  // Resumen ejecutivo con IA: el modelo lee el estado real del sprint y lo explica.
  route('POST', '/api/summary', async ({ body }) => {
    if (!translator?.summarize) {
      const error = new Error('El resumen con IA no está configurado en este servidor.');
      error.status = 503;
      throw error;
    }
    const issues = await store.listIssues({ project: body?.projectKey });
    const payload = issues.map((issue) => ({
      key: issue.key,
      summary: issue.summary,
      status: issue.status,
      priority: issue.priority,
      type: issue.type,
      assignee: issue.assignee?.displayName ?? null,
      sprint: issue.sprint?.name ?? null,
      startDate: issue.startDate ?? null,
      dueDate: issue.dueDate ?? null,
      labels: issue.labels ?? [],
    }));
    return translator.summarize({ issues: payload, lang: body?.lang || 'es' });
  });

  route('GET', '/api/projects', () => store.listProjects());
  route('POST', '/api/projects', ({ body }) => store.createProject(body));
  route('GET', '/api/projects/:key', ({ params }) => store.getProject(params.key));
  route('PATCH', '/api/projects/:key', ({ params, body }) => store.updateProject(params.key, body));

  route('GET', '/api/issues', ({ query }) => store.listIssues(query));
  route('POST', '/api/issues', ({ body }) => store.createIssue(body));
  route('GET', '/api/issues/:key', ({ params }) => store.getIssue(params.key));
  route('PATCH', '/api/issues/:key', ({ params, body }) => store.updateIssue(params.key, body));
  route('DELETE', '/api/issues/:key', ({ params }) => store.deleteIssue(params.key));
  route('POST', '/api/issues/:key/comments', ({ params, body }) => store.addComment(params.key, body));

  route('GET', '/api/sprints', ({ query }) => store.listSprints(query));
  route('POST', '/api/sprints', ({ body }) => store.createSprint(body));
  route('GET', '/api/sprints/:id', ({ params }) => store.getSprint(params.id));
  route('PATCH', '/api/sprints/:id', ({ params, body }) => store.updateSprint(params.id, body));
  route('DELETE', '/api/sprints/:id', ({ params }) => store.deleteSprint(params.id));
  route('POST', '/api/sprints/:id/state', ({ params, body }) => store.setSprintState(params.id, body.state));
  route('POST', '/api/sprints/:id/issues', ({ params, body }) => store.addIssueToSprint(params.id, body.issueKey));
  route('DELETE', '/api/sprints/:id/issues/:key', ({ params }) => store.removeIssueFromSprint(params.id, params.key));

  route('GET', '/api/board', ({ query }) => store.board(query.project));

  return {
    /** Devuelve { handler, params } o null si la ruta no existe. Lanza 405 si el método no encaja. */
    match(method, pathname) {
      let pathExists = false;
      for (const entry of routes) {
        const found = entry.regex.exec(pathname);
        if (!found) continue;
        pathExists = true;
        if (entry.method !== method) continue;
        const params = {};
        entry.names.forEach((name, index) => {
          params[name] = decodeURIComponent(found[index + 1]);
        });
        return { handler: entry.handler, params };
      }
      if (pathExists) throw new HttpError(405, `Método no permitido: ${method} ${pathname}`);
      return null;
    },
  };
}

export { HttpError };
