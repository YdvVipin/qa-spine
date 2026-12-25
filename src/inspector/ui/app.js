// Hash-routed views, no build step. Nodes are built with the DOM API rather than
// innerHTML because everything rendered here is model output or requirement text.

const TYPES = ['requirement', 'finding', 'answer', 'test_case', 'test_run', 'defect', 'verdict', 'audit', 'fixture', 'retraction'];
const RELATION_COLOUR = {
  derived_from: '#7aa2f7',
  tests: '#7dcfff',
  covers: '#9ece6a',
  verifies: '#bb9af7',
  contradicts: '#f7768e',
  supersedes: '#e0af68',
  retracts: '#565f89',
};
/** Types with their own way out, mirrored from src/retract.ts so the button is not offered. */
const NOT_RETRACTABLE = { finding: 'answer it in the audit queue instead', verdict: 'record a new decision instead' };

const view = document.getElementById('view');
const crumbs = document.getElementById('crumbs');

function h(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  for (const kid of kids.flat()) {
    if (kid != null) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}
const get = (path) => fetch(path).then((r) => r.json());
const ago = (iso) => new Date(iso).toLocaleString();
const firstLine = (s) => (typeof s === 'string' ? s.split('\n')[0] : '');
const FAILED = new Set(['failed', 'error']);
/** One class per run, for list rows and chain cards: failed wins over flaky, so it stays red. */
const runClass = (status, flaky) =>
  FAILED.has(status) ? 'run-failed' : flaky ? 'run-flaky' : status === 'passed' ? 'run-passed' : status === 'skipped' ? 'run-skipped' : '';

/** One line that tells you what an artifact is without opening it. */
function summarise(a) {
  const c = a.content ?? {};
  // A verdict leads with its decision, and an override says so first: an overridden ship and a
  // clean ship are the two rows a human most needs to tell apart at a glance.
  if (a.type === 'verdict' && c.verdict) {
    const flag = c.override ? '⚠ OVERRIDDEN ' : '';
    return `${flag}${String(c.verdict).toUpperCase()} — ${c.reason ?? ''}`;
  }
  if (a.type === 'retraction') {
    return `${c.undo ? 'UNDO' : 'WITHDREW'} ${c.targetType ?? ''} — ${c.reason ?? ''} (${c.retractedBy ?? '?'})`;
  }
  // A run leads with its status, so "FAILED — expected 1 email, got 0 (r1)" reads at a glance
  // instead of a JSON dump.
  if (a.type === 'test_run') {
    const message = firstLine(c.message);
    return `${String(c.status ?? 'unknown').toUpperCase()}${c.flaky ? ' (flaky)' : ''}${message ? ` — ${message}` : ''} (${c.runRef ?? a.sourceRef})`;
  }
  return c.text ?? c.quote ?? c.name ?? c.reason ?? c.verdict ?? c.note ?? JSON.stringify(c);
}

// ---------------------------------------------------------------- overview

/**
 * Plain-English Release Overview for the Inspector home. Answers three questions at a glance:
 * (1) where quality stands, (2) what is in this release, (3) what issues were found.
 * data is a ReleaseView, or { release: null } when nothing has been decided yet.
 */
function overviewSection(data) {
  if (!data || !data.release) {
    return h('aside', { className: 'overview overview-empty' },
      h('p', {}, 'No release has been decided yet. Use the Release page to record a decision.'),
    );
  }

  const qualityClass = data.decision === 'SHIP' ? 'overview-ready'
    : data.decision === 'HOLD' ? 'overview-blocked'
    : 'overview-unknown';
  const qualityLabel = data.decision === 'SHIP' ? 'Ready to ship'
    : data.decision === 'HOLD' ? 'Needs fixes'
    : 'Not enough information';

  // Contents: complete list from the server, covering all requirements in scope + unmatched refs
  const storyMap = new Map();
  for (const c of data.contents ?? []) {
    if (!storyMap.has(c.story)) storyMap.set(c.story, c.title || '');
  }

  // Issues: current + historical, with transition statuses; missing checks separate
  const issues = data.issues ?? [];
  const missingChecks = data.missing ?? [];

  const decisionNote = data.decided
    ? h('p', { className: 'overview-decided' },
        `Recorded decision (${new Date(data.decided.when).toLocaleDateString()}): ${data.decided.headline}`,
        data.decided.changedSince
          ? ` · ${data.decided.changedSince} result${data.decided.changedSince === 1 ? '' : 's'} changed since`
          : ' · nothing changed since',
        data.decided.reason ? ` · Reason: “${data.decided.reason}”` : '',
        data.decided.by ? ` · by ${data.decided.by}` : '',
        Array.isArray(data.decided.defects) && data.decided.defects.length ? ` · Bugs accepted: ${data.decided.defects.join(', ')}` : '')
    : null;

  const storiesEl = h('details', { className: 'overview-details', open: true },
    h('summary', {}, `What's in this release (${storyMap.size} ${storyMap.size === 1 ? 'story' : 'stories'})`),
    storyMap.size
      ? h('ul', {},
          [...storyMap.entries()].map(([story, title]) =>
            h('li', {}, h('strong', {}, story), title ? ` — ${title}` : ''),
          ),
        )
      : h('p', { className: 'empty' }, 'No stories in scope.'),
  );

  const issueClass = (status) =>
    status === 'Still failing' || status === 'Question unanswered' ? 'overview-issue'
    : status === 'Passed when checked again' || status === 'Question answered' ? 'overview-resolved'
    : 'overview-issue';

  const issuesEl = issues.length
    ? h('details', { className: 'overview-details', open: true },
        h('summary', {}, `Issues found (${issues.length})`),
        h('ul', {},
          issues.map((i) =>
            h('li', {},
              h('strong', {}, i.story),
              ` — ${i.desc}`,
              i.bug ? ` (bug ${i.bug}${i.bugState ? `, ${i.bugState}` : ''})` : '',
              ' · ',
              h('span', { className: issueClass(i.status) }, i.status),
              i.evidenceId ? [' ', h('a', { href: `#/a/${i.evidenceId}`, className: 'overview-evidence' }, 'evidence')] : null,
            ),
          ),
        ),
      )
    : h('p', { className: 'overview-clear' }, 'No issues found.');

  const missingEl = missingChecks.length
    ? h('details', { className: 'overview-details' },
        h('summary', {}, `Missing checks (${missingChecks.length})`),
        h('ul', {},
          missingChecks.map((m) =>
            h('li', {},
              h('strong', {}, m.story),
              ` — ${m.what}`,
            ),
          ),
        ),
      )
    : null;

  return h('aside', { className: 'overview' },
    h('div', { className: 'overview-header' },
      h('span', { className: 'overview-label' }, `Release ${data.release} (latest recorded)`),
      h('span', { className: `overview-quality ${qualityClass}` }, qualityLabel),
    ),
    h('p', { className: 'overview-summary' }, data.summary),
    decisionNote,
    storiesEl,
    issuesEl,
    missingEl,
  );
}

// ---------------------------------------------------------------- list view

async function listView(type, showRetracted) {
  const params = new URLSearchParams({ ...(type ? { type } : {}), ...(showRetracted ? { retracted: '1' } : {}) });
  const [{ artifacts }, overviewData] = await Promise.all([
    get('/api/artifacts' + (params.size ? `?${params}` : '')),
    get('/api/overview').catch(() => ({ release: null })),
  ]);
  crumbs.replaceChildren(`${artifacts.length} artifact${artifacts.length === 1 ? '' : 's'}`);

  const hashFor = (t, withdrawn) => {
    const q = new URLSearchParams({ ...(t ? { type: t } : {}), ...(withdrawn ? { retracted: '1' } : {}) });
    return q.size ? `#/?${q}` : '#/';
  };
  const filters = h(
    'div',
    { className: 'filters' },
    ['', ...TYPES, 'review'].map((t) =>
      h('button', {
        textContent: t || 'all',
        ariaPressed: String((type ?? '') === t),
        onclick: () => (location.hash = hashFor(t, showRetracted)),
      }),
    ),
    h('button', {
      textContent: 'show withdrawn',
      ariaPressed: String(!!showRetracted),
      onclick: () => (location.hash = hashFor(type, !showRetracted)),
    }),
  );

  if (!artifacts.length) {
    return view.replaceChildren(
      overviewSection(overviewData),
      filters,
      h('p', { className: 'empty' }, 'Nothing in the trace store yet.'),
    );
  }

  const rows = artifacts.map((a) =>
    h(
      'tr',
      { className: a.retracted ? 'withdrawn' : '' },
      h('td', {}, h('a', { className: 'type', href: `#/a/${a.id}`, textContent: a.type })),
      h('td', {}, (a.retracted ? `⊘ withdrawn by ${a.retracted.by} — ` : '') + summarise(a).slice(0, 90)),
      h('td', { className: 'producer-' + a.provenance.producer }, a.provenance.producer),
      h('td', {}, a.provenance.model ?? '—'),
      h('td', {}, a.content?.confidence ?? '—'),
      h('td', {}, a.sourceRef ?? '—'),
      h('td', {}, ago(a.createdAt)),
    ),
  );

  view.replaceChildren(
    overviewSection(overviewData),
    filters,
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ['type', 'summary', 'producer', 'model', 'confidence', 'source', 'created'].map((c) =>
            h('th', {}, c),
          ),
        ),
      ),
      h('tbody', {}, rows),
    ),
  );
}

// -------------------------------------------------------------- detail view

function provenancePanel(a) {
  const p = a.provenance;
  return h(
    'section',
    { className: 'panel' },
    h('h2', {}, 'provenance'),
    h(
      'dl',
      {},
      h('dt', {}, 'producer'),
      h('dd', { className: 'producer-' + p.producer }, p.producer),
      h('dt', {}, 'model'),
      h('dd', {}, p.model ?? '—'),
      h('dt', {}, 'prompt version'),
      h('dd', {}, p.promptVersion ?? '—'),
      h('dt', {}, 'input digest'),
      h('dd', {}, p.inputDigest ?? '—'),
      h('dt', {}, 'approved by'),
      h('dd', {}, p.approvedBy ? `${p.approvedBy} @ ${p.approvedAt ?? '?'}` : 'not approved'),
      h('dt', {}, 'created'),
      h('dd', {}, ago(a.createdAt)),
      h('dt', {}, 'id'),
      h('dd', {}, a.id),
    ),
  );
}

/** Renders the requirement with the finding's quote highlighted, so a mis-quote is obvious. */
function sourcePanel(finding, requirement) {
  const text = String(requirement.content.text ?? '');
  const quote = String(finding.content.quote ?? '');
  const at = quote ? text.indexOf(quote) : -1;
  const body =
    at === -1
      ? [text, quote ? h('p', { className: 'flag verdict-bad' }, '⚠ quote not found in source') : null]
      : [text.slice(0, at), h('mark', {}, quote), text.slice(at + quote.length)];

  return h(
    'section',
    { className: 'panel' },
    h('h2', {}, `source · ${requirement.sourceRef ?? requirement.id}`),
    h('pre', {}, body),
  );
}

function reviewBox(artifact, existing) {
  const note = h('textarea', {
    placeholder: 'why? (optional)',
    ariaLabel: 'reason for this verdict (optional)',
  });
  const status = h('span', { className: 'said' });

  const submit = async (verdict) => {
    const res = await fetch('/api/review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ artifactId: artifact.id, verdict, note: note.value }),
    });
    status.textContent = res.ok ? `recorded: ${verdict}` : 'failed';
    status.className = 'said verdict-' + verdict;
    note.value = '';
  };

  const prior = existing.map((r) =>
    h(
      'div',
      { className: 'said' },
      h('span', { className: 'verdict-' + r.content.verdict }, r.content.verdict),
      ` — ${r.content.note || 'no note'} (${ago(r.createdAt)})`,
    ),
  );

  return h(
    'section',
    { className: 'panel' },
    h('h2', {}, 'is this output any good?'),
    ...prior,
    h(
      'div',
      { className: 'review' },
      note,
      h('button', { className: 'good', textContent: '👍 good', onclick: () => submit('good') }),
      h('button', { className: 'bad', textContent: '👎 bad', onclick: () => submit('bad') }),
      status,
    ),
  );
}

/**
 * Withdraw this artifact, or — on a retraction — undo it. A name and a reason are both required;
 * the server refuses either blank. The name is whatever is typed: the Inspector has no login.
 */
function retractBox(a, withdrawn) {
  if (withdrawn) {
    return h(
      'section',
      { className: 'panel' },
      h('h2', {}, 'withdrawn'),
      h('p', { className: 'flag verdict-bad' }, `⊘ withdrawn by ${withdrawn.by} on ${ago(withdrawn.at)}`),
      h('p', {}, `Reason: ${withdrawn.reason}`),
      h('p', {}, 'To put it back, undo ', h('a', { href: `#/a/${withdrawn.retractionId}`, textContent: 'the retraction' }), '.'),
    );
  }
  if (NOT_RETRACTABLE[a.type]) return null;

  const undo = a.type === 'retraction';
  const by = h('input', { placeholder: 'your name', ariaLabel: 'your name' });
  const reason = h('textarea', {
    placeholder: undo ? 'why put it back? (required)' : 'why was this a mistake? (required)',
    ariaLabel: 'reason (required)',
  });
  const status = h('span', { className: 'said' });
  const submit = async () => {
    const res = await fetch('/api/retract', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ artifactId: a.id, by: by.value, reason: reason.value }),
    });
    if (res.ok) return route();
    status.textContent = (await res.json()).error ?? 'failed';
    status.className = 'said verdict-bad';
  };
  return h(
    'section',
    { className: 'panel' },
    h('h2', {}, undo ? 'undo this retraction' : 'recorded by mistake?'),
    h('p', { className: 'said' }, undo
      ? 'Puts the withdrawn artifact back in force. This is recorded too.'
      : 'Withdraws it from every current view. Nothing is deleted; your name and reason are recorded.'),
    h('div', { className: 'retract' }, by, reason, h('button', { textContent: undo ? 'Undo retraction' : 'Retract', onclick: submit }), status),
  );
}

async function detailView(id) {
  const chain = await get('/api/chain/' + encodeURIComponent(id));
  if (chain.error) return view.replaceChildren(h('p', { className: 'empty' }, chain.error));

  const a = chain.root;
  const byId = new Map(chain.nodes.map((n) => [n.id, n]));
  crumbs.replaceChildren(
    h('a', { href: '#/', textContent: 'all' }),
    ' / ',
    a.type,
    ' / ',
    h('a', { href: `#/c/${a.id}`, textContent: 'view chain →' }),
  );

  const reviews = chain.nodes.filter(
    (n) =>
      n.type === 'review' &&
      chain.edges.some((e) => e.fromArtifactId === n.id && e.toArtifactId === a.id),
  );
  const requirement = chain.edges
    .filter((e) => e.fromArtifactId === a.id)
    .map((e) => byId.get(e.toArtifactId))
    .find((n) => n?.type === 'requirement');

  // The override is the one thing in a verdict a human must not miss, so it gets a callout
  // rather than a line in the JSON dump below.
  const override =
    a.type === 'verdict' && a.content?.override
      ? h(
          'section',
          { className: 'panel' },
          h('h2', {}, 'override'),
          h('p', { className: 'flag verdict-bad' }, '⚠ shipped over unresolved findings'),
          h('p', {}, String(a.content.override.reason ?? '')),
        )
      : null;

  const content = h(
    'section',
    { className: 'panel' },
    h('h2', {}, `${a.type}${a.sourceRef ? ' · ' + a.sourceRef : ''}`),
    h('pre', {}, JSON.stringify(a.content, null, 2)),
  );

  view.replaceChildren(
    h(
      'div',
      { className: 'cols' },
      override,
      a.type === 'finding' && requirement ? sourcePanel(a, requirement) : null,
      content,
      provenancePanel(a),
    ),
    a.provenance.producer === 'ai' ? reviewBox(a, reviews) : '',
    retractBox(a, chain.retracted?.[a.id]),
  );
}

// --------------------------------------------------------------- chain view

async function chainView(id) {
  const chain = await get('/api/chain/' + encodeURIComponent(id));
  if (chain.error) return view.replaceChildren(h('p', { className: 'empty' }, chain.error));

  crumbs.replaceChildren(
    h('a', { href: '#/', textContent: 'all' }),
    ' / chain of ',
    h('a', { href: `#/a/${chain.root.id}`, textContent: chain.root.id }),
  );

  // Reviews are metadata about the spine, not part of it.
  const nodes = chain.nodes.filter((n) => n.type !== 'review');
  const ids = new Set(nodes.map((n) => n.id));
  const edges = chain.edges.filter((e) => ids.has(e.fromArtifactId) && ids.has(e.toArtifactId));

  // ponytail: columns come from the fixed lifecycle order, which is what this schema
  // models. Swap for longest-path layering if artifacts ever skip stages.
  const lanes = TYPES.map((type) => ({ type, items: nodes.filter((n) => n.type === type) })).filter(
    (l) => l.items.length,
  );

  const cards = new Map();
  const lanesEl = h(
    'div',
    { className: 'lanes' },
    lanes.map((lane) =>
      h(
        'div',
        { className: 'lane' },
        h('h3', {}, lane.type.replace('_', ' ')),
        lane.items.map((n) => {
          const withdrawn = chain.retracted?.[n.id];
          // A withdrawn answer resolves nothing, so its question shows as unresolved again.
          const unresolved =
            n.type === 'finding' &&
            !edges.some((e) => e.toArtifactId === n.id && e.relation === 'supersedes' && !chain.retracted?.[e.fromArtifactId]);
          // An answer produced by AI is marked in the graph, not just in its detail panel:
          // an agent resolving its own audit finding should be visible at a glance.
          const aiAnswer = n.type === 'answer' && n.provenance.producer === 'ai';
          const run = n.type === 'test_run' ? runClass(n.content?.status, n.content?.flaky === true) : '';
          const card = h(
            'a',
            {
              className:
                'node' +
                (n.id === chain.root.id ? ' root' : '') +
                (unresolved ? ' unresolved' : '') +
                (aiAnswer ? ' ai-answer' : '') +
                (withdrawn ? ' withdrawn' : '') +
                (run ? ' ' + run : ''),
              href: `#/a/${n.id}`,
            },
            h('span', { className: 'id' }, n.sourceRef ?? n.id),
            h('span', { className: 'summary' }, summarise(n).slice(0, 60)),
            unresolved ? h('span', { className: 'flag' }, '● unresolved') : null,
            // Colour alone (var(--ai), shared with the `verifies` edge) is not a safe way to
            // mark an agent resolving its own finding — this text flag is the actual signal.
            aiAnswer ? h('span', { className: 'flag' }, '● ai-answered') : null,
            withdrawn ? h('span', { className: 'flag' }, `⊘ withdrawn by ${withdrawn.by}`) : null,
            run === 'run-failed' ? h('span', { className: 'flag' }, '● failed') : null,
            run === 'run-flaky' ? h('span', { className: 'flag flag-warn' }, '● flaky') : null,
          );
          cards.set(n.id, card);
          return card;
        }),
      ),
    ),
  );

  const wires = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  wires.id = 'wires';
  const graph = h('div', { id: 'graph' }, wires, lanesEl);

  view.replaceChildren(
    graph,
    h(
      'div',
      { className: 'legend' },
      Object.entries(RELATION_COLOUR).map(([rel, colour]) =>
        h('span', {}, h('i', { style: `background:${colour}` }), rel),
      ),
      h('span', { className: 'verdict-bad' }, '● finding nothing has resolved'),
      h('span', { className: 'producer-ai' }, '● ai-answered — an AI resolved its own finding'),
      h('span', {}, '⊘ withdrawn — retracted by a person, not in force'),
      h('span', { className: 'verdict-bad' }, '● failed run'),
      h('span', { className: 'badge-flaky' }, '● flaky run'),
    ),
  );

  const draw = () => {
    const origin = graph.getBoundingClientRect();
    wires.replaceChildren();
    wires.setAttribute('width', graph.scrollWidth);
    wires.setAttribute('height', graph.scrollHeight);
    for (const e of edges) {
      const from = cards.get(e.fromArtifactId)?.getBoundingClientRect();
      const to = cards.get(e.toArtifactId)?.getBoundingClientRect();
      if (!from || !to) continue;
      // Edges point from newer to older, so they run right-to-left: a verdict is
      // `derived_from` a run, exactly as a commit points at its parent.
      const x1 = from.left - origin.left + graph.scrollLeft;
      const y1 = from.top - origin.top + from.height / 2;
      const x2 = to.right - origin.left + graph.scrollLeft;
      const y2 = to.top - origin.top + to.height / 2;
      const mid = (x1 + x2) / 2;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', RELATION_COLOUR[e.relation] ?? '#565f89');
      path.setAttribute('stroke-width', '1.5');
      path.append(
        Object.assign(document.createElementNS('http://www.w3.org/2000/svg', 'title'), {
          textContent: `${e.fromArtifactId} ${e.relation} ${e.toArtifactId}`,
        }),
      );
      wires.append(path);
    }
  };
  requestAnimationFrame(() => {
    draw();
    // The artifact you asked about is usually the newest, so it sits in the rightmost lane.
    cards.get(chain.root.id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  addEventListener('resize', draw);
}

// --------------------------------------------------------------- audit queue

/** One open question: the rule that fired, the quote in context, and a box to answer it. */
function questionCard(q) {
  const box = h('textarea', {
    placeholder: 'answer…',
    rows: 2,
    ariaLabel: 'answer to this audit question',
  });
  const status = h('span', { className: 'said' });

  const submit = async (answer = box.value) => {
    const res = await fetch('/api/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ findingId: q.findingId, answer }),
    });
    if (res.ok) return route(); // answered questions leave the queue
    status.textContent = (await res.json()).error ?? 'failed';
    status.className = 'said verdict-bad';
  };

  // Show the quote inside its surrounding text, so a mis-quote is as obvious here as in
  // the detail view. Windowed to 40 characters either side to keep cards scannable.
  const text = q.requirement?.text ?? '';
  const at = q.requirement && q.quote ? text.indexOf(q.quote) : -1;
  const context = !q.requirement
    ? h('span', { className: 'flag' }, '⚠ no requirement linked')
    : at === -1
      ? h('span', { className: 'flag' }, q.quote ? `⚠ "${q.quote}" not found in source` : '—')
      : h(
          'span',
          {},
          (at > 40 ? '…' : '') + text.slice(Math.max(0, at - 40), at),
          h('mark', {}, q.quote),
          text.slice(at + q.quote.length, at + q.quote.length + 40),
        );

  return h(
    'div',
    { className: 'q' },
    h(
      'div',
      { className: 'q-top' },
      h('span', { className: 'q-rule' }, q.category ?? '—'),
      h('span', {}, `conf ${q.confidence ?? '—'}`),
      h('a', { className: 'q-src', href: `#/a/${q.findingId}` },
        q.requirement?.sourceRef ?? q.findingId),
    ),
    h('div', { className: 'q-quote' }, context),
    h('div', { className: 'q-ask' }, q.question ?? ''),
    // Accepting sends the suggestion word for word, which the server records as an assumption.
    q.suggestedAnswer
      ? h('div', { className: 'q-suggest' },
          h('span', {}, `Suggested: ${q.suggestedAnswer}`),
          h('button', { textContent: 'Accept suggestion', onclick: () => submit(q.suggestedAnswer) }))
      : null,
    h('div', { className: 'q-answer' },
      box,
      h('button', { className: 'good', textContent: 'Record answer', onclick: () => submit() }),
      status),
  );
}

/** An answered question. Producer and model are shown because that is the only safeguard
    against an agent quietly answering its own audit. */
function answeredCard(a) {
  const p = a.provenance;
  return h(
    'div',
    { className: 'q done' },
    h(
      'div',
      { className: 'q-top' },
      h('span', { className: 'producer-' + p.producer }, p.producer),
      p.model ? h('span', {}, p.model) : null,
      h('a', { className: 'q-src', href: `#/a/${a.id}` }, a.sourceRef ?? a.id),
      h('span', {}, ago(a.createdAt)),
    ),
    // Truncated like the list view's row (.slice(0, 90)): this card is a queue row, not a
    // detail panel — the full answer is one click away at #/a/<id>, same as any other artifact.
    h('div', { className: 'q-ask' }, summarise(a).slice(0, 90)),
  );
}

async function auditView(show) {
  const showing = show === 'answered' ? 'answered' : 'open';
  const filters = h(
    'div',
    { className: 'filters' },
    ['open', 'answered'].map((f) =>
      h('button', {
        textContent: f,
        ariaPressed: String(showing === f),
        onclick: () => (location.hash = `#/audit?show=${f}`),
      }),
    ),
  );

  if (showing === 'answered') {
    const { artifacts } = await get('/api/artifacts?type=answer');
    crumbs.replaceChildren(`${artifacts.length} answered`);
    return view.replaceChildren(
      filters,
      artifacts.length
        ? h('div', { className: 'queue' }, artifacts.map(answeredCard))
        : h('p', { className: 'empty' }, 'Nothing answered yet.'),
    );
  }

  const { open } = await get('/api/open');
  crumbs.replaceChildren(`${open.length} question${open.length === 1 ? '' : 's'} open`);
  view.replaceChildren(
    filters,
    open.length
      ? h('div', { className: 'queue' }, open.map(questionCard))
      : h('p', { className: 'empty' }, 'Nothing to answer.'),
  );
}

// ------------------------------------------------------------------ routing

// ---------------------------------------------------------------- readiness view

/**
 * Where each requirement stands, worst first — the gate's view of the store, before anyone
 * runs the gate. Optionally narrowed to the refs a change touches. Decides nothing itself.
 */
async function readinessView(changed) {
  const box = h('input', {
    value: changed ?? '',
    placeholder: 'refs a change touches, e.g. PROJ-42, src/refunds.ts — empty for all',
    ariaLabel: 'changed refs',
    size: 60,
  });
  const apply = () => (location.hash = box.value.trim() ? `#/readiness?changed=${encodeURIComponent(box.value.trim())}` : '#/readiness');
  box.onkeydown = (e) => e.key === 'Enter' && apply();
  const bar = h('div', { className: 'filters' }, box, h('button', { textContent: 'show', onclick: apply }));

  const { rows } = await get('/api/readiness' + (changed ? `?changed=${encodeURIComponent(changed)}` : ''));
  const count = (s) => rows.filter((r) => r.status === s).length;
  crumbs.replaceChildren(`${count('blocked')} blocked · ${count('unknown')} not shown to work · ${count('warning')} need attention · ${count('clear')} clear`);
  if (!rows.length) return view.replaceChildren(bar, h('p', { className: 'empty' }, 'No requirements match.'));

  const notes = (r) =>
    [
      r.open && `${r.open} open question${r.open === 1 ? '' : 's'}`,
      r.failing && `${r.failing} failing`,
      r.flaky && `${r.flaky} flaky`,
      r.suspect && 'edited since audit',
      r.untested && 'no tests',
      r.incomplete && `${r.incomplete} not run, skipped or unreadable`,
      r.assumptions && `${r.assumptions} assumption${r.assumptions === 1 ? '' : 's'}`,
    ].filter(Boolean).join(' · ');
  view.replaceChildren(
    bar,
    h('table', {},
      h('thead', {}, h('tr', {}, ['requirement', 'status', 'tests', 'answered', 'notes'].map((c) => h('th', {}, c)))),
      h('tbody', {}, rows.map((r) =>
        h('tr', {},
          h('td', {}, h('a', { href: `#/c/${r.requirementId}`, textContent: r.sourceRef ?? r.requirementId })),
          h('td', { className: `ready-${r.status}` }, r.status),
          h('td', {}, String(r.tests)),
          h('td', {}, String(r.answered)),
          h('td', {}, notes(r)),
        ),
      )),
    ),
  );
}

// ---------------------------------------------------------------- runs view

/** Every recorded test run, newest first: which test, which ticket, and did it fail. */
async function runsView(show) {
  const showing = show === 'failed' || show === 'flaky' ? show : 'all';
  const filters = h(
    'div',
    { className: 'filters' },
    ['all', 'failed', 'flaky'].map((f) =>
      h('button', {
        textContent: f,
        ariaPressed: String(showing === f),
        onclick: () => (location.hash = f === 'all' ? '#/runs' : `#/runs?show=${f}`),
      }),
    ),
  );

  const { rows: all } = await get('/api/runs');
  const failed = all.filter((r) => FAILED.has(r.status));
  const flaky = all.filter((r) => r.flaky);
  crumbs.replaceChildren(`${all.length} run${all.length === 1 ? '' : 's'} · ${failed.length} failed · ${flaky.length} flaky`);
  if (!all.length) {
    return view.replaceChildren(filters, h('p', { className: 'empty' }, 'No test runs yet. Record some with qa-spine ingest-junit.'));
  }

  const rows = { all, failed, flaky }[showing];
  view.replaceChildren(
    filters,
    h('table', {},
      h('thead', {}, h('tr', {}, ['test', 'ticket', 'status', 'release', 'time', 'message'].map((c) => h('th', {}, c)))),
      h('tbody', {}, rows.map((r) =>
        h('tr', { className: runClass(r.status, r.flaky) },
          h('td', {}, h('a', { href: `#/c/${r.runId}`, textContent: r.test })),
          h('td', {}, r.tickets.length
            ? r.tickets.flatMap((t, i) => [i ? ', ' : null, h('a', { href: `#/c/${t.requirementId}`, textContent: t.ref })])
            : '—'),
          // Colour is not the only signal: the status word and the flaky badge are text.
          h('td', { className: 'status' }, r.status.toUpperCase(), r.flaky ? h('span', { className: 'badge-flaky' }, '⚑ flaky') : null),
          h('td', {}, r.release, r.commit ? h('span', { className: 'dim' }, ` ${r.commit.slice(0, 7)}`) : null),
          h('td', r.durationSec != null ? { title: `${r.durationSec}s` } : {}, ago(r.recordedAt)),
          h('td', { title: r.message }, r.message.length > 120 ? r.message.slice(0, 119) + '…' : r.message),
        ),
      )),
    ),
  );
}

function route() {
  const query = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const [, path, id] = location.hash.match(/^#\/(a|c)\/(.+)$/) ?? [];
  if (path === 'a') return detailView(decodeURIComponent(id));
  if (path === 'c') return chainView(decodeURIComponent(id));
  if (location.hash.startsWith('#/audit')) return auditView(query.get('show'));
  if (location.hash.startsWith('#/readiness')) return readinessView(query.get('changed'));
  if (location.hash.startsWith('#/runs')) return runsView(query.get('show'));
  return listView(query.get('type'), query.get('retracted') === '1');
}

// Cross-fade view swaps with the native View Transitions API. route() is async for the
// detail and chain views, so the old view holds until the fetch resolves and then fades.
const still = matchMedia('(prefers-reduced-motion: reduce)');
// A link with ?release= opens the Release page, for the release manager; the engineer views
// stay one "Evidence" click away. Without it, the Inspector is what it always was.
const releaseParams = new URLSearchParams(location.search);
if (releaseParams.get('release')) {
  import('./release.js').then((m) => m.mount(view, releaseParams));
} else {
  addEventListener('hashchange', () =>
    document.startViewTransition && !still.matches ? document.startViewTransition(route) : route(),
  );
  route();
}
