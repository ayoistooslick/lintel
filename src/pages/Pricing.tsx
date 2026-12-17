import { Link } from "react-router-dom";
import { LINTEL_PLANS } from "../shared/plans";
import { Button } from "../components/ui";
import { LogoHorizontal } from "../components/Logo";

export function PricingPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10">
      <header className="mb-8 text-center">
        <LogoHorizontal className="mx-auto h-7 w-auto text-mist" />
        <h1 className="mt-4 text-3xl font-semibold tracking-tight">Simple plans for tournament hosting</h1>
        <p className="mt-2 text-sm text-haze">
          Start free with one tournament. Upgrade when you need more.
        </p>
      </header>
      <div className="grid gap-4 md:grid-cols-3">
        {LINTEL_PLANS.map((plan) => (
          <div
            key={plan.id}
            className={`panel p-6 ${plan.recommended ? "ring-2 ring-signal" : ""}`}
          >
            {plan.recommended && (
              <div className="mb-2 text-xs font-semibold text-signal">Recommended</div>
            )}
            <h2 className="text-xl font-semibold">{plan.name}</h2>
            <div className="mt-2 text-2xl font-bold">{plan.priceLabel}</div>
            <p className="mt-1 text-sm text-haze">{plan.tagline}</p>
            <ul className="mt-4 space-y-2 text-sm">
              {plan.features.map((f) => (
                <li key={f} className="flex gap-2">
                  <span className="text-signal">•</span>
                  <span>{f}</span>
                </li>
              ))}
            </ul>
            <div className="mt-6">
              {plan.id === "free" ? (
                <Button className="w-full" variant="secondary" onClick={() => window.location.assign("/auth")}>Start free</Button>
              ) : (
                <Button className="w-full" onClick={() => window.location.assign(`/auth?returnTo=${encodeURIComponent("/billing?plan=" + plan.id)}`)}>Choose {plan.name}</Button>
              )}
            </div>
          </div>
        ))}
      </div>
      <section className="mt-12">
        <h2 className="text-xl font-semibold">Compare plans</h2>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left">
                <th className="p-2">Feature</th>
                {LINTEL_PLANS.map((p) => (
                  <th key={p.id} className="p-2">{p.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="p-2">Living tournaments</td>
                {LINTEL_PLANS.map((p) => (
                  <td key={p.id} className="p-2">
                    {p.limits.maxLivingTournaments === null ? "Unlimited" : p.limits.maxLivingTournaments}
                  </td>
                ))}
              </tr>
              <tr>
                <td className="p-2">Tournament lifetime</td>
                {LINTEL_PLANS.map((p) => (
                  <td key={p.id} className="p-2">
                    {p.limits.tournamentLifetimeHours ? `${p.limits.tournamentLifetimeHours} hours` : "No limit"}
                  </td>
                ))}
              </tr>
              <tr>
                <td className="p-2">Expired tournament</td>
                <td className="p-2">Deleted automatically after 48 hours</td>
                <td className="p-2">N/A</td>
                <td className="p-2">N/A</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <section className="mt-12 text-sm text-haze">
        <h2 className="text-lg font-semibold text-mist">Cancellation and renewal</h2>
        <p className="mt-2">
          Paid plans renew automatically at the end of each billing period. You can cancel at any time;
          access continues until the end of the paid period. Failed payments keep access for a 3-day grace period.
          When a plan expires, paid tournaments are not deleted; creation limits apply again.
        </p>
        <p className="mt-3">
          Read the <Link to="/billing-policy" className="text-accent hover:underline">Billing and refunds</Link> page,
          the <Link to="/terms" className="text-accent hover:underline">Terms of service</Link>, and the{" "}
          <Link to="/privacy" className="text-accent hover:underline">Privacy policy</Link>.
        </p>
      </section>
    </div>
  );
}