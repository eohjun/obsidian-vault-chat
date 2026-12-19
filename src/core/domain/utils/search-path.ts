export function searchFolder(folder: string): string {
  return folder.trim().replace(/\/+$/, '');
}

export function inSearchFolder(path: string, folder: string): boolean {
  return !!folder && path.endsWith('.md') && path.startsWith(folder + '/') &&
    !path.includes('\\') && !path.split('/').some(part => !part || part === '.' || part === '..');
}
