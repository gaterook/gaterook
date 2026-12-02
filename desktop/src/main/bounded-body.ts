/** A Fetch API request or response body, at most `max` bytes (null when empty), or 'too-large' as soon as it passes that. */
export async function readBody(req: Pick<Request, 'body'>, max: number): Promise<Buffer | null | 'too-large'> {
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return 'too-large';
    }
    chunks.push(value);
  }
  return size > 0 ? Buffer.concat(chunks) : null;
}
