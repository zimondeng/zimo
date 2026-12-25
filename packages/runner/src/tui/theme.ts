import type {
  EditorTheme,
  MarkdownTheme,
  SelectListTheme,
} from "@earendil-works/pi-tui";

const SGR = (code: string, text: string): string => `\x1b[${code}m${text}\x1b[0m`;

export const style = {
  bold: (s: string) => SGR("1", s),
  dim: (s: string) => SGR("2", s),
  italic: (s: string) => SGR("3", s),
  underline: (s: string) => SGR("4", s),
  strike: (s: string) => SGR("9", s),
  red: (s: string) => SGR("31", s),
  green: (s: string) => SGR("32", s),
  yellow: (s: string) => SGR("33", s),
  blue: (s: string) => SGR("34", s),
  magenta: (s: string) => SGR("35", s),
  cyan: (s: string) => SGR("36", s),
  gray: (s: string) => SGR("90", s),
  brightCyan: (s: string) => SGR("96", s),
  brightGreen: (s: string) => SGR("92", s),
  brightYellow: (s: string) => SGR("93", s),
  bgSubtle: (s: string) => `\x1b[48;5;236m${s}\x1b[0m`,
  bgAccent: (s: string) => `\x1b[48;5;24m${s}\x1b[0m`,
  bgWarn: (s: string) => `\x1b[48;5;58m${s}\x1b[0m`,
  bgOverlay: (s: string) => `\x1b[48;5;235m${s}\x1b[0m`,
};

export function createMarkdownTheme(): MarkdownTheme {
  return {
    heading: (t) => style.bold(style.brightCyan(t)),
    link: (t) => style.underline(style.cyan(t)),
    linkUrl: (t) => style.dim(style.gray(t)),
    code: (t) => style.brightYellow(t),
    codeBlock: (t) => t,
    codeBlockBorder: (t) => style.gray(t),
    quote: (t) => style.italic(style.gray(t)),
    quoteBorder: (t) => style.cyan(t),
    hr: (t) => style.gray(t),
    listBullet: (t) => style.cyan(t),
    bold: (t) => style.bold(t),
    italic: (t) => style.italic(t),
    strikethrough: (t) => style.strike(t),
    underline: (t) => style.underline(t),
    codeBlockIndent: "  ",
  };
}

export function createSelectListTheme(): SelectListTheme {
  return {
    selectedPrefix: (t) => style.bold(style.brightCyan(t)),
    selectedText: (t) => style.bold(style.brightCyan(t)),
    description: (t) => style.gray(t),
    scrollInfo: (t) => style.dim(style.gray(t)),
    noMatch: (t) => style.yellow(t),
  };
}

export function createEditorTheme(): EditorTheme {
  return {
    borderColor: (t) => style.cyan(t),
    selectList: createSelectListTheme(),
  };
}
