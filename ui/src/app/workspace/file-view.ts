/** The icon of an attached file, by its name. */
export function fileIcon(name: string) {
  if (/\.(png|jpe?g|webp|gif|svg|avif)$/i.test(name)) return 'image';
  if (/\.(md|txt|log|csv)$/i.test(name)) return 'file-text';
  if (/\.(jsx?|tsx?|java|kt|py|rs|go|css|html|json|ya?ml|sql|sh)$/i.test(name)) return 'file-code';
  return 'file';
}

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const [size, unit] = bytes < 1024 ** 2 ? [bytes / 1024, 'KB'] : [bytes / 1024 ** 2, 'MB'];
  return `${Number(size.toFixed(1))} ${unit}`;
}
