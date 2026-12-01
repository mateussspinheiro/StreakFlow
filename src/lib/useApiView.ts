import { useEffect, useState } from 'react'
import { fetchView } from './streakflow'
import { useStreakFlow } from './useStreakFlow'

type Query = Record<string, string | number | undefined>

/** Lê uma rota de tela da API (/dashboard, /history, /progress, /settings).
 *  Só devolve dados que correspondem à última versão salva na AWS; enquanto uma alteração
 *  está sendo enviada (ou sem nuvem), devolve null e a tela usa os dados locais. */
export function useApiView<T>(route: string, query: Query = {}, enabled = true) {
  const { sync, cloudVersion } = useStreakFlow()
  const key = JSON.stringify(query)
  const [result, setResult] = useState<{ route: string; key: string; version: number; data: T | null } | null>(null)
  useEffect(() => {
    if (!enabled || sync !== 'synced') return
    let active = true
    fetchView<T>(route, JSON.parse(key) as Query)
      .then(data => { if (active) setResult({ route, key, version: cloudVersion, data }) })
      .catch(() => { if (active) setResult(null) })
    return () => { active = false }
  }, [route, key, sync, cloudVersion, enabled])
  const fresh = enabled && !!result && result.route === route && result.key === key && result.version === cloudVersion && sync === 'synced'
  return fresh ? result!.data : null
}
