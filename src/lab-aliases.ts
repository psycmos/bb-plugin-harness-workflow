const labAliases = new Map([
  ["anthropic", "anthropic"],
  ["claude", "anthropic"],
  ["claude-code", "anthropic"],
  ["openai", "openai"],
  ["codex", "openai"],
  ["google", "google"],
  ["gemini", "google"],
  ["zai", "zai"],
  ["zhipu", "zai"],
]);

export function resolveLabAlias(key: string): string | undefined {
  return labAliases.get(key);
}

export function canonicalLab(lab: string): string {
  const key = lab.trim().toLowerCase();
  return resolveLabAlias(key) ?? key;
}
