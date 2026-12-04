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
      content.map((part) => (part.type === 'hard_break' ? '\n' : (part.text ?? ''))).join(''),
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
