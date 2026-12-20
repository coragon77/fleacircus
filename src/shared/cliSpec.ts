import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINES } from './types.js';

const ENGINE_LIST = ENGINES.join('|');

export interface SubcommandSpec {
  readonly name: string;
  readonly usage: string;
  readonly knownFlags: ReadonlySet<string>;
  readonly freeText?: boolean;
  readonly capturePassthrough?: boolean;
}

export interface VerbSpec {
  readonly name: string;
  readonly summaryUsage: string;
  readonly usageLines: readonly string[];
  readonly helpTopic: string;
  readonly knownFlags?: ReadonlySet<string>;
  readonly freeText?: boolean;
  readonly subcommands?: Readonly<Record<string, SubcommandSpec>>;
}

export const CLI_VERBS = ['agent', 'mail', 'inbox', 'status'] as const;
export type CliVerb = (typeof CLI_VERBS)[number];

export const HELP_TOPIC_ALIASES: Readonly<Record<string, string>> = {
  spawn: 'agent',
  inbox: 'mail',
};

const AGENT_SUBCOMMANDS: Readonly<Record<string, SubcommandSpec>> = {
  spawn: {
    name: 'spawn',
    usage: `fleacircus agent spawn [name] [--engine ${ENGINE_LIST}] [--model <name>] [--cwd <dir>] [--seat <n>] [--skin <0..17>] [--id <id>] [--prompt <text>|--prompt-file <path>] [--no-defaults] [-- <extraArgs...>]`,
    knownFlags: new Set([
      'name',
      'engine',
      'model',
      'cwd',
      'seat',
      'skin',
      'id',
      'prompt',
      'prompt-file',
      'no-defaults',
    ]),
    capturePassthrough: true,
  },
  resume: {
    name: 'resume',
    usage: 'fleacircus agent resume <name|session-prefix> [--seat <n>]',
    knownFlags: new Set(['seat']),
  },
  list: {
    name: 'list',
    usage: 'fleacircus agent list [--all]',
    knownFlags: new Set(['all']),
  },
  detach: {
    name: 'detach',
    usage: 'fleacircus agent detach <id>',
    knownFlags: new Set(),
  },
  reattach: {
    name: 'reattach',
    usage: 'fleacircus agent reattach <id>',
    knownFlags: new Set(),
  },
  kill: {
    name: 'kill',
    usage: 'fleacircus agent kill <id>',
    knownFlags: new Set(),
  },
};

export const CLI_COMMAND_SPECS: Readonly<Record<CliVerb, VerbSpec>> = {
  agent: {
    name: 'agent',
    summaryUsage: 'fleacircus agent <spawn|resume|list|detach|reattach|kill> ...',
    usageLines: Object.values(AGENT_SUBCOMMANDS).map((s) => s.usage),
    helpTopic: 'agent',
    subcommands: AGENT_SUBCOMMANDS,
  },
  mail: {
    name: 'mail',
    summaryUsage:
      'fleacircus mail  --to <id[,id...]> [--cc <id[,id...]>] [--re <mailId>] [--wait] [--timeout <sec>] [--kind mail|fyi] [--file <path> | <message>]',
    usageLines: [
      'fleacircus mail --to <id[,id...]> [--cc <id[,id...]>] [--from <id>] [--re <mailId>] [--wait] [--timeout <sec>] [--kind mail|fyi] [--file <path> | <message>]',
    ],
    helpTopic: 'mail',
    knownFlags: new Set(['to', 'cc', 'from', 'kind', 're', 'wait', 'timeout', 'file']),
    freeText: true,
  },
  inbox: {
    name: 'inbox',
    summaryUsage: 'fleacircus inbox [--peek] [--agent <id>] [--json]',
    usageLines: ['fleacircus inbox [--peek] [--agent <id>] [--json]'],
    helpTopic: 'mail',
    knownFlags: new Set(['peek', 'agent', 'json']),
  },
  status: {
    name: 'status',
    summaryUsage: 'fleacircus status [--json]',
    usageLines: ['fleacircus status [--json]'],
    helpTopic: 'status',
    knownFlags: new Set(['json']),
  },
};

/** Resolve repository root from either `src/shared/` or `dist/src/shared/`. */
export function resolveCliRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const threeUp = join(here, '..', '..', '..');
  if (existsSync(join(threeUp, 'resources', 'agent-guide.md'))) return threeUp;
  return join(here, '..', '..');
}

/** Render the concise top-level CLI usage derived directly from CLI_COMMAND_SPECS. */
export function renderTopLevelUsage(): string {
  return [
    'fleacircus — 4-verb meta-harness CLI',
    '',
    `  ${CLI_COMMAND_SPECS.agent.summaryUsage}`,
    `  ${CLI_COMMAND_SPECS.agent.subcommands?.spawn?.usage ?? ''}`,
    `  ${CLI_COMMAND_SPECS.mail.summaryUsage}`,
    `  ${CLI_COMMAND_SPECS.inbox.summaryUsage}`,
    `  ${CLI_COMMAND_SPECS.status.summaryUsage}`,
    '  fleacircus help  [topic]',
  ].join('\n');
}

/** Return the single-source usage string for a verb (or verb + subcommand). */
export function getCommandUsage(verb: CliVerb, sub?: string): string {
  const spec = CLI_COMMAND_SPECS[verb];
  if (sub && spec.subcommands?.[sub]) {
    return spec.subcommands[sub].usage;
  }
  return spec.usageLines.join('\n');
}

/** Return all canonical usage lines associated with a guide topic (e.g. `mail` includes `inbox`). */
function usageLinesForTopic(topic: string, rawTopic?: string, subcommand?: string): string[] {
  if (rawTopic && (CLI_VERBS as readonly string[]).includes(rawTopic)) {
    return getCommandUsage(rawTopic as CliVerb, subcommand).split('\n');
  }
  if (rawTopic === 'spawn' && topic === 'agent') {
    return getCommandUsage('agent', 'spawn').split('\n');
  }
  const lines: string[] = [];
  for (const verb of CLI_VERBS) {
    if (CLI_COMMAND_SPECS[verb].helpTopic === topic) {
      lines.push(...CLI_COMMAND_SPECS[verb].usageLines);
    }
  }
  return lines;
}

/** Load raw markdown content of `resources/agent-guide.md`. */
export function loadAgentGuide(repoRoot = resolveCliRepoRoot()): string {
  const guidePath = join(repoRoot, 'resources', 'agent-guide.md');
  return readFileSync(guidePath, 'utf8').trimEnd();
}

/** Parse `## <topic>` sections from `resources/agent-guide.md`, preserving order. */
export function parseAgentGuideSections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = markdown.split(/\r?\n/);
  let current: string | null = null;
  let buf: string[] = [];

  const flush = () => {
    if (current !== null) {
      sections.set(current, buf.join('\n').trim());
    }
  };

  for (const line of lines) {
    const match = /^##\s+([a-zA-Z0-9_-]+)\s*$/.exec(line);
    if (match?.[1]) {
      flush();
      current = match[1].toLowerCase();
      buf = [line];
    } else if (current !== null) {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

function formatSectionWithUsage(
  topic: string,
  sectionText: string,
  rawTopic?: string,
  subcommand?: string,
): string {
  const usageLines = usageLinesForTopic(topic, rawTopic, subcommand);
  if (usageLines.length === 0) return sectionText;
  const indented = usageLines.map((l) => `  ${l}`).join('\n');
  const [heading, ...rest] = sectionText.split('\n');
  const body = rest.join('\n').trim();
  return body ? `${heading}\nUsage:\n${indented}\n\n${body}` : `${heading}\nUsage:\n${indented}`;
}

/**
 * Single help renderer shared by `fleacircus help [topic]`, `<verb> --help`, and `<verb> <sub> --help`.
 */
export function renderHelp(
  topic?: string,
  opts: { subcommand?: string; repoRoot?: string } = {},
): { ok: boolean; text: string } {
  const guide = loadAgentGuide(opts.repoRoot);
  const sections = parseAgentGuideSections(guide);
  if (!topic) {
    const renderedSections = [...sections.entries()].map(([secTopic, secText]) =>
      formatSectionWithUsage(secTopic, secText),
    );
    return {
      ok: true,
      text: `${renderTopLevelUsage()}\n\n# Fleacircus Agent Guide\n\n${renderedSections.join('\n\n')}`,
    };
  }

  const raw = topic.trim().toLowerCase();
  const resolved = HELP_TOPIC_ALIASES[raw] ?? raw;
  const section = sections.get(resolved);
  if (!section) {
    const available = [...sections.keys()].join(', ');
    const aliases = Object.entries(HELP_TOPIC_ALIASES)
      .map(([k, v]) => `${k}->${v}`)
      .join(', ');
    return {
      ok: false,
      text: `unknown help topic: ${topic}\nAvailable topics: ${available} (aliases: ${aliases})`,
    };
  }

  return {
    ok: true,
    text: formatSectionWithUsage(resolved, section, raw, opts.subcommand),
  };
}
