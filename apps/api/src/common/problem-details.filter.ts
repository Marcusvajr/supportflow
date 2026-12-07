import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { ContextRequest } from './request-context.middleware';
import { UpstreamFailure } from './upstream-error';

const errors: Record<number, [string, string]> = {
  400: ['validation_error', 'Dados inválidos'],
  401: ['authentication_error', 'Não autenticado'],
  403: ['authorization_error', 'Acesso negado'],
  404: ['not_found', 'Recurso não encontrado'],
  409: ['conflict', 'Conflito'],
  429: ['rate_limited', 'Muitas solicitações'],
  503: ['service_unavailable', 'Serviço indisponível'],
};

export type ErrorLogWriter = (line: string) => void;

const defaultWriter: ErrorLogWriter = (line) => { process.stderr.write(line); };

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  /** Destino do log de erros; substituível em testes. */
  writeLog: ErrorLogWriter = defaultWriter;

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const request = context.getRequest<ContextRequest>();
    const response = context.getResponse<Response>();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    const [type, title] = errors[status] ?? (status < 500 ? ['request_error', 'Solicitação inválida'] : ['internal_error', 'Erro interno']);
    const instance = request.path;
    const requestId = request.requestId ?? randomUUID();

    if (status >= 500) this.logServerError(exception, status, request, requestId);

    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'application/problem+json');
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    response.status(status).json({
      type, title, status,
      detail: status < 500 && exception instanceof HttpException ? exception.message : 'Não foi possível concluir a solicitação.',
      instance,
      request_id: requestId,
    });
  }

  /**
   * Registra a causa de falhas 5xx sem dados do usuário: nome do erro, mensagem
   * interna truncada e, para serviços externos, somente o status HTTP recebido.
   */
  private logServerError(exception: unknown, status: number, request: ContextRequest, requestId: string): void {
    const cause = exception instanceof Error ? exception.cause : undefined;
    const upstream = cause instanceof UpstreamFailure ? cause : undefined;
    const known = exception instanceof HttpException;
    this.writeLog(`${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      service: 'supportflow-api',
      event: 'http_request_error',
      request_id: requestId,
      trace_id: request.traceId,
      route: request.path,
      method: request.method,
      status,
      error_name: exception instanceof Error ? exception.name : typeof exception,
      // Mensagens de exceções HTTP são escritas pela própria API; as demais podem
      // vir de bibliotecas, então ficam limitadas e sem stack trace no log.
      error_message: exception instanceof Error ? exception.message.slice(0, known ? 300 : 200) : undefined,
      upstream_service: upstream?.service,
      upstream_status: upstream?.upstreamStatus,
    })}\n`);
  }
}
