/**
 * Postmarked — one continuously developing postal campaign.
 *
 * The shell owns the ten-stop trail and progression. Each stop mounts a
 * deliberately narrow view of the existing Letters or Registry game; later
 * rules and controls are withheld until the campaign introduces them.
 */
import type { SceneFactory, SceneHost } from '../lib/registry.ts';
import theLetters, { type LettersCampaign } from './the-letters.ts';
import theRegistry, { type RegistryCampaign } from './the-registry.ts';

interface LevelBase {
  title: string;
  objective: string;
  /** The feature this stop is teaching, and what it buys. */
  focus: string;
  /** What is happening, in one concrete sentence. */
  situation: string;
  /** What the player loses if this goes wrong. */
  stake: string;
  /** The actual decision this stop asks for. */
  call: string;
  /** The mistake this stop is designed to expose. */
  trap: string;
  /** The one line to remember afterwards. */
  lesson: string;
  /** First stop is a guided look, not a decision. */
  tutorial?: boolean;
  terms: string[];
}

type Level =
  | (LevelBase & { scene: 'letters'; campaign: LettersCampaign })
  | (LevelBase & { scene: 'registry'; campaign: RegistryCampaign });

const LEVELS: Level[] = [
  {
    title: 'The First Route',
    objective: 'Deliver both letters once, on time.',
    focus: 'BASELINE · a plain delivery with no extras.',
    situation: 'Two letters, two offices, one calm morning. Nothing goes wrong.',
    stake: 'Someone is waiting. A late letter breaks the promise.',
    call: 'Press Run and watch the route. Dots are offices; dashed lines are days.',
    trap: 'Nothing is retried here, so the clock is the only pressure.',
    lesson: 'A promise is a deadline, not a hope.',
    tutorial: true,
    terms: ['route', 'deadline'],
    scene: 'letters',
    campaign: {
      title: 'Calm morning',
      scenario: 0,
      morning: 0,
      situations: 1,
      people: 2,
      ruleGroups: [],
      initialRules: { numbering: 'serial', receipts: 'none', retry: 'never', ledger: 'off' },
      pass: 'promise',
    },
  },
  {
    title: 'Signed for the Record',
    objective: 'Deliver both letters and bring both signed slips home.',
    focus: 'NEW · Receipts — a signed slip proves the letter arrived. It costs 0.4 coins per letter.',
    situation: 'The same two letters, but now you must prove each one arrived.',
    stake: 'Without proof, a customer can ask for a resend — and you pay for it twice.',
    call: 'Choose no receipt or a signature, then run.',
    trap: 'A letter can arrive and still be unprovable. “Sent” is not “delivered”.',
    lesson: 'If you cannot prove delivery, you may have to deliver again.',
    terms: ['receipt', 'proof'],
    scene: 'letters',
    campaign: {
      title: 'Calm morning · proof',
      scenario: 0,
      morning: 0,
      situations: 1,
      people: 2,
      ruleGroups: ['receipts'],
      initialRules: { numbering: 'serial', receipts: 'none', retry: 'never', ledger: 'off' },
      pass: 'proof',
    },
  },
  {
    title: 'One Copy Only',
    objective: 'Use the ledger to deliver each letter once, even after a resend.',
    focus: 'NEW · The ledger — the receiving office’s list of letter numbers. It lets a repeat be dropped.',
    situation: 'Alice’s letter to Bob is late, so the office sends it again. The first bag may still arrive.',
    stake: 'Two copies means Alice acts twice — pays twice, signs twice.',
    call: 'Turn the ledger on or off, run, and count the copies.',
    trap: 'Without the list, the second copy looks like a brand-new letter.',
    lesson: 'A resend is safe only if the receiver can spot the same letter twice.',
    terms: ['ledger', 'duplicate'],
    scene: 'letters',
    campaign: {
      title: 'Late bag · resend',
      scenario: 1,
      morning: 0,
      situations: 1,
      people: 2,
      ruleGroups: ['ledger'],
      initialRules: { numbering: 'serial', receipts: 'none', retry: 'quick', ledger: 'off' },
      pass: 'promise',
    },
  },
  {
    title: 'The Stale Page',
    objective: 'Stop a stale deed write from disappearing without a trace.',
    focus: 'NEW · Conflict policy — when two clerks write at once, this decides what happens to the losing write.',
    situation: 'One deed, three offices. Two clerks write it at the same moment; one page is out of date.',
    stake: 'A write that vanishes can sell a house that still belongs to someone else.',
    call: 'Two clerks wrote the same deed. Choose what happens to the losing write: Silent, Notify, or Clerk.',
    trap: 'Silent means the loser disappears and nobody is told.',
    lesson: 'Letting the last write win is a choice — usually the costly one.',
    terms: ['stale read', 'conflict'],
    scene: 'registry',
    campaign: {
      records: ['deed'],
      worlds: [0],
      controls: ['conflict'],
      initialPolicies: { deed: { quorum: 2, conflict: 'silent' } },
      goal: { kind: 'no-silent', record: 'deed' },
    },
  },
  {
    title: 'Majority Rules',
    objective: "Keep the deed accepted while Kyoto's road is cut.",
    focus: 'NEW · Quorum — how many offices must agree before a write counts.',
    situation: 'The road to Kyoto is cut. The deed must still be accepted.',
    stake: 'If too many offices must agree, honest customers are turned away.',
    call: 'Set how many offices must agree. One is fast; three is safe but refuses during a cut.',
    trap: 'Most offices agreeing is not the same as the office being available.',
    lesson: 'Safety and availability trade off. Pick what you can afford.',
    terms: ['quorum', 'turned away'],
    scene: 'registry',
    campaign: {
      records: ['deed'],
      worlds: [3],
      controls: ['quorum'],
      initialPolicies: { deed: { quorum: 2, conflict: 'notify' } },
      goal: { kind: 'no-refused' },
    },
  },
  {
    title: 'The Split Road',
    objective: 'Keep parcel and deed damage at 13.0 or less through two cuts.',
    focus: 'NEW · Damage is a budget — lost letters, turned-away customers, and slow days all add to one bill.',
    situation: 'Parcel and deed share the roads, and the same damage bill.',
    stake: 'Fixing one record’s policy can quietly hurt the other.',
    call: 'Set both policies and keep total damage at 13.0 or less.',
    trap: 'Tuning each record alone and ignoring the total.',
    lesson: 'Availability is a budget, not a per-record setting.',
    terms: ['availability', 'policy'],
    scene: 'registry',
    campaign: {
      records: ['parcel', 'deed'],
      worlds: [2, 4],
      controls: ['quorum', 'conflict'],
      initialPolicies: {
        parcel: { quorum: 2, conflict: 'notify' },
        deed: { quorum: 2, conflict: 'notify' },
      },
      goal: { kind: 'damage', max: 13 },
    },
  },
  {
    title: 'The Damage Bill',
    objective: 'Bring the whole office under 70.0 damage.',
    focus: 'NEW · The bill is global — three records share one office’s reputation.',
    situation: 'Three records, ten scenarios, one bill.',
    stake: 'Lost letters, turned-away customers, and slow days all land on the same bill.',
    call: 'Set all three policies and bring the office under 70.0.',
    trap: 'A local fix can just move the damage to another record.',
    lesson: 'When records share a system, the repair has to be shared too.',
    terms: ['damage', 'stakes'],
    scene: 'registry',
    campaign: {
      records: ['signup', 'parcel', 'deed'],
      worlds: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      controls: ['quorum', 'conflict'],
      goal: { kind: 'damage', max: 70 },
    },
  },
  {
    title: 'Repair the Sack',
    objective: 'Resend the lost sack and deliver every letter once.',
    focus: 'NEW · Retry — resend a lost sack without creating a second letter.',
    situation: 'A sack is lost on the road. The customer still expects one letter.',
    stake: 'No resend leaves the letter lost; a blind resend delivers it twice.',
    call: 'Choose how the office retries, then run the route.',
    trap: 'A fixed retry is a guess: too early or too late, you pay.',
    lesson: 'A timeout is a guess; the ledger is what makes a retry safe.',
    terms: ['retry', 'timeout'],
    scene: 'letters',
    campaign: {
      title: 'Lost sack',
      scenario: 1,
      morning: 7,
      situations: 1,
      ruleGroups: ['retry'],
      initialRules: { numbering: 'serial', receipts: 'none', retry: 'never', ledger: 'on' },
      pass: 'promise',
    },
  },
  {
    title: 'The Whole Office',
    objective: 'Tune all three records together and keep total damage under 62.0.',
    focus: 'FINAL · One policy book for the whole office.',
    situation: 'Three records, ten scenarios, one shared office bill. Tune each record to its stakes.',
    stake: 'The office’s reputation is the sum of all three records.',
    call: 'Set each record’s policy — signup, parcel, and deed — to finish under 62.0.',
    trap: 'Making one record cheap while the other two pay for it.',
    lesson: 'A good policy is one the whole office can live with.',
    terms: [],
    scene: 'registry',
    campaign: {
      records: ['signup', 'parcel', 'deed'],
      worlds: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      controls: ['quorum', 'conflict'],
      goal: { kind: 'damage', max: 62 },
    },
  },
];

const STORAGE_KEY = 'postmarked:campaign:v2';
const LEGACY_KEY = 'postmarked:campaign:v1';
const BRIEF_KEY = 'postmarked:brief:v1';

const CSS = `
:host { display: block; }
* { box-sizing: border-box; }
.game {
  --ink:#e6e9ef; --dim:#a0a9b8; --dimmer:#7f8999; --line:#2a303a;
  --gold:#e3b341; --green:#3fb950; --red:#f85149; --paper:#0e1116;
  color:var(--ink); border:1px solid var(--line); border-radius:14px; overflow:hidden;
  background:
    radial-gradient(90% 80% at 10% -10%, rgba(227,179,65,.10), transparent 55%),
    radial-gradient(80% 70% at 110% 0%, rgba(88,166,255,.08), transparent 50%),
    #0e1116;
  font:13.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;
}
button { font:inherit; }
button:focus-visible, .briefbtn:focus-visible { outline:2px solid var(--gold); outline-offset:2px; }
[hidden] { display:none !important; }
.masthead { display:flex; align-items:center; gap:12px; padding:14px 16px 10px; border-bottom:1px solid var(--line); }
.seal { width:38px; height:38px; border-radius:10px; display:grid; place-items:center; background:linear-gradient(145deg,#f0c75a,#b8871e); color:#191307; font-size:19px; transform:rotate(-4deg); box-shadow:0 6px 18px rgba(227,179,65,.18); animation:stampIn .6s ease-out both; flex:none; }
@keyframes stampIn { from { transform:rotate(-12deg) scale(.7); opacity:0; } to { transform:rotate(-4deg) scale(1); opacity:1; } }
.brand { font-size:18px; font-weight:700; letter-spacing:.14em; }
.tagline { font-size:11px; color:var(--dimmer); letter-spacing:.02em; margin-top:1px; }
.campaign { margin-left:auto; text-align:right; font-size:10px; letter-spacing:.13em; color:var(--dimmer); line-height:1.5; }
.campaign b { display:block; font-size:11px; letter-spacing:.04em; color:var(--gold); font-weight:600; }
.trailwrap { padding:9px 12px 0; border-bottom:1px solid var(--line); background:rgba(15,19,25,.58); }
.trail { display:flex; gap:4px; overflow-x:auto; padding:0 0 9px; scrollbar-width:thin; }
.stop {
  position:relative; flex:1 0 66px; min-width:66px; height:52px; padding:6px 7px;
  text-align:left; color:var(--ink); cursor:pointer; border:1px solid var(--line); border-radius:8px;
  background:linear-gradient(180deg,#151a22,#11151b); transition:border-color .15s, background .15s, transform .15s;
}
.stop:hover { border-color:#4a5362; transform:translateY(-1px); }
.stop:focus-visible { outline:2px solid var(--gold); outline-offset:2px; }
.stop .n { display:block; font-size:10px; letter-spacing:.12em; color:var(--dimmer); font-weight:700; }
.stop .t { display:block; margin-top:1px; padding-right:12px; font-size:10.5px; line-height:1.2; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.stop .state { position:absolute; right:6px; top:5px; font-size:10px; color:var(--dimmer); }
.stop.done { border-color:#2b5d3b; background:linear-gradient(180deg,#12241a,#101a14); }
.stop.done .state { color:var(--green); }
.stop.current { border-color:var(--gold); background:linear-gradient(180deg,#241f11,#17140d); box-shadow:0 0 0 1px rgba(227,179,65,.15) inset; }
.stop.current .n, .stop.current .state { color:var(--gold); }
.stop.locked { opacity:.42; cursor:not-allowed; }
.stop.locked:hover { border-color:var(--line); transform:none; }
.mission { display:flex; align-items:center; gap:16px; padding:10px 14px; border-bottom:1px solid var(--line); background:linear-gradient(180deg,#11161d,#0d1116); }
.mission-main { min-width:0; flex:1; }
.kicker { font-size:10px; letter-spacing:.14em; color:var(--gold); font-weight:600; }
.level-title { font-size:15.5px; font-weight:650; margin-top:1px; outline:none; }
.objective { font-size:12px; color:var(--dim); margin-top:2px; }
.situation { font-size:12px; color:#c5ccd8; margin-top:3px; }
.focus { font-size:11.5px; color:#d8c48a; margin-top:3px; letter-spacing:.01em; }
.stakes { display:grid; grid-template-columns:1fr 1fr; gap:1px; border-bottom:1px solid var(--line); background:var(--line); }
.stake { padding:7px 14px; background:#0f1319; }
.stake span { display:block; font-size:10px; letter-spacing:.13em; color:var(--dimmer); font-weight:700; }
.stake p { margin:2px 0 0; font-size:12px; line-height:1.4; color:var(--dim); }
.stake.call p { color:#dcc98f; }
.trap { display:flex; gap:8px; padding:6px 14px; font-size:11.5px; line-height:1.4; color:#c9a0a0; background:#160f11; border-bottom:1px solid #2a1b1e; }
.trap b { color:#f0a0a0; font-size:10px; letter-spacing:.13em; flex:none; padding-top:2px; }
.intro { margin:9px 12px 0; padding:9px 12px; border:1px solid #3b3320; border-radius:10px; background:linear-gradient(180deg,#1c1810,#12110c); }
.intro-k { font-size:10px; letter-spacing:.15em; color:var(--gold); font-weight:700; }
.intro p { margin:4px 0 0; font-size:12px; color:#c7c0b2; line-height:1.45; }
.intro .chips { display:flex; gap:5px; flex-wrap:wrap; margin-top:6px; }
.intro .chips span { border:1px solid #3a3322; border-radius:99px; padding:2px 7px; font-size:10px; color:#b8a982; }
.intro-actions { display:flex; gap:8px; align-items:center; margin-top:6px; }
.briefbtn { border:1px solid var(--line); border-radius:7px; background:#151a22; color:var(--dim); padding:4px 9px; font-size:11.5px; cursor:pointer; white-space:nowrap; }
.briefbtn:hover { border-color:#4a5362; color:var(--ink); }
.mission-side { display:flex; align-items:center; gap:8px; flex-wrap:wrap; justify-content:flex-end; }
.terms { display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end; }
.terms:empty { display:none; }
.term { border:1px solid var(--line); border-radius:99px; padding:2px 7px; font-size:10px; color:var(--dim); }
.term b { color:var(--ink); font-weight:600; }
.next { border:1px solid #5a4a1c; border-radius:7px; background:#2a2413; color:#f0d78a; padding:5px 10px; font-size:12px; cursor:pointer; white-space:nowrap; }
.next:hover { border-color:var(--gold); }
.next:focus-visible { outline:2px solid var(--gold); outline-offset:2px; }
.notice { padding:7px 14px; font-size:12px; color:var(--green); border-bottom:1px solid #21402d; background:#0f1b14; }
.notice.fail { color:#f0a0a0; border-bottom-color:#3a1b1e; background:#1b0f12; }
#stage { padding:12px; }
.scene { border-radius:11px; overflow:hidden; }
.footer { padding:0 14px 11px; font-size:10px; color:var(--dimmer); letter-spacing:.02em; }
@media (max-width:760px) {
  .masthead { padding:12px; }
  .brand { font-size:15px; }
  .tagline { font-size:10px; }
  .campaign { display:none; }
  .trailwrap { padding:8px 8px 0; }
  .stop { flex-basis:76px; }
  .mission { align-items:flex-start; flex-direction:column; gap:7px; padding:9px 10px; }
  .stakes { grid-template-columns:1fr; }
  .intro { margin:8px 8px 0; }
  .mission-side { justify-content:flex-start; width:100%; }
  .terms { justify-content:flex-start; }
  #stage { padding:8px; }
}
@media (prefers-reduced-motion: reduce) {
  .seal { animation:none; }
  .stop { transition:none; }
  .stop:hover { transform:none; }
}
`;

const HTML = `
<div class="game">
  <div class="masthead">
    <div class="seal">✉</div>
    <div>
      <div class="brand">POSTMARKED</div>
      <div class="tagline">A postal game of delivery, proof, and shared state</div>
    </div>
    <div class="campaign">CAMPAIGN<b>9 STOPS · ONE TRAIL</b></div>
  </div>
  <div class="intro" id="intro" hidden>
    <div class="intro-k">HOW THIS WORKS</div>
    <p>Think of the post office as several offices that must agree. A letter is a message. A signed slip proves it arrived. A ledger is the receiver’s list of letters it has already seen. The registry is the one shared record.</p>
    <p>Nine short stops. Each adds one tool for a different failure: lost letters, duplicates, out-of-date records, turned-away customers, and slow days. Keep the promise.</p>
    <div class="chips"><span>letter = message</span><span>signed slip = proof</span><span>ledger = seen letters</span><span>registry = shared record</span><span>damage = the bill</span></div>
    <div class="intro-actions"><button class="next" id="briefClose" type="button">Got it — start the route</button></div>
  </div>
  <div class="trailwrap">
    <nav class="trail" id="trail" aria-label="Postmarked campaign trail"></nav>
  </div>
  <section class="mission" aria-labelledby="levelTitle">
    <div class="mission-main">
      <div class="kicker" id="levelNo"></div>
      <div class="level-title" id="levelTitle" tabindex="-1"></div>
      <div class="objective" id="objective"></div>
      <div class="situation" id="situation"></div>
      <div class="focus" id="focus"></div>
    </div>
    <div class="mission-side">
      <div class="terms" id="terms"></div>
      <button class="briefbtn" id="briefBtn" type="button" aria-controls="intro" aria-expanded="false">Intro</button>
      <button class="next" id="nextLevel" type="button" hidden>Next level →</button>
    </div>
  </section>
  <div class="stakes">
    <div class="stake"><span>WHAT YOU LOSE</span><p id="stake"></p></div>
    <div class="stake call"><span>WHAT TO DO</span><p id="call"></p></div>
  </div>
  <div class="trap"><b>WHAT GOES WRONG</b><span id="trapText"></span></div>
  <div class="notice" id="notice" role="status" aria-live="polite" hidden></div>
  <div id="stage"></div>
  <div class="footer">A bad day at the post office is a distributed systems lesson.</div>
</div>
`;

type SavedProgress = { completed: number[]; current: number; details: Record<string, string> };

const scene: SceneFactory = (el) => {
  const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<style>' + CSS + '</style>' + HTML;

  const trail = shadow.querySelector<HTMLElement>('#trail')!;
  const stage = shadow.querySelector<HTMLElement>('#stage')!;
  const levelNo = shadow.querySelector<HTMLElement>('#levelNo')!;
  const levelTitle = shadow.querySelector<HTMLElement>('#levelTitle')!;
  const objective = shadow.querySelector<HTMLElement>('#objective')!;
  const situation = shadow.querySelector<HTMLElement>('#situation')!;
  const focus = shadow.querySelector<HTMLElement>('#focus')!;
  const stake = shadow.querySelector<HTMLElement>('#stake')!;
  const call = shadow.querySelector<HTMLElement>('#call')!;
  const trapText = shadow.querySelector<HTMLElement>('#trapText')!;
  const terms = shadow.querySelector<HTMLElement>('#terms')!;
  const nextLevel = shadow.querySelector<HTMLButtonElement>('#nextLevel')!;
  const notice = shadow.querySelector<HTMLElement>('#notice')!;
  const intro = shadow.querySelector<HTMLElement>('#intro')!;
  const briefBtn = shadow.querySelector<HTMLButtonElement>('#briefBtn')!;
  const briefClose = shadow.querySelector<HTMLButtonElement>('#briefClose')!;

  const syncBrief = () => {
    briefBtn.setAttribute('aria-expanded', String(!intro.hidden));
  };
  try {
    intro.hidden = localStorage.getItem(BRIEF_KEY) === 'seen';
  } catch {
    intro.hidden = true;
  }
  syncBrief();
  briefClose.addEventListener('click', () => {
    intro.hidden = true;
    syncBrief();
    try { localStorage.setItem(BRIEF_KEY, 'seen'); } catch {}
  });
  briefBtn.addEventListener('click', () => {
    intro.hidden = !intro.hidden;
    syncBrief();
  });

  let child: SceneHost | null = null;
  let completed = new Set<number>();
  let details: Record<string, string> = {};
  let current = 0;
  let lastResult: { passed: boolean; detail: string } | null = null;

  function loadProgress() {
    try {
      const rawV2 = localStorage.getItem(STORAGE_KEY);
      const migrated = !rawV2;
      const raw = rawV2 ?? localStorage.getItem(LEGACY_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<SavedProgress>;
      const mapIndex = (i: number) => (migrated ? (i < 3 ? i : i - 1) : i);
      const done = new Set<number>();
      if (Array.isArray(saved.completed)) {
        for (const i of saved.completed) {
          if (migrated && i === 3) continue;
          const mapped = mapIndex(i);
          if (mapped >= 0 && mapped < LEVELS.length) done.add(mapped);
        }
      }
      completed = done;
      if (saved.details && typeof saved.details === 'object') {
        for (const [key, value] of Object.entries(saved.details)) {
          if (typeof value !== 'string') continue;
          const oldIndex = Number(key);
          if (migrated && oldIndex === 3) continue;
          const index = mapIndex(oldIndex);
          if (index >= 0 && index < LEVELS.length) details[String(index)] = value;
        }
      }
      const requested = typeof saved.current === 'number'
        ? migrated
          ? saved.current < 3 ? saved.current : saved.current === 3 ? 3 : saved.current - 1
          : saved.current
        : completed.size;
      current = Math.max(0, Math.min(completed.size, LEVELS.length - 1, requested));
      if (migrated) saveProgress();
    } catch {
      completed = new Set();
      details = {};
      current = 0;
    }
  }

  function saveProgress() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ completed: [...completed], current, details } satisfies SavedProgress));
    } catch {
      /* storage may be unavailable */
    }
  }

  function unlocked(index: number) {
    return index <= completed.size;
  }

  function renderTrail(scrollCurrent = false) {
    trail.replaceChildren();
    LEVELS.forEach((level, index) => {
      const done = completed.has(index);
      const isCurrent = index === current;
      const open = unlocked(index);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'stop' + (done ? ' done' : '') + (isCurrent ? ' current' : '') + (open ? '' : ' locked');
      button.setAttribute('aria-label', 'Stop ' + (index + 1) + ': ' + level.title + ' — ' + (done ? 'completed' : open ? isCurrent ? 'current' : 'available' : 'locked'));
      if (isCurrent) button.setAttribute('aria-current', 'step');
      if (!open) button.setAttribute('aria-disabled', 'true');

      const num = document.createElement('span');
      num.className = 'n';
      num.textContent = String(index + 1).padStart(2, '0');
      const title = document.createElement('span');
      title.className = 't';
      title.textContent = level.title;
      const state = document.createElement('span');
      state.className = 'state';
      state.textContent = done ? '✓' : open ? isCurrent ? '●' : '·' : '◇';
      button.append(num, state, title);
      button.addEventListener('click', () => {
        if (open && index !== current) go(index);
      });
      trail.append(button);
    });
    if (scrollCurrent) {
      trail.querySelector<HTMLElement>('.stop.current')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }

  function renderMission() {
    const level = LEVELS[current];
    levelNo.textContent = 'STOP ' + String(current + 1).padStart(2, '0') + ' OF ' + String(LEVELS.length).padStart(2, '0') + (level.tutorial ? ' · TUTORIAL' : '');
    levelTitle.textContent = level.title;
    objective.textContent = level.objective;
    situation.textContent = level.situation;
    focus.textContent = level.focus;
    stake.textContent = level.stake;
    call.textContent = level.call;
    trapText.textContent = level.trap;
    terms.replaceChildren();

    const done = completed.has(current);
    const hasNext = current < LEVELS.length - 1;
    const attempt = lastResult;
    const showNext = attempt ? attempt.passed : done;
    nextLevel.hidden = !showNext || !hasNext;
    nextLevel.textContent = hasNext ? 'Next level →' : 'Trail complete';
    if (attempt) {
      notice.hidden = false;
      notice.className = 'notice ' + (attempt.passed ? 'ok' : 'fail');
      if (attempt.passed) {
        const lesson = ' · Remember: ' + level.lesson;
        notice.textContent = (hasNext ? '✓ Stop complete · ' : '✓ Campaign complete · ') + attempt.detail + lesson;
      } else {
        notice.textContent = '✗ Not met · ' + attempt.detail;
      }
    } else if (done) {
      const detailText = details[String(current)] ?? 'Objective met.';
      const lesson = ' · Remember: ' + level.lesson;
      notice.hidden = false;
      notice.className = 'notice ok';
      notice.textContent = hasNext
        ? '✓ Stop complete · ' + detailText + lesson
        : '✓ Campaign complete · ' + detailText + lesson;
    } else {
      notice.hidden = true;
      notice.className = 'notice';
      notice.textContent = '';
    }
  }

  function mountLevel(index: number) {
    child?.destroy();
    stage.replaceChildren();
    const level = LEVELS[index];
    const holder = document.createElement('div');
    holder.className = 'scene';
    stage.appendChild(holder);
    const onComplete = (result: { passed: boolean; detail: string }) => {
      lastResult = result;
      if (result.passed) {
        if (index === completed.size) completed.add(index);
        details[String(index)] = result.detail;
        saveProgress();
      }
      renderTrail();
      renderMission();
    };
    if (level.scene === 'letters') {
      child = theLetters(holder, { beats: [], campaign: { ...level.campaign, onComplete } });
    } else {
      child = theRegistry(holder, { beats: [], campaign: { ...level.campaign, onComplete } });
    }
  }

  function go(index: number) {
    if (!unlocked(index)) return;
    current = index;
    lastResult = null;
    saveProgress();
    renderTrail(true);
    renderMission();
    mountLevel(index);
    levelTitle.focus({ preventScroll: true });
  }

  nextLevel.addEventListener('click', () => {
    if (completed.has(current) && current < LEVELS.length - 1) go(current + 1);
  });

  loadProgress();
  renderTrail();
  renderMission();
  mountLevel(current);
  saveProgress();

  return {
    destroy() {
      child?.destroy();
      shadow.innerHTML = '';
    },
  };
};

export default scene;
