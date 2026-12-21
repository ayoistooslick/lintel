import {
  ArrowRight, Bot, Check, ChevronDown, CircleHelp, Cloud, FileSpreadsheet,
  Globe2, Layers3, ShieldCheck, Sparkles, Trophy, Users, Workflow,
} from "lucide-react";
import { Link } from "react-router-dom";
import { LogoHorizontal } from "../components/Logo";

const steps = [
  { number: "01", title: "Create your tournament", body: "Give it a name and choose the format. Lintel sets up a separate tournament website for you." },
  { number: "02", title: "Add your people", body: "Bring in teams, speakers, judges and venues. Add them yourself, import a spreadsheet, or use the assistant." },
  { number: "03", title: "Run every round", body: "Prepare matchups, publish the draw, enter results and keep standings up to date." },
];

const features = [
  { icon: Globe2, title: "A website for every tournament", body: "Each tournament gets its own link. Share draws, motions and results with participants." },
  { icon: Users, title: "Keep everyone organised", body: "Manage teams, speakers, judges, institutions and venues in one place." },
  { icon: Workflow, title: "Run the tournament", body: "Prepare rounds, check availability, generate matchups and publish results." },
  { icon: Bot, title: "An assistant that gets things done", body: "Ask in everyday language. The assistant can import data, change settings and help prepare rounds." },
  { icon: ShieldCheck, title: "Backups and health checks", body: "Keep verified backups and see when a tournament needs attention." },
  { icon: Cloud, title: "Hosted for you", body: "No server setup or command line. Create your account and manage tournaments from the browser." },
];

function ProductPreview() {
  return (
    <div className="relative mx-auto w-full max-w-[650px]">
      <div className="absolute -inset-5 rounded-[2rem] bg-signal/10 blur-3xl" aria-hidden="true" />
      <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-[#171917] shadow-[0_35px_100px_rgba(0,0,0,.5)]">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full bg-[#B8F36B]" />
            <span className="text-xs font-semibold tracking-wide text-white">LINTEL</span>
            <span className="text-xs text-white/35">/</span>
            <span className="text-xs text-white/55">Tournament overview</span>
          </div>
          <span className="rounded-full border border-[#B8F36B]/25 bg-[#B8F36B]/10 px-2.5 py-1 text-[10px] font-medium text-[#B8F36B]">SAMPLE</span>
        </div>
        <div className="grid sm:grid-cols-[145px_1fr]">
          <aside className="hidden border-r border-white/10 p-3 sm:block">
            <div className="mb-5 rounded-lg bg-white/[.06] px-3 py-2 text-[10px] text-white/75">Delta Open 2026</div>
            {["Overview", "People", "Rounds", "Draw", "Results", "Settings"].map((item, i) => (
              <div key={item} className={`mb-1 rounded-md px-3 py-2 text-[10px] ${i === 0 ? "bg-[#B8F36B]/15 text-[#B8F36B]" : "text-white/40"}`}>{item}</div>
            ))}
            <div className="mt-7 rounded-lg border border-white/10 p-3">
              <div className="text-[9px] text-white/35">TOURNAMENT STATUS</div>
              <div className="mt-2 flex items-center gap-1.5 text-[10px] text-white/75"><span className="h-1.5 w-1.5 rounded-full bg-[#B8F36B]" /> Running smoothly</div>
            </div>
          </aside>
          <div className="min-w-0 p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><div className="text-[10px] text-white/40">MONDAY, 21 DECEMBER</div><div className="mt-1 text-lg font-semibold tracking-tight text-white sm:text-xl">Delta Open 2026</div><div className="mt-1 text-[11px] text-white/45">British Parliamentary · 4 rounds</div></div>
              <div className="rounded-lg bg-[#B8F36B] px-3 py-2 text-[10px] font-semibold text-[#111]">Manage tournament ↗</div>
            </div>
            <div className="mt-5 grid grid-cols-3 gap-2">
              {[["Teams","24"],["Adjudicators","18"],["Rounds","4"]].map(([label,value]) => <div key={label} className="rounded-lg border border-white/10 bg-white/[.035] p-3"><div className="text-[9px] text-white/40">{label}</div><div className="mt-1 text-xl font-semibold text-white">{value}</div></div>)}
            </div>
            <div className="mt-4 rounded-lg border border-white/10 bg-white/[.025] p-3 sm:p-4">
              <div className="flex items-center justify-between"><div className="text-xs font-medium text-white">Round 2 · Published draw</div><div className="text-[9px] text-[#B8F36B]">● Published</div></div>
              <div className="mt-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2 border-t border-white/10 py-3 text-[10px]">
                <div><div className="text-white/35">ROOM 01 · GOV</div><div className="mt-1 text-white/85">Regent A</div></div><div className="text-white/25">VS</div><div className="text-right"><div className="text-white/35">OPP</div><div className="mt-1 text-white/85">Delta B</div></div>
              </div>
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 border-t border-white/10 py-3 text-[10px]">
                <div><div className="text-white/35">ROOM 02 · GOV</div><div className="mt-1 text-white/85">Warri A</div></div><div className="text-white/25">VS</div><div className="text-right"><div className="text-white/35">OPP</div><div className="mt-1 text-white/85">Regent B</div></div>
              </div>
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-[#B8F36B]/20 bg-[#B8F36B]/[.06] px-3 py-2.5">
              <Sparkles className="h-3.5 w-3.5 text-[#B8F36B]" />
              <span className="text-[10px] text-white/65">Assistant ready to help with your next round</span>
              <ArrowRight className="ml-auto h-3 w-3 text-[#B8F36B]" />
            </div>
          </div>
        </div>
      </div>
      <div className="absolute -bottom-5 -left-3 hidden items-center gap-2 rounded-xl border border-white/10 bg-[#202420] px-4 py-3 shadow-xl sm:flex">
        <div className="grid h-8 w-8 place-items-center rounded-lg bg-[#B8F36B]/15"><Check className="h-4 w-4 text-[#B8F36B]" /></div>
        <div><div className="text-[10px] font-medium text-white">Draw published</div><div className="text-[9px] text-white/40">Participants can view it</div></div>
      </div>
    </div>
  );
}

export function LandingPage() {
  return (
    <main className="min-h-screen overflow-hidden bg-[#111] text-white">
      <header className="relative z-20 border-b border-white/[.08]">
        <nav className="mx-auto flex h-[72px] max-w-7xl items-center justify-between px-5 sm:px-8 lg:px-12" aria-label="Main navigation">
          <Link to="/" aria-label="Lintel home"><LogoHorizontal className="text-2xl" /></Link>
          <div className="hidden items-center gap-8 text-sm text-white/55 md:flex">
            <a href="#how-it-works" className="transition hover:text-white">How it works</a>
            <a href="#features" className="transition hover:text-white">What you get</a>
            <Link to="/pricing" className="transition hover:text-white">Pricing</Link>
          </div>
          <div className="flex items-center gap-3">
            <Link to="/auth" className="hidden px-3 py-2 text-sm text-white/65 transition hover:text-white sm:inline-flex">Sign in</Link>
            <Link to="/auth?mode=register&returnTo=%2Fhosting" className="inline-flex items-center gap-2 rounded-lg bg-[#B8F36B] px-4 py-2.5 text-sm font-semibold text-[#111] transition hover:bg-[#c8f88a]">Get started <ArrowRight className="h-4 w-4" /></Link>
          </div>
        </nav>
      </header>

      <section className="relative px-5 pb-24 pt-16 sm:px-8 sm:pt-24 lg:px-12 lg:pb-32">
        <div className="pointer-events-none absolute -right-40 top-0 h-[520px] w-[520px] rounded-full bg-[#B8F36B]/[.07] blur-[130px]" />
        <div className="relative mx-auto grid max-w-7xl items-center gap-16 lg:grid-cols-[.9fr_1.1fr] lg:gap-10">
          <div className="max-w-xl">
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-[#B8F36B]/20 bg-[#B8F36B]/[.07] px-3 py-1.5 text-[11px] font-medium tracking-wide text-[#B8F36B]"><span className="h-1.5 w-1.5 rounded-full bg-[#B8F36B]" /> TOURNAMENT MANAGEMENT, WITHOUT THE MESS</div>
            <h1 className="font-display text-[clamp(2.8rem,6vw,5.5rem)] font-semibold leading-[.98] tracking-[-.065em]">Run your debate tournament. <span className="text-[#B8F36B]">Not the spreadsheet chaos.</span></h1>
            <p className="mt-7 max-w-lg text-base leading-7 text-white/55 sm:text-lg sm:leading-8">Lintel gives debate organisers one place to set up a tournament, manage participants, publish matchups and track results. Your tournament gets its own website, too.</p>
            <div className="mt-9 flex flex-wrap items-center gap-4">
              <Link to="/auth?mode=register&returnTo=%2Fhosting" className="inline-flex items-center gap-2 rounded-lg bg-[#B8F36B] px-5 py-3.5 text-sm font-semibold text-[#111] transition hover:-translate-y-0.5 hover:bg-[#c8f88a]">Create your first tournament <ArrowRight className="h-4 w-4" /></Link>
              <Link to="/pricing" className="text-sm text-white/55 underline decoration-white/20 underline-offset-4 transition hover:text-white">See plans</Link>
            </div>
            <div className="mt-8 flex flex-wrap gap-x-5 gap-y-2 text-xs text-white/40">
              <span className="inline-flex items-center gap-1.5"><Check className="h-3.5 w-3.5 text-[#B8F36B]" /> Start with a free plan</span>
              <span className="inline-flex items-center gap-1.5"><Check className="h-3.5 w-3.5 text-[#B8F36B]" /> No server setup</span>
              <span className="inline-flex items-center gap-1.5"><Check className="h-3.5 w-3.5 text-[#B8F36B]" /> Works in your browser</span>
            </div>
          </div>
          <ProductPreview />
        </div>
      </section>

      <section className="border-y border-white/[.08] bg-white/[.025] px-5 py-8 sm:px-8 lg:px-12">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-5 sm:flex-row sm:items-center">
          <p className="max-w-xs text-sm leading-6 text-white/45">Built for the people who make debate tournaments happen.</p>
          <div className="grid w-full grid-cols-2 gap-5 text-xs text-white/60 sm:w-auto sm:grid-cols-3 sm:gap-10">
            <div className="flex items-center gap-2"><Users className="h-4 w-4 text-[#B8F36B]" /> Tournament organisers</div>
            <div className="flex items-center gap-2"><Trophy className="h-4 w-4 text-[#B8F36B]" /> Debate societies</div>
            <div className="col-span-2 flex items-center gap-2 sm:col-span-1"><Layers3 className="h-4 w-4 text-[#B8F36B]" /> Competition hosts</div>
          </div>
        </div>
      </section>

      <section id="how-it-works" className="scroll-mt-20 px-5 py-24 sm:px-8 lg:px-12 lg:py-32">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-2xl"><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">A CLEARER WAY TO RUN THINGS</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-5xl">From an empty page to a tournament in motion.</h2><p className="mt-5 text-base leading-7 text-white/50">You do not need to know the software behind it. Start with the event you are organising. Lintel handles the hosting and gives you the tools to run it.</p></div>
          <div className="mt-14 grid gap-4 md:grid-cols-3">
            {steps.map((step) => <article key={step.number} className="relative rounded-2xl border border-white/10 bg-white/[.025] p-6 sm:p-8"><div className="font-mono text-xs text-[#B8F36B]">{step.number}</div><h3 className="mt-8 text-xl font-semibold tracking-tight">{step.title}</h3><p className="mt-3 text-sm leading-6 text-white/50">{step.body}</p></article>)}
          </div>
        </div>
      </section>

      <section id="features" className="scroll-mt-20 border-y border-white/[.08] bg-[#171917] px-5 py-24 sm:px-8 lg:px-12 lg:py-32">
        <div className="mx-auto max-w-7xl">
          <div className="flex flex-col justify-between gap-5 md:flex-row md:items-end"><div className="max-w-2xl"><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">THE WHOLE TOURNAMENT, IN VIEW</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-5xl">Less admin work. More focus on the debates.</h2></div><p className="max-w-sm text-sm leading-6 text-white/45">The practical tools organisers need, without making everyone learn a new technical vocabulary.</p></div>
          <div className="mt-14 grid gap-px overflow-hidden rounded-2xl border border-white/10 bg-white/10 md:grid-cols-2 lg:grid-cols-3">
            {features.map(({ icon: Icon, title, body }) => <article key={title} className="bg-[#171917] p-6 sm:p-8"><div className="grid h-10 w-10 place-items-center rounded-xl border border-[#B8F36B]/20 bg-[#B8F36B]/[.08]"><Icon className="h-5 w-5 text-[#B8F36B]" /></div><h3 className="mt-6 text-lg font-semibold">{title}</h3><p className="mt-2 text-sm leading-6 text-white/45">{body}</p></article>)}
          </div>
        </div>
      </section>

      <section className="px-5 py-24 sm:px-8 lg:px-12 lg:py-32">
        <div className="mx-auto grid max-w-7xl gap-12 lg:grid-cols-[.8fr_1.2fr]">
          <div><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">NO TABBYCAT KNOWLEDGE REQUIRED</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl">Wait, what is Tabbycat?</h2><p className="mt-5 text-sm leading-7 text-white/50">Tabbycat is the debate software that handles the tournament itself: matchups, judges, ballots and standings. Lintel takes care of hosting it and adds a simpler place to create, manage and look after your tournaments.</p><p className="mt-4 text-sm leading-7 text-white/50">Think of Lintel as the organiser's control room. The people debating can visit the tournament website to see the information you publish.</p></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-white/10 bg-white/[.025] p-6"><div className="text-xs font-semibold text-white/35">WITHOUT LINTEL</div><div className="mt-5 space-y-3 text-sm text-white/45"><div className="flex items-center gap-2"><FileSpreadsheet className="h-4 w-4" /> Separate spreadsheets</div><div className="flex items-center gap-2"><CircleHelp className="h-4 w-4" /> Server setup to figure out</div><div className="flex items-center gap-2"><ChevronDown className="h-4 w-4" /> More things to keep track of</div></div></div>
            <div className="rounded-2xl border border-[#B8F36B]/25 bg-[#B8F36B]/[.06] p-6"><div className="text-xs font-semibold text-[#B8F36B]">WITH LINTEL</div><div className="mt-5 space-y-3 text-sm text-white/75"><div className="flex items-center gap-2"><Check className="h-4 w-4 text-[#B8F36B]" /> One organiser dashboard</div><div className="flex items-center gap-2"><Check className="h-4 w-4 text-[#B8F36B]" /> Hosted tournament website</div><div className="flex items-center gap-2"><Check className="h-4 w-4 text-[#B8F36B]" /> Tools for the full event</div></div></div>
          </div>
        </div>
      </section>

      <section className="px-5 pb-24 sm:px-8 lg:px-12">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-8 rounded-3xl border border-[#B8F36B]/20 bg-[#B8F36B]/[.07] p-8 sm:p-12 md:flex-row md:items-center">
          <div className="max-w-xl"><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">READY WHEN YOU ARE</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl">Your next tournament deserves a better control room.</h2><p className="mt-4 text-sm leading-6 text-white/50">Create an account, set up your tournament and take it from there.</p></div>
          <Link to="/auth?mode=register&returnTo=%2Fhosting" className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[#B8F36B] px-5 py-3.5 text-sm font-semibold text-[#111] transition hover:bg-[#c8f88a]">Get started <ArrowRight className="h-4 w-4" /></Link>
        </div>
      </section>

      <footer className="border-t border-white/[.08] px-5 py-8 sm:px-8 lg:px-12">
        <div className="mx-auto flex max-w-7xl flex-col justify-between gap-5 sm:flex-row sm:items-center">
          <div><LogoHorizontal className="text-xl" /><p className="mt-2 text-xs text-white/35">Tournament management, made less complicated.</p></div>
          <div className="flex flex-wrap gap-x-6 gap-y-3 text-xs text-white/45"><Link to="/pricing" className="hover:text-white">Pricing</Link><Link to="/support" className="hover:text-white">Support</Link><Link to="/terms" className="hover:text-white">Terms</Link><Link to="/privacy" className="hover:text-white">Privacy</Link><Link to="/auth" className="hover:text-white">Sign in</Link></div>
        </div>
        <div className="mx-auto mt-7 max-w-7xl border-t border-white/[.07] pt-5 text-[11px] text-white/25">© {new Date().getFullYear()} Lintel. All rights reserved.</div>
      </footer>
    </main>
  );
}
