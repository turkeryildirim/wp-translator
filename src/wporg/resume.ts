/** What the two resume routes share: the request body and which tool carries on. */
import type { Db } from '../db/open.ts';
import { listAiAgents } from '../db/aiSettings.ts';
import { badRequest } from '../server/errors.ts';
import type { Engine } from '../server/translate.ts';

export interface ResumeConfig {
  engine?: Engine | undefined;
  model?: string | undefined;
}

const ENGINE_IDS: readonly string[] = ['opencode', 'agy', 'claude', 'codex'];

/** `{engine?, model?}` and nothing else; every other option comes from the stored run. */
export function parseResumeConfig(body: unknown): ResumeConfig {
  if (body === null || body === undefined) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw badRequest('İstek gövdesi bir nesne olmalı.');
  const input = body as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== 'engine' && key !== 'model') throw badRequest(`Bilinmeyen alan: "${key}". Beklenen: engine, model.`);
  }
  const config: ResumeConfig = {};
  if (input.engine !== undefined) {
    if (typeof input.engine !== 'string' || !ENGINE_IDS.includes(input.engine)) {
      throw badRequest(`Bilinmeyen engine; beklenen: ${ENGINE_IDS.join(', ')}.`);
    }
    config.engine = input.engine as Engine;
  }
  if (input.model !== undefined) {
    if (typeof input.model !== 'string') throw badRequest('model bir metin olmalı.');
    config.model = input.model;
  }
  return config;
}

/**
 * The tool and model a resume runs with: the requested one, else the stored one,
 * which must still be enabled. A different tool without a model takes that tool's
 * configured model, never the stored one.
 */
export function resumeEngine(
  db: Db,
  stored: Record<string, unknown>,
  requested: ResumeConfig,
): { engine: Engine; model: string | undefined } {
  const storedEngine = typeof stored.engine === 'string' ? (stored.engine as Engine) : undefined;
  const engine = requested.engine ?? storedEngine;
  const agent = listAiAgents(db).find((a) => a.id === engine && a.enabled);
  if (!engine || !agent) {
    throw badRequest(
      requested.engine
        ? `"${requested.engine}" etkin bir yapay zekâ aracı değil. Genel Ayarlar sekmesinden etkinleştirin.`
        : `Önceki çalışmanın aracı ("${engine ?? 'bilinmiyor'}") artık etkin değil. Etkin bir araç seçin ya da Genel Ayarlar sekmesinden etkinleştirin.`,
    );
  }
  const asked = requested.model?.trim();
  const kept = engine === storedEngine && typeof stored.model === 'string' ? stored.model : undefined;
  return { engine, model: asked || kept || agent.model.trim() || agent.defaultModel.trim() || undefined };
}
