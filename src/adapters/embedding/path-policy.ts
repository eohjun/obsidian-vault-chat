import { normalizePath } from 'obsidian';

export interface EmbeddingPathPolicy {
  settings?: { autoEmbed?: boolean; excludedFolders?: string[] };
  isPathAllowed?(path: string): boolean;
}

export function allowsPath(plugin: EmbeddingPathPolicy, path: string): boolean {
  const normalized = normalizePath(path);
  if (plugin.settings?.excludedFolders?.some(folder => {
    const excluded = normalizePath(folder);
    return normalized === excluded || normalized.startsWith(excluded + '/');
  })) return false;
  return plugin.isPathAllowed ? plugin.isPathAllowed(normalized) : true;
}
