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

  it('passes Jira markup the editor kept to the core unchanged, in its line or as a whole block', () => {
    const doc: IssueAdfNode = {
      type: 'doc',
      content: [
        { type: 'jiraRawBlock', attrs: { wiki: '||Step||Result||\n|1|ok|' } },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'jiraRaw', attrs: { wiki: '[the log|https://example.test/log]' } },
          ],
        },
      ],
    };
    const result = readIssueAdf(doc, () => undefined);
    expect(result.descriptionDoc.content).toEqual([
      { type: 'raw_block', attrs: { wiki: '||Step||Result||\n|1|ok|' } },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'See ' },
          { type: 'raw', attrs: { wiki: '[the log|https://example.test/log]' } },
        ],
      },
    ]);
    expect(result.description).toBe('||Step||Result||\n|1|ok|\nSee [the log|https://example.test/log]');
    expect(() =>
      readIssueAdf({ type: 'doc', content: [{ type: 'jiraRawBlock', attrs: { wiki: '' } }] }, () => undefined),
    ).toThrow();
  });
});
