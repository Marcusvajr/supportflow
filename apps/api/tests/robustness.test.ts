import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { HttpException, ServiceUnavailableException, type ArgumentsHost } from '@nestjs/common';
import { AiRateLimiter } from '../src/ai/ai-rate-limiter';
import { ProblemDetailsFilter } from '../src/common/problem-details.filter';
import { UpstreamFailure } from '../src/common/upstream-error';
import { isUuid } from '../src/common/uuid';
import { SupabaseCustomersRepository } from '../src/customers/supabase-customers.repository';
import { SupabaseTicketsRepository } from '../src/tickets/supabase-tickets.repository';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.SUPABASE_URL = 'https://example.supabase.test';
  process.env.SUPABASE_PUBLISHABLE_KEY = 'publishable-test';
  process.env.SUPABASE_BACKEND_KEY = 'backend-test';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env = { ...originalEnv };
});

function fakeHost() {
  const sent: { status?: number; body?: Record<string, unknown> } = {};
  const response = {
    setHeader: () => response,
    status(code: number) { sent.status = code; return response; },
    json(body: Record<string, unknown>) { sent.body = body; return response; },
  };
  const request = { path: '/api/v1/tickets/x', method: 'GET', requestId: 'request-test-1', traceId: 'trace-1' };
  const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as unknown as ArgumentsHost;
  return { host, sent };
}

test('isUuid accepts only UUID strings', () => {
  assert.equal(isUuid('81c8e686-1372-4f41-907b-ee79c7fad06b'), true);
  assert.equal(isUuid('abc'), false);
  assert.equal(isUuid('81c8e686-1372-4f41-907b-ee79c7fad06b,id.neq.x'), false);
  assert.equal(isUuid(undefined), false);
});

test('repositories treat a non-UUID id as not found without calling Supabase', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; throw new Error('should not be called'); }) as typeof fetch;
  assert.equal(await new SupabaseTicketsRepository().findById('abc'), null);
  assert.equal(await new SupabaseTicketsRepository().update('abc', { status: 'DIAGNOSING', lastModifiedByUserId: 'agent' }), null);
  assert.equal(await new SupabaseCustomersRepository().findById('abc'), null);
  assert.equal(await new SupabaseCustomersRepository().update('abc', { name: 'Nome válido' }), null);
  assert.equal(calls, 0);
});

test('ticket repository sends the expected status as a filter on conditional updates', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const id = '81c8e686-1372-4f41-907b-ee79c7fad06b';
  const result = await new SupabaseTicketsRepository().update(id, { status: 'ESCALATED', lastModifiedByUserId: 'agent', expectedStatus: 'DIAGNOSING' });
  assert.equal(result, null);
  assert.match(urls[0], /status=eq\.DIAGNOSING/);
  assert.match(urls[0], new RegExp(`id=eq\\.${id}`));
});

test('Supabase failures keep the upstream status for the error log', async () => {
  globalThis.fetch = (async () => new Response('{"message":"secret detail"}', { status: 500 })) as typeof fetch;
  await assert.rejects(
    new SupabaseTicketsRepository().findById('81c8e686-1372-4f41-907b-ee79c7fad06b'),
    (error: unknown) => error instanceof ServiceUnavailableException
      && error.cause instanceof UpstreamFailure && error.cause.upstreamStatus === 500,
  );
});

test('problem details filter logs 5xx causes without leaking them to the client', () => {
  const filter = new ProblemDetailsFilter();
  const lines: string[] = [];
  filter.writeLog = (line) => { lines.push(line); };
  const { host, sent } = fakeHost();
  filter.catch(new ServiceUnavailableException('Persistência indisponível.', { cause: new UpstreamFailure('supabase', 502) }), host);
  assert.equal(sent.status, 503);
  assert.equal(sent.body?.detail, 'Não foi possível concluir a solicitação.');
  assert.equal(lines.length, 1);
  const log = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(log.event, 'http_request_error');
  assert.equal(log.request_id, 'request-test-1');
  assert.equal(log.upstream_service, 'supabase');
  assert.equal(log.upstream_status, 502);
});

test('problem details filter logs unexpected errors as 500 and does not log 4xx', () => {
  const filter = new ProblemDetailsFilter();
  const lines: string[] = [];
  filter.writeLog = (line) => { lines.push(line); };
  const first = fakeHost();
  filter.catch(new TypeError('boom'), first.host);
  assert.equal(first.sent.status, 500);
  assert.equal((JSON.parse(lines[0]) as Record<string, unknown>).error_name, 'TypeError');
  const second = fakeHost();
  filter.catch(new HttpException('Limite atingido.', 429), second.host);
  assert.equal(second.sent.status, 429);
  assert.equal(second.sent.body?.type, 'rate_limited');
  assert.equal(lines.length, 1);
});

test('AI rate limiter blocks after the limit and frees the user after a minute', () => {
  process.env.AI_SUMMARY_MAX_PER_MINUTE = '2';
  const limiter = new AiRateLimiter();
  limiter.consume('agent', 0);
  limiter.consume('agent', 1000);
  assert.throws(() => limiter.consume('agent', 2000), (error: unknown) => error instanceof HttpException && error.getStatus() === 429);
  limiter.consume('supervisor', 2000);
  limiter.consume('agent', 61_000);
});
