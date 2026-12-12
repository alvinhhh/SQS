// Inline just the current page's first GET ahead of the blocking stylesheet.
// Never put searches, directory keys or filter values in asset names or URLs.
const routes = {
  index: (hash, tags) => {
    if (sessionStorage.getItem('sqs-return')) return;
    const values = new URLSearchParams(hash);
    const query = {};
    if (values.get('s')) query.s = values.get('s');
    const sort = values.get('sort');
    if (['new', 'az', 'you'].includes(sort)) query.sort = sort;
    if (tags) query.tags = tags;
    return ['directory', query];
  },
  home: hash => {
    const words = (sessionStorage.getItem('sqs-search') ||
      (hash.startsWith('q=') ? decodeURIComponent(hash.slice(2).replace(/\+/g, ' ')) : '')).trim().slice(0, 80);
    return words.length >= 2 ? ['search', { q: words }]
      : ['home', { scope: ['following', 'saved'].includes(hash) ? hash : 'all' }];
  },
  launches: hash => {
    if (!hash) return ['launches', { sort: 'new', q: '' }];
    if (/^\d{1,16}(?:-comments)?$/.test(hash)) return ['launch', { id: hash.split('-')[0], discussion: 1 }];
  },
  asks: hash => (!hash || hash === 'archive') && ['asks', { state: hash || 'open' }],
  profile: hash => /^[a-f0-9]{64}$/.test(hash) && ['profile', { key: hash }],
  network: hash => !hash && !sessionStorage.getItem('sqs-network-connector') && ['network'],
  sunday: hash => ['sunday', /^\d{4}-\d\d-\d\d$/.test(hash) ? { week: hash } : undefined],
  radar: () => ['radar'],
  organizer: () => ['organizer'],
  guests: () => ['guests'],
};

function startRead(route) {
  if (!route) return;
  const path = '/api/' + route[0];
  const params = new URLSearchParams(route[1]).toString();
  const controller = new AbortController();
  const headers = { 'X-Catalog-Page': '1', 'X-Catalog-Start': '1', 'X-Catalog-Query': params };
  const response = fetch(path, { signal: controller.signal, credentials: 'same-origin', redirect: 'error', headers });
  // The request can fail before the page has installed its own handler.
  response.catch(() => {});
  let resolveNav;
  const navigation = new Promise(resolve => { resolveNav = resolve; });
  document.documentElement.dataset.reading = '';
  const finish = links => {
    delete document.documentElement.dataset.reading;
    resolveNav(links);
  };
  const timer = setTimeout(() => {
    finish(null);
    controller.abort();
    delete globalThis.sqsFirstRead;
  }, 20000);
  globalThis.sqsFirstRead = { path, params, response, controller, timer, navigation, finish };
}

export function firstRead(page, tags = '') {
  if (!Object.hasOwn(routes, page)) throw new Error('Missing initial route.');
  return 'try{(' + startRead.toString() + ')((' + routes[page].toString() + ')(location.hash.slice(1),' + JSON.stringify(tags) + '))}catch{}';
}
