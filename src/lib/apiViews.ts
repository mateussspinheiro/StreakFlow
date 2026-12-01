// Respostas das rotas de tela da API (Lambda streakflow-profile).
import type { CheckIn, Settings } from './types'

export type DashboardView = {
  date: string
  activeHabits: number
  completedToday: number
  scheduledToday: number
  restingToday: number
  progress: number
  currentStreak: number
  bestStreak: number
  totalCompleted: number
  checkIns: number
  updatedAt: string | null
}

export type HistoryView = {
  date: string
  total: number
  items: (CheckIn & { habitTitle: string | null })[]
  updatedAt: string | null
}

export type ProgressView = {
  date: string
  period: number
  checkIns: number
  totalCompleted: number
  completionRate: number | null
  currentStreak: number
  bestStreak: number
  insights: { mostConsistent: { habitId: number; title: string; count: number; eligible: number } | null; messages: string[] }
  daily: { date: string; eligible: number; completed: number; rate: number }[]
  habits: { habitId: number; title: string; weeklyGoal: number; weekCount: number; weekPercent: number; currentStreak: number }[]
  updatedAt: string | null
}

export type SettingsView = { settings: Settings; updatedAt: string | null }
