import { posix } from 'node:path';

// pnpm 10 的搜索路径逐层来自已核实的入口。POSIX 脚本可能从另一棵工作树复用，
// Windows 的 sh 与 PowerShell 还会写入 /mnt 或 /proc/cygdrive 形式的安装路径。
function modulePaths(script: string, entry: string) {
  const marker = '/node_modules/.pnpm/';
  const file = entry.replaceAll('\\', '/');
  if (!file.includes(marker)) return { sh: '', win: '' };
  const store = file.slice(0, file.indexOf(marker) + marker.length - 1);
  const base = script.match(
    /^ {2}(?:export NODE_PATH|\$new_node_path)="(\/[^"$`\n:]*?\/node_modules\/\.pnpm)\//mu,
  )?.[1];
  const suffixes: string[] = [];
  for (let dir = posix.dirname(file); dir.startsWith(store); dir = posix.dirname(dir)) {
    if (posix.basename(dir) !== 'node_modules') suffixes.push(`${dir.slice(store.length)}/node_modules`);
  }
  return {
    sh: base ? suffixes.map((suffix) => base + suffix).join(':') : '',
    win: suffixes.map((suffix) => (store + suffix).replaceAll('/', '\\')).join(';'),
  };
}

function matchesSh(script: string, target: string, search: string, pnpm: boolean) {
  const header = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

case \`uname\` in
    *CYGWIN*|*MINGW*|*MSYS*)
        if command -v cygpath > /dev/null 2>&1; then
            basedir=\`cygpath -w "$basedir"\`
        fi
    ;;
esac

`;
  const env = search
    ? `if [ -z "$NODE_PATH" ]; then
  export NODE_PATH="${search}"
else
  export NODE_PATH="${search}:$NODE_PATH"
fi
`
    : '';
  const node = `if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/${target}" "$@"
else${pnpm ? '' : ' '}
  exec node  "$basedir/${target}" "$@"
fi
`;
  const native = `"$basedir/${target}"   "$@"
exit $?
`;
  return script === header + env + node || (pnpm && script === header + env + native);
}

function matchesCmd(script: string, target: string, search: string, pnpm: boolean) {
  const exe = target.replaceAll('/', '\\');
  const env = search
    ? `@IF NOT DEFINED NODE_PATH (
  @SET "NODE_PATH=${search}"
) ELSE (
  @SET "NODE_PATH=${search};%NODE_PATH%"
)
`
    : '';
  const body = pnpm
    ? `@SETLOCAL
${env}@IF EXIST "%~dp0\\node.exe" (
  "%~dp0\\node.exe"  "%~dp0\\${exe}" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\\${exe}" %*
)
`
    : `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${exe}" %*
`;
  return script === body.replaceAll('\n', '\r\n');
}

function matchesPowerShell(script: string, target: string, sh: string, win: string) {
  const search = win
    ? `$pathsep=":"
$env_node_path=$env:NODE_PATH
$new_node_path="${win}"
`
    : '';
  const env = win
    ? `  $pathsep=";"
} else {
  $new_node_path="${sh}"
}
if ([string]::IsNullOrEmpty($env_node_path)) {
  $env:NODE_PATH=$new_node_path
} else {
  $env:NODE_PATH="$new_node_path$pathsep$env_node_path"
}
`
    : '}';
  return (
    script ===
    `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
${search}if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
${env}
$ret=0
if (Test-Path "$basedir/node$exe") {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/${target}" $args
  } else {
    & "$basedir/node$exe"  "$basedir/${target}" $args
  }
  $ret=$LASTEXITCODE
} else {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "node$exe"  "$basedir/${target}" $args
  } else {
    & "node$exe"  "$basedir/${target}" $args
  }
  $ret=$LASTEXITCODE
}
${win ? '$env:NODE_PATH=$env_node_path\n' : ''}exit $ret
`
  );
}

// npm 11 的 cmd-shim 与 pnpm 10 的 @zkochan/cmd-shim 7 都会写 sh、CMD 和 PowerShell 文件。
// 只接受完整匹配的模板，用户插入的注释或代码需要保留。
export function matchesLauncher(script: string, target: string, suffix: string, pnpmEntry?: string) {
  const { sh, win } = pnpmEntry && script.includes('NODE_PATH') ? modulePaths(script, pnpmEntry) : { sh: '', win: '' };
  if (suffix === '.cmd') return matchesCmd(script, target, win, !!pnpmEntry);
  if (suffix === '.ps1') return matchesPowerShell(script, target, sh, win);
  return matchesSh(script, target, sh, !!pnpmEntry);
}
