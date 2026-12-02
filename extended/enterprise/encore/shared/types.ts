export interface AuthorDTO {
  id: number;
  username: string;
}

export interface ChirpDTO {
  id: number;
  text: string;
  author_id: number;
  created_at: string;
  updated_at: string;
  tags?: string | null;
  author: AuthorDTO;
  code?: string;
  message?: string;
}

export interface ListChirpsResponse {
  count: number;
  page: number;
  next: string | null;
  previous: string | null;
  items: ChirpDTO[];
  code?: string;
  message?: string;
}

export interface FeedResponse {
  items: ChirpDTO[];
  count: number;
  page: number;
  next: string | null;
  previous: string | null;
  source: string;
  code?: string;
  message?: string;
}

export interface AuditResponse {
  chirp_id: number;
  status: string;
  trace_id: string;
  attempts: number;
  code?: string;
  message?: string;
}

export interface DlqPayloadDTO {
  chirpId?: number;
  poisonJob?: boolean;
  traceId?: string;
  traceparent?: string;
  text?: string;
  authorId?: number;
}

export interface DlqItemDTO {
  id: number;
  chirp_id: number;
  attempts: number;
  last_error: string;
  payload: DlqPayloadDTO;
}

export interface DlqResponse {
  items: DlqItemDTO[];
  code?: string;
  message?: string;
}

export interface WorkflowRunResponse {
  id: string;
  state: string;
  steps: string[];
  chirp_id?: number | null;
  code?: string;
  message?: string;
}

export interface RevokeTokenResponse {
  revoked: boolean;
  code?: string;
  message?: string;
}

export interface HealthResponse {
  status: string;
}

export interface ErrorEnvelope {
  code: string;
  message: string;
}
