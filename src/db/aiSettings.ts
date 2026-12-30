import { sampleCommand, type CommandSample } from '../translate/sample.ts';
import type { Db } from './open.ts';

export interface AiAgentRecord {
  id: string;
  name: string;
  command: string;
  model: string;
  defaultModel: string;
  enabled: boolean;
  /** Requests out at once through this tool. */
  lanes: number;
  icon: string;
  bashSample: string;
  description: string;
  /** The exact command a run spawns (saved command, model or default model), with placeholders. */
  sample: CommandSample | null;
}

export const DEFAULT_LANES = 3;
export const MAX_LANES = 10;

/** Whether a value is a number of lanes that may be stored. */
export const isLaneCount = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_LANES;

export function listAiAgents(db: Db): AiAgentRecord[] {
  const rows = db
    .prepare(
      `SELECT id, name, command, model, default_model AS defaultModel,
              enabled, lanes, icon, bash_sample AS bashSample, description
         FROM ai_agents
        ORDER BY id ASC`,
    )
    .all() as Array<Omit<AiAgentRecord, 'enabled' | 'sample'> & { enabled: number }>;

  return rows.map((r) => ({
    ...r,
    enabled: Boolean(r.enabled),
    // Runs use the saved model, or the default one when none is saved.
    sample: sampleCommand(r.id, r.command, r.model.trim() || r.defaultModel),
  }));
}

export function updateAiAgent(
  db: Db,
  id: string,
  updates: Partial<Pick<AiAgentRecord, 'enabled' | 'model' | 'command' | 'bashSample' | 'lanes'>>,
): void {
  const fields: string[] = [];
  const params: Record<string, unknown> = { id };

  if (typeof updates.enabled === 'boolean') {
    fields.push('enabled = :enabled');
    params.enabled = updates.enabled ? 1 : 0;
  }
  if (isLaneCount(updates.lanes)) {
    fields.push('lanes = :lanes');
    params.lanes = updates.lanes;
  }
  if (typeof updates.model === 'string') {
    fields.push('model = :model');
    params.model = updates.model.trim();
  }
  if (typeof updates.command === 'string') {
    fields.push('command = :command');
    params.command = updates.command.trim();
  }
  if (typeof updates.bashSample === 'string') {
    fields.push('bash_sample = :bashSample');
    params.bashSample = updates.bashSample.trim();
  }

  if (fields.length === 0) return;

  db.prepare(`UPDATE ai_agents SET ${fields.join(', ')} WHERE id = :id`).run(params);
}

/**
 * The executable to spawn for an engine: the command the owner set in Settings,
 * or undefined when it is empty, in which case the adapter uses its default
 * binary name.
 */
export function binaryFor(db: Db, engine: string): string | undefined {
  const row = db.prepare(`SELECT command FROM ai_agents WHERE id = ?`).get(engine) as
    | { command: string }
    | undefined;
  const command = row?.command.trim();
  return command ? command : undefined;
}

/** How many requests an engine's runs keep out at once, as set in Settings. */
export function lanesFor(db: Db, engine: string): number {
  const row = db.prepare(`SELECT lanes FROM ai_agents WHERE id = ?`).get(engine) as
    | { lanes: number }
    | undefined;
  return row?.lanes ?? DEFAULT_LANES;
}
