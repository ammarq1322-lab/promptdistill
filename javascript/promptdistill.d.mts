export interface PromptRequest {
  brief: string;
  context?: string;
  role?: 'creator' | 'developer' | 'business' | 'general';
  contentType?: 'text' | 'image';
  targetModel?: string;
  features?: Array<'variants' | 'hierarchical' | 'requirements' | 'input-safety'
    | 'guided-examples' | 'reference-examples' | 'visual-structure'>;
}

export interface PromptResponse {
  prompt: string;
  sections: Record<string, unknown>;
  yaml: string;
  variables: Array<Record<string, unknown>>;
  targetStyle: Record<string, unknown>;
  applied?: Array<Record<string, unknown>>;
  score?: Record<string, unknown>;
  variants?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export class PromptDistillError extends Error {
  constructor(message: string, options: { code: string; status?: number | null; retryAfter?: number | null });
  code: string;
  status: number | null;
  retryAfter: number | null;
  readonly retryable: boolean;
}

export class PromptDistill {
  constructor(options?: { apiKey?: string; baseUrl?: string; timeoutMs?: number; maxRetries?: number });
  create(request: PromptRequest): Promise<PromptResponse>;
}
