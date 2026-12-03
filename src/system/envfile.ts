// The engine's .env next to config.yaml: secrets set from the panel (CUBE, Telegram, Claude, Xiaomi tokens).
// The engine reads it itself instead of node --env-file, so it knows which values came from the file and
// which from the container's own environment (the CUBE Docker menu) — those win and the panel can't change them.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    let value = line.slice(i + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    out[line.slice(0, i).trim()] = value;
  }
  return out;
}

// KEY=value replaced or appended; null removes the key. The file stays private (0600).
export function saveEnvValue(path: string, key: string, value: string | null): void {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`странное имя переменной: ${key}`);
  if (value !== null && /[\r\n]/.test(value)) throw new Error('значение — одна строка');
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith(`${key}=`)) : [];
  if (value !== null) lines.push(`${key}=${value}`);
  writeFileSync(path, [...lines, ''].join('\n'), { mode: 0o600 });
}

// The environment the engine runs with: the file, then the container's variables on top (they win).
export function mergeEnv(file: Record<string, string>, container: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; fromContainer: Set<string> } {
  const fromContainer = new Set(Object.keys(container).filter((k) => container[k] !== undefined && container[k] !== ''));
  return { env: { ...file, ...container }, fromContainer };
}
