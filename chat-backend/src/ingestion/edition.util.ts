/**
 * Détection de l'édition (année) d'un document à partir de son URL, son nom de fichier ou son titre.
 * On n'analyse volontairement pas le contenu : un règlement 2027 cite souvent d'autres années.
 */
export function detectEdition(...sources: Array<string | undefined | null>): number | null {
  for (const source of sources) {
    if (!source) continue;
    const years = [...source.matchAll(/(?<!\d)(20\d{2})(?!\d)/g)].map((m) => Number(m[1]));
    if (years.length > 0) return Math.max(...years);
  }
  return null;
}

export function currentEdition(): number {
  const value = Number(process.env.CURRENT_EDITION ?? 2027);
  return Number.isFinite(value) ? value : 2027;
}

/** Années explicitement citées dans la question de l'utilisateur. */
export function yearsMentioned(text: string): number[] {
  return [...text.matchAll(/(?<!\d)(20\d{2})(?!\d)/g)].map((m) => Number(m[1]));
}

/**
 * Un document d'une édition antérieure à l'édition courante est écarté,
 * sauf si l'utilisateur parle explicitement de cette année.
 */
export function isOutdatedEdition(
  edition: number | null,
  question: string,
): boolean {
  if (edition === null || edition >= currentEdition()) return false;
  return !yearsMentioned(question).includes(edition);
}
