/** 极简参数解析：不引入 commander，保持零额外依赖 */

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/** 这些 flag 需要一个值（--root X / --root=X） */
const VALUE_FLAGS = new Set([
  'root','name','limit','format','days','roots','select','mode','undo','slug',
  'agent','intent','scope','session','summary','next','risks','task','level','budget','status','reason','for','model','files','merge-mode','owner','message','base','severity','pattern','file-glob','rule','note','finding','closure-depth',
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] as string;
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
        continue;
      }
      const next = argv[index + 1];
      if (VALUE_FLAGS.has(body) && next !== undefined && !next.startsWith('-')) {
        flags[body] = next;
        index++;
      } else {
        flags[body] = true;
      }
      continue;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function boolFlag(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true;
}
