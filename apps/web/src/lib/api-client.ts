export type CurrentUser = { id: string; name: string; email: string; role: 'AGENT' | 'SUPERVISOR' };
export type AssignableUser = { id: string; name: string; role: 'AGENT' | 'SUPERVISOR' };

const GENERIC_MESSAGE = 'Não foi possível concluir a solicitação.';

export class ApiError extends Error {
  /** `detail` vem do Problem Details da API e só é usado em erros 4xx. */
  constructor(readonly status: number, readonly detail?: string) {
    super(status < 500 && detail ? detail : GENERIC_MESSAGE);
    this.name = 'ApiError';
  }
}

/** Mensagem para exibir ao usuário: o motivo informado pela API ou um texto padrão. */
export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.detail) return error.detail;
  return fallback;
}

async function problemDetail(response: Response): Promise<string | undefined> {
  if (response.status >= 500) return undefined;
  try {
    const body = await response.json() as { detail?: unknown } | null;
    return typeof body?.detail === 'string' ? body.detail.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

type ClientOptions = {
  baseUrl: string;
  getToken: () => Promise<string | null>;
  onUnauthorized: () => void | Promise<void>;
  onForbidden: () => void | Promise<void>;
  fetch?: typeof fetch;
};

export function createApiClient(options: ClientOptions) {
  const fetcher = options.fetch ?? fetch;
  return {
    async request<T>(path: string, init: RequestInit = {}): Promise<T> {
      if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
        throw new Error('O caminho deve ser relativo à API.');
      }
      const token = await options.getToken();
      if (!token) {
        await options.onUnauthorized();
        throw new ApiError(401);
      }
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      headers.set('Accept', 'application/json');
      const response = await fetcher(`${options.baseUrl.replace(/\/$/, '')}${path}`, {
        ...init, headers, cache: 'no-store', credentials: 'omit', redirect: 'error',
      });
      if (response.status === 401) await options.onUnauthorized();
      if (response.status === 403) await options.onForbidden();
      if (!response.ok) throw new ApiError(response.status, await problemDetail(response));
      return await response.json() as T;
    },
  };
}
