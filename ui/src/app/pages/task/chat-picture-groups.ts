import { Pipe, PipeTransform } from '@angular/core';
import type { Token } from 'marked';
import type { GalleryImage } from './image-gallery';

/** Group sibling pictures even when Marked puts them in separate paragraphs. Keep the surrounding prose in place. */
@Pipe({ name: 'chatPictureGroups' })
export class ChatPictureGroups implements PipeTransform {
  transform(tokens: readonly Token[], picture: ((token: Token) => GalleryImage | null) | null): readonly Token[] {
    if (!picture) return tokens;
    const parts = tokens.flatMap(token => token.type === 'paragraph' && token.tokens ? token.tokens : [token]);
    const replacements = new Map<Token, Token[]>();
    for (let start = 0; start < parts.length; start++) {
      const first = picture(parts[start]);
      if (!first) continue;

      const images = [first];
      let last = start;
      for (let next = start + 1; next < parts.length; next++) {
        const token = parts[next];
        if (token.type === 'br' || token.type === 'space' || (token.type === 'text' && !token.raw.trim())) continue;
        const image = picture(token);
        if (!image) break;
        images.push(image);
        last = next;
      }
      if (images.length === 1) continue;

      replacements.set(parts[start], [{ type: 'gallery', raw: '', images }]);
      for (let next = start + 1; next <= last; next++) replacements.set(parts[next], []);
      start = last;
    }
    if (!replacements.size) return tokens;

    const replace = (token: Token) => replacements.get(token) ?? [token];
    return tokens.flatMap(token => {
      if (token.type !== 'paragraph' || !token.tokens) return replace(token);
      const children = token.tokens.flatMap(replace);
      return children.length ? [{ ...token, tokens: children }] : [];
    });
  }
}
