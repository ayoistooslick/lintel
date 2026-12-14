import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Search } from "lucide-react";
import { Card } from "../components/ui";

const ARTICLES = [
  {
    title: "What is Lintel?",
    tags: ["overview", "getting started"],
    body: "Lintel hosts real Tabbycat tournaments. You create a tournament here, then manage teams, rounds, draws and results either in Lintel or in Tabbycat itself.",
  },
  {
    title: "Create your first tournament",
    tags: ["tournament", "create"],
    body: "Go to Tournaments, choose a name and slug, then deploy. The slug becomes the tournament's address and its Tabbycat username.",
  },
  {
    title: "Add participants and teams",
    tags: ["participants", "setup"],
    body: "Use Setup to import CSV files, or add records directly in Tabbycat. The assistant can also import pasted data.",
  },
  {
    title: "Create draws and rounds",
    tags: ["draws", "rounds"],
    body: "Open Run tournament to create rounds, motions and draws. Every change is checked by Tabbycat before it is saved.",
  },
  {
    title: "Enter and publish results",
    tags: ["results", "publish"],
    body: "Enter ballots in Run tournament, then publish draws and results so the public pages show them.",
  },
  {
    title: "Use Tabbycat through Lintel",
    tags: ["tabbycat", "credentials"],
    body: "Each tournament has its own Tabbycat username (the slug) and password. Open the tournament page, copy them, and sign in at the login URL. They are for Tabbycat, not Lintel.",
  },
  {
    title: "Subscription restrictions",
    tags: ["billing", "plans"],
    body: "The Free plan allows one living tournament at a time with a 48-hour lifetime. Weekly and Monthly plans remove these limits.",
  },
  {
    title: "How tournament expiry works",
    tags: ["expiry", "free"],
    body: "Free-plan tournaments expire 48 hours after creation and are then deleted automatically, including their data. Upgrade to keep a tournament longer.",
  },
  {
    title: "Billing and subscriptions",
    tags: ["billing"],
    body: "Manage your plan on Billing. Checkout uses NGN card payments. Cancel or change plans at any time.",
  },
  {
    title: "Account settings",
    tags: ["account"],
    body: "Update your name, timezone and password on Account. Your timezone controls daily assistant message resets.",
  },
];

export function HelpPage() {
  const [q, setQ] = useState("");
  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return ARTICLES;
    return ARTICLES.filter(
      (a) =>
        a.title.toLowerCase().includes(needle) ||
        a.body.toLowerCase().includes(needle) ||
        a.tags.some((t) => t.includes(needle)),
    );
  }, [q]);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Help</h1>
        <p className="mt-1 text-sm text-haze">Search task-based articles.</p>
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-haze" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search help…"
          className="w-full rounded-md border border-line-strong bg-ink-900 py-2 pl-9 pr-3 text-sm text-mist"
        />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {results.map((a) => (
          <Card key={a.title} title={a.title}>
            <p className="text-sm text-haze">{a.body}</p>
            <div className="mt-2 flex flex-wrap gap-1">
              {a.tags.map((t) => (
                <span key={t} className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-haze">
                  {t}
                </span>
              ))}
            </div>
          </Card>
        ))}
        {results.length === 0 && <p className="text-sm text-haze">No articles match.</p>}
      </div>
      <p className="text-xs text-haze">
        Need more? Open the <Link to="/assistant" className="text-accent">assistant</Link> or visit{" "}
        <Link to="/support" className="text-accent">support</Link>.
      </p>
    </div>
  );
}
