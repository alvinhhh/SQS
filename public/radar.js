import { afterSave, authorAvatar, authorLabel, button, confirming, element, field, flair, issueLine, pageLink, requestJSON, sending, showMessage, showRetry, submitButton, wireChrome } from './catalog-client.js';

const byId = (id) => document.getElementById(id);
const PROFILE_URL = /^\/profile#[0-9a-f]{64}$/;
const MAX_NOW_TEXT = 160;
const MAX_CITY = 80;
const MAX_TRIP_NOTE = 200;
const MAX_TRIPS = 8;

const VIEWS = ['now', 'cities', 'trips', 'me'];
// Local: where SQS members are right now, and where they're headed. Served at /local (and /radar).
const VIEW_TITLES = {
  now: 'Local',
  cities: 'Cities · Local',
  trips: 'Trips · Local',
  me: 'My Now & Trips · Local',
};

let data = null;        // latest /api/radar payload
let view = 'now';       // current hash view: 'now' | 'cities' | 'trips' | 'me'
let filterCity = '';    // canonical cityKey filter
let filterQuery = '';   // search string
let filterMeet = false; // open to meet toggle
let loading = null;     // active AbortController
let shown = null;       // request guard token
let prefillIntroCity = false;
const CITY_DISMISS_KEY = 'sqs-city-suggestion-dismissed';
let citySuggestionDismissed = (() => {
  try { return sessionStorage.getItem(CITY_DISMISS_KEY) === '1'; } catch { return false; }
})();

const notice = (message = '') => showMessage(byId('notice'), message);

// ---------- date & text helpers ----------

const shortDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const shortStamp = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const fullStamp = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function parseIsoDay(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function formatDayRange(startDay, endDay) {
  const start = parseIsoDay(startDay);
  const end = parseIsoDay(endDay);
  if (!start || !end) return startDay && endDay ? `${startDay} – ${endDay}` : startDay || endDay || '';
  const nowYear = new Date().getUTCFullYear();
  const showYear = start.getUTCFullYear() !== nowYear || end.getUTCFullYear() !== nowYear;
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const sameMonth = sameYear && start.getUTCMonth() === end.getUTCMonth();
  if (sameMonth && start.getUTCDate() === end.getUTCDate()) return (showYear ? fullDay : shortDay).format(start);
  if (sameMonth) return `${shortDay.format(start)}–${end.getUTCDate()}${showYear ? ', ' + end.getUTCFullYear() : ''}`;
  if (sameYear) return `${shortDay.format(start)} – ${shortDay.format(end)}${showYear ? ', ' + end.getUTCFullYear() : ''}`;
  return `${fullDay.format(start)} – ${fullDay.format(end)}`;
}

function relativeTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin === 1 ? '1m ago' : diffMin + 'm ago';
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr === 1 ? '1h ago' : diffHr + 'h ago';
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'yesterday';
  if (diffDay < 30) return diffDay + 'd ago';
  const when = new Date(ms);
  return (when.getFullYear() === new Date().getFullYear() ? shortStamp : fullStamp).format(when);
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const hasFilters = () => Boolean(filterCity || filterQuery || filterMeet);

function safeProfileLink(name, url, className = '') {
  const label = name || 'A member';
  if (typeof url === 'string' && PROFILE_URL.test(url)) return pageLink(label, url, className);
  return element('span', className, label);
}

function viewFromHash() {
  const raw = location.hash.slice(1);
  if (raw === 'cities' || raw === 'trips' || raw === 'me') return raw;
  return 'now';
}

function goToView(nextView) {
  if (nextView === 'now') {
    if (location.hash) history.pushState(null, '', location.pathname);
    applyView('now');
    return;
  }
  const target = '#' + nextView;
  if (location.hash === target) { applyView(nextView); return; }
  location.hash = target;
}

function setCityFilter(cityKey) {
  filterCity = filterCity === cityKey ? '' : cityKey;
  if (view === 'me') goToView('cities');
  refresh();
}

function clearAllFilters() {
  filterCity = '';
  filterQuery = '';
  filterMeet = false;
  byId('q').value = '';
  refresh();
}

// ---------- header, tabs, filters, banners ----------

function paintChrome() {
  const onlyYou = byId('only-you');
  if (data && data.onlyYou) {
    onlyYou.replaceChildren('Your page is set to “Only you”, so other members cannot see your Now status or trips. ');
    if (data.mine && PROFILE_URL.test(data.mine.profileUrl || '')) {
      onlyYou.append(pageLink('Change visibility on your page', data.mine.profileUrl));
    }
    onlyYou.hidden = false;
  } else {
    onlyYou.hidden = true;
    onlyYou.replaceChildren();
  }

  const nowCount = data ? data.nowItems.length : 0;
  const cityCount = data ? data.cities.length : 0;
  const tripCount = data ? data.trips.length : 0;
  byId('tab-now').textContent = data ? `Now (${nowCount})` : 'Now';
  byId('tab-cities').textContent = data ? `Cities (${cityCount})` : 'Cities';
  byId('tab-trips').textContent = data ? `Trips (${tripCount})` : 'Trips';
  byId('tab-me').hidden = !(data && data.mine);

  for (const name of VIEWS) {
    const tab = byId('tab-' + name);
    if (name === view) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }

  document.title = (VIEW_TITLES[view] || 'Local') + ' · SQS Catalog';
  byId('controls').hidden = !data || view === 'me';

  const meetToggle = byId('meet-toggle');
  meetToggle.setAttribute('aria-pressed', String(filterMeet));
  byId('clear-filters').hidden = !hasFilters();

  paintCityPills();
}

function paintCityPills() {
  const host = byId('city-pills');
  const summary = (data && data.citySummary) || [];
  if (!summary.length || view === 'me') {
    host.hidden = true;
    host.replaceChildren();
    return;
  }

  const top = summary.slice(0, 12);
  if (filterCity && !top.some((item) => item.cityKey === filterCity)) {
    const selected = summary.find((item) => item.cityKey === filterCity);
    if (selected) top.push(selected);
  }

  const nodes = [];
  const allBtn = button('All cities', () => {
    if (!filterCity) return;
    filterCity = '';
    refresh();
  }, 'city-pill');
  allBtn.setAttribute('aria-pressed', String(!filterCity));
  nodes.push(allBtn);

  for (const item of top) {
    const pill = button(item.city, () => setCityFilter(item.cityKey), 'city-pill');
    pill.setAttribute('aria-pressed', String(filterCity === item.cityKey));
    pill.append(element('sup', '', String(item.totalCount)));
    nodes.push(pill);
  }

  host.replaceChildren(...nodes);
  host.hidden = false;
}

// ---------- overlaps callout ----------

function peerChip(peer, metaText) {
  const chip = element('span', 'peer-chip');
  chip.append(authorLabel(peer, safeProfileLink(peer.author, peer.profileUrl)));
  if (metaText) chip.append(element('span', 'meta-note', metaText));
  return chip;
}

function paintOverlaps() {
  const host = byId('overlaps');
  const overlaps = (data && data.overlaps) || [];
  if (!overlaps.length || view === 'me') {
    host.hidden = true;
    host.replaceChildren();
    return;
  }

  const head = element('div', 'overlaps-head');
  head.append(element('span', 'overlaps-title', 'Your overlaps'));

  const list = element('ul', 'overlap-list');
  for (const overlap of overlaps) {
    const item = element('li', 'overlap-item');
    const top = element('div', 'overlap-top');
    const parts = [];
    let lead = '';
    if (overlap.kind === 'home') {
      if (overlap.residentCount) parts.push(plural(overlap.residentCount, 'resident', 'residents'));
      if (overlap.visitorCount) parts.push(`${overlap.visitorCount} visiting soon`);
      lead = `In ${overlap.city}: ${parts.join(' · ')}`;
    } else {
      if (overlap.residentCount) parts.push(`${overlap.residentCount} local`);
      if (overlap.travelerCount) parts.push(`${overlap.travelerCount} overlapping ${overlap.travelerCount === 1 ? 'traveler' : 'travelers'}`);
      lead = `Your ${overlap.city} trip (${formatDayRange(overlap.startDay, overlap.endDay)}): ${parts.join(' · ')}`;
    }
    top.append(element('p', 'overlap-summary', lead));

    const active = filterCity === overlap.cityKey;
    const filterBtn = button(active ? `Showing ${overlap.city} (clear)` : `Filter by ${overlap.city}`, () => setCityFilter(overlap.cityKey), 'inline-btn overlap-filter');
    top.append(filterBtn);
    item.append(top);

    const chips = element('div', 'peer-chips');
    const allChips = [];
    for (const resident of overlap.residents || []) {
      const note = resident.openToMeet ? 'open to meet' : overlap.kind === 'trip' ? 'local' : '';
      allChips.push(peerChip(resident, note));
    }
    for (const visitor of overlap.visitors || []) {
      allChips.push(peerChip(visitor, formatDayRange(visitor.startDay, visitor.endDay)));
    }
    for (const traveler of overlap.travelers || []) {
      allChips.push(peerChip(traveler, formatDayRange(traveler.overlapStart, traveler.overlapEnd)));
    }
    const maxShown = 10;
    for (const chip of allChips.slice(0, maxShown)) chips.append(chip);
    if (allChips.length > maxShown) {
      chips.append(element('span', 'peer-chip', `+${allChips.length - maxShown} more`));
    }
    if (chips.childNodes.length) item.append(chips);
    list.append(item);
  }

  host.replaceChildren(head, list);
  host.hidden = false;
}

// ---------- empty state helper ----------

function fillEmpty(node, filteredMessage, unfilteredMessage, ctaText) {
  node.replaceChildren();
  if (hasFilters()) {
    node.append(filteredMessage, ' ', button('Clear filters', clearAllFilters, 'inline-btn'));
  } else {
    node.append(unfilteredMessage);
    if (data && data.mine && ctaText) {
      node.append(' ', pageLink(ctaText, '#me'));
    }
  }
}

// ---------- view: Live Now (#) ----------

function nowRow(item) {
  const row = element('li', 'entry row');

  const side = element('div', 'side');
  if (item.you) side.append(element('span', 'you', 'You'));
  side.append(authorAvatar(item, 'large'));
  const heading = element('h2');
  heading.append(safeProfileLink(item.author, item.profileUrl));
  side.append(heading);
  const role = flair(item);
  if (role) side.append(role);

  const facts = element('div', 'facts');
  if (item.authorDiscord) facts.append(element('span', 'handle', '@' + item.authorDiscord));
  if (item.updated) {
    const stamp = element('span', '', 'Updated ' + relativeTime(item.updated));
    stamp.title = new Date(item.updated).toLocaleString();
    facts.append(stamp);
  }
  if (facts.childNodes.length) side.append(facts);

  const subjects = (item.subjects || []).slice(0, 4);
  if (subjects.length) {
    const tags = element('div', 'tags');
    for (const subject of subjects) tags.append(element('span', '', subject));
    side.append(tags);
  }

  const main = element('div', 'main');
  if (item.city || item.openToMeet || item.nextTrip) {
    const badges = element('div', 'badges');
    if (item.city) {
      const cityBtn = button(item.city, () => setCityFilter(item.cityKey), 'city-tag');
      cityBtn.title = `Filter by ${item.city}`;
      badges.append(cityBtn);
    }
    if (item.openToMeet) badges.append(element('span', 'badge-mark', 'Open to meet'));
    if (item.nextTrip) {
      const tripBtn = button(
        `Next trip: ${item.nextTrip.city} (${formatDayRange(item.nextTrip.startDay, item.nextTrip.endDay)})`,
        () => setCityFilter(item.nextTrip.cityKey),
        'trip-chip',
      );
      tripBtn.title = `Filter by ${item.nextTrip.city}`;
      badges.append(tripBtn);
    }
    main.append(badges);
  }

  if (item.building) {
    const line = element('p', 'status-line');
    line.append(element('span', 'kicker', 'Building: '), item.building);
    main.append(line);
  }
  if (item.lookingFor) {
    const line = element('p', 'status-line');
    line.append(element('span', 'kicker', 'Looking for: '), item.lookingFor);
    main.append(line);
  }
  if (item.you && data && data.mine) {
    const actions = element('div', 'actions');
    actions.append(pageLink('Edit mine', '#me'));
    main.append(actions);
  }

  row.append(side, main);
  return row;
}

function paintNow() {
  const list = byId('now-list');
  const items = (data && data.nowItems) || [];
  list.replaceChildren(...items.map(nowRow));
  const empty = byId('now-empty');
  empty.hidden = items.length > 0;
  if (items.length === 0) {
    fillEmpty(byId('now-empty-body'), 'No live statuses match these filters.', 'Nobody has posted a Now status yet.', 'Share what you’re building');
  }
}

// ---------- view: Cities (#cities) ----------

function cityRow(cluster) {
  const row = element('li', 'entry row');

  const side = element('div', 'side');
  side.append(element('h2', '', cluster.city));
  const facts = element('div', 'facts');
  facts.append(
    element('span', '', plural(cluster.residentCount, 'resident', 'residents')),
    element('span', '', `${cluster.travelerCount} visiting`),
    element('span', '', `${cluster.openToMeetCount} open to meet`),
  );
  side.append(facts);

  const actions = element('div', 'actions');
  const filteredHere = filterCity === cluster.cityKey;
  actions.append(button(filteredHere ? 'Show all cities' : `Filter by ${cluster.city}`, () => setCityFilter(cluster.cityKey)));
  side.append(actions);

  const main = element('div', 'main');

  if (cluster.residents.length) {
    const group = element('div', 'cluster-group');
    group.append(element('h3', '', `Residents (${cluster.residents.length})`));
    const list = element('ul', 'cluster-list');
    for (const resident of cluster.residents) {
      const person = element('li', 'cluster-person');
      const head = element('div', 'person-head');
      head.append(authorLabel(resident, safeProfileLink(resident.author, resident.profileUrl, 'who')));
      const residentRole = flair(resident);
      if (residentRole) head.append(residentRole);
      if (resident.authorDiscord) head.append(element('span', 'handle', '@' + resident.authorDiscord));
      if (resident.you) head.append(element('span', 'you', 'You'));
      if (resident.openToMeet) head.append(element('span', 'badge-mark', 'Open to meet'));
      person.append(head);

      if (resident.building) {
        const line = element('p', 'person-note');
        line.append(element('span', 'kicker', 'Building: '), resident.building);
        person.append(line);
      }
      if (resident.lookingFor) {
        const line = element('p', 'person-note');
        line.append(element('span', 'kicker', 'Looking for: '), resident.lookingFor);
        person.append(line);
      }
      list.append(person);
    }
    group.append(list);
    main.append(group);
  }

  if (cluster.travelers.length) {
    const group = element('div', 'cluster-group');
    group.append(element('h3', '', `Visiting (${cluster.travelers.length})`));
    const list = element('ul', 'cluster-list');
    for (const traveler of cluster.travelers) {
      const person = element('li', 'cluster-person');
      const head = element('div', 'person-head');
      head.append(authorLabel(traveler, safeProfileLink(traveler.author, traveler.profileUrl, 'who')));
      const travelerRole = flair(traveler);
      if (travelerRole) head.append(travelerRole);
      if (traveler.authorDiscord) head.append(element('span', 'handle', '@' + traveler.authorDiscord));
      head.append(element('span', 'dates', formatDayRange(traveler.startDay, traveler.endDay)));
      if (data && data.today && traveler.startDay <= data.today && traveler.endDay >= data.today) {
        head.append(element('span', 'badge-mark', 'In town now'));
      }
      if (traveler.you) head.append(element('span', 'you', 'You'));
      person.append(head);

      if (traveler.note) person.append(element('p', 'person-note', traveler.note));
      list.append(person);
    }
    group.append(list);
    main.append(group);
  }

  row.append(side, main);
  return row;
}

function paintCities() {
  const list = byId('cities-list');
  const cities = (data && data.cities) || [];
  list.replaceChildren(...cities.map(cityRow));
  const empty = byId('cities-empty');
  empty.hidden = cities.length > 0;
  if (cities.length === 0) {
    fillEmpty(byId('cities-empty-body'), 'No cities match these filters.', 'No cities listed yet. Add your current city or an upcoming trip to start a cluster.', 'Add your city or trip');
  }
}

// ---------- view: Trips (#trips) ----------

function tripRow(trip) {
  const row = element('li', 'entry row');

  const side = element('div', 'side');
  if (trip.active) side.append(element('span', 'you', 'In town now'));
  side.append(element('div', 'trip-dates', formatDayRange(trip.startDay, trip.endDay)));

  const main = element('div', 'main');
  const heading = element('h2');
  const cityBtn = button(trip.city, () => setCityFilter(trip.cityKey), 'inline-btn');
  cityBtn.title = `Filter by ${trip.city}`;
  heading.append(cityBtn);
  main.append(heading);

  const by = element('p', 'by');
  by.append(authorLabel(trip, safeProfileLink(trip.author, trip.profileUrl, 'who')));
  const role = flair(trip);
  if (role) by.append(role);
  if (trip.authorDiscord) by.append(element('span', 'handle', '@' + trip.authorDiscord));
  if (trip.you) by.append(element('span', 'you', 'You'));
  main.append(by);

  if (trip.note) main.append(element('p', 'trip-note', trip.note));

  const subjects = (trip.subjects || []).slice(0, 4);
  if (subjects.length) {
    const tags = element('div', 'tags');
    for (const subject of subjects) tags.append(element('span', '', subject));
    main.append(tags);
  }

  row.append(side, main);
  return row;
}

function paintTrips() {
  const list = byId('trips-list');
  const trips = (data && data.trips) || [];
  list.replaceChildren(...trips.map(tripRow));
  const empty = byId('trips-empty');
  empty.hidden = trips.length > 0;
  if (trips.length === 0) {
    fillEmpty(byId('trips-empty-body'), 'No upcoming trips match these filters.', 'No upcoming trips listed yet.', 'Add a trip');
  }
}

// ---------- view: My Now & Trips editor (#me) ----------

function countedField(form, labelText, control, max) {
  const head = element('div', 'field-head');
  const label = element('label', '', labelText);
  control.id = 'f' + crypto.randomUUID();
  label.htmlFor = control.id;
  control.maxLength = max;
  const counter = element('span', 'char-count');
  const syncCount = () => { counter.textContent = `${control.value.length} / ${max}`; };
  control.addEventListener('input', syncCount);
  head.append(label, counter);
  form.append(head, control);
  return { control, syncCount };
}

function buildStatusSection(current) {
  const section = element('section', 'me-section first row');
  const status = data.myStatus;

  const side = element('div', 'side');
  side.append(
    element('h2', '', 'Now status'),
    element('p', 'quiet', 'Shown on Local and on your page.'),
  );
  if (status && status.updated) {
    const when = element('p', 'quiet', 'Updated ' + relativeTime(status.updated));
    when.title = new Date(status.updated).toLocaleString();
    side.append(when);
  }

  const main = element('div', 'main');
  const form = element('form');

  const buildingField = countedField(form, 'Building right now', element('textarea'), MAX_NOW_TEXT);
  buildingField.control.rows = 2;
  buildingField.control.placeholder = 'What you are working on this week';
  buildingField.control.value = status ? status.building : '';
  buildingField.syncCount();

  const lookingField = countedField(form, 'Looking for', element('textarea'), MAX_NOW_TEXT);
  lookingField.control.rows = 2;
  lookingField.control.placeholder = 'Collaborators, feedback, intros, study partners, coffee…';
  lookingField.control.value = status ? status.lookingFor : '';
  lookingField.syncCount();

  const cityField = countedField(form, 'Current city (opt-in)', element('input'), MAX_CITY);
  cityField.control.type = 'text';
  cityField.control.autocomplete = 'off';
  cityField.control.placeholder = 'e.g. San Francisco, CA or Tokyo';
  const suggestedCity = data.mine?.introLocation || '';
  cityField.control.value = status?.city || (prefillIntroCity ? suggestedCity : '');
  prefillIntroCity = false;
  cityField.syncCount();

  if (suggestedCity && !status?.city) {
    const fill = button('Fill from intro (' + suggestedCity + ')', () => {
      cityField.control.value = suggestedCity;
      cityField.syncCount();
      cityField.control.focus();
    }, 'inline-btn');
    form.append(fill);
  }

  form.append(element('p', 'note', 'Name the region too when a city name is shared (Portland, OR or Portland, ME), so the right people find you. Separate from your Discord introduction location. Leaving this blank keeps you off the city list.'));

  const meetRow = element('label', 'check-row');
  const meetInput = element('input');
  meetInput.type = 'checkbox';
  meetInput.checked = Boolean(status && status.openToMeet);
  const meetLabel = element('span', '', 'Open to IRL coffee / meetups');
  meetRow.append(meetInput, meetLabel);
  // Open to meet stands on its own: no home city needed. With a city, it also marks you on that city.
  const meetHint = element('p', 'note', 'Works with or without a city. Members see it on Local and on your page.');
  form.append(meetRow, meetHint);

  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton('Save status'));
  if (status) {
    actions.append(button('Clear status', async () => {
      const saved = await sending(form, issue, () => requestJSON('/api/me/status', {
        method: 'POST', validate: result => result.memberStatus === null,
        body: { building: '', lookingFor: '', city: '', openToMeet: false, revision: status.revision },
      }), () => shown === current);
      if (!saved) return;
      notice('Status cleared.');
      await afterSave(form, issue, () => refresh(false), 'Status cleared.');
    }));
  }
  form.append(issue, actions);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const cityVal = cityField.control.value.trim();
    const buildingVal = buildingField.control.value.trim();
    const lookingVal = lookingField.control.value.trim();
    const payload = {
      building: buildingVal,
      lookingFor: lookingVal,
      city: cityVal,
      openToMeet: meetInput.checked,
      revision: status ? status.revision : 0,
    };
    const saved = await sending(form, issue, () => requestJSON('/api/me/status', {
      method: 'POST', validate: result => 'memberStatus' in result,
      body: payload,
    }), () => shown === current);
    if (!saved) return;
    const said = saved.memberStatus ? 'Status saved.' : 'Status cleared.';
    notice(said);
    await afterSave(form, issue, () => refresh(false), said);
  });

  main.append(form);
  section.append(side, main);
  return section;
}

function buildTripEditorForm(trip, current, onCancel) {
  const form = element('form');
  const city = field(form, 'City', element('input'));
  city.type = 'text';
  city.required = true;
  city.maxLength = MAX_CITY;
  city.value = trip.city;

  const dates = element('div', 'date-pair');
  const startWrap = element('div');
  const startDay = field(startWrap, 'Start date', element('input'));
  startDay.type = 'date';
  startDay.required = true;
  startDay.value = trip.startDay;

  const endWrap = element('div');
  const endDay = field(endWrap, 'End date', element('input'));
  endDay.type = 'date';
  endDay.required = true;
  endDay.value = trip.endDay;
  endDay.min = startDay.value || '';
  startDay.addEventListener('change', () => {
    endDay.min = startDay.value || '';
    if (endDay.value && startDay.value && endDay.value < startDay.value) endDay.value = startDay.value;
  });

  dates.append(startWrap, endWrap);
  form.append(dates);

  const note = field(form, 'Note (optional)', element('input'));
  note.type = 'text';
  note.maxLength = MAX_TRIP_NOTE;
  note.value = trip.note || '';

  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton('Save trip'), button('Cancel', onCancel));
  form.append(issue, actions);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!city.value.trim() || !startDay.value || !endDay.value) return;
    const saved = await sending(form, issue, () => requestJSON('/api/me/trips/' + trip.id, {
      method: 'PATCH', validate: result => result.trip?.id === trip.id,
      body: {
        city: city.value.trim(),
        startDay: startDay.value,
        endDay: endDay.value,
        note: note.value.trim(),
        revision: trip.revision,
      },
    }), () => shown === current);
    if (!saved) return;
    notice('Trip saved.');
    await afterSave(form, issue, () => refresh(false), 'Trip saved.');
  });

  return form;
}

function myTripItem(trip, current) {
  const item = element('li', 'my-trip');

  function show() {
    const head = element('div', 'my-trip-head');
    head.append(element('strong', '', trip.city), element('span', 'dates', formatDayRange(trip.startDay, trip.endDay)));
    if (data && data.today && trip.startDay <= data.today && trip.endDay >= data.today) {
      head.append(element('span', 'badge-mark', 'In town now'));
    }
    const nodes = [head];
    if (trip.note) nodes.push(element('p', 'trip-note', trip.note));

    const actions = element('div', 'actions');
    actions.append(
      button('Edit', () => {
        const editForm = buildTripEditorForm(trip, current, show);
        item.replaceChildren(editForm);
        editForm.querySelector('input').focus();
      }),
      button('Delete', () => confirming(actions, `Delete your ${trip.city} trip?`, 'Delete trip', async () => {
        await requestJSON('/api/me/trips/' + trip.id, { method: 'DELETE', validate: result => result.ok === true, body: { revision: trip.revision } });
        if (shown !== current) return;
        item.remove();
        notice('Trip deleted.');
        await refresh();
      }, show, () => shown === current)),
    );
    nodes.push(actions);
    item.replaceChildren(...nodes);
  }

  show();
  return item;
}

function pastTripItem(trip, current) {
  const item = element('li', 'my-trip past');
  function show() {
    const head = element('div', 'my-trip-head');
    head.append(element('strong', '', trip.city), element('span', 'dates', formatDayRange(trip.startDay, trip.endDay)));
    const nodes = [head];
    if (trip.note) nodes.push(element('p', 'trip-note', trip.note));
    const actions = element('div', 'actions');
    actions.append(button('Delete', () => confirming(actions, `Delete your past ${trip.city} trip?`, 'Delete trip', async () => {
      await requestJSON('/api/me/trips/' + trip.id, { method: 'DELETE', validate: result => result.ok === true, body: { revision: trip.revision } });
      if (shown !== current) return;
      item.remove();
      notice('Trip deleted.');
      await refresh();
    }, show, () => shown === current)));
    nodes.push(actions);
    item.replaceChildren(...nodes);
  }
  show();
  return item;
}

function buildTripsSection(current) {
  const section = element('section', 'me-section row');
  const myTrips = data.myTrips || [];

  const side = element('div', 'side');
  side.append(
    element('h2', '', 'Upcoming trips'),
    element('p', 'quiet', 'We match your dates with locals and overlapping travelers automatically.'),
    element('p', 'quiet', `${myTrips.length} of ${MAX_TRIPS} trips`),
  );

  const main = element('div', 'main');
  if (myTrips.length) {
    const list = element('ul', 'my-trips');
    for (const trip of myTrips) list.append(myTripItem(trip, current));
    main.append(list);
  }

  // Trips that have ended: never listed to anyone else, but always yours to remove.
  const pastTrips = Array.isArray(data.myPastTrips) ? data.myPastTrips : [];
  if (pastTrips.length) {
    const past = element('div', 'past-trips');
    past.append(element('h3', '', 'Past trips'), element('p', 'quiet', 'No longer shown to anyone. Delete any you would rather not keep.'));
    const list = element('ul', 'my-trips');
    for (const trip of pastTrips) list.append(pastTripItem(trip, current));
    past.append(list);
    main.append(past);
  }

  const addBox = element('div', 'add-trip-box');
  addBox.append(element('h3', '', 'Add trip'));

  if (myTrips.length >= MAX_TRIPS) {
    addBox.append(element('p', 'quiet', `You can list up to ${MAX_TRIPS} upcoming trips at once. Delete one first to add another.`));
  } else {
    const form = element('form');
    // A failed refresh can leave this same form in place. Retry with the same ID until edited.
    let requestId = crypto.randomUUID();
    const bumpRequestId = () => { requestId = crypto.randomUUID(); };

    const city = field(form, 'City', element('input'));
    city.type = 'text';
    city.required = true;
    city.maxLength = MAX_CITY;
    city.autocomplete = 'off';
    city.placeholder = 'e.g. San Francisco, CA or Tokyo';

    const dates = element('div', 'date-pair');
    const startWrap = element('div');
    const startDay = field(startWrap, 'Start date', element('input'));
    startDay.type = 'date';
    startDay.required = true;

    const endWrap = element('div');
    const endDay = field(endWrap, 'End date', element('input'));
    endDay.type = 'date';
    endDay.required = true;
    if (data.today) endDay.min = data.today;

    startDay.addEventListener('change', () => {
      const floor = data.today && startDay.value < data.today ? data.today : startDay.value;
      if (floor) endDay.min = floor;
      if (endDay.value && startDay.value && endDay.value < startDay.value) endDay.value = startDay.value;
    });

    dates.append(startWrap, endWrap);
    form.append(dates);

    const note = field(form, 'Note (optional)', element('input'));
    note.type = 'text';
    note.maxLength = MAX_TRIP_NOTE;
    note.placeholder = 'Conference, visiting campus, free for coffee';

    form.addEventListener('input', bumpRequestId);
    form.addEventListener('change', bumpRequestId);

    const issue = issueLine();
    const actions = element('div', 'actions');
    actions.append(submitButton('Add trip'));
    form.append(element('p', 'note', `Up to ${MAX_TRIPS} upcoming trips. End date must be today or later.`), issue, actions);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!city.value.trim() || !startDay.value || !endDay.value) return;
      const saved = await sending(form, issue, () => requestJSON('/api/me/trips', {
        method: 'POST', validate: result => Number.isSafeInteger(result.trip?.id),
        body: {
          city: city.value.trim(),
          startDay: startDay.value,
          endDay: endDay.value,
          note: note.value.trim(),
          requestId,
        },
      }), () => shown === current);
      if (!saved) return;
      notice('Trip added.');
      await afterSave(form, issue, () => refresh(false), 'Trip added.');
    });

    addBox.append(form);
  }

  main.append(addBox);
  section.append(side, main);
  return section;
}

function paintMe(current) {
  const host = byId('me-view');
  if (!data || !data.mine) {
    const empty = element('p', 'empty-box row');
    const main = element('span', 'main quiet');
    main.append('You need a catalog entry of your own to post a Now status or trips. ', pageLink('Back to Local', '/local'));
    empty.append(element('span', 'side'), main);
    host.replaceChildren(empty);
    return;
  }
  host.replaceChildren(buildStatusSection(current), buildTripsSection(current));
}

// ---------- rendering & routing ----------

function paintView(current) {
  byId('loading').hidden = true;
  paintChrome();
  const host = byId('city-suggestion');
  const city = data.mine?.introLocation;
  const status = data.myStatus;
  host.hidden = !city || Boolean(status?.city) || view === 'me' || citySuggestionDismissed;
  host.replaceChildren();
  if (!host.hidden) {
    const actions = element('div');
    const issue = issueLine();
    const useBtn = button('Use ' + city + ' on Local', async () => {
      const saved = await sending(actions, issue, () => requestJSON('/api/me/status', {
        method: 'POST', validate: result => Boolean(result.memberStatus), body: { cityOnly: true, city, revision: status ? status.revision : 0 },
      }), () => shown === current);
      if (!saved) return;
      notice('City saved.');
      await afterSave(actions, issue, () => refresh(false), 'City saved.');
    }, 'primary');
    const editBtn = button('Edit city', () => {
      prefillIntroCity = true;
      goToView('me');
    });
    const dismissBtn = button('Dismiss', () => {
      citySuggestionDismissed = true;
      try { sessionStorage.setItem(CITY_DISMISS_KEY, '1'); } catch { /* storage optional */ }
      host.hidden = true;
      host.replaceChildren();
    });
    actions.append(useBtn, editBtn, dismissBtn, issue);
    host.append(element('p', '', 'Share your intro city (' + city + ') on Local?'), actions);
  }
  paintOverlaps();
  for (const name of VIEWS) byId(name + '-view').hidden = name !== view;
  if (view === 'now') paintNow();
  else if (view === 'cities') paintCities();
  else if (view === 'trips') paintTrips();
  else if (view === 'me') paintMe(current);
}

// A filter response for the public list must never rebuild a newly opened editor.
let needsRefresh = false;
function applyView(nextView) {
  clearTimeout(typing);
  loading?.abort();
  shown = {};
  view = nextView;
  notice('');
  if (data) paintView(shown);
  if (!data || (needsRefresh && view !== 'me')) refresh();
}

async function refresh(reportError = true) {
  clearTimeout(typing);
  needsRefresh = true;
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  if (!data) {
    for (const name of VIEWS) byId(name + '-view').hidden = true;
    byId('loading').hidden = false;
    byId('loading-text').textContent = 'Loading';
  }

  const query = {};
  if (filterCity) query.city = filterCity;
  if (filterQuery) query.q = filterQuery;
  if (filterMeet) query.meet = '1';

  try {
    const result = await requestJSON('/api/radar', {
      query, signal, validate: result => ['nowItems', 'cities', 'trips'].every(key => Array.isArray(result[key])),
    });
    if (signal.aborted) return true;
    data = result;
    shown = {};
    needsRefresh = false;
    if (byId('notice').querySelector('.retry')) notice('');
    paintView(shown);
    return true;
  } catch (error) {
    if (signal.aborted) return true;
    if (reportError) showRetry(byId(data ? 'notice' : 'loading-text'), error.message, refresh);
    return false;
  }
}

// ---------- wiring ----------

wireChrome(byId('theme'), byId('logout'), notice);

byId('tab-now').addEventListener('click', (event) => {
  event.preventDefault();
  goToView('now');
});

byId('meet-toggle').addEventListener('click', () => {
  filterMeet = !filterMeet;
  refresh();
});

byId('clear-filters').addEventListener('click', clearAllFilters);

let typing = null;
byId('q').addEventListener('input', (event) => {
  const words = event.target.value.trim();
  if (words === filterQuery) return;
  filterQuery = words;
  needsRefresh = true;
  clearTimeout(typing);
  loading?.abort();
  typing = setTimeout(refresh, 250);
});

document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
  if (view === 'me') return;
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
  event.preventDefault();
  byId('q').focus();
});

window.addEventListener('hashchange', () => {
  applyView(viewFromHash());
});

view = viewFromHash();
paintChrome();
refresh();
