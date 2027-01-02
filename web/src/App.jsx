import { Routes, Route, Navigate } from 'react-router-dom'
import { lazy, Suspense } from 'react'
import Login from './pages/Login'
import Signup from './pages/Signup'
import Dashboard from './pages/Dashboard'
import CalendarPage from './pages/CalendarPage'
import Goals from './pages/Goals'
import Profile from './pages/Profile'
import Settings from './pages/Settings'
import AppShell from './components/AppShell'
import ProtectedRoute from './components/ProtectedRoute'
import { useAuth } from './context/AuthContext'

const Analytics = lazy(() => import('./pages/Analytics'))
const ProgressHub = lazy(() => import('./pages/ProgressHub'))

function PublicOnlyRoute({ children }) {
  const { user, loading } = useAuth()
  if (loading) return null
  if (user) return <Navigate to="/" replace />
  return children
}

export default function App() {
  const { sessionError, restoreSession } = useAuth()
  if (sessionError) return (
    <main className="p-8 text-[var(--text-main)]">
      <p role="alert">Could not connect to Habitline. {sessionError}</p>
      <button type="button" onClick={restoreSession}>Try again</button>
    </main>
  )
  return (
    <Routes>
      <Route path="/login" element={<PublicOnlyRoute><Login /></PublicOnlyRoute>} />
      <Route path="/signup" element={<PublicOnlyRoute><Signup /></PublicOnlyRoute>} />

      <Route
        path="/"
        element={
          <ProtectedRoute>
            <AppShell />
          </ProtectedRoute>
        }
      >
        <Route index element={<Dashboard />} />
        <Route path="calendar" element={<CalendarPage />} />
        <Route path="analytics" element={<Suspense fallback={<p role="status">Loading analytics…</p>}><Analytics /></Suspense>} />
        <Route path="goals" element={<Goals />} />
        <Route path="progress" element={<Suspense fallback={<p role="status">Loading progress…</p>}><ProgressHub /></Suspense>} />
        <Route path="profile" element={<Profile />} />
        <Route path="settings" element={<Settings />} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}
