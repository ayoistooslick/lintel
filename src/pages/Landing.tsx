import { ArrowRight, Bot, Check, Globe2, Sparkles, Users, Workflow } from "lucide-react";
import { Link } from "react-router-dom";
import { LogoHorizontal } from "../components/Logo";
import { useSeasonalTheme } from "../lib/seasonal";

const steps = [
  { number: "01", title: "create a tournament", body: "Give it a name and choose your format. Lintel takes care of the hosting." },
  { number: "02", title: "add your people", body: "Add teams, speakers, judges and venues. You can also import a spreadsheet." },
  { number: "03", title: "run your rounds", body: "Prepare the draw, publish it, enter results and keep the standings updated." },
];

const features = [
  { icon: Globe2, title: "your own tournament website", body: "Share one link for draws, motions, results and everything participants need to see." },
  { icon: Users, title: "everyone in one place", body: "Keep teams, speakers, judges, institutions and venues organised." },
  { icon: Bot, title: "help when you need it", body: "Use the assistant to import information, change settings and get rounds ready." },
];

function ChristmasTree() {
  const active = useSeasonalTheme();
  if (!active) return null;
  return (
    <svg className="lintel-christmas-tree" viewBox="0 0 150 190" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="tree-needles" x1="28" y1="18" x2="122" y2="170" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4E9B68" />
          <stop offset=".48" stopColor="#17613D" />
          <stop offset="1" stopColor="#0B3828" />
        </linearGradient>
        <linearGradient id="tree-shadow" x1="50" y1="30" x2="110" y2="165" gradientUnits="userSpaceOnUse">
          <stop stopColor="#2E7950" />
          <stop offset="1" stopColor="#082E22" />
        </linearGradient>
        <radialGradient id="gold-ornament" cx="0" cy="0" r="1" gradientTransform="matrix(4 5 -5 4 0 0)" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FFF2B8" />
          <stop offset=".42" stopColor="#E8B84F" />
          <stop offset="1" stopColor="#A96B25" />
        </radialGradient>
        <radialGradient id="red-ornament" cx="0" cy="0" r="1" gradientTransform="matrix(3 4 -4 3 0 0)" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FFB0A1" />
          <stop offset=".45" stopColor="#D64D4D" />
          <stop offset="1" stopColor="#76252D" />
        </radialGradient>
        <filter id="tree-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
      </defs>
      <ellipse cx="76" cy="178" rx="47" ry="6" fill="#000" opacity=".22" />
      <path d="M67 143h17v31H67z" fill="#795038" />
      <path d="M75 13 65 38 73 35 51 65 62 61 36 94 51 88 22 126 55 119 43 148 76 137 109 148 97 119 130 126 101 88 116 94 90 61 101 65 79 35 87 38 75 13Z" fill="url(#tree-needles)" />
      <path d="M75 20 69 44 79 40 61 68 75 63 48 98 66 91 37 128 61 119 55 145 77 134V23Z" fill="url(#tree-shadow)" opacity=".72" />
      <path d="M75 22 62 49 73 44 49 78 64 72 38 108 59 101 29 129 59 123" stroke="#72AE78" strokeOpacity=".72" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M77 43 90 64 79 60 105 91 90 86 121 119 99 113 127 137" stroke="#5D9A69" strokeOpacity=".7" strokeWidth="2" strokeLinecap="round" />
      <path d="M39 128c19 8 53 10 75 0M51 95c15 7 35 8 50 0M62 67c8 4 18 4 27 0" stroke="#A8C99B" strokeOpacity=".65" strokeWidth="3" strokeLinecap="round" />
      <path d="M48 105c16 10 39 13 57 7M58 76c12 8 26 9 39 5" stroke="#DCE8D0" strokeOpacity=".48" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M52 91c17 15 35 21 53 23M44 123c20 13 43 16 64 11" stroke="#E9C76B" strokeWidth="1.8" strokeLinecap="round" strokeDasharray="2 4" />
      <path d="M75 9 79 20 91 20 82 28 85 40 75 33 65 40 68 28 59 20 71 20 75 9Z" fill="#F5D36C" stroke="#FFF0B4" strokeWidth="1.5" />
      <circle cx="54" cy="87" r="5" fill="url(#red-ornament)" />
      <circle cx="93" cy="92" r="5.5" fill="url(#gold-ornament)" />
      <circle cx="72" cy="117" r="5.5" fill="url(#red-ornament)" />
      <circle cx="106" cy="127" r="4.5" fill="url(#gold-ornament)" />
      <circle cx="78" cy="65" r="4" fill="url(#gold-ornament)" />
      <circle cx="45" cy="119" r="3.5" fill="#E7E0D2" />
      <circle cx="110" cy="104" r="3.5" fill="#E7E0D2" />
      <circle cx="75" cy="9" r="11" fill="#F5D36C" opacity=".2" filter="url(#tree-glow)" />
      <path d="M24 156c17 6 75 8 103 0" stroke="#B8F36B" strokeOpacity=".55" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
function ProductPreview() {
  return (
    <div className="relative mx-auto w-full max-w-[650px]">
      <ChristmasTree />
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
            <Link to="/auth?mode=register" className="inline-flex items-center gap-2 rounded-lg bg-[#B8F36B] px-4 py-2.5 text-sm font-semibold text-[#111] transition hover:bg-[#c8f88a]">Get started <ArrowRight className="h-4 w-4" /></Link>
          </div>
        </nav>
      </header>

      <section className="relative px-5 pb-24 pt-16 sm:px-8 sm:pt-24 lg:px-12 lg:pb-32">
        <div className="pointer-events-none absolute -right-40 top-0 h-[520px] w-[520px] rounded-full bg-[#B8F36B]/[.07] blur-[130px]" />
        <div className="relative mx-auto grid max-w-7xl items-center gap-16 lg:grid-cols-[.9fr_1.1fr] lg:gap-10">
          <div className="max-w-xl">
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-[#B8F36B]/20 bg-[#B8F36B]/[.07] px-3 py-1.5 text-[11px] font-medium tracking-wide text-[#B8F36B]"><span className="h-1.5 w-1.5 rounded-full bg-[#B8F36B]" /> TOURNAMENT MANAGEMENT, WITHOUT THE MESS</div>
            <h1 className="font-display text-[clamp(2.8rem,6vw,5.5rem)] font-semibold leading-[.98] tracking-[-.065em]">i built lintel to make running debate tournaments easier.</h1>
            <p className="mt-7 max-w-lg text-base leading-7 text-white/55 sm:text-lg sm:leading-8">create a tournament, add your teams and judges, run rounds and publish results. lintel handles the hosting, so you don't have to set up a server yourself.</p>
            <div className="mt-9 flex flex-wrap items-center gap-4">
              <Link to="/auth?mode=register" className="inline-flex items-center gap-2 rounded-lg bg-[#B8F36B] px-5 py-3.5 text-sm font-semibold text-[#111] transition hover:-translate-y-0.5 hover:bg-[#c8f88a]">create a tournament <ArrowRight className="h-4 w-4" /></Link>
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

      <section id="how-it-works" className="scroll-mt-20 px-5 py-24 sm:px-8 lg:px-12 lg:py-32">
        <div className="mx-auto max-w-7xl">
          <div className="max-w-2xl"><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">THREE STEPS</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-5xl">that's pretty much it.</h2><p className="mt-5 text-base leading-7 text-white/50">you don't need to know how the hosting works. just set up your tournament and get on with it.</p></div>
          <div className="mt-14 grid gap-4 md:grid-cols-3">
            {steps.map((step) => <article key={step.number} className="relative rounded-2xl border border-white/10 bg-white/[.025] p-6 sm:p-8"><div className="font-mono text-xs text-[#B8F36B]">{step.number}</div><h3 className="mt-8 text-xl font-semibold tracking-tight">{step.title}</h3><p className="mt-3 text-sm leading-6 text-white/50">{step.body}</p></article>)}
          </div>
        </div>
      </section>

      <section id="features" className="scroll-mt-20 border-y border-white/[.08] bg-[#171917] px-5 py-24 sm:px-8 lg:px-12 lg:py-32">
        <div className="mx-auto max-w-7xl">
          <div className="flex flex-col justify-between gap-5 md:flex-row md:items-end"><div className="max-w-2xl"><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">WHAT YOU GET</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-5xl">the stuff you'll actually use.</h2></div><p className="max-w-sm text-sm leading-6 text-white/45">the main things you need to get a tournament running.</p></div>
          <div className="mt-14 grid gap-px overflow-hidden rounded-2xl border border-white/10 bg-white/10 md:grid-cols-2 lg:grid-cols-3">
            {features.map(({ icon: Icon, title, body }) => <article key={title} className="bg-[#171917] p-6 sm:p-8"><div className="grid h-10 w-10 place-items-center rounded-xl border border-[#B8F36B]/20 bg-[#B8F36B]/[.08]"><Icon className="h-5 w-5 text-[#B8F36B]" /></div><h3 className="mt-6 text-lg font-semibold">{title}</h3><p className="mt-2 text-sm leading-6 text-white/45">{body}</p></article>)}
          </div>
        </div>
      </section>

      <section className="px-5 py-16 sm:px-8 lg:px-12">
        <div className="mx-auto max-w-7xl rounded-2xl border border-white/10 bg-white/[.025] p-6 sm:p-8">
          <div className="text-xs font-semibold tracking-[.16em] text-[#B8F36B]">NEW TO TABBYCAT?</div>
          <h2 className="mt-3 text-2xl font-semibold tracking-tight">what is tabbycat?</h2>
          <p className="mt-3 max-w-3xl text-sm leading-7 text-white/55">tabbycat is the software debate tournaments use for draws, ballots and standings. lintel gives you a place to host and manage it, without setting up the server yourself.</p>
        </div>
      </section>

      <section className="px-5 pb-24 sm:px-8 lg:px-12">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-8 rounded-3xl border border-[#B8F36B]/20 bg-[#B8F36B]/[.07] p-8 sm:p-12 md:flex-row md:items-center">
          <div className="max-w-xl"><div className="text-xs font-semibold tracking-[.18em] text-[#B8F36B]">READY WHEN YOU ARE</div><h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl">got a tournament coming up?</h2><p className="mt-4 text-sm leading-6 text-white/50">create an account and start setting it up.</p></div>
          <Link to="/auth?mode=register" className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[#B8F36B] px-5 py-3.5 text-sm font-semibold text-[#111] transition hover:bg-[#c8f88a]">Get started <ArrowRight className="h-4 w-4" /></Link>
        </div>
      </section>

      <footer className="border-t border-white/[.08] px-5 py-8 sm:px-8 lg:px-12">
        <div className="mx-auto flex max-w-7xl flex-col justify-between gap-5 sm:flex-row sm:items-center">
          <div><LogoHorizontal className="text-xl" /><p className="mt-2 text-xs text-white/35">made to make tournament admin less of a headache.</p></div>
          <div className="flex flex-wrap gap-x-6 gap-y-3 text-xs text-white/45"><Link to="/pricing" className="hover:text-white">Pricing</Link><Link to="/support" className="hover:text-white">Support</Link><Link to="/terms" className="hover:text-white">Terms</Link><Link to="/privacy" className="hover:text-white">Privacy</Link><Link to="/auth" className="hover:text-white">Sign in</Link></div>
        </div>
        <div className="mx-auto mt-7 max-w-7xl border-t border-white/[.07] pt-5 text-[11px] text-white/25">© {new Date().getFullYear()} Lintel. All rights reserved.</div>
      </footer>
    </main>
  );
}
