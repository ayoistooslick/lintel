import { Link } from "react-router-dom";
import { Construction, Lock } from "lucide-react";
import { useApi } from "../lib/api";
import { Card } from "../components/ui";

export function DepositPage() {
  const { data } = useApi<{ available: boolean; message: string }>("/api/deposit");

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-mist">Deposit</h1>
        <p className="mt-1 text-sm text-haze">Payments and account balances.</p>
      </div>

      <Card className="relative overflow-hidden">
        <div className="beam -mx-5 -mt-5 mb-6" />
        <div className="flex flex-col items-center gap-4 rounded-xl border border-line-strong bg-ink-850 px-6 py-10 text-center">
          <div className="grid h-14 w-14 place-items-center rounded-full border border-line-strong bg-ink-900">
            <Construction className="h-6 w-6 text-accent" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-mist">Deposits are unavailable</h2>
            <p className="mt-2 max-w-md text-sm leading-relaxed text-haze">
              {data?.message ??
                "Deposits are not available yet. Hosting, setup and maintenance are free for all tournament hosts."}
            </p>
          </div>
          <div className="mt-2 flex items-center gap-2 rounded-md border border-line bg-ink-900/60 px-3 py-2 text-xs text-haze">
            <Lock className="h-3.5 w-3.5 text-accent" />
            Lintel keeps no payment details and charges nothing.
          </div>
          <p className="max-w-md text-xs leading-relaxed text-faint">
            This page holds its place in the navigation so payments have somewhere to live when they arrive. Until then every
            service on Lintel stays free.
          </p>
          <Link
            to="/hosting"
            className="mt-2 rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
          >
            Back to hosting
          </Link>
        </div>
      </Card>
    </div>
  );
}
