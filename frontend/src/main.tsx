import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from 'next-themes'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* fnOS serves the store from its own origin, so storage keys need a prefix. */}
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="fnos-store-theme">
      <App />
    </ThemeProvider>
  </StrictMode>,
)
