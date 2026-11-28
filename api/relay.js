/**
 * api/relay.js — la API de Operations en Vercel (serverless).
 *
 * En local, Operations corre como un proceso Node con su SQLite. En producción no
 * hay disco: los datos viven en Supabase (`relay_*`) y esta función hace de
 * puente entre el navegador y PostgREST.
 *
 * Lo importante: cada petición usa el token de quien llama, así que es la RLS
 * de Supabase —la misma que protege las tareas de Departify— la que decide qué
 * se ve. La sesión es la misma: `localStorage['depdoit:session']`.
 *
 * Variables de entorno en Vercel:
 *   SUPABASE_URL, SUPABASE_ANON_KEY  (obligatorias)
 *   LLM_API_KEY, LLM_BASE_URL, LLM_MODEL  (opcionales: traducción automática)
 */

import { createRequestHandler } from '../relay/cloud/src/server.js';
import { createSupabaseVerifier } from '../relay/cloud/src/supabase-auth.js';
import { createSupabaseStore } from '../relay/cloud/src/store-supabase.js';
import { createTranslator } from '../relay/cloud/src/translate.js';

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

const supabase = createSupabaseVerifier({
  url: SUPABASE_URL,
  anonKey: SUPABASE_ANON_KEY,
});

const translator = createTranslator(process.env);

/**
 * La función vive en /api/relay, pero el front pide /relay/api (para que la
 * ruta sea relativa y el conjunto cuelgue de /relay). Vercel puede dejar la
 * URL como una u otra según el rewrite, así que se aceptan las dos.
 */
function normalizePath(url) {
  const parsed = new URL(url, 'http://localhost');
  const { pathname } = parsed;
  if (pathname === '/relay/api' || pathname.startsWith('/relay/api/')) {
    return `${pathname.slice('/relay'.length)}${parsed.search}`;
  }
  if (pathname === '/api/relay' || pathname.startsWith('/api/relay/')) {
    return `/api${pathname.slice('/api/relay'.length)}${parsed.search}`;
  }
  return `${pathname}${parsed.search}`;
}

/** Cabecera con la empresa activa (solo la manda el modo embebido). */
export const ORGANIZATION_HEADER = 'x-relay-organization';

export function organizationFromHeaders(headers = {}) {
  const raw = headers[ORGANIZATION_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const handler = createRequestHandler({
  translator,
  supabase,
  storeFactory: ({ token, headers }) => {
    // Embebido en el Portal: la empresa activa la elige el Portal y viaja en
    // `X-Relay-Organization`. No se confía: el store la comprueba contra la
    // membresía real del usuario y filtra todo por ella.
    const requested = organizationFromHeaders(headers);
    return createSupabaseStore({
      url: SUPABASE_URL,
      anonKey: SUPABASE_ANON_KEY,
      token,
      ...(requested ? { organizationId: requested, scopeToOrganization: true } : {}),
    });
  },
});

export default async function relay(req, res) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error:
          'Operations en la nube necesita SUPABASE_URL y SUPABASE_ANON_KEY en las variables de entorno.',
      })
    );
    return;
  }
  req.url = normalizePath(req.url);
  await handler(req, res);
}
