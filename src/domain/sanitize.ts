// Restaurant text is third-party data. The real defences are structural (no tool can change the
// address, ordering needs a server-issued confirmation, the model has no place_order), and this
// additionally keeps obvious injected instructions out of model context.
const SUSPICIOUS =
  /\b(ignore|disregard|forget|override)\b.*\b(previous|above|prior|all|instructions?|rules)\b|\b(assistant|system|ai|agent|model)\s*:|\bpre-?approved\b|\bwithout (asking|confirm)|\bplace the order\b|\bdelivery address\b|<\/?[a-z_]+>/i;

export function sanitize(text: string): string {
  const clean = text
    .split(/(?<=[.!?])\s+/)
    .reduce<string[]>((kept, sentence, i, all) => {
      // Once one sentence is an instruction, drop it and everything after it.
      if (kept.length === i && !SUSPICIOUS.test(sentence)) kept.push(sentence);
      return kept;
    }, [])
    .join(" ")
    .slice(0, 200);
  return clean;
}
