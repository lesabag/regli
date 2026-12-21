// Entry: REAL ClientDashboard (and through it the real useClientFlow) for a babysitter client,
// backed by fakeSupabase.ts. See vite.config.ts for the substituted modules.
import { createRoot } from 'react-dom/client'
import '../../../src/i18n'
import ClientDashboard from '../../../src/screens/ClientDashboard'
import './fakeSupabase'

const profile = {
  id: 'client-1',
  email: 'client@example.test',
  full_name: 'Fixture Client',
  role: 'client' as const,
  preferred_language: 'en' as const,
  service_type: null,
  service_types: null,
}
createRoot(document.getElementById('root')!).render(
  <ClientDashboard profile={profile} onSignOut={async () => {}} />,
)
