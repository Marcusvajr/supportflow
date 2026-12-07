/**
 * Causa anexada às exceções 503 da persistência. Registra apenas o status HTTP
 * do serviço externo, nunca o corpo da resposta, que pode conter dados.
 */
export class UpstreamFailure {
  constructor(readonly service: string, readonly upstreamStatus?: number) {}
}
