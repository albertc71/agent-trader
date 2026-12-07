// A small XML reader for SEC ownership filings. It reads elements, attributes, text, comments and
// CDATA, and refuses a document type declaration outright: a DOCTYPE is how entity expansion and
// external entities get in, and SEC ownership XML never carries one. Only the five predefined
// entities and numeric character references are decoded; any other entity is refused.

export interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  text: string;
}

export class XmlError extends Error {}

export const XML_MAX_BYTES = 1_048_576;

const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*/;

function decode(text: string): string {
  return text.replace(/&([^;\s&]*);?/g, (whole, body: string) => {
    if (!whole.endsWith(';')) throw new XmlError('An ampersand does not start an entity');
    if (Object.hasOwn(PREDEFINED, body)) return PREDEFINED[body];
    const numeric = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/.exec(body);
    if (numeric) {
      const code = numeric[1] !== undefined ? parseInt(numeric[1], 16) : Number(numeric[2]);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new XmlError('A character reference names no character');
      return String.fromCodePoint(code);
    }
    throw new XmlError(`Entity &${body}; is not one of XML's predefined entities`);
  });
}

export function parseXml(source: string): XmlElement {
  if (Buffer.byteLength(source, 'utf8') > XML_MAX_BYTES) throw new XmlError('The document is larger than 1 MB');
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  const skipSpace = () => { while (i < source.length && /\s/.test(source[i])) i++; };

  while (i < source.length) {
    const lt = source.indexOf('<', i);
    const text = lt === -1 ? source.slice(i) : source.slice(i, lt);
    if (text.trim() !== '') {
      if (stack.length === 0) throw new XmlError('Text appears outside the root element');
      stack[stack.length - 1].text += decode(text);
    } else if (stack.length > 0) {
      stack[stack.length - 1].text += text;
    }
    if (lt === -1) break;
    i = lt;
    if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i);
      if (end === -1) throw new XmlError('A processing instruction is not closed');
      if (!/^<\?xml[\s?]/.test(source.slice(i, i + 6)) || root !== null || stack.length > 0) throw new XmlError('Only the XML declaration may appear as a processing instruction');
      i = end + 2;
    } else if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end === -1) throw new XmlError('A comment is not closed');
      i = end + 3;
    } else if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end === -1 || stack.length === 0) throw new XmlError('A CDATA section is not closed or sits outside an element');
      stack[stack.length - 1].text += source.slice(i + 9, end);
      i = end + 3;
    } else if (source.startsWith('<!', i)) {
      throw new XmlError('A document type declaration is refused');
    } else if (source.startsWith('</', i)) {
      i += 2;
      const name = NAME.exec(source.slice(i))?.[0];
      if (!name) throw new XmlError('A closing tag has no name');
      i += name.length;
      skipSpace();
      if (source[i] !== '>') throw new XmlError(`Closing tag ${name} is not closed`);
      i++;
      const open = stack.pop();
      if (!open || open.name !== name) throw new XmlError(`Closing tag ${name} does not match ${open ? open.name : 'any open element'}`);
    } else {
      i++;
      const name = NAME.exec(source.slice(i))?.[0];
      if (!name) throw new XmlError('A tag has no name');
      i += name.length;
      const element: XmlElement = { name, attributes: {}, children: [], text: '' };
      for (;;) {
        skipSpace();
        if (source.startsWith('/>', i)) { i += 2; break; }
        if (source[i] === '>') { i++; stack.push(element); break; }
        const attr = NAME.exec(source.slice(i))?.[0];
        if (!attr) throw new XmlError(`Tag ${name} is not closed`);
        i += attr.length;
        skipSpace();
        if (source[i] !== '=') throw new XmlError(`Attribute ${attr} has no value`);
        i++;
        skipSpace();
        const quote = source[i];
        if (quote !== '"' && quote !== "'") throw new XmlError(`Attribute ${attr} is not quoted`);
        const end = source.indexOf(quote, i + 1);
        if (end === -1) throw new XmlError(`Attribute ${attr} is not closed`);
        const value = source.slice(i + 1, end);
        if (value.includes('<')) throw new XmlError(`Attribute ${attr} holds a <`);
        if (Object.hasOwn(element.attributes, attr)) throw new XmlError(`Attribute ${attr} appears twice`);
        element.attributes[attr] = decode(value);
        i = end + 1;
      }
      const parent = stack[stack.length - (stack[stack.length - 1] === element ? 2 : 1)];
      if (parent) parent.children.push(element);
      else if (root === null) root = element;
      else throw new XmlError('The document has more than one root element');
    }
  }
  if (stack.length > 0) throw new XmlError(`Element ${stack[stack.length - 1].name} is not closed`);
  if (!root) throw new XmlError('The document has no root element');
  return root;
}

export const child = (element: XmlElement | undefined, name: string) => element?.children.find(c => c.name === name);
export const childrenNamed = (element: XmlElement | undefined, name: string) => element?.children.filter(c => c.name === name) ?? [];

// The trimmed text at a path of child names, or null when any step is missing or the text is empty.
export function textAt(element: XmlElement | undefined, ...path: string[]): string | null {
  let at = element;
  for (const name of path) at = child(at, name);
  const value = at?.text.trim();
  return value ? value : null;
}
