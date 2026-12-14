import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "./index.css";
import { App } from "./App";
import { AuthProvider } from "./lib/auth";
import { SubscriptionProvider } from "./lib/subscription";
import { SubscriptionGateProvider } from "./components/SubscriptionGate";
import { Toaster } from "./components/Toast";

const root = document.getElementById("root");
if (!root) throw new Error("Root element missing");

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <SubscriptionProvider>
          <SubscriptionGateProvider>
            <App />
            <Toaster />
          </SubscriptionGateProvider>
        </SubscriptionProvider>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
