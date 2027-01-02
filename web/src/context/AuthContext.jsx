import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import * as authService from '../lib/authService'
import { canUseSnapshot, isSessionChange, rememberedSession, rememberSession } from '../lib/deviceStore'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [sessionError, setSessionError] = useState('')
  const [offlineSession, setOfflineSession] = useState(false)
  const revision = useRef(0)

  const acceptSession = useCallback((account, persist = true) => {
    revision.current++
    if (persist) rememberSession(account)
    setUser(account)
    setOfflineSession(false)
    setSessionError('')
    setLoading(false)
  }, [])

  const restoreSession = useCallback(async (persist = true) => {
    const request = ++revision.current
    try {
      const account = await authService.getCurrentUser()
      if (revision.current === request) acceptSession(account, persist)
    } catch (error) {
      if (revision.current !== request) return
      const cached = canUseSnapshot(error) ? rememberedSession() : null
      setUser(cached)
      setOfflineSession(Boolean(cached))
      setSessionError(cached ? '' : error.message)
      setLoading(false)
    }
  }, [acceptSession])

  useEffect(() => {
    restoreSession()
    const onReconnect = () => restoreSession()
    const onStorage = (event) => {
      if (isSessionChange(event)) restoreSession(false)
    }
    window.addEventListener('online', onReconnect)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('online', onReconnect)
      window.removeEventListener('storage', onStorage)
    }
  }, [restoreSession])

  const signUp = useCallback(async (payload) => {
    const account = await authService.signUp(payload)
    acceptSession(account)
    return account
  }, [acceptSession])

  const login = useCallback(async (payload) => {
    const account = await authService.login(payload)
    acceptSession(account)
    return account
  }, [acceptSession])

  const logout = useCallback(async () => {
    await authService.logout()
    acceptSession(null)
  }, [acceptSession])

  const updateProfile = useCallback(async (changes) => {
    if (user) acceptSession(await authService.updateUser(user.id, changes))
  }, [user, acceptSession])

  const updatePersonalization = useCallback(async (personalization) => {
    if (user) acceptSession(await authService.updatePersonalization(personalization))
  }, [user, acceptSession])

  return (
    <AuthContext.Provider
      value={{ user, loading, sessionError, offlineSession, restoreSession, signUp, login, logout, updateProfile, updatePersonalization }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
