import { isReservedStartupEnvironmentName } from '@aw/shared';

/** 交给用户工具的环境沿用项目和用户设置，去掉后端控制变量和开发版渲染器令牌。 */
export function toolEnvironment(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !isReservedStartupEnvironmentName(name) && name.toUpperCase() !== 'VITE_AW_API_TOKEN',
    ),
  );
}
