// The index and the typed words must lose the same accents: SQLite's own tokenizer drops them
// from Latin letters only.
export function foldText(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}
