import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { ApiError, errorText } from './api'
import { useToast } from '../ui/Toast'

/** Мутация с тостом и сбросом связанных запросов. */
export function useAction<TVars, TRes = unknown>(
  fn: (v: TVars) => Promise<TRes>,
  opts: { success?: string | ((r: TRes) => string); invalidate?: QueryKey[]; onSuccess?: (r: TRes) => void } = {},
) {
  const qc = useQueryClient()
  const toast = useToast()
  return useMutation({
    mutationFn: fn,
    onSuccess: async (res) => {
      if (opts.success) toast(typeof opts.success === 'function' ? opts.success(res) : opts.success)
      opts.onSuccess?.(res)
      await Promise.all((opts.invalidate ?? []).map((k) => qc.invalidateQueries({ queryKey: k })))
      await qc.invalidateQueries({ queryKey: ['counts'] })
    },
    onError: (err) => {
      // Сессия истекла на действии — тот же путь, что у запросов (QueryCache): /me перечитается, RequireSession уведёт на вход.
      if (err instanceof ApiError && err.status === 401) void qc.invalidateQueries({ queryKey: ['me'] })
      toast(errorText(err), true)
    },
  })
}
