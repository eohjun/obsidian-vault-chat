export function normalizedFolder(folder: string): string | null {
  // An empty includeFolder would silently request a vault-wide vector search.
  const root = typeof folder === 'string' ? folder.replace(/\/$/, '') : '';
  if (/[\\:\x00-\x1f]/.test(root) ||
      root.split('/').some(p => !p || p !== p.trim() || p === '.' || p === '..')) {
    return null;
  }
  return root;
}

export function searchFolder(folder: string): string {
  const root = normalizedFolder(folder);
  if (!root) throw new Error('Invalid target folder. Choose a vault-relative subfolder in Vault Chat settings.');
  return root;
}

export function inSearchFolder(path: string, folder: string | null): boolean {
  return !!folder && path.endsWith('.md') && path.startsWith(folder + '/') &&
    !path.includes('\\') && !path.split('/').some(part => !part || part === '.' || part === '..');
}
