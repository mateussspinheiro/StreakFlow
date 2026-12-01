import { useState } from 'react'
import type { CheckIn, Habit, Settings } from '../lib/types'
import { previousDays } from '../lib/habits'
import { getIndicators, weeklyProgress } from '../lib/streakflow'
import { getHabitStreaks, isPlannedRest } from '../lib/consistency'
import { getInsights } from '../lib/insights'
import { Stat } from './DayOverview'
import EmptyState from './EmptyState'
import { Mascot } from './BrandLogo'
import ConsistencyHeatmap from './ConsistencyHeatmap'
import { useApiView } from '../lib/useApiView'
import type { ProgressView } from '../lib/apiViews'

export default function ProgressPanel({ habits, records, settings, today }: { habits: Habit[]; records: CheckIn[]; settings: Settings; today: string }) {
  const [period, setPeriod] = useState(7)
  const now = new Date(`${today}T12:00:00`)
  // Com a nuvem ligada, os indicadores vêm de GET /progress; sem ela (ou durante um envio), do cálculo local.
  const server = useApiView<ProgressView>('progress', { date: today, period })
  const local = getIndicators({ habits, completions: records }, now)
  const localInsights = getInsights(habits, records, now)
  const { checkIns, completionRate, currentStreak, bestStreak } = server ?? local
  const total = server ? server.totalCompleted : local.total
  const mostTitle = server ? server.insights.mostConsistent?.title : localInsights.mostConsistent ? localInsights.mostConsistent.habit.title : undefined
  const messages = server ? server.insights.messages : localInsights.messages
  const days = server ? server.daily : previousDays(period, now).map(day => {
    const eligible = habits.filter(h => h.createdAt <= day && !records.some(c => c.habitId === h.id && c.date === day && isPlannedRest(c)))
    const completed = eligible.filter(h => records.some(c => c.habitId === h.id && c.date === day && c.status === 'completed')).length
    return { date: day, eligible: eligible.length, completed, rate: eligible.length ? Math.round(completed / eligible.length * 100) : 0 }
  })
  const perHabit = new Map((server?.habits ?? []).map(h => [h.habitId, h] as const))
  return <>
    <ConsistencyHeatmap habits={habits} records={records} settings={settings} today={today} />
    <section className="stats-grid"><Stat icon="history" label="Total de check-ins" value={checkIns} detail={`${total} concluídos`} /><Stat icon="check" label="Taxa de conclusão" value={completionRate === null ? '—' : `${completionRate}%`} detail="Concluídos ÷ registros sem descanso" /><Stat icon="flame" label="Streak atual" value={`${currentStreak} ${currentStreak === 1 ? 'dia' : 'dias'}`} detail={`Melhor streak: ${bestStreak} ${bestStreak === 1 ? 'dia' : 'dias'}`} /></section>
    <section className="panel insights-panel"><div><p className="eyebrow">SUA ROTINA EM PERSPECTIVA</p><h2>{mostTitle ? `Mais consistente: ${mostTitle}` : 'Cada registro ajuda a entender seu ritmo'}</h2></div>{messages.length ? <ul>{messages.map(message => <li key={message}>{message}</li>)}</ul> : <p className="muted">Continue registrando seus hábitos para desbloquear mais informações sobre sua rotina.</p>}</section>
    {!records.length ? <section className="panel"><EmptyState title="Ainda não temos dados suficientes." text="Continue registrando seus hábitos para visualizar sua evolução." createHabit={!habits.length} /></section> : <section className="panel"><div className="section-heading"><div><h2>Progresso recente</h2><p className="muted">Conclusões por dia, entre os hábitos existentes naquela data.</p></div><label>Período<select value={period} onChange={e => setPeriod(Number(e.target.value))}><option value={7}>Últimos 7 dias</option><option value={14}>Últimos 14 dias</option><option value={30}>Últimos 30 dias</option></select></label></div><div className={`chart ${period === 7 ? 'chart-week' : ''}`} role="list" aria-label="Conclusões por dia">{days.map(({ date: day, eligible: base, completed: count, rate }) => {
      const label = new Date(`${day}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')
      return <div className="chart-column" role="listitem" key={day} aria-label={`${day}: ${count} de ${base}, ${rate}%`} title={`${day}: ${count} de ${base}`}><span className="chart-value">{rate}%</span><div className="bar-track"><div style={{ height: `${rate}%` }} /></div><span>{period === 7 ? label : day.slice(-2)}</span></div>
    })}</div><p className="muted mt-4">Somente conclusões somam às metas. Descansos planejados são neutros e saem da base do dia. Dias sem atividades aparecem com 0%.</p></section>}
    <section className="panel"><div className="section-heading"><div><h2>Consistência por hábito</h2><p className="muted">Semana iniciada {settings.firstDayOfWeek === 0 ? 'no domingo' : 'na segunda-feira'}.</p></div></div>{!habits.length ? <EmptyState title="Sua rotina começa aqui." text="Crie um hábito para acompanhar sua meta semanal." createHabit /> : habits.map(habit => {
      const remote = perHabit.get(habit.id)
      const week = remote ? { count: remote.weekCount, percent: remote.weekPercent } : weeklyProgress(habit, records, settings, now)
      const streak = remote ? remote.currentStreak : getHabitStreaks(records, habit.id, now).current
      return <article className="consistency-row" key={habit.id}><div><h3>{habit.title}</h3><p className="muted">Meta: {habit.weeklyGoal}x / semana · Realizado: {week.count}x</p><span className="streak-inline"><Mascot size={20} />{streak} {streak === 1 ? 'dia seguido' : 'dias seguidos'}</span></div><div className="habit-weekly"><strong>{week.percent}%</strong><progress aria-label={`Meta semanal de ${habit.title}`} max={100} value={week.percent} /></div></article>
    })}</section>
  </>
}
