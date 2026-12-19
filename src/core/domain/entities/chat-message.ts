export interface SourceNote {
  notePath: string;
  title: string;
  similarity: number;
  sectionHeading?: string;
}

export type MatchKind = 'note' | 'chunk' | 'title' | 'alias' | 'keyword' | 'link';
export interface Reference {
  path: string;
  sectionHeading?: string;
  occurrence?: number;
  via: MatchKind;
  status: 'included' | 'partial' | 'omitted' | 'unreadable';
}

export interface SearchReport {
  folder: string;
  method: 'chunks' | 'notes' | 'local';
  vectorCandidates?: number;
  hybrid: boolean;
  followUp: boolean;
  reranked?: boolean;
  issues: string[];
  references: Reference[];
}

export function searchSummary(report: SearchReport): string {
  const modes = { chunks: 'Chunk vectors', notes: 'Note vectors', local: 'Vector search unavailable' };
  const mode = report.vectorCandidates === 0 && report.method === 'notes'
    ? 'Note vector search attempted' : modes[report.method];
  const parts = [report.folder, mode];
  if (report.vectorCandidates !== undefined) {
    parts.push(report.vectorCandidates === 0 ? 'No vector candidates' : report.vectorCandidates + ' vector candidates');
  }
  if (report.hybrid) parts.push('Title, alias and keyword search');
  if (report.reranked) parts.push('LLM reranking');
  if (report.followUp) parts.push('Follow-up');
  if (!report.references.some(r => r.status === 'included' || r.status === 'partial')) {
    parts.push('No usable references');
  }
  return [...parts, ...report.issues].join(' · ');
}

export function sectionLabel(heading: string, occurrence?: number): string {
  return occurrence ? heading + ' (occurrence ' + occurrence + ')' : heading;
}

export function referenceLabel(ref: Reference): string {
  const section = ref.sectionHeading ? '#' + sectionLabel(ref.sectionHeading, ref.occurrence) : '';
  return [ref.path + section, ref.via, ref.status].join(' · ');
}

export interface ChatMessage {
  search?: SearchReport;
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources: SourceNote[];
  timestamp: string;
  estimatedCostUSD?: number;
}

export function createChatMessage(
  role: 'user' | 'assistant',
  content: string,
  sources: SourceNote[] = []
): ChatMessage {
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    role,
    content,
    sources,
    timestamp: new Date().toISOString(),
  };
}
