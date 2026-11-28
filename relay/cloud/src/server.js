import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.js';
import { HttpError } from './errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Dónde vive el front de Operations.
 *
 * Hay tres disposiciones válidas y se busca la primera que exista:
 *   - copia aislada:  relay/public            (este repo, y el espejo de depdoit)
 *   - repo fusionado: <raíz>/public/relay     (Operations en /relay/)
 *   - repo fusionado: <raíz>/public           (Operations como app principal)
 * RELAY_PUBLIC_DIR manda sobre las tres.
 */
function resolvePublicDir() {
  if (process.env.RELAY_PUBLIC_DIR) return path.resolve(process.env.RELAY_PUBLIC_DIR);
  const candidates = [
    path.resolve(HERE, '..', 'public'),
    path.resolve(HERE, '..', '..', 'public', 'relay'),
    path.resolve(HERE, '..', '..', 'public'),
  ];
  return candidates.find((dir) => existsSync(dir)) ?? candidates[0];
}

export const PUBLIC_DIR = resolvePublicDir();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

const MAX_BODY = 2 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Cuerpo de la petición demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new HttpError(400, 'JSON inválido en el cuerpo de la petición'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, relative);
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Prohibido');
    return;
  }
  try {
    const data = await readFile(target);
    const type = MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      'content-type': type,
      'content-length': data.length,
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('No encontrado');
  }
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

/**
 * Normaliza una ruta base de montaje: '' o '/relay'. Nunca con barra final.
 */
export function normalizeBasePath(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '/') return '';
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
  return withSlash.replace(/\/+$/, '');
}

/**
 * Crea el servidor HTTP de Operations.
 *
 * `basePath` permite montarlo bajo un subdirectorio (por ejemplo `/relay`) sin
 * tocar la app que ya vive en la raíz del mismo origen: las rutas de la API y
 * los ficheros estáticos quedan colgando de esa ruta.
 *
 * `storeFactory` permite que cada petición use su propio store — es lo que
 * hace la versión en la nube: el store se ata al token del usuario que llama,
 * para que sea la RLS de Supabase la que decida qué puede ver.
 *
 * @param {{store: object, storeFactory?: Function, translator?: object, token?: string, supabase?: object, publicDir?: string, basePath?: string}} options
 */
export function createServer(options) {
  const server = http.createServer(createRequestHandler(options));
  server.publicDir = options.publicDir ?? PUBLIC_DIR;
  return server;
}

/**
 * Crea el manejador de peticiones sin envolverlo en un servidor HTTP.
 *
 * Sirve para lo mismo, pero desacoplado: en Vercel la función recibe
 * (req, res) y no hay `http.createServer` detrás.
 */
export function createRequestHandler({
  store,
  storeFactory,
  translator,
  token,
  supabase,
  publicDir = PUBLIC_DIR,
  basePath = '',
}) {
  const sharedApi = storeFactory ? null : createApi(store, { translator });
  const base = normalizeBasePath(basePath);

  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { searchParams } = url;
    let { pathname } = url;

    if (base) {
      if (pathname === base) {
        // Como cualquier directorio estático: la barra final hace que las
        // rutas relativas del HTML (estilos, scripts) resuelvan bien.
        res.writeHead(301, { location: `${base}/` }).end();
        return;
      } else if (pathname.startsWith(`${base}/`)) {
        pathname = pathname.slice(base.length);
      } else {
        sendJson(res, 404, { error: 'Ruta no encontrada' });
        return;
      }
    }

    if (!pathname.startsWith('/api/')) {
      await serveStatic(res, pathname);
      return;
    }

    // Acceso: con Supabase configurado se valida su sesión (misma que usa la
    // app de tareas); si no, sirve el token estático de RELAY_TOKEN.
    const header = req.headers.authorization ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : null;

    if (supabase?.available) {
      let user = null;
      try {
        user = await supabase.verify(bearer);
      } catch {
        user = null;
      }
      if (!user) {
        sendJson(res, 401, { error: 'Sesión no válida o ausente' });
        return;
      }
      req.user = user;
    } else if (token) {
      const provided = bearer || readCookie(req, 'relay_token');
      if (provided !== token) {
        sendJson(res, 401, { error: 'Token de acceso inválido o ausente' });
        return;
      }
    }

    try {
      // En la nube cada petición va con su propio store, atado al token de
      // quien llama: es la RLS de Supabase la que filtra qué se ve.
      const requestStore = storeFactory
        ? storeFactory({ user: req.user ?? null, token: bearer, headers: req.headers })
        : store;
      const api = storeFactory ? createApi(requestStore, { translator }) : sharedApi;
      const match = api.match(req.method, pathname);
      if (!match) throw new HttpError(404, `Ruta no encontrada: ${req.method} ${pathname}`);
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
      const query = Object.fromEntries(searchParams.entries());
      const result = await match.handler({ params: match.params, query, body, store: requestStore });
      sendJson(res, req.method === 'POST' && result?.created ? 201 : 200, result ?? { ok: true });
    } catch (error) {
      if (error?.message === '__method__') {
        sendJson(res, 405, { error: `Método no permitido: ${req.method} ${pathname}` });
        return;
      }
      // Un error con `status` propio (503 del proveedor de IA, por ejemplo)
      // también es un error con intención: se respeta.
      const status =
        error instanceof HttpError
          ? error.status
          : typeof error?.status === 'number' && error.status >= 400 && error.status < 600
            ? error.status
            : 500;
      if (status >= 500) console.error('[relay] error interno:', error);
      sendJson(res, status, {
        error: error?.message ?? 'Error interno',
        ...(error?.details ? { details: error.details } : {}),
      });
    }
  };
}
