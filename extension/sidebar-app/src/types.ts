export interface TranscriptChunk {
  utteranceId?: string;
  isFinal?: boolean;
  speaker: string;
  text: string;
  timestamp?: number;
  source?: string;
}

export interface CopilotUpdate {
  meeting_id?: string;
  suggestions?: string[];
  risks?: string[];
  next_question?: string | string[];
  next_questions?: string[];
  recap?: string;
  error?: string;
  status?: string;
  powered_by?: string;
}

export interface ReleaseUpdateInfo {
  version: string;
  tagName: string;
  name: string;
  body: string;
  publishedAt?: string;
  releaseUrl: string;
  downloadUrl: string;
  currentVersion: string;
}
