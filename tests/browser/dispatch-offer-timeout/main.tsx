// Entry for the dispatch offer timeout fixture (see Harness.tsx, offersApi.ts).
import { createRoot } from 'react-dom/client'
import { Harness } from './Harness'
import { installOffersApi } from './offersApi'

installOffersApi()
createRoot(document.getElementById('root')!).render(<Harness />)
