import type { HighlighterCore, LanguageRegistration, ThemedToken } from 'shiki/core';

type LanguageModule = { default: LanguageRegistration[] };
type LanguageEntry = { id: string; load: () => Promise<LanguageModule> };

/**
 * Languages highlighted in diffs and Markdown code blocks; each grammar is a lazily loaded chunk. Languages that embed
 * many others (Markdown, Vue, PHP) are left out to keep the chunks small; their content shows without colours.
 */
const LOAD_BY_NAME: Readonly<Record<string, () => Promise<LanguageModule>>> = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  less: () => import('shiki/langs/less.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  groovy: () => import('shiki/langs/groovy.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  make: () => import('shiki/langs/make.mjs'),
};
const EXTENSIONS: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  sh: 'shellscript',
  bash: 'shellscript',
  sql: 'sql',
  java: 'java',
  kt: 'kotlin',
  groovy: 'groovy',
  scala: 'scala',
  go: 'go',
  rs: 'rust',
  py: 'python',
  rb: 'ruby',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  swift: 'swift',
  dart: 'dart',
  lua: 'lua',
  graphql: 'graphql',
};
const CODE_ALIASES: Readonly<Record<string, string>> = {
  shell: 'shellscript',
  zsh: 'shellscript',
  golang: 'go',
  'c++': 'cpp',
  cxx: 'cpp',
  gql: 'graphql',
  docker: 'dockerfile',
  makefile: 'make',
};
const FILE_NAMES: Readonly<Record<string, string>> = { Dockerfile: 'dockerfile', Makefile: 'make' };

const THEME = 'aw';

let core: Promise<HighlighterCore> | undefined;

/**
 * One highlighter for the app, with the JavaScript regex engine (the WebAssembly one would need `wasm-unsafe-eval`
 * in the CSP, 03 §9) and a theme of CSS variables that diff.module.css and markdown.module.css map to theme tokens.
 */
async function highlighter(): Promise<HighlighterCore> {
  core ??= (async () => {
    const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
    ]);
    return createHighlighterCore({
      themes: [createCssVariablesTheme({ name: THEME, variablePrefix: '--syntax-' })],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    });
  })();
  return core;
}

function entryById(id: string | undefined): LanguageEntry | undefined {
  if (id === undefined) return undefined;
  const load = LOAD_BY_NAME[id];
  return load === undefined ? undefined : { id, load };
}

export function languageOf(path: string): LanguageEntry | undefined {
  const name = path.split('/').at(-1) ?? path;
  const byName = FILE_NAMES[name];
  if (byName !== undefined) return entryById(byName);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : entryById(EXTENSIONS[name.slice(dot + 1).toLowerCase()]);
}

function languageByAlias(language: string): LanguageEntry | undefined {
  const key = language.trim().toLowerCase();
  if (key.length === 0) return undefined;
  return entryById(LOAD_BY_NAME[key] !== undefined ? key : (CODE_ALIASES[key] ?? EXTENSIONS[key]));
}

async function tokenizeWith(language: LanguageEntry | undefined, code: string): Promise<ThemedToken[][] | null> {
  if (language === undefined) return null;
  const h = await highlighter();
  if (!h.getLoadedLanguages().includes(language.id)) await h.loadLanguage((await language.load()).default);
  return h.codeToTokensBase(code, { lang: language.id, theme: THEME });
}

/** Tokens per line of `code`; null when the file's language is not highlighted. */
export async function highlight(path: string, code: string): Promise<ThemedToken[][] | null> {
  return tokenizeWith(languageOf(path), code);
}

/** Tokens per line of `code` for a fenced Markdown language identifier/alias; null when unsupported. */
export async function highlightCode(language: string, code: string): Promise<ThemedToken[][] | null> {
  return tokenizeWith(languageByAlias(language), code);
}

export type { ThemedToken };
