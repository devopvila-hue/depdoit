import { readFileSync } from 'node:fs';

const LANG_NAMES = {
  es: 'español',
  en: 'english',
  ro: 'română',
  hu: 'magyar',
};

/** Lee la clave de la API desde el entorno o desde un fichero local. */
export function readApiKey(env = process.env) {
  const fromEnv = env.LLM_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const keyFile = env.RELAY_LLM_KEY_FILE?.trim();
  if (keyFile) {
    try {
      const value = readFileSync(keyFile, 'utf8').trim();
      if (value) return value;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Proveedor de IA.
 *
 * Por defecto NO sale nada de la máquina: sin clave de API el proveedor
 * queda deshabilitado y el resumen con IA no está disponible.
 * Con clave configurada se usa un endpoint de chat compatible con OpenAI
 * (proveedor de IA configurado) y solo se envía el estado del sprint: claves,
 * resúmenes, estados, responsables y fechas. Nunca el contenido completo.
 */
export function createTranslator(env = process.env) {
  const apiKey = readApiKey(env);
  const baseUrl = (env.LLM_BASE_URL?.trim() || 'https://api.minimax.io/v1').replace(/\/+$/, '');
  const model = env.LLM_MODEL?.trim() || 'MiniMax-M2';

  const available = Boolean(apiKey);
  const providerName = available ? `llm:${model}` : 'none';

  function chatUrl() {
    return baseUrl.includes('?')
      ? `${baseUrl}&endpoint=/chat/completions`
      : `${baseUrl}/chat/completions`;
  }

  async function chat(messages, { temperature = 0.2 } = {}) {
    const payload = {
      model,
      messages,
      temperature,
      response_format: { type: 'json_object' },
    };

    const response = await fetch(chatUrl(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const error = new Error(`El proveedor respondió ${response.status}: ${detail.slice(0, 200)}`);
      error.status = 502;
      throw error;
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content ?? '';
    const parsed = parseJson(content);
    if (!parsed) {
      const error = new Error('El proveedor no devolvió JSON válido');
      error.status = 502;
      throw error;
    }
    return parsed;
  }

  /**
   * Resumen ejecutivo del estado de las incidencias.
   *
   * Es la pieza que se enseña: el modelo lee el estado real (qué hay abierto,
   * qué está bloqueado, qué caduca) y devuelve un análisis en prosa, en el
   * idioma pedido, con las claves de las incidencias citadas.
   */
  async function summarize({ issues = [], lang = 'es' }) {
    if (!available) {
      const error = new Error(
        'El resumen con IA no está configurado. Define LLM_API_KEY en el servidor para activarlo.'
      );
      error.status = 503;
      throw error;
    }
    const language = LANG_NAMES[lang] || 'español';

    const parsed = await chat(
      [
        {
          role: 'system',
          content:
            `Eres un director de operaciones. Recibes el estado real de un sprint (incidencias con clave, resumen, ` +
            `estado, prioridad, responsable y fecha de vencimiento) y devuelves un análisis breve y concreto. ` +
            `Escribe en ${language}. Devuelve únicamente JSON con las claves "summary" (2-4 frases, en prosa) y ` +
            '"highlights" (array de 2-4 frases cortas con lo más urgente). Cita las claves de las incidencias ' +
            '(por ejemplo OPS-118). No inventes datos: si un dato no aparece, no lo menciones.',
        },
        {
          role: 'user',
          content: JSON.stringify({ issues }),
        },
      ],
      { temperature: 0.3 }
    );

    const highlights = Array.isArray(parsed.highlights)
      ? parsed.highlights.map((item) => String(item).trim()).filter(Boolean).slice(0, 4)
      : [];

    return {
      summary: String(parsed.summary ?? '').trim(),
      highlights,
      provider: providerName,
    };
  }

  return { available, provider: providerName, summarize };
}

/** Aísla un objeto JSON dentro de una respuesta que puede venir envuelta en texto. */
export function parseJson(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}
