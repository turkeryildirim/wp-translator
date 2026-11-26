import { agyArgs } from './agy.ts';
import { claudeArgs } from './claude.ts';
import { codexArgs } from './codex.ts';
import { opencodeArgs } from './opencode.ts';

export const PROMPT_PLACEHOLDER = '<prompt>';
export const SCHEMA_PLACEHOLDER = '<schema.json>';
export const PAYLOAD_PLACEHOLDER = '<payload.json>';

/** The agent opencode is run as for translate and propose. */
const OPENCODE_AGENT = 'wp-translator';

export interface CommandSample {
  binary: string;
  args: string[];
  /** The command as one line to paste into a shell; arguments with spaces are quoted. */
  line: string;
}

const quote = (arg: string): string =>
  /^[A-Za-z0-9_@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;

/**
 * The command a run of `engine` spawns, with placeholders for the prompt and
 * the temporary files. It is built by the same functions the spawn uses, so it
 * cannot drift from them. Null for an unknown engine.
 */
export function sampleCommand(
  engine: string,
  command: string | undefined,
  model: string | undefined,
): CommandSample | null {
  const prompt = PROMPT_PLACEHOLDER;
  const m = model?.trim() ? { model: model.trim() } : {};
  let binary: string;
  let args: string[];
  switch (engine) {
    case 'agy':
      binary = 'agy';
      args = agyArgs({ schemaPath: SCHEMA_PLACEHOLDER, prompt, ...m });
      break;
    case 'codex':
      binary = 'codex';
      args = codexArgs({ schemaPath: SCHEMA_PLACEHOLDER, prompt, ...m });
      break;
    case 'claude':
      binary = 'claude';
      args = claudeArgs({ prompt, ...m });
      break;
    case 'opencode':
      binary = 'opencode';
      args = opencodeArgs({ payloadPath: PAYLOAD_PLACEHOLDER, agent: OPENCODE_AGENT, prompt, ...m });
      break;
    default:
      return null;
  }
  binary = command?.trim() || binary;
  return { binary, args, line: [binary, ...args].map(quote).join(' ') };
}
