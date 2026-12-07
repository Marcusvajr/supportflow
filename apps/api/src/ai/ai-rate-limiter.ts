import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/**
 * Limite simples por usuário para o resumo por IA. Cada chamada consome
 * créditos do provedor externo; o limite evita gasto por cliques repetidos.
 * O estado fica em memória: basta para uma instância única (Render free).
 */
@Injectable()
export class AiRateLimiter {
  private readonly hits = new Map<string, number[]>();
  readonly maxRequests: number;
  readonly windowMs: number;

  constructor() {
    const configured = Number(process.env.AI_SUMMARY_MAX_PER_MINUTE);
    this.maxRequests = Number.isInteger(configured) && configured > 0 ? configured : 5;
    this.windowMs = 60_000;
  }

  consume(userId: string, now: number = Date.now()): void {
    const recent = (this.hits.get(userId) ?? []).filter((time) => now - time < this.windowMs);
    if (recent.length >= this.maxRequests) {
      this.hits.set(userId, recent);
      throw new HttpException('Limite de resumos por IA atingido. Aguarde um minuto e tente novamente.', HttpStatus.TOO_MANY_REQUESTS);
    }
    recent.push(now);
    this.hits.set(userId, recent);
    // Remove usuários sem uso recente para o mapa não crescer indefinidamente.
    if (this.hits.size > 1000) {
      for (const [key, times] of this.hits) {
        if (times.every((time) => now - time >= this.windowMs)) this.hits.delete(key);
      }
    }
  }
}
