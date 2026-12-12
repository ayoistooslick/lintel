# Running a tournament from Lintel

Lintel manages the tournament itself, not just its server. Open a tournament and
press **Run tournament** (`/hosting/<id>/manage`). The same operations are
available to the assistant, so both use one tested code path.

## What each screen does

- **Overview** shows real counts (teams, speakers, adjudicators, venues, rounds,
  motions), each round's draw and motion state, and what a draw still needs.
- **Motions** adds and edits motions with their info slides, chooses which
  rounds they belong to, and publishes or hides them for the public page.
- **Rounds** creates rounds, marks everyone available, makes a draw with
  Tabbycat's own engine, and publishes it.
- **Results** shows standings from confirmed ballots only.

Nothing here guesses. Every write runs inside the tournament's own Django
environment, uses Tabbycat's models and validation, and is read back from the
database before Lintel reports success. A value that Tabbycat rejects is shown
with Tabbycat's reason.

## The order that matters

1. Add institutions, teams, speakers, adjudicators and venues (Setup, Tabbycat,
   or the assistant).
2. Create rounds.
3. Mark everyone available for a round. Tabbycat's draw works from the
   availability list, so without this it reports "there were no teams for the
   draw" even when teams exist.
4. Make the draw. It is a draft.
5. Publish the draw.
6. Add motions to rounds. Release info slides, then motions, when the round
   starts.

## Public motions and info slides

The public page is `/t/<slug>/motions/`. It has two independent switches:

- **Public motions** in Tabbycat's public settings turns the page on. When it is
  off, Tabbycat answers 404 and Lintel says so instead of calling it broken.
- Each round's **motions status** decides what that round shows: nothing, info
  slides only, or the motions.

The Motions tab shows the page's real HTTP status and the tournament's own error
when it fails. The health check also checks this page on every run, because the
welcome page can work while the motions page does not.

## Safety

- The assistant asks before deleting a motion, publishing motions, or making or
  publishing a draw, and repeats the call only after the person agrees.
- Deleting a motion that appears on a submitted ballot is refused.
- A draw is refused when the round already has one, when there are fewer than two
  available teams, or when Tabbycat's draw engine reports a problem.
- Every operation is recorded in the audit log with the signed-in account.
