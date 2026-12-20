import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CLI_COMMAND_SPECS,
  getCommandUsage,
  renderHelp,
  renderTopLevelUsage,
} from '../shared/cliSpec.js';
import { resolveRuntimePaths, rpcCallOnce } from '../shared/protocol.js';
import type { AgentRecord, HubSnapshot, MailRecord } from '../shared/types.js';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
  passthrough: string[];
}

const BOOLEAN_FLAGS = new Set(['json', 'all', 'peek', 'wait', 'no-defaults']);
export const DEFAULT_MAIL_WAIT_TIMEOUT_SEC = 90;

const SPAWN_UNKNOWN_FLAG_HINT =
  'engine flags go after `--`: claude/agy `-- --effort xhigh`, pi/omp/vibe `-- --thinking xhigh`';

function isHelpToken(tok: string | undefined): boolean {
  return tok === '--help' || tok === '-h';
}

function hasHelpBeforePassthrough(argv: readonly string[]): boolean {
  for (const tok of argv) {
    if (tok === '--') break;
    if (isHelpToken(tok)) return true;
  }
  return false;
}

/**
 * Parse CLI arguments. When `stopAtFirstPositional` is true (used for free-text commands
 * like `mail`), all tokens from the first non-flag word onward are
 * preserved verbatim so phrases like "should I pass --dry-run first?" are never eaten.
 * When `capturePassthrough` is true (used for `agent spawn`), tokens after `--` go into
 * `passthrough` instead of `positionals`.
 * When `rejectUnknownFlags` is true (used for all non-free-text commands), any unrecognized
 * flag before `--` throws immediately instead of being silently dropped into positionals.
 */
export function parseArgs(
  argv: string[],
  opts: {
    knownFlags?: ReadonlySet<string>;
    stopAtFirstPositional?: boolean;
    capturePassthrough?: boolean;
    rejectUnknownFlags?: boolean;
    unknownFlagHint?: string;
  } = {},
): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const passthrough: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === undefined) continue;
    if (tok === '--') {
      if (opts.capturePassthrough) {
        passthrough.push(...argv.slice(i + 1));
      } else {
        positionals.push(...argv.slice(i + 1));
      }
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const key = eq !== -1 ? tok.slice(2, eq) : tok.slice(2);
      const isKnown = !opts.knownFlags || opts.knownFlags.has(key);
      if (!isKnown) {
        if (opts.rejectUnknownFlags) {
          const hint = opts.unknownFlagHint ? ` (${opts.unknownFlagHint})` : '';
          throw new Error(`unknown flag: ${tok}${hint}`);
        }
        positionals.push(tok);
        if (opts.stopAtFirstPositional) {
          positionals.push(...argv.slice(i + 1));
          break;
        }
        continue;
      }
      if (eq !== -1) {
        flags[key] = tok.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (opts.rejectUnknownFlags && tok.startsWith('-') && tok !== '-') {
      const hint = opts.unknownFlagHint ? ` (${opts.unknownFlagHint})` : '';
      throw new Error(`unknown flag: ${tok}${hint}`);
    } else {
      positionals.push(tok);
      if (opts.stopAtFirstPositional) {
        positionals.push(...argv.slice(i + 1));
        break;
      }
    }
  }
  return { positionals, flags, passthrough };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function requireFlagValue(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  if (flags[key] === true) {
    throw new Error(`missing value for --${key}`);
  }
  return strFlag(flags, key);
}

/** Execute one of the six `fleacircus` CLI verbs (plus `help`) and return a process exit code. */
export async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
  },
): Promise<number> {
  const hubSock = env.FLEACIRCUS_HUB_SOCK || resolveRuntimePaths(env).hubSock;
  const selfAgent = env.FLEACIRCUS_AGENT_ID;
  const [verb, ...rest] = argv;

  if (!verb || isHelpToken(verb)) {
    io.out(renderTopLevelUsage());
    return 0;
  }

  try {
    if (verb === 'help') {
      const topic = rest[0] && !isHelpToken(rest[0]) ? rest[0] : undefined;
      const res = renderHelp(topic);
      if (!res.ok) {
        io.err(res.text);
        return 2;
      }
      io.out(res.text);
      return 0;
    }

    switch (verb) {
      case 'status': {
        if (hasHelpBeforePassthrough(rest)) {
          io.out(renderHelp('status').text);
          return 0;
        }
        const { flags, positionals } = parseArgs(rest, {
          knownFlags: CLI_COMMAND_SPECS.status.knownFlags,
          rejectUnknownFlags: true,
        });
        if (positionals.length > 0) {
          throw new Error(`usage: ${getCommandUsage('status')}`);
        }
        const snap = await rpcCallOnce<HubSnapshot>(hubSock, 'snapshot');
        if (flags.json) {
          io.out(JSON.stringify(snap, null, 2));
          return 0;
        }
        const h = snap.health;
        const waitingCount = snap.agents.filter((a) => a.state === 'waiting').length;
        io.out(
          `hub:ok (pid ${h.pid}) · ptyd:${h.ptydConnected ? `ok(v${h.ptydVersion})` : 'down'} · ${snap.agents.length}/${h.deskCapacity} desks · ${waitingCount} waiting`,
        );
        for (const a of snap.agents) {
          const flagsStr = [
            a.detached ? 'kitty' : null,
            a.state === 'waiting' ? (a.atPrompt ? 'turn' : 'blocked') : null,
            a.state === 'idle' && a.waitingOn.length > 0 ? `wait:${a.waitingOn.join(',')}` : null,
          ]
            .filter(Boolean)
            .join(',');
          io.out(
            `  [${a.seat.toString().padStart(2, '0')}] ${a.id} (${a.engine}) ${a.state}${flagsStr ? ` [${flagsStr}]` : ''} · ${a.cwd}`,
          );
        }
        return 0;
      }

      case 'agent': {
        const [sub, ...subRest] = rest;
        if (!sub || isHelpToken(sub)) {
          io.out(renderHelp('agent').text);
          return 0;
        }
        const subSpec = CLI_COMMAND_SPECS.agent.subcommands?.[sub];
        if (!subSpec) {
          throw new Error(`unknown agent subcommand: ${sub}`);
        }
        if (hasHelpBeforePassthrough(subRest)) {
          io.out(renderHelp('agent', { subcommand: sub }).text);
          return 0;
        }
        const { positionals, flags, passthrough } = parseArgs(subRest, {
          knownFlags: subSpec.knownFlags,
          capturePassthrough: subSpec.capturePassthrough,
          rejectUnknownFlags: true,
          unknownFlagHint: sub === 'spawn' ? SPAWN_UNKNOWN_FLAG_HINT : undefined,
        });
        if (sub === 'list') {
          if (positionals.length > 0) {
            throw new Error(`usage: ${getCommandUsage('agent', 'list')}`);
          }
          const list = await rpcCallOnce<AgentRecord[]>(hubSock, 'agent.list', {
            includeExited: Boolean(flags.all),
          });
          io.out(JSON.stringify(list, null, 2));
          return 0;
        }
        if (sub === 'spawn') {
          const explicitNameFlag = requireFlagValue(flags, 'name');
          if (
            positionals.length > 1 ||
            (explicitNameFlag !== undefined && positionals.length > 0)
          ) {
            throw new Error(`usage: ${getCommandUsage('agent', 'spawn')}`);
          }
          const name = positionals[0] || explicitNameFlag || undefined;
          const engine = requireFlagValue(flags, 'engine') || 'claude';
          const model = requireFlagValue(flags, 'model')?.trim() || undefined;
          const cwd = requireFlagValue(flags, 'cwd') || process.cwd();
          const seatRaw = requireFlagValue(flags, 'seat');
          const skinRaw = requireFlagValue(flags, 'skin');
          const id = requireFlagValue(flags, 'id');
          const prompt = requireFlagValue(flags, 'prompt');
          const promptFileRaw = requireFlagValue(flags, 'prompt-file');
          const noDefaults = Boolean(flags['no-defaults']);
          const extraArgs = passthrough.length > 0 ? passthrough : undefined;
          if (name?.startsWith('-')) {
            throw new Error(`agent name cannot start with "-": ${name}`);
          }
          if (id?.startsWith('-')) {
            throw new Error(`agent id cannot start with "-": ${id}`);
          }
          let promptFile: string | undefined;
          if (promptFileRaw !== undefined) {
            const trimmed = promptFileRaw.trim();
            if (!trimmed) {
              throw new Error('prompt file not found: (empty path)');
            }
            const absPath = resolve(trimmed);
            if (!existsSync(absPath)) {
              throw new Error(`prompt file not found: ${absPath}`);
            }
            promptFile = absPath;
          }
          const spawnedBy = process.env.FLEACIRCUS_AGENT_ID?.trim() || undefined;
          const agent = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
            id,
            name,
            engine,
            model,
            cwd,
            seat: seatRaw !== undefined ? Number(seatRaw) : undefined,
            skin: skinRaw !== undefined ? Number(skinRaw) : undefined,
            prompt,
            promptFile,
            extraArgs,
            noDefaults: noDefaults || undefined,
            spawnedBy,
          });
          io.out(`spawned ${agent.id} (${agent.engine}) at seat ${agent.seat} (pid ${agent.pid})`);
          return 0;
        }
        if (sub === 'resume') {
          const query = positionals[0]?.trim();
          if (!query || positionals.length > 1) {
            throw new Error(`usage: ${getCommandUsage('agent', 'resume')}`);
          }
          const seatRaw = requireFlagValue(flags, 'seat');
          const agent = await rpcCallOnce<AgentRecord>(hubSock, 'session.resume', {
            query,
            seat: seatRaw !== undefined ? Number(seatRaw) : undefined,
          });
          io.out(`resumed ${agent.id} (${agent.engine}) at seat ${agent.seat} (pid ${agent.pid})`);
          return 0;
        }
        if (sub === 'detach' || sub === 'reattach' || sub === 'kill') {
          const id = positionals[0];
          if (!id || positionals.length > 1) {
            throw new Error(`usage: ${getCommandUsage('agent', sub)}`);
          }
          const res = await rpcCallOnce<AgentRecord>(hubSock, `agent.${sub}`, { id });
          io.out(`${sub}: ${res?.id ?? id}`);
          return 0;
        }
        throw new Error(`unknown agent subcommand: ${sub}`);
      }

      case 'mail': {
        if (isHelpToken(rest[0])) {
          io.out(renderHelp('mail').text);
          return 0;
        }
        const { positionals, flags } = parseArgs(rest, {
          knownFlags: CLI_COMMAND_SPECS.mail.knownFlags,
          stopAtFirstPositional: true,
        });
        if (positionals.length === 1 && isHelpToken(positionals[0])) {
          io.out(renderHelp('mail').text);
          return 0;
        }
        const explicitFrom = strFlag(flags, 'from');
        if (selfAgent && explicitFrom !== undefined && explicitFrom !== selfAgent) {
          throw new Error('mail --from cannot spoof another sender inside an agent session');
        }
        const toRaw = strFlag(flags, 'to');
        const ccRaw = strFlag(flags, 'cc');
        const fromId = explicitFrom || selfAgent || 'human';
        const parseRecipientList = (raw?: string): string[] => {
          if (!raw) return [];
          const seen = new Set<string>();
          const out: string[] = [];
          for (const part of raw.split(',')) {
            const clean = part.trim();
            if (!clean || seen.has(clean)) continue;
            seen.add(clean);
            out.push(clean);
          }
          return out;
        };
        const toIds = parseRecipientList(toRaw);
        const toSet = new Set(toIds);
        const ccIds = parseRecipientList(ccRaw).filter((id) => !toSet.has(id));
        for (const recipient of [...toIds, ...ccIds]) {
          if (recipient === 'human') {
            throw new Error(
              'direct mail to human was removed — say what you need in your reply and end your turn',
            );
          }
          if (recipient === 'hub') {
            throw new Error('cannot send mail to hub — automated hub notices are one-way');
          }
        }
        const kind = strFlag(flags, 'kind') || 'mail';
        const reRaw = strFlag(flags, 're');
        let replyTo: number | undefined;
        if (reRaw !== undefined) {
          const parsed = Number(reRaw.trim().replace(/^#/, ''));
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(`invalid --re mail id: ${reRaw}`);
          }
          replyTo = parsed;
        }
        const wait = Boolean(flags.wait);
        if (wait && toIds.length > 1) {
          throw new Error('--wait requires a single --to recipient');
        }
        const timeoutRaw = strFlag(flags, 'timeout');
        const timeoutSec =
          timeoutRaw !== undefined ? Number(timeoutRaw) : DEFAULT_MAIL_WAIT_TIMEOUT_SEC;
        if (Number.isNaN(timeoutSec) || timeoutSec < 0) {
          throw new Error(`invalid --timeout seconds: ${timeoutRaw}`);
        }
        const fileRaw = requireFlagValue(flags, 'file');
        const inlineBody = positionals.join(' ').trim();
        let body: string;
        if (fileRaw !== undefined) {
          if (inlineBody) {
            throw new Error('mail cannot combine --file with an inline message body');
          }
          const trimmedPath = fileRaw.trim();
          if (!trimmedPath) {
            throw new Error('mail file not found: (empty path)');
          }
          const absPath = resolve(trimmedPath);
          if (!existsSync(absPath)) {
            throw new Error(`mail file not found: ${absPath}`);
          }
          body = readFileSync(absPath, 'utf8').trim();
          if (!body) {
            throw new Error(`mail file is empty: ${absPath}`);
          }
        } else {
          body = inlineBody;
        }
        if (toIds.length === 0 || !body) {
          throw new Error(`usage: ${getCommandUsage('mail')}`);
        }
        if (wait) {
          const targetId = toIds[0] as string;
          for (const ccId of ccIds) {
            const ccMail = await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
              fromId,
              toId: ccId,
              kind: 'fyi',
              body,
            });
            io.out(`sent fyi #${ccMail.id} (${ccMail.fromId} -> ${ccMail.toId}, cc)`);
          }
          const rpcTimeoutMs = timeoutSec > 0 ? timeoutSec * 1000 : 0;
          try {
            const res = await rpcCallOnce<{ mail: MailRecord; reply: MailRecord }>(
              hubSock,
              'mail.send',
              {
                fromId,
                toId: targetId,
                kind,
                replyTo,
                body,
                wait: true,
              },
              rpcTimeoutMs,
            );
            io.out(`#${res.reply.id} from ${res.reply.fromId}: ${res.reply.body}`);
            return 0;
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('rpc timeout')) {
              io.out('Reply still pending — it will arrive as normal mail.');
              return 0;
            }
            throw err;
          }
        }
        for (const toId of toIds) {
          const mail = await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
            fromId,
            toId,
            kind,
            replyTo,
            body,
          });
          io.out(`sent mail #${mail.id} (${mail.fromId} -> ${mail.toId})`);
        }
        for (const ccId of ccIds) {
          const ccMail = await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
            fromId,
            toId: ccId,
            kind: 'fyi',
            body,
          });
          io.out(`sent fyi #${ccMail.id} (${ccMail.fromId} -> ${ccMail.toId}, cc)`);
        }
        return 0;
      }

      case 'inbox': {
        if (hasHelpBeforePassthrough(rest)) {
          io.out(renderHelp('inbox').text);
          return 0;
        }
        const { flags, positionals } = parseArgs(rest, {
          knownFlags: CLI_COMMAND_SPECS.inbox.knownFlags,
          rejectUnknownFlags: true,
        });
        if (positionals.length > 0) {
          throw new Error(`usage: ${getCommandUsage('inbox')}`);
        }
        const explicitAgent = requireFlagValue(flags, 'agent');
        if (selfAgent && explicitAgent !== undefined && explicitAgent !== selfAgent) {
          throw new Error(
            'inbox --agent cannot read another agent inbox from inside an agent session',
          );
        }
        const agentId = explicitAgent || selfAgent;
        if (!agentId) throw new Error(`usage: ${getCommandUsage('inbox')}`);
        const msgs = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
          agentId,
          peek: Boolean(flags.peek),
        });
        if (flags.json) {
          io.out(JSON.stringify(msgs, null, 2));
          return 0;
        }
        if (msgs.length === 0) {
          io.out('(inbox empty)');
          return 0;
        }
        for (const m of msgs) {
          const rePart = m.replyTo ? ` (re #${m.replyTo})` : '';
          io.out(`#${m.id} [${m.kind}] from ${m.fromId}${rePart}: ${m.body}`);
          if (m.fromId !== 'human' && m.fromId !== 'hub') {
            io.out(`  reply: fleacircus mail --to ${m.fromId} --re ${m.id} "<reply>"`);
          }
        }
        return 0;
      }

      case 'ask': {
        throw new Error(
          'the `ask` command was removed — say what you need in your reply and end your turn (Fleacircus marks you with `!` automatically)',
        );
      }

      default:
        io.err(`unknown verb: ${verb}\n\n${renderTopLevelUsage()}`);
        return 2;
    }
  } catch (err) {
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
