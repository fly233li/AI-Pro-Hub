import { getExitCode } from '@aihub/core';
import { boolFlag, parseArgs, stringFlag } from './args.js';
import { dispatch, type CliContext } from './commands.js';
import { createTheme, printError } from './render.js';

/** CLI 入口：解析参数 → 构建上下文 → 分发；所有错误在这里统一转成退出码 */
export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  const json = boolFlag(parsed, 'json');
  const useColor =
    !json &&
    !boolFlag(parsed, 'no-color') &&
    process.stdout.isTTY === true &&
    process.env.NO_COLOR === undefined;
  const theme = createTheme(useColor);

  const ctx: CliContext = {
    json,
    theme,
    verbose: boolFlag(parsed, 'verbose'),
    root: stringFlag(parsed, 'root'),
  };

  try {
    return await dispatch(parsed, ctx);
  } catch (error) {
    printError(error, theme, json);
    return getExitCode(error);
  }
}
