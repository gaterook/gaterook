// Adapt the installed Atlaskit modules to the renderer's Trusted Types policy before they are bundled.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The editor's static Atlaskit glyphs are paths filled with currentColor. Create only React path elements
 * with those drawing attributes. An unsupported glyph produces no elements.
 * This function is copied into the installed icon component and must be self-contained.
 */
export function editorIconPaths(glyph, createElement) {
  if (typeof glyph !== 'string' || !glyph.length || glyph.length > 8192) return null;
  const path = /<path fill="currentcolor"( fill-rule="evenodd")? d="([MmLlHhVvCcSsQqTtAaZz0-9eE., +\-]+)"( clip-rule="evenodd")?\/>/y;
  const elements = [];
  while (path.lastIndex < glyph.length) {
    const match = path.exec(glyph);
    if (!match) return null;
    elements.push(createElement('path', {
      key: elements.length,
      fill: 'currentColor',
      d: match[2],
      fillRule: match[1] ? 'evenodd' : undefined,
      clipRule: match[3] ? 'evenodd' : undefined,
    }));
  }
  return elements;
}

const marker = '/*! GateRook modified this Atlassian module for Trusted Types. */';
const formats = ['cjs', 'esm', 'es2019'];

function replaceOnce(text, pattern, replacement) {
  const parts = text.split(pattern);
  if (parts.length !== 2) throw new Error('Unexpected Atlaskit module. Review the Trusted Types adaptation.');
  return parts[0] + replacement + parts[1];
}

function adaptIcon(source, format) {
  const declaration = format === 'es2019' ? 'const' : 'var';
  const html = `  ${declaration} dangerouslySetInnerHTML = dangerouslySetGlyph ? {
    __html: dangerouslySetGlyph
  } : undefined;
`;
  const withoutHtml = replaceOnce(source, html, '');
  return replaceOnce(withoutHtml, 'dangerouslySetInnerHTML: dangerouslySetInnerHTML,',
    'children: editorIconPaths(dangerouslySetGlyph, React.createElement),') + '\n' + editorIconPaths.toString() + '\n';
}

export function prepareEditor(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  let adapted = 0;
  for (const [directory, pkg] of Object.entries(lock.packages)) {
    const editor = directory.endsWith('node_modules/@atlaskit/editor-core');
    const icon = directory.endsWith('node_modules/@atlaskit/icon');
    if (!editor && !icon) continue;
    const supported = editor ? ['245.2.2'] : ['38.2.0', '38.3.0'];
    if (!supported.includes(pkg.version)) {
      throw new Error(`Review the Trusted Types adaptation for ${directory}@${pkg.version}.`);
    }
    for (const format of formats) {
      const target = join(root, directory, 'dist', format,
        editor ? 'create-editor/ReactEditorView.js' : 'components/icon-new.js');
      const original = readFileSync(target, 'utf8');
      if (original.includes(marker)) continue;
      const result = editor
        ? replaceOnce(original, "__html: ''", "__html: globalThis.trustedTypes?.emptyHTML ?? ''")
        : adaptIcon(original, format);
      const temp = `${target}.${randomUUID()}.tmp`;
      writeFileSync(temp, marker + '\n' + result);
      renameSync(temp, target);
      adapted++;
    }
  }
  return adapted;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  prepareEditor(fileURLToPath(new URL('../', import.meta.url)));
}
