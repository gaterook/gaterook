import type { NextEditorPlugin } from '@atlaskit/editor-common/types/next-editor-plugin';
import { SafePlugin } from '@atlaskit/editor-common/safe-plugin';
import { usePreset } from '@atlaskit/editor-core/use-preset';
import { ComposableEditor } from '@atlaskit/editor-core/composable-editor';
import { typeAheadPlugin } from '@atlaskit/editor-plugins/type-ahead';
import { compositionPlugin } from '@atlaskit/editor-plugins/composition';
import { decorationsPlugin } from '@atlaskit/editor-plugins/decorations';
import type { EditorState } from '@atlaskit/editor-prosemirror/state';
import { basePlugin } from '@atlaskit/editor-plugins/base';
import { textFormattingPlugin } from '@atlaskit/editor-plugins/text-formatting';
import { primaryToolbarPlugin } from '@atlaskit/editor-plugins/primary-toolbar';
import { toolbarListsIndentationPlugin } from '@atlaskit/editor-plugins/toolbar-lists-indentation';
import { listPlugin } from '@atlaskit/editor-plugins/list';
import { blockTypePlugin } from '@atlaskit/editor-plugins/block-type';
import { codeBlockPlugin } from '@atlaskit/editor-plugins/code-block';
import { historyPlugin } from '@atlaskit/editor-plugins/history';
import { undoRedoPlugin } from '@atlaskit/editor-plugins/undo-redo';
import type { EditorView } from '@atlaskit/editor-prosemirror/view';
import { createElement, useEffect, useMemo } from 'react';
import { IntlProvider } from 'react-intl';
import createCache from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import type { IssueAdfNode } from './issue-adf';

interface EditorProps {
  readonly nonce: string | null;
  readonly initialText: string;
  readonly savedDocument?: IssueAdfNode;
  readonly image: (id: string) => { readonly url: string; readonly alt: string } | undefined;
  readonly codeBlock: () => void;
  readonly viewChanged: (view: EditorView) => void;
}

function localFiles(props: EditorProps): NextEditorPlugin<'localScreenshots'> {
  return () => ({
    name: 'localScreenshots',
    nodes: () => [
      {
        name: 'localScreenshot',
        node: {
          inline: true,
          group: 'inline',
          atom: true,
          attrs: { id: {} },
          // No parseDOM rule: pasted and dropped HTML cannot supply an image URL or a local image identity.
          toDOM(node) {
            const image = props.image(node.attrs['id']);
            return image ? ['img', { src: image.url, alt: image.alt }] : ['span', 'Screenshot'];
          },
        },
      },
    ],
    pmPlugins: () => [
      {
        name: 'localScreenshots',
        plugin: () =>
          new SafePlugin({
            view(view: EditorView) {
              props.viewChanged(view);
              return {
                update(next: EditorView, previous: EditorState) {
                  if (next.state.doc !== previous.doc) props.viewChanged(next);
                },
              };
            },
          }),
      },
    ],
  });
}

const localErrors = { captureException() {}, captureMessage() {} };

export function IssueEditor(props: EditorProps) {
  const cache = useMemo(
    () => createCache({ key: 'issue-editor', nonce: props.nonce ?? undefined }),
    [props.nonce],
  );
  useEffect(() => () => cache.sheet.flush(), [cache]);
  const { preset } = usePreset(
    (builder) =>
      builder
        .add(basePlugin)
        .add(compositionPlugin)
        .add(decorationsPlugin)
        .add(typeAheadPlugin)
        .add([primaryToolbarPlugin, {}])
        .add([blockTypePlugin, { includeBlockQuoteAsTextstyleOption: true }])
        .add([
          textFormattingPlugin,
          {
            disableUnderline: true,
            disableStrikethrough: true,
            disableSuperscriptAndSubscript: true,
          },
        ])
        .add(listPlugin)
        .add([
          toolbarListsIndentationPlugin,
          { allowHeadingAndParagraphIndentation: false, showIndentationButtons: false },
        ])
        .add(codeBlockPlugin)
        .add(historyPlugin)
        .add(undoRedoPlugin)
        .add(localFiles(props)),
    [props],
  );
  return createElement(
    CacheProvider,
    { value: cache },
    createElement(
      IntlProvider,
      { locale: 'en' },
      createElement(ComposableEditor, {
        preset,
        // A saved document was checked against this editor's schema, which also defines localScreenshot.
        skipValidation: !!props.savedDocument,
        defaultValue: props.savedDocument ?? (props.initialText ? {
          version: 1,
          type: 'doc',
          content: props.initialText.split(/\r?\n/).map(line =>
            ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
        } : undefined),
        appearance: 'comment',
        minHeight: 160,
        maxHeight: 340,
        allowUndoRedoButtons: true,
        primaryToolbarComponents: createElement(
          'button',
          {
            type: 'button',
            className: 'gw-btn gw-btn--ghost gw-btn--sm',
            'aria-label': 'Code block',
            title: 'Code block',
            onMouseDown: (event) => event.preventDefault(),
            onClick: props.codeBlock,
          },
          'Code block',
        ),
        contentMode: 'compact',
        errorReporterHandler: localErrors,
        assistiveLabel: 'Description',
      }),
    ),
  );
}
