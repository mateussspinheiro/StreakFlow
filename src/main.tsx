import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "./index.css";
import App from "./App";

import { getIdToken, initializeAuth } from './lib/auth';
import { configureCloudSync } from './lib/streakflow';
import { createHabitsSync, habitsEndpoint } from './lib/habitsApi';
import 'aws-amplify/auth/enable-oauth-listener';

// Hábitos salvos na AWS (rota /habits da API). Sem endereço configurado, ficam só no navegador.
const habitsUrl = (() => {
  try { return habitsEndpoint(import.meta.env.VITE_HABITS_API_URL, import.meta.env.VITE_PROFILE_API_URL); } catch { return null; }
})();
if (habitsUrl) configureCloudSync(createHabitsSync({ endpoint: habitsUrl, getToken: getIdToken }));

initializeAuth();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>
);
