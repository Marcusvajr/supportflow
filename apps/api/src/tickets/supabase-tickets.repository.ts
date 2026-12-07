import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { AuditEvent, DashboardSummary, Ticket, TicketActivity, TicketPage } from './ticket';
import type { PersistTicketInput, TicketListQuery, UpdateTicketPatch } from './tickets.repository';
import { TicketsRepository } from './tickets.repository';
import { UpstreamFailure } from '../common/upstream-error';
import { isUuid } from '../common/uuid';

const UNAVAILABLE = 'Persistência de chamados temporariamente indisponível.';

function unavailable(upstreamStatus?: number): ServiceUnavailableException {
  return new ServiceUnavailableException(UNAVAILABLE, { cause: new UpstreamFailure('supabase', upstreamStatus) });
}

type TicketRecord = {
  id: string; protocol: string; customer_id: string; title: string; description: string;
  category: Ticket['category']; status: Ticket['status']; priority: Ticket['priority'];
  assigned_to_user_id: string | null; created_by_user_id: string; resolution: string | null;
  created_at: string; updated_at: string; resolved_at: string | null;
  customer: { name: string; reference_code: string } | null;
};

type ActivityRecord = {
  id: string; ticket_id: string; author_user_id: string; type: TicketActivity['type']; description: string; created_at: string;
};

type AuditRecord = {
  id: string; action: string; actor_user_id: string; metadata: Record<string, unknown>; created_at: string;
};

@Injectable()
export class SupabaseTicketsRepository extends TicketsRepository {
  private config(): { url: string; publishableKey: string; backendKey: string } {
    const url = (process.env.SUPABASE_URL ?? '').replace(/\/$/, '');
    const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY ?? '';
    const backendKey = process.env.SUPABASE_BACKEND_KEY ?? '';
    if (!url || !publishableKey || !backendKey) throw unavailable();
    return { url, publishableKey, backendKey };
  }

  private headers(extra: Record<string, string> = {}): Headers {
    const { publishableKey, backendKey } = this.config();
    return new Headers({ apikey: publishableKey, 'x-app-api-key': backendKey, Accept: 'application/json', ...extra });
  }

  private async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const { url } = this.config();
    const headers = this.headers();
    if (init.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    try {
      return await fetch(`${url}/rest/v1/${path}`, { ...init, headers, signal: AbortSignal.timeout(10000) });
    } catch {
      throw unavailable();
    }
  }

  private async records<T>(response: Response): Promise<T[]> {
    if (!response.ok) throw unavailable(response.status);
    return await response.json() as T[];
  }

  private map(record: TicketRecord): Ticket {
    return {
      id: record.id, protocol: record.protocol, customerId: record.customer_id,
      customerName: record.customer?.name ?? 'Cliente', customerReferenceCode: record.customer?.reference_code ?? '',
      title: record.title, description: record.description, category: record.category, status: record.status,
      priority: record.priority, assignedToUserId: record.assigned_to_user_id, createdByUserId: record.created_by_user_id,
      resolution: record.resolution, createdAt: record.created_at, updatedAt: record.updated_at, resolvedAt: record.resolved_at,
    };
  }

  private select() {
    return 'id,protocol,customer_id,title,description,category,status,priority,assigned_to_user_id,created_by_user_id,resolution,created_at,updated_at,resolved_at,customer:customers(name,reference_code)';
  }

  async list(query: TicketListQuery): Promise<TicketPage> {
    const orderColumn = query.sortBy === 'createdAt' ? 'created_at' : 'updated_at';
    const params = new URLSearchParams({
      select: this.select(),
      order: `${orderColumn}.${query.sortDirection}`,
      limit: String(query.pageSize),
      offset: String((query.page - 1) * query.pageSize),
    });
    if (query.q) {
      const term = query.q.replace(/[,%()]/g, '').slice(0, 80);
      const customerIds = await this.customerIdsMatching(term);
      const clauses = [`protocol.ilike.*${term}*`, `title.ilike.*${term}*`];
      if (customerIds.length > 0) clauses.push(`customer_id.in.(${customerIds.join(',')})`);
      params.set('or', `(${clauses.join(',')})`);
    }
    if (query.status) params.set('status', `eq.${query.status}`);
    if (query.priority) params.set('priority', `eq.${query.priority}`);
    if (query.category) params.set('category', `eq.${query.category}`);
    if (query.assignedToUserId) params.set('assigned_to_user_id', `eq.${query.assignedToUserId}`);
    const response = await this.fetch(`tickets?${params.toString()}`, { headers: { Prefer: 'count=exact' } });
    const items = (await this.records<TicketRecord>(response)).map((record) => this.map(record));
    const range = response.headers.get('content-range');
    const total = range?.includes('/') ? Number(range.split('/')[1]) : items.length;
    return { items, page: query.page, pageSize: query.pageSize, total: Number.isFinite(total) ? total : items.length };
  }

  async summary(): Promise<DashboardSummary> {
    const [total, open, diagnosing, escalated, resolved, criticalActive, highActive, recent] = await Promise.all([
      this.count(),
      this.count({ status: 'eq.OPEN' }),
      this.count({ status: 'eq.DIAGNOSING' }),
      this.count({ status: 'eq.ESCALATED' }),
      this.count({ status: 'eq.RESOLVED' }),
      this.count({ priority: 'eq.CRITICAL', status: 'neq.RESOLVED' }),
      this.count({ priority: 'eq.HIGH', status: 'neq.RESOLVED' }),
      this.list({ page: 1, pageSize: 5, sortBy: 'updatedAt', sortDirection: 'desc' }),
    ]);
    return {
      total, open, diagnosing, escalated, resolved, criticalActive, highActive,
      recent: recent.items,
    };
  }

  private async count(filters: Record<string, string> = {}): Promise<number> {
    const params = new URLSearchParams({ select: 'id', ...filters });
    const response = await this.fetch(`tickets?${params.toString()}`, {
      method: 'HEAD', headers: { Prefer: 'count=exact' },
    });
    const total = response.headers.get('content-range')?.split('/')[1];
    if (!response.ok || !total || !/^\d+$/.test(total)) throw unavailable(response.status);
    return Number(total);
  }

  async findById(id: string): Promise<Ticket | null> {
    if (!isUuid(id)) return null;
    const params = new URLSearchParams({ select: this.select(), id: `eq.${id}`, limit: '1' });
    const records = await this.records<TicketRecord>(await this.fetch(`tickets?${params.toString()}`));
    return records[0] ? this.map(records[0]) : null;
  }

  async create(input: PersistTicketInput): Promise<Ticket> {
    const response = await this.fetch('tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        protocol: '',
        customer_id: input.customerId,
        title: input.title,
        description: input.description,
        category: input.category,
        status: 'OPEN',
        priority: input.priority,
        assigned_to_user_id: input.assignedToUserId,
        created_by_user_id: input.createdByUserId,
        last_modified_by_user_id: input.createdByUserId,
      }),
    });
    const raw = await this.records<Omit<TicketRecord, 'customer'> & { customer?: null }>(response);
    if (!raw[0]) throw unavailable(response.status);
    const ticket = await this.findById(raw[0].id);
    if (!ticket) throw unavailable();
    return ticket;
  }

  async update(id: string, patch: UpdateTicketPatch): Promise<Ticket | null> {
    if (!isUuid(id)) return null;
    const body: Record<string, string | null> = { last_modified_by_user_id: patch.lastModifiedByUserId };
    if (patch.status !== undefined) body.status = patch.status;
    if (patch.priority !== undefined) body.priority = patch.priority;
    if (patch.assignedToUserId !== undefined) body.assigned_to_user_id = patch.assignedToUserId;
    if (patch.resolution !== undefined) body.resolution = patch.resolution;
    if (patch.resolvedAt !== undefined) body.resolved_at = patch.resolvedAt;
    const filters = new URLSearchParams({ id: `eq.${id}` });
    // Atualização condicional: só grava se o status ainda for o lido pelo serviço.
    if (patch.expectedStatus) filters.set('status', `eq.${patch.expectedStatus}`);
    const response = await this.fetch(`tickets?${filters.toString()}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: JSON.stringify(body),
    });
    const raw = await this.records<TicketRecord>(response);
    if (!raw[0]) return null;
    return await this.findById(id);
  }

  async addActivity(ticketId: string, authorUserId: string, type: TicketActivity['type'], description: string): Promise<TicketActivity> {
    const response = await this.fetch('ticket_activities', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ ticket_id: ticketId, author_user_id: authorUserId, type, description }),
    });
    const records = await this.records<ActivityRecord>(response);
    if (!records[0]) throw unavailable(response.status);
    return this.mapActivity(records[0]);
  }

  async listActivities(ticketId: string): Promise<TicketActivity[]> {
    const params = new URLSearchParams({ ticket_id: `eq.${ticketId}`, order: 'created_at.asc' });
    return (await this.records<ActivityRecord>(await this.fetch(`ticket_activities?${params.toString()}`))).map((record) => this.mapActivity(record));
  }

  async listAuditEvents(ticketId: string): Promise<AuditEvent[]> {
    const params = new URLSearchParams({ entity_type: 'eq.TICKET', entity_id: `eq.${ticketId}`, order: 'created_at.asc' });
    return (await this.records<AuditRecord>(await this.fetch(`audit_events?${params.toString()}`))).map((record) => ({
      id: record.id, action: record.action, actorUserId: record.actor_user_id, metadata: record.metadata ?? {}, createdAt: record.created_at,
    }));
  }

  private async customerIdsMatching(term: string): Promise<string[]> {
    const params = new URLSearchParams({
      select: 'id',
      or: `(name.ilike.*${term}*,reference_code.ilike.*${term}*)`,
      limit: '50',
    });
    const rows = await this.records<Array<{ id: string }>[number]>(await this.fetch(`customers?${params.toString()}`));
    return rows.map((row) => row.id);
  }

  private mapActivity(record: ActivityRecord): TicketActivity {
    return { id: record.id, ticketId: record.ticket_id, authorUserId: record.author_user_id, type: record.type, description: record.description, createdAt: record.created_at };
  }
}
