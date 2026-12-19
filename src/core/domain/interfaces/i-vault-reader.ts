export interface NoteFile {
  path: string;
  basename: string;
}

export interface NoteMetadata extends NoteFile {
  aliases: string[];
  keywords: string[];
}

export interface IVaultReader {
  hasFolder?(path: string): boolean;
  readNote(notePath: string): Promise<string | null>;
  metadata?(allowed: (path: string) => boolean): AsyncIterable<NoteMetadata>;
  linkedNotes?(path: string, allowed: (path: string) => boolean): AsyncIterable<NoteFile>;
}
