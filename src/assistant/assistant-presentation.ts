const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** IDs remain available to tools; user-facing prose uses names only. */
export function collectReferences(value: unknown, names: Map<string, string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectReferences(item, names));
  } else if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    const name = row.title ?? row.name ?? row.login;
    if (typeof row.id === 'string' && typeof name === 'string')
      names.set(row.id.toLowerCase(), name);
    Object.values(row).forEach((item) => collectReferences(item, names));
  }
}

export function presentAssistantText(
  text: string,
  language: string,
  names: Map<string, string>,
): string {
  return text
    .replace(
      UUID,
      (id) =>
        names.get(id.toLowerCase()) ??
        (language === 'vi' ? 'tham chiếu nội bộ' : 'internal reference'),
    )
    .replace(
      /\b(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?\b/g,
      (_match, year: string, month: string, day: string) => `${day}/${month}/${year.slice(-2)}`,
    )
    .trim();
}
