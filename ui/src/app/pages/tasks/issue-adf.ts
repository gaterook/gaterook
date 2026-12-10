import { IssueDescriptionNode, IssueImage } from '../../core/api/development.api';

/** The part of an Atlassian document produced by the issue editor's enabled plugins. */
export interface IssueAdfNode {
  readonly type: string;
  readonly text?: string;
  readonly marks?: readonly { readonly type: string }[];
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly content?: readonly IssueAdfNode[];
}

const containers = new Map<string, IssueDescriptionNode['type']>([
  ['doc', 'doc'],
  ['blockquote', 'blockquote'],
  ['bulletList', 'bullet_list'],
  ['orderedList', 'ordered_list'],
  ['listItem', 'list_item'],
]);

/** A kept Jira picture (`!name!`, `!name|thumbnail!`): the attachment it shows, never an address. */
export const KEPT_PICTURE = /^!([^|!\n:/\\]+)(?:\|[^!\n]*)?!$/;

/** The document holds Jira formatting the editor keeps as markup, other than the issue's own pictures. */
export function keptMarkup(node: IssueAdfNode): boolean {
  if (node.type === 'jiraRawBlock') return true;
  if (node.type === 'jiraRaw') return !KEPT_PICTURE.test(String(node.attrs?.['wiki'] ?? ''));
  return (node.content ?? []).some(keptMarkup);
}

/** The Jira markup a kept node carries, as Jira had it. */
function kept(node: IssueAdfNode): string {
  const wiki = node.attrs?.['wiki'];
  if (typeof wiki !== 'string' || !wiki) throw new Error('The issue editor contains an empty kept element.');
  return wiki;
}

/** Serialize the editor model. Attachment bytes come exclusively from the draft's local file registry. */
export function readIssueAdf(
  doc: IssueAdfNode,
  imageFor: (node: IssueAdfNode) => IssueImage | undefined,
  attachedImages: readonly IssueImage[] = [],
) {
  const images: IssueImage[] = [];
  const plain: string[] = [];

  function inline(node: IssueAdfNode): IssueDescriptionNode[] {
    switch (node.type) {
      case 'text': {
        const marks = (node.marks ?? []).map(({ type }) => {
          if (type === 'strong' || type === 'em' || type === 'code') return { type } as const;
          throw new Error('The issue editor contains unsupported text formatting.');
        });
        return [{ type: 'text', text: node.text ?? '', ...(marks.length ? { marks } : {}) }];
      }
      case 'hardBreak':
        return [{ type: 'hard_break' }];
      case 'jiraRaw':
        return [{ type: 'raw', attrs: { wiki: kept(node) } }];
      case 'localScreenshot':
      case 'mediaInline':
      case 'media': {
        const image = imageFor(node);
        if (!image) return [];
        const index = images.push(image) - 1;
        return [{ type: 'screenshot', attrs: { index } }];
      }
      default:
        throw new Error('The issue editor contains an unsupported inline element.');
    }
  }

  function block(node: IssueAdfNode): IssueDescriptionNode {
    const children = node.content ?? [];
    const container = containers.get(node.type);
    if (container) return { type: container, content: children.map(block) };
    if (node.type === 'jiraRawBlock') {
      const wiki = kept(node);
      plain.push(wiki);
      return { type: 'raw_block', attrs: { wiki } };
    }

    let type: IssueDescriptionNode['type'];
    let attrs: IssueDescriptionNode['attrs'];
    switch (node.type) {
      case 'paragraph':
      case 'mediaSingle':
        type = 'paragraph';
        break;
      case 'codeBlock':
        type = 'code_block';
        break;
      case 'heading': {
        const level = node.attrs?.['level'];
        if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 6)
          throw new Error('The issue editor contains an unsupported heading.');
        type = 'heading';
        attrs = { level };
        break;
      }
      default:
        throw new Error('The issue editor contains an unsupported block.');
    }
    const content = children.flatMap(inline);
    plain.push(
      content
        .map((part) => (part.type === 'hard_break' ? '\n' : (part.text ?? part.attrs?.wiki ?? '')))
        .join(''),
    );
    return { type, ...(attrs ? { attrs } : {}), ...(content.length ? { content } : {}) };
  }

  let descriptionDoc = block(doc);
  if (attachedImages.length) {
    const content = [...(descriptionDoc.content ?? [])];
    for (const image of attachedImages) {
      const index = images.push(image) - 1;
      content.push({ type: 'paragraph', content: [{ type: 'screenshot', attrs: { index } }] });
    }
    descriptionDoc = { ...descriptionDoc, content };
  }
  return { description: plain.join('\n'), descriptionDoc, images };
}
