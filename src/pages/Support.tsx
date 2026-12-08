import { ArrowUpRight, CircleDollarSign, Coffee, Heart, Lock, Server, Wrench } from "lucide-react";
import { Link } from "react-router-dom";
import { useApi } from "../lib/api";

/**
 * The support page.
 *
 * It is deliberately not a donation template: the same ink, white and signal
 * green as the rest of Lintel, pushed into thick borders, offset shadows and
 * hand-placed stickers. The payment link comes from the server
 * (LINTEL_SUPPORT_URL) and is never invented here; with no link configured the
 * page says so rather than showing a button that goes nowhere.
 */

interface SupportInfo {
  configured: boolean;
  link: string | null;
}

const FUNDS = [
  {
    icon: Server,
    title: "hosting",
    body: "Servers, databases and storage for every tournament Lintel keeps running.",
    tint: "bg-white",
  },
  {
    icon: Wrench,
    title: "maintenance",
    body: "Tabbycat upgrades, backups, bug fixes and the boring work that keeps things alive.",
    tint: "bg-signal",
  },
  {
    icon: Coffee,
    title: "late nights",
    body: "The hours after school spent making the assistant and setup flow actually useful.",
    tint: "bg-white",
  },
];

export function SupportPage() {
  const { data } = useApi<SupportInfo>("/api/support");
  const link = data?.configured && data.link ? data.link : null;

  return (
    <div className="mx-auto w-full max-w-4xl overflow-x-hidden pb-6">
      {/* Hero */}
      <section className="relative overflow-hidden rounded-2xl border-[3px] border-mist bg-signal px-4 py-8 text-[#111] shadow-[8px_8px_0_0_#111] sm:px-8 sm:py-10">
        <span
          aria-hidden="true"
          className="absolute -right-4 top-5 rotate-6 border-[3px] border-[#111] bg-white px-3 py-1 text-[10px] font-black uppercase tracking-[0.18em]"
        >
          one developer
        </span>
        <span
          aria-hidden="true"
          className="absolute -bottom-5 -left-5 h-16 w-16 rounded-full border-[3px] border-[#111] bg-white"
        />
        <span
          aria-hidden="true"
          className="absolute bottom-6 right-6 hidden h-10 w-10 rotate-12 border-[3px] border-[#111] bg-[#111] sm:block"
        />
        <p className="inline-block -rotate-2 border-[3px] border-[#111] bg-white px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.18em]">
          independently built
        </p>
        <h1 className="mt-4 max-w-2xl text-[2.5rem] font-black leading-[0.9] tracking-tight sm:text-6xl">
          support
          <br />
          the developer
        </h1>
        <p className="mt-4 max-w-xl text-sm font-semibold leading-relaxed sm:text-base">
          hey, i&apos;m the teenage developer behind Lintel. i built Lintel to make tournament
          management easier. maintaining the platform and keeping its infrastructure running takes
          time and money.
        </p>
      </section>

      {/* What contributions fund */}
      <section className="mt-10" aria-labelledby="funds-heading">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 id="funds-heading" className="text-2xl font-black tracking-tight sm:text-3xl">
            what it goes to
          </h2>
          <span className="rotate-[-1.5deg] border-[3px] border-mist bg-ink-850 px-2 py-1 text-[10px] font-bold uppercase tracking-[0.16em] text-haze">
            no middlemen
          </span>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          {FUNDS.map((item, index) => (
            <article
              key={item.title}
              className={`border-[3px] border-mist p-4 text-[#111] shadow-[5px_5px_0_0_var(--signal)] ${
                item.tint === "bg-signal" ? "bg-signal" : "bg-white"
              } ${index === 1 ? "sm:-rotate-1" : ""}`}
            >
              <item.icon className="h-5 w-5" aria-hidden="true" />
              <h3 className="mt-3 text-lg font-black lowercase">{item.title}</h3>
              <p className="mt-1 text-sm font-medium leading-relaxed">{item.body}</p>
            </article>
          ))}
        </div>
      </section>

      {/* Contribution area */}
      <section
        aria-labelledby="give-heading"
        className="mt-10 border-[3px] border-mist bg-ink-900 p-5 shadow-[8px_8px_0_0_var(--signal)] sm:p-7"
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="grid h-11 w-11 place-items-center rounded-full border-[3px] border-mist bg-signal text-[#111]">
            <CircleDollarSign className="h-5 w-5" aria-hidden="true" />
          </span>
          <h2 id="give-heading" className="text-2xl font-black tracking-tight sm:text-3xl">
            {link ? "chip in" : "contributions aren't open yet"}
          </h2>
        </div>

        {link ? (
          <>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-haze">
              if you&apos;ve found Lintel useful, you can support its development and help me keep
              improving it. any amount helps, and it goes straight to hosting and upkeep.
            </p>
            <a
              href={link}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-5 inline-flex items-center gap-2 border-[3px] border-mist bg-signal px-5 py-3 text-sm font-black uppercase tracking-[0.08em] text-[#111] shadow-[5px_5px_0_0_#111] transition-transform hover:-translate-y-0.5 hover:shadow-[7px_7px_0_0_#111] active:translate-y-0 active:shadow-[3px_3px_0_0_#111]"
            >
              <Heart className="h-4 w-4" aria-hidden="true" />
              support lintel
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </a>
            <p className="mt-3 text-xs text-faint">
              Opens the developer&apos;s payment page in a new tab. Lintel never sees or stores your
              payment details.
            </p>
          </>
        ) : (
          <>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-haze">
              this deployment has no verified payment link set up yet, so there is deliberately no
              button here. nothing is being collected, and Lintel stays free to use in the meantime.
            </p>
            <div className="mt-5 flex items-start gap-3 border-[3px] border-dashed border-line-strong bg-ink-850 p-4">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-haze">
                when a link exists, an operator sets <span className="mono">LINTEL_SUPPORT_URL</span>{" "}
                on the server and this section turns into a real support button. no fake checkout,
                no card form, no bank details in the page.
              </p>
            </div>
          </>
        )}

        <p className="mt-5 border-t-[3px] border-line pt-4 text-sm font-semibold text-mist">
          no pressure. using Lintel is already appreciated.
        </p>
      </section>

      {/* Independent section */}
      <section className="mt-10 grid gap-4 sm:grid-cols-[1.4fr_1fr]">
        <div className="border-[3px] border-mist bg-white p-5 text-[#111] shadow-[6px_6px_0_0_#111]">
          <p className="text-[10px] font-black uppercase tracking-[0.18em]">small print, big letters</p>
          <h2 className="mt-2 text-xl font-black tracking-tight">built alone, kept honest</h2>
          <p className="mt-2 text-sm font-medium leading-relaxed">
            Lintel is not a company and has no investor to answer to. it&apos;s one developer, a
            pile of Tabbycat releases and a lot of test tournaments. contributions pay for
            infrastructure, not for a growth team.
          </p>
        </div>
        <div className="flex flex-col justify-between gap-3 border-[3px] border-mist bg-ink-850 p-5">
          <div>
            <p className="text-[10px] font-black uppercase tracking-[0.18em] text-haze">
              thank you
            </p>
            <p className="mt-2 text-sm leading-relaxed text-mist">
              genuinely — every tournament hosted, every bug report and every kind word counts.
            </p>
          </div>
          <Link
            to="/hosting"
            className="inline-flex w-fit items-center gap-1.5 border-[3px] border-mist px-3 py-2 text-xs font-black uppercase tracking-[0.1em] text-mist hover:bg-signal hover:text-[#111]"
          >
            back to tournaments
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
      </section>
    </div>
  );
}
