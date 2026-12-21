import { Navigate, Outlet, Route, Routes } from "react-router-dom";
import { AppShell } from "./components/AppShell";
import { RequireAuth, useAuth } from "./lib/auth";
import { AuthPage } from "./pages/Auth";
import { HomePage } from "./pages/Home";
import { LandingPage } from "./pages/Landing";
import { HostingPage } from "./pages/Hosting";
import { InstanceDetailPage } from "./pages/InstanceDetail";
import { ManagePage } from "./pages/Manage";
import { SetupPage } from "./pages/Setup";
import { MaintenancePage } from "./pages/Maintenance";
import { BillingPage } from "./pages/Billing";
import { AccountPage } from "./pages/Account";
import { AdminPage } from "./pages/Admin";
import { AssistantPage } from "./pages/Assistant";
import { SupportPage } from "./pages/Support";
import { PricingPage } from "./pages/Pricing";
import { HelpPage } from "./pages/Help";
import { TourProvider } from "./lib/tour";
import { ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage } from "./pages/AccountRecovery";
import { VerificationPendingPage } from "./pages/VerificationPending";
import { BillingPolicyPage, PrivacyPage, TermsPage } from "./pages/Legal";

function RootRoute() {
  const { user, loading } = useAuth();
  if (loading) return <div className="grid min-h-screen place-items-center text-sm text-haze">Loading…</div>;
  if (!user) return <LandingPage />;
  if (user.emailVerified === false) return <Navigate to="/verify-email-pending" replace />;
  return (
    <TourProvider>
      <AppShell />
    </TourProvider>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/" element={<RootRoute />}>
        <Route index element={<HomePage />} />
      </Route>
      <Route path="/auth" element={<AuthPage />} />
      {/* The support page is public: a supporter should not need an account. */}
      <Route path="/support" element={<SupportPage />} />
      <Route path="/pricing" element={<PricingPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/verify-email-pending" element={<VerificationPendingPage />} />
      <Route path="/privacy" element={<PrivacyPage />} />
      <Route path="/terms" element={<TermsPage />} />
      <Route path="/billing-policy" element={<BillingPolicyPage />} />
      <Route
        element={
          <RequireAuth>
            <TourProvider>
              <AppShell />
            </TourProvider>
          </RequireAuth>
        }
      >
        <Route path="/assistant" element={<AssistantPage />} />
        <Route path="/hosting" element={<HostingPage />} />
        <Route path="/hosting/:id" element={<InstanceDetailPage />} />
        <Route path="/hosting/:id/manage" element={<ManagePage />} />
        <Route path="/setup" element={<SetupPage />} />
        <Route path="/maintenance" element={<MaintenancePage />} />
        <Route path="/billing" element={<BillingPage />} />
        <Route path="/deposit" element={<Navigate to="/billing" replace />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/help" element={<HelpPage />} />
        <Route path="/admin" element={<AdminPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
