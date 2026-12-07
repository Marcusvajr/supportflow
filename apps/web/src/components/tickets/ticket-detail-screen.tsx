'use client';

import { useAuth, useClerk } from '@clerk/nextjs';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, createApiClient, errorMessage, type AssignableUser, type CurrentUser } from '../../lib/api-client';
import { categoryLabels, plainSummaryText, priorityLabels, statusLabels, type AiTicketSummary, type Ticket, type TicketActivityType, type TicketPriority, type TicketStatus, type TimelineItem } from '../../lib/ticket-types';

const activityLabels: Record<TicketActivityType, string> = { NOTE: 'Observação', TEST: 'Teste', DIAGNOSIS: 'Diagnóstico' };

const auditLabels: Record<string, string> = {
  TICKET_CREATED: 'Chamado criado',
  STATUS_CHANGED: 'Status alterado',
  TICKET_REOPENED: 'Chamado reaberto',
  PRIORITY_CHANGED: 'Prioridade alterada',
  ASSIGNEE_CHANGED: 'Responsável alterado',
  RESOLUTION_RECORDED: 'Resolução registrada',
};

const codeLabels: Record<string, string> = { ...statusLabels, ...priorityLabels };

function auditLabel(action: string): string {
  return auditLabels[action] ?? action.replaceAll('_', ' ').toLowerCase();
}

function metadataText(metadata: Record<string, unknown>, userName: (id: string) => string): string {
  const from = typeof metadata.from === 'string' ? metadata.from : null;
  const to = typeof metadata.to === 'string' ? metadata.to : null;
  if (!to) return '';
  const label = (value: string) => codeLabels[value] ?? userName(value);
  return from ? `${label(from)} → ${label(to)}` : label(to);
}

/** A atividade já aparece na linha do tempo; o evento de auditoria dela seria repetido. */
function visibleTimeline(items: TimelineItem[]): TimelineItem[] {
  return items.filter((item) => item.kind === 'activity' || item.action !== 'ACTIVITY_ADDED');
}

export function TicketDetailScreen() {
  const params = useParams<{ id: string }>();
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { signOut } = useClerk();
  const router = useRouter();
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [assignableUsers, setAssignableUsers] = useState<AssignableUser[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'saving' | 'not-found' | 'error'>('loading');
  const [activityType, setActivityType] = useState<TicketActivityType>('TEST');
  const [activityDescription, setActivityDescription] = useState('');
  const [resolution, setResolution] = useState('');
  const [aiSummary, setAiSummary] = useState<AiTicketSummary | null>(null);
  const [aiState, setAiState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [aiError, setAiError] = useState('');
  const [actionError, setActionError] = useState('');

  const api = useCallback(() => createApiClient({
    baseUrl: process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api/v1',
    getToken,
    onUnauthorized: () => signOut({ redirectUrl: '/sign-in' }),
    onForbidden: () => router.replace('/access-unavailable'),
  }), [getToken, router, signOut]);

  const load = useCallback(async () => {
    if (!isLoaded || !isSignedIn || !params.id) return;
    setState('loading');
    try {
      const [ticketResult, timelineResult, userResult, assignableResult] = await Promise.all([
        api().request<Ticket>(`/tickets/${encodeURIComponent(params.id)}`),
        api().request<TimelineItem[]>(`/tickets/${encodeURIComponent(params.id)}/timeline`),
        api().request<CurrentUser>('/me'),
        api().request<AssignableUser[]>('/users/assignable'),
      ]);
      setTicket(ticketResult);
      setTimeline(timelineResult);
      setCurrentUser(userResult);
      setAssignableUsers(assignableResult);
      setState('ready');
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) setState('not-found');
      else if (!(error instanceof ApiError && [401, 403].includes(error.status))) setState('error');
    }
  }, [api, isLoaded, isSignedIn, params.id]);

  useEffect(() => { void load(); }, [load]);

  const nextStatuses = useMemo<TicketStatus[]>(() => {
    if (!ticket) return [];
    if (ticket.status === 'OPEN') return ['DIAGNOSING', 'ESCALATED'];
    if (ticket.status === 'DIAGNOSING') return ['ESCALATED'];
    if (ticket.status === 'ESCALATED') return ['DIAGNOSING'];
    if (ticket.status === 'RESOLVED') return currentUser?.role === 'SUPERVISOR' ? ['DIAGNOSING'] : [];
    return [];
  }, [ticket, currentUser]);

  const userName = useCallback(
    (id: string) => assignableUsers.find((user) => user.id === id)?.name ?? id,
    [assignableUsers],
  );

  const responsibleName = useMemo(() => {
    if (!ticket?.assignedToUserId) return 'Não definido';
    return userName(ticket.assignedToUserId);
  }, [ticket, userName]);

  const latestDiagnosis = useMemo(() => timeline.filter((item) => item.kind === 'activity' && item.type === 'DIAGNOSIS').at(-1), [timeline]);

  /** Mostra o motivo da falha sem esconder o chamado; o usuário pode corrigir e tentar de novo. */
  function showActionError(error: unknown) {
    if (error instanceof ApiError && [401, 403].includes(error.status)) return;
    setActionError(errorMessage(error, 'Não foi possível salvar a alteração. Tente novamente.'));
    setState('ready');
  }

  async function update(path: string, method: 'PATCH' | 'POST', body: object): Promise<boolean> {
    if (!ticket) return false;
    setState('saving');
    setActionError('');
    try {
      await api().request<Ticket>(`/tickets/${encodeURIComponent(ticket.id)}${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      setAiSummary(null);
      await load();
      return true;
    } catch (error) {
      showActionError(error);
      return false;
    }
  }

  async function addActivity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ticket) return;
    setState('saving');
    setActionError('');
    try {
      await api().request(`/tickets/${encodeURIComponent(ticket.id)}/activities`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: activityType, description: activityDescription }),
      });
      setActivityDescription('');
      setAiSummary(null);
      await load();
    } catch (error) {
      showActionError(error);
    }
  }

  async function resolve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await update('/resolve', 'POST', { resolution })) setResolution('');
  }

  async function generateAiSummary() {
    if (!ticket) return;
    setAiState('loading');
    setAiError('');
    try {
      const result = await api().request<AiTicketSummary>(`/tickets/${encodeURIComponent(ticket.id)}/ai-summary`, { method: 'POST' });
      setAiSummary(result);
      setAiState('idle');
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status)) return;
      setAiError(error instanceof ApiError && error.status === 429
        ? errorMessage(error, 'Limite de resumos atingido. Aguarde um minuto.')
        : 'O recurso de IA está indisponível neste ambiente. O atendimento continua funcionando normalmente.');
      setAiState('error');
    }
  }

  return (
    <main className="workspace-shell">
      <header className="workspace-header">
        <div><p className="page-kicker">Atendimento técnico</p><h1>{ticket?.protocol ?? 'Chamado'}</h1><p className="section-lead">{ticket ? `${ticket.customerName} · ${statusLabels[ticket.status]}` : 'Carregando contexto do atendimento…'}</p></div>
        <Link className="secondary-action" href="/tickets">Voltar para chamados</Link>
      </header>

      {state === 'loading' && <section className="auth-panel" role="status">Carregando chamado…</section>}
      {state === 'not-found' && <section className="auth-panel" role="alert"><h2>Chamado não encontrado</h2></section>}
      {state === 'error' && <section className="auth-panel" role="alert"><h2>Não foi possível carregar o chamado</h2><button className="secondary-action" type="button" onClick={() => void load()}>Tentar novamente</button></section>}

      {ticket && state !== 'loading' && state !== 'not-found' && (
        <div className="ticket-layout">
          <div className="ticket-main">
            <section className="auth-panel ticket-summary">
              <div className="ticket-title-row">
                <div><p className="eyebrow">{ticket.customerReferenceCode} · {ticket.customerName}</p><h2>{ticket.title}</h2></div>
                <div className="badge-row"><span className={`badge priority-${ticket.priority.toLowerCase()}`}>{priorityLabels[ticket.priority]}</span><span className={`badge status-${ticket.status.toLowerCase()}`}>{statusLabels[ticket.status]}</span></div>
              </div>
              <p>{ticket.description}</p>
              <dl className="profile-details">
                <div><dt>Categoria</dt><dd>{categoryLabels[ticket.category]}</dd></div>
                <div><dt>Responsável</dt><dd>{responsibleName}</dd></div>
                <div><dt>Criado em</dt><dd>{new Date(ticket.createdAt).toLocaleString('pt-BR')}</dd></div>
              </dl>
              {ticket.resolution && <div className="resolution-box"><strong>Resolução</strong><p>{ticket.resolution}</p></div>}
              {latestDiagnosis?.kind === 'activity' && <div className="resolution-box"><strong>Diagnóstico mais recente</strong><p>{latestDiagnosis.description}</p></div>}
            </section>

            <section className="auth-panel ai-summary-card">
              <div className="card-heading">
                <div><p className="page-kicker">Recurso assistivo</p><h2>Resumo por IA</h2></div>
                <button className="secondary-action" type="button" disabled={aiState === 'loading'} onClick={() => void generateAiSummary()}>
                  {aiState === 'loading' ? 'Gerando…' : aiSummary ? 'Gerar novamente' : 'Gerar resumo'}
                </button>
              </div>
              {!aiSummary && aiState === 'idle' && <p className="muted-text">A IA usa apenas o conteúdo registrado neste chamado e não altera status, prioridade, responsável ou diagnóstico.</p>}
              {aiState === 'error' && <p className="ai-warning" role="alert">{aiError}</p>}
              {aiSummary && (
                <div className="ai-result">
                  <p>{plainSummaryText(aiSummary.summary)}</p>
                  <small>{aiSummary.disclaimer}</small>
                </div>
              )}
            </section>

            <section className="auth-panel">
              <h2>Linha do tempo</h2>
              {timeline.length === 0 && <p className="muted-text">Nenhum evento registrado.</p>}
              <div className="timeline">
                {visibleTimeline(timeline).map((item) => (
                  <article className="timeline-item" key={`${item.kind}-${item.id}`}>
                    <div>
                      <strong>{item.kind === 'activity' ? activityLabels[item.type] : auditLabel(item.action)}</strong>
                      <span>{new Date(item.createdAt).toLocaleString('pt-BR')}</span>
                    </div>
                    {item.kind === 'activity' ? <p>{item.description}</p> : metadataText(item.metadata, userName) && <p>{metadataText(item.metadata, userName)}</p>}
                  </article>
                ))}
              </div>
            </section>
          </div>

          <aside className="ticket-sidebar">
            {actionError && <section className="auth-panel" role="alert"><p className="ai-warning">{actionError}</p></section>}
            {ticket.status !== 'RESOLVED' && (
              <section className="auth-panel">
                <h2>Registrar atividade</h2>
                <form className="stack-form" onSubmit={addActivity}>
                  <label>Tipo<select value={activityType} onChange={(event) => setActivityType(event.target.value as TicketActivityType)}><option value="NOTE">Observação</option><option value="TEST">Teste</option><option value="DIAGNOSIS">Diagnóstico</option></select></label>
                  <label>Descrição<textarea required minLength={2} maxLength={5000} value={activityDescription} onChange={(event) => setActivityDescription(event.target.value)} /></label>
                  <button className="primary-action" disabled={state === 'saving'} type="submit">Registrar</button>
                </form>
              </section>
            )}

            <section className="auth-panel">
              <h2>Estado do chamado</h2>
              <label className="filter-field">Prioridade
                <select disabled={state === 'saving'} value={ticket.priority} onChange={(event) => void update('/priority', 'PATCH', { priority: event.target.value as TicketPriority })}>
                  <option value="LOW">Baixa</option><option value="MEDIUM">Média</option><option value="HIGH">Alta</option><option value="CRITICAL">Crítica</option>
                </select>
              </label>
              {nextStatuses.length > 0 && <div className="action-list">{nextStatuses.map((status) => <button className="secondary-action" disabled={state === 'saving'} key={status} type="button" onClick={() => void update('/status', 'PATCH', { status })}>{ticket.status === 'RESOLVED' ? 'Reabrir chamado' : `Mover para ${statusLabels[status]}`}</button>)}</div>}
            </section>

            {currentUser?.role === 'SUPERVISOR' && ticket.status !== 'RESOLVED' && (
              <section className="auth-panel">
                <p className="page-kicker">Supervisão</p>
                <h2>Reatribuir responsável</h2>
                <label className="filter-field">Responsável
                  <select disabled={state === 'saving'} value={ticket.assignedToUserId ?? ''} onChange={(event) => void update('/assignee', 'PATCH', { assignedToUserId: event.target.value })}>
                    {assignableUsers.map((user) => <option key={user.id} value={user.id}>{user.name} · {user.role === 'SUPERVISOR' ? 'Supervisor' : 'Atendente'}</option>)}
                  </select>
                </label>
                <p className="muted-text">A alteração fica registrada automaticamente na auditoria do chamado.</p>
              </section>
            )}

            {ticket.status !== 'RESOLVED' && ['DIAGNOSING', 'ESCALATED'].includes(ticket.status) && (
              <section className="auth-panel">
                <h2>Resolver chamado</h2>
                <form className="stack-form" onSubmit={resolve}>
                  <label>Resolução<textarea required minLength={10} maxLength={5000} value={resolution} onChange={(event) => setResolution(event.target.value)} placeholder="Descreva a solução aplicada." /></label>
                  <button className="primary-action" disabled={state === 'saving'} type="submit">Concluir atendimento</button>
                </form>
              </section>
            )}
          </aside>
        </div>
      )}
    </main>
  );
}
