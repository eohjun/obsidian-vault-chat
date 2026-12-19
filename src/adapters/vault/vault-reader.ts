import { App, TFile } from 'obsidian';
import type { IVaultReader, NoteFile, NoteMetadata } from '../../core/domain/interfaces/i-vault-reader';

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return typeof value === 'string' ? [value] : [];
}

export class VaultReader implements IVaultReader {
  constructor(private readonly app: App, private readonly canRead: (path: string) => boolean) {}

  hasFolder(path: string): boolean {
    const vault = this.app.vault;
    if (vault.getFolderByPath) return !!vault.getFolderByPath(path);
    // Obsidian before 1.5.7 lacks getFolderByPath.
    const entry = vault.getAbstractFileByPath(path);
    return entry ? 'children' in entry : vault.getMarkdownFiles().some(file => file.path.startsWith(path + '/'));
  }

  async readNote(notePath: string): Promise<string | null> {
    if (!this.canRead(notePath)) return null;
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile) || file.path !== notePath) return null;
    try {
      const content = await this.app.vault.cachedRead(file);
      return file.path === notePath && this.canRead(notePath) ? content : null;
    } catch {
      return null;
    }
  }

  async *metadata(allowed: (path: string) => boolean): AsyncIterable<NoteMetadata> {
    let scanned = 0;
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (++scanned % 256 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      if (!allowed(file.path)) continue;
      const cache = this.app.metadataCache?.getFileCache(file);
      const fields = cache?.frontmatter;
      yield {
        path: file.path, basename: file.basename,
        aliases: [...strings(fields?.title), ...strings(fields?.aliases), ...strings(fields?.alias)],
        keywords: [
          ...strings(fields?.keywords), ...strings(fields?.keyword), ...strings(fields?.tags),
          ...(cache?.tags ?? []).map(tag => tag.tag),
          ...(cache?.headings ?? []).map(heading => heading.heading),
        ],
      };
    }
  }

  async *linkedNotes(path: string, allowed: (path: string) => boolean): AsyncIterable<NoteFile> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.path !== path || !allowed(path)) return;
    const cache = this.app.metadataCache?.getFileCache(file);
    if (!cache) return;
    const targets = new Set<string>();
    const seen = new Set([path]);
    let scanned = 0;
    for (const links of [cache.links, cache.frontmatterLinks, cache.embeds]) {
      for (const link of links ?? []) {
        if (++scanned % 128 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
          if (file.path !== path || !allowed(path)) return;
        }
        const target = link.link.split('#')[0];
        if (!target || targets.has(target)) continue;
        targets.add(target);
        const dest = this.app.metadataCache.getFirstLinkpathDest(target, path);
        if (!dest || seen.has(dest.path) || !allowed(dest.path)) continue;
        seen.add(dest.path);
        yield { path: dest.path, basename: dest.basename };
      }
    }
  }
}
