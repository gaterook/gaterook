const MIB = 1024 * 1024;

export function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : Number(data.endsWith('='));
  return data.length * 3 / 4 - padding;
}

/** The drafting agent and the ticket system accept the same bounded set of pictures. */
export function issueImageLimit(sizes: readonly number[]): string | null {
  if (sizes.some(size => size > 5 * MIB)) return 'A screenshot can be at most 5 MiB.';
  if (sizes.length > 5) return 'A ticket can have at most 5 screenshots.';
  if (sizes.reduce((sum, size) => sum + size, 0) > 15 * MIB) return 'The screenshots can be at most 15 MiB together.';
  return null;
}
