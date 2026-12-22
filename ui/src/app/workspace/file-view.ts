/** The icon of an attached file, by its name. */
export function fileIcon(name: string) {
  if (/\.svg$/i.test(name)) return 'image';
  if (/\.(md|txt|log|csv)$/i.test(name)) return 'file-text';
  if (/\.(jsx?|tsx?|java|kt|py|rs|go|css|html|json|ya?ml|sql|sh)$/i.test(name)) return 'file-code';
  return 'file';
}

export function fileSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : `${Number((bytes / 1024).toFixed(1))} KB`;
}
