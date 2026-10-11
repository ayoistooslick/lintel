import { Link } from "react-router-dom";
import { Construction, Lock } from "lucide-react";
import { useApi } from "../lib/api";
import { Card } from "../components/ui";

export function DepositPage() {
  const { data } = useApi<{ available: boolean; message: string }>("/api/deposit");

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Deposit</h1>
        <p className="mt-1 text-sm text-haze">Account deposits and payments.</p>
      </div>

      <Card className="relative overflow-hidden">
        <div className="beam -mx-5 -mt-5 mb-6" />
        <div className="flex flex-col items-center gap-4 py-8 text-center rounded-xl border border-line-strong bg-ink-900/90 backdrop-blur-sm py-8">
          <div className="grid h-14 w-14 place-items-center rounded-full border border-line-strong bg-ink-900">
            <Construction className="h-6 w-6 text-purple-400" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">Free version for now</h2>
            <p className="mt-2 max-w-md text-sm leading-relaxed text-haze">
              {data?.message ??
                "This part is not ready yet. Hosting, setup and maintenance are free while Lintel is in its first version."}
            </p>
          </div>
          <div className="mt-2 flex items-center gap-2 rounded-md border border-line bg-ink-900/60 px-3 py-2 text-xs text-haze">
            <Lock className="h-3.5 w-3.5 text-keystone-500" />
            We do not store or charge any payment details anywhere in Lintel.
          </div>
          <p className="max-w-md text-xs leading-relaxed text-faint">
            This page is here because deposits are part of the bigger plan. When paid hosting arrives, it will be announced here
            first. For now everything stays free.
          </p>
          <Link
            to="/hosting"
            className="mt-2 rounded-md border border-purple-600/40 bg-purple-500 px-3.5 py-2 text-sm font-medium text-white hover:bg-purple-400"
          >
            Back to hosting
          </Link>
        </div>
      </Card>
    </div>
  );
}
