import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedPortalOrigins,
  createEmbeddedBridge,
  isEmbeddedRequest,
  parseSessionMessage,
  parseThemeMessage,
  themeFromSearch,
  readDeepLink,
  PRODUCTION_PORTAL_ORIGIN,
} from '../public/embedded.js';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'a'.repeat(40);

function sessionMessage(overrides = {}) {
  return {
    type: 'departify:session',
    version: 1,
    session: {
      access_token: TOKEN,
      refresh_token: 'r'.repeat(20),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: 'user-1' },
      organizationId: ORG_A,
      ...overrides,
    },
  };
}

/** Ventana mínima: guarda el listener y deja disparar mensajes a mano. */
function harness({ origins = [PRODUCTION_PORTAL_ORIGIN], now } = {}) {
  let listener = null;
  const sent = [];
  const parent = { postMessage: (message, origin) => sent.push({ message, origin }) };
  const themes = [];
  const orgChanges = [];
  const win = { addEventListener: (type, fn) => { if (type === 'message') listener = fn; } };
  const bridge = createEmbeddedBridge({
    win,
    parent,
    origins,
    now,
    timeoutMs: 40,
    onTheme: (theme) => themes.push(theme),
    onOrganizationChange: (change) => orgChanges.push(change),
  });
  const deliver = (data, { origin = PRODUCTION_PORTAL_ORIGIN, source = parent } = {}) =>
    listener({ data, origin, source });
  return { bridge, deliver, sent, themes, orgChanges, parent };
}

test('solo se considera embebido con ?embedded=1 y un padre', () => {
  assert.equal(isEmbeddedRequest('?embedded=1', true), true);
  assert.equal(isEmbeddedRequest('?embedded=1', false), false);
  assert.equal(isEmbeddedRequest('?embedded=0', true), false);
  assert.equal(isEmbeddedRequest('', true), false);
});

test('la lista blanca en producción es solo el Portal; localhost admite orígenes locales', () => {
  const prod = allowedPortalOrigins({ hostname: 'tasks.departify.app', extra: ['http://localhost:5173', 'https://evil.example'] });
  assert.deepEqual([...prod], [PRODUCTION_PORTAL_ORIGIN]);
  const local = allowedPortalOrigins({ hostname: 'localhost', extra: ['http://localhost:5173', 'not-a-url'] });
  assert.deepEqual([...local].sort(), [PRODUCTION_PORTAL_ORIGIN, 'http://localhost:5173'].sort());
});

test('parseSessionMessage rechaza versiones, tokens y organizaciones inválidos', () => {
  assert.ok(parseSessionMessage(sessionMessage()));
  assert.equal(parseSessionMessage({ ...sessionMessage(), version: 2 }), null);
  assert.equal(parseSessionMessage({ ...sessionMessage(), type: 'otra' }), null);
  assert.equal(parseSessionMessage(sessionMessage({ access_token: 'corto' })), null);
  assert.equal(parseSessionMessage(sessionMessage({ organizationId: 'no-uuid' })), null);
  assert.equal(parseSessionMessage(sessionMessage({ organizationId: undefined })), null);
  assert.equal(parseSessionMessage(null), null);
  assert.equal(parseSessionMessage([]), null);
});

test('parseSessionMessage normaliza expires_at de segundos a milisegundos y no conserva el refresh_token', () => {
  const parsed = parseSessionMessage(sessionMessage({ expires_at: 1_900_000_000 }));
  assert.equal(parsed.expiresAt, 1_900_000_000_000);
  assert.equal('refreshToken' in parsed, false);
  assert.equal(JSON.stringify(parsed).includes('rrrrr'), false);
});

test('parseThemeMessage exige source del Portal y un tema resuelto válido', () => {
  const ok = { type: 'departify:theme', version: 1, source: 'departify-portal', preference: 'default-white', resolved: 'light' };
  assert.equal(parseThemeMessage(ok), 'light');
  assert.equal(parseThemeMessage({ ...ok, resolved: 'dark' }), 'dark');
  assert.equal(parseThemeMessage({ ...ok, resolved: 'sepia' }), null);
  assert.equal(parseThemeMessage({ ...ok, source: 'otro' }), null);
  assert.equal(parseThemeMessage({ ...ok, version: 9 }), null);
});

test('themeFromSearch lee solo light o dark', () => {
  assert.equal(themeFromSearch('?theme=light'), 'light');
  assert.equal(themeFromSearch('?theme=dark&x=1'), 'dark');
  assert.equal(themeFromSearch('?theme=glass'), null);
  assert.equal(themeFromSearch(''), null);
});

test('getToken pide la sesión al Portal y se resuelve cuando llega', async () => {
  const h = harness();
  const pending = h.bridge.getToken();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].message.type, 'departify:session-request');
  assert.equal(h.sent[0].origin, PRODUCTION_PORTAL_ORIGIN);
  h.deliver(sessionMessage());
  assert.equal(await pending, TOKEN);
  assert.equal(h.bridge.organizationId(), ORG_A);
  // Con token vigente no vuelve a preguntar.
  assert.equal(await h.bridge.getToken(), TOKEN);
  assert.equal(h.sent.length, 1);
});

test('ignora mensajes de otro origen o que no vienen de la ventana padre', async () => {
  const h = harness();
  const pending = h.bridge.getToken();
  h.deliver(sessionMessage(), { origin: 'https://evil.example' });
  h.deliver(sessionMessage(), { source: { postMessage() {} } });
  await assert.rejects(pending, (error) => error.status === 401);
  assert.equal(h.bridge.organizationId(), null);
});

test('getToken falla con un error explicable si el Portal no responde', async () => {
  const h = harness();
  await assert.rejects(h.bridge.getToken(), /Portal no entreg/);
});

test('un token caducado se vuelve a pedir; invalidate fuerza la petición', async () => {
  let clock = 1_000_000;
  const h = harness({ now: () => clock });
  const first = h.bridge.getToken();
  h.deliver(sessionMessage({ expires_at: (clock + 120_000) / 1000 }));
  await first;
  assert.equal(h.sent.length, 1);

  clock += 100_000; // dentro del margen de 30 s de la caducidad
  const second = h.bridge.getToken();
  assert.equal(h.sent.length, 2);
  h.deliver(sessionMessage({ expires_at: (clock + 3_600_000) / 1000 }));
  await second;

  h.bridge.invalidate();
  const third = h.bridge.getToken();
  assert.equal(h.sent.length, 3);
  h.deliver(sessionMessage());
  await third;
});

test('un cambio de empresa se notifica y reemplaza la organización activa', async () => {
  const h = harness();
  const first = h.bridge.getToken();
  h.deliver(sessionMessage());
  await first;
  assert.deepEqual(h.orgChanges, []);
  h.deliver(sessionMessage({ organizationId: ORG_B }));
  assert.deepEqual(h.orgChanges, [{ organizationId: ORG_B, previousOrganizationId: ORG_A }]);
  assert.equal(h.bridge.organizationId(), ORG_B);
});

test('el tema del Portal se aplica sin recargar y solo si es válido', () => {
  const h = harness();
  h.deliver({ type: 'departify:theme', version: 1, source: 'departify-portal', preference: 'default-white', resolved: 'light' });
  h.deliver({ type: 'departify:theme', version: 1, source: 'departify-portal', preference: 'default-black', resolved: 'dark' });
  h.deliver({ type: 'departify:theme', version: 1, source: 'departify-portal', resolved: 'light' }, { origin: 'https://evil.example' });
  assert.deepEqual(h.themes, ['light', 'dark']);
});

test('requestTheme usa el origen aprendido tras hablar con el Portal', async () => {
  const h = harness({ origins: [PRODUCTION_PORTAL_ORIGIN, 'http://localhost:5173'] });
  h.bridge.requestTheme();
  assert.equal(h.sent.length, 2); // antes de oír al Portal se le habla a cada origen permitido
  h.sent.length = 0;
  const pending = h.bridge.getToken();
  h.sent.length = 0;
  h.deliver(sessionMessage(), { origin: 'http://localhost:5173' });
  await pending;
  h.bridge.requestTheme();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].origin, 'http://localhost:5173');
  assert.equal(h.sent[0].message.source, 'departify-app');
});

test('enlaces profundos: solo claves y vistas con la forma exacta', () => {
  assert.deepEqual(readDeepLink('?project=web&view=board&issue=web-12'), { project: 'WEB', view: 'board', issue: 'WEB-12' });
  assert.deepEqual(readDeepLink('?project=../etc&view=<script>&issue=WEB-x'), { project: null, view: null, issue: null });
  assert.deepEqual(readDeepLink(''), { project: null, view: null, issue: null });
  assert.equal(readDeepLink('?view=gantt').view, 'gantt');
});

test('el preset Default del portal viaja con el tema y en la URL inicial', async () => {
  const Embedded = await import('../public/embedded.js');
  const message = { type: 'departify:theme', version: 1, source: 'departify-portal', resolved: 'light', preference: 'default-white' };
  assert.equal(Embedded.parseThemePreference(message), 'default-white');
  assert.equal(Embedded.parseThemePreference({ ...message, preference: 'inventado' }), null);
  // Un mensaje inválido no aporta preset aunque lo traiga.
  assert.equal(Embedded.parseThemePreference({ ...message, source: 'otro' }), null);
  assert.equal(Embedded.themePreferenceFromSearch('?embedded=1&theme=dark&themePreference=default-black'), 'default-black');
  assert.equal(Embedded.themePreferenceFromSearch('?themePreference=<script>'), null);
  assert.deepEqual(Embedded.APP_THEME_PRESETS, ['default-black', 'default-white']);
  assert.ok(!Embedded.DEEP_LINK_VIEWS.includes('campo'), 'Field Service ya no es una vista de Operations');
});
