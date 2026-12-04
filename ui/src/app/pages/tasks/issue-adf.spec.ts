import { IssueAdfNode, readIssueAdf } from './issue-adf';

describe('Issue editor document', () => {
  it('keeps formatted text and local screenshots in document order across nested lists', () => {
    const local = { mimeType: 'image/png', data: 'AQID' };
    const doc: IssueAdfNode = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Report' }] },
        {
          type: 'orderedList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'Check', marks: [{ type: 'strong' }] },
                    { type: 'hardBreak' },
                    { type: 'localScreenshot', attrs: { id: 'attachment' } },
                    { type: 'text', text: 'status', marks: [{ type: 'code' }] },
                  ],
                },
              ],
            },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'x\ny' }] },
      ],
    };
    const result = readIssueAdf(doc, (node) =>
      node.attrs?.['id'] === 'attachment' ? local : undefined,
    );
    expect(result.description).toBe('Report\nCheck\nstatus\nx\ny');
    expect(result.images).toEqual([local]);
    expect(result.descriptionDoc.content?.[1]).toEqual({
      type: 'ordered_list',
      content: [
        {
          type: 'list_item',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Check', marks: [{ type: 'strong' }] },
                { type: 'hard_break' },
                { type: 'screenshot', attrs: { index: 0 } },
                { type: 'text', text: 'status', marks: [{ type: 'code' }] },
              ],
            },
          ],
        },
      ],
    });
  });

  it('reads attachments only from the local registry and rejects unrepresentable content', () => {
    const node = {
      type: 'mediaSingle',
      content: [{ type: 'media', attrs: { url: 'https://images.example/file' } }],
    };
    expect(readIssueAdf({ type: 'doc', content: [node] }, () => undefined).images).toEqual([]);
    expect(() =>
      readIssueAdf({ type: 'doc', content: [{ type: 'table' }] }, () => undefined),
    ).toThrow();
  });
});
