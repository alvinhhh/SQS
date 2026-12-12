import { labelFor, versionOf } from './public-view.js';

// These are the directory's subject labels. Aliases let someone describe the work in
// their own words (for example, building a quadcopter) without naming the subject.
const topics = {
  AI: /\b(?:AI|artificial intelligence|machine learning|deep learning|LLMs?|neural networks?|computer vision|reinforcement learning|coding agents?|agentic (?:AI|systems?|workflows?)|agents?\b[^.!?\n]{0,100}\b(?:retrained|fine[- ]tuned)|retrain(?:ing|ed)? (?:an? |the )?(?:model|agent)s?)\b/i,
  Startups: /\b(?:start-?ups?|entrepreneur\w*|co-?found(?:ed|er)|founder)\b/i,
  Business: /\b(?:business(?:es)?|commercial strategy|go[- ]to[- ]market|sales (?:strategy|operations)|(?:run|running|manage|managing) (?:my own|my|our|a) compan(?:y|ies))\b/i,
  Robotics: /\b(?:robot(?:s|ic\w*)?|mechatronics|drones?|quadcopters?)\b/i,
  Education: /\b(?:education(?:al)?|edtech|tutor(?:s|ing)?|teaching)\b/i,
  Research: /\b(?:research(?:er|ing)?)\b/i,
  Hardware: /\b(?:hardware|electronics|PCB[s]?|microcontrollers?|embedded systems?|FPGA[s]?)\b/i,
  Finance: /\b(?:financ(?:e|ial)|fintech|investing|trading|investment banking)\b/i,
  Healthcare: /\b(?:healthcare|health tech|healthtech|public health|medicine|medical devices?)\b/i,
  'Content Creation': /\b(?:content creat\w+|youtuber\w*|creat(?:e|ing) videos|video editing)\b/i,
  Philosophy: /\bphilosoph\w*\b/i,
  Mathematics: /\b(?:math(?:s|ematics)?|algebra|calculus|number theory)\b/i,
  Gaming: /\b(?:gaming|video games?|esports|game dev\w*|(?:build(?:ing)?|making|developing) (?:a |an |my |the )?(?:video )?game|game (?:that )?I(?:['’]ve| am|['’]m) (?:been )?working on)\b/i,
  Music: /\b(?:music(?:al|ian)?|piano|guitar|violin|songwriting)\b/i,
  Engineering: /\b(?:(?:mechanical|civil|chemical|electrical|biomedical) engineering|engineering club)\b/i,
  Marketing: /\b(?:marketing|advertising|brand strategy)\b/i,
  Neuroscience: /\b(?:neuroscience|neurotech\w*|brain.computer interfaces?)\b/i,
  Biotech: /\b(?:biotech\w*|synthetic biology|bioengineering|genomics)\b/i,
  Cybersecurity: /\b(?:cyber[ -]?security|infosec|cryptography)\b/i,
  Psychology: /\bpsycholog\w*\b/i,
  Community: /\b(?:community building|build(?:ing)? communities|community organiz\w*)\b/i,
  Writing: /\b(?:creative writing|poetry|journalism|fiction writing|short stories)\b/i,
  Film: /\b(?:film(?:making|s)?|cinema\w*)\b/i,
  Design: /\b(?:(?:graphic|industrial|product|user experience|visual|UX|UI) design|designer|Figma)\b/i,
  Apps: /\b(?:(?:mobile|web|iOS|Android) apps?|app develop\w*|(?:build|building|develop|developing) (?:an? |some )?apps?|mobile development|iOS development|Android development|app challenge)\b/i,
  Physics: /\b(?:physics|astrophysics|thermodynamics)\b/i,
  Databases: /\b(?:databases?|database engines?|SQL|PostgreSQL|SQLite)\b/i,
  'Data Science': /\b(?:data science|data analysis|data analytics|data scientist)\b/i,
  Art: /\b(?:drawing|painting|illustration|visual arts?|digital art|sculpt(?:ure|ing))\b/i,
  'Software Engineering': /\b(?:software(?: engineering| engineer| development| developer)?|programming|coding|computer science|open.source (?:project|development))\b/i,
  Politics: /\b(?:politics|political science|public policy)\b/i,
  'Quantum Computing': /\b(?:quantum comput\w*|qubits?)\b/i,
  'Web Development': /\b(?:web (?:dev\w*|design)|full.stack|front.end|back.end|websites?|ReactJS)\b/i,
  Manufacturing: /\b(?:manufactur\w*|machining|CNC|3D print\w*)\b/i,
  'Competitive Programming': /\b(?:competitive programming|USACO|Codeforces)\b/i,
  Economics: /\b(?:economics|econometrics)\b/i,
  Energy: /\b(?:renewable energy|energy storage|clean energy|solar power|batter(?:y|ies))\b/i,
  'E-commerce': /\b(?:e.?commerce|online retail)\b/i,
  Aerospace: /\b(?:aerospace|aviation|rocketry|satellites?|spaceflight)\b/i,
  Chemistry: /\b(?:chemistry|electrochemistry|chemist)\b/i,
  Linguistics: /\blinguist\w*\b/i,
  History: /\b(?:studying history|history buff|historian|world history)\b/i,
  Astronomy: /\b(?:astronomy|astronomer|stargazing)\b/i,
  Accessibility: /\b(?:accessibility|assistive tech\w*)\b/i,
  Sports: /\b(?:sports|bouldering|rock climbing|basketball|badminton|soccer|tennis|volleyball|swimming|martial arts)\b/i,
  Environment: /\b(?:environmental\w*|sustainability|climate tech|conservation)\b/i,
  'Social Impact': /\b(?:social impact|nonprofit|non-profit|social enterprise)\b/i,
};

export const MAX_SUBJECTS = 4;
export const subjectNames = Object.keys(topics);
export const subjectVersion = versionOf(JSON.stringify(subjectNames));

const knownTopics = Object.entries(topics).map(([name, words]) => ({
  name, words, literal: new RegExp('\\b' + name + '\\b', 'i'),
}));

const factsLabel = (text, label) => text.match(new RegExp('(?:^|\\n)\\s*(?:[-•]\\s*)?(?:' + label + ')\\s*:\\s*([^\\n]+)', 'i'))?.[1]?.trim();
function unambiguous(values) {
  return new Set(values).size === 1 ? values[0] : null;
}

function firstName(text) {
  const labelled = factsLabel(text, 'first name|name');
  const explicit = labelled || /\b(?:my (?:first )?name(?: is|['’]?s)|call me(?!\s+(?:at|on|anytime)\b)|i go by)\s+([^\s,!.?;]+)/i.exec(text)?.[1];
  if (explicit) return explicit.match(/^[\p{L}][\p{L}\p{M}'’-]{0,39}/u)?.[0] || null;

  // "I'm studying ..." and "I'm From ..." aren't introductions by name. For this
  // ambiguous form accept a name at the opening, with a name-like ending.
  const start = text.slice(0,600);
  const match = /\b(?:I['’]?m|I am|this is)\s+([\p{L}][\p{L}\p{M}'’-]{0,39})(?=\s*(?:$|[,!.;:(\n]|\band\b|\bfrom\b|\bhere\b)|\s+\p{Lu}[\p{L}'’-]+[,!.])/iu.exec(start);
  if (!match) {
    const here = start.match(/^(?:(?:hi|hey|hello)(?: everyone| all)?[!, ]+)?(\p{Lu}[\p{L}\p{M}'’-]{0,39}) here\b/u);
    return here?.[1] || null;
  }
  const name = match[1];
  const namedOpening = name && (/^\p{Lu}/u.test(name) || /^(?:,|[-–—] ?\d| from | and I|[!.] ?(?:I |i ))/i.test(start.slice(match.index + match[0].length)));
  if (namedOpening && !/^(?:a|an|the|from|in|at|based|currently|really|very|still|working|building|studying|interested|excited|looking|into|new|here|also|not|now|just|super|passionate|learning|doing|running|cofounder|founder|CEO|CTO|AI)$/i.test(name)) return name;
  return null;
}

function ageOf(text, name) {
  const ages = [];
  const labelled = factsLabel(text, 'age');
  if (labelled && /^\d{1,2}(?:\s*(?:y\/?o|years? old))?[.!]?$/i.test(labelled)) ages.push(parseInt(labelled, 10));
  for (const m of text.matchAll(/\b(?:i['’]?m|i am|my age is)\s+(?:(?:currently|a|an)\s+)*(\d{1,2})(?=(?:[- ]*(?:years?[- ]old|yrs?[- ]old|y\/?o|yo)\b)|\s*(?:[,!.;\n)]|$|(?:and|from|based)\b))/gi)) ages.push(+m[1]);
  const opening = text.slice(0,650);
  if (name) {
    // Name tokens have been restricted to letters, apostrophes and hyphens above.
    const afterName = opening.match(new RegExp('(?<![\\p{L}\\p{M}])' + name + '(?![\\p{L}\\p{M}])', 'iu'));
    if (afterName) {
      const tail = opening.slice(afterName.index + afterName[0].length);
      const signature = tail.replace(/^\s+[\p{L}][\p{L}'’-]{0,39}(?=,\s*(?:a\s+)?\d)/u, '');
      const explicitlyAged = signature.match(/^[\s,!.（(–—-]+(?:(?:also|currently|a|an|aged?)\s+)*(\d{1,2})[ -]*(?:years?[- ]old|yrs?[- ]old|y\.?\/?o\.?|\/o)(?![\p{L}])/iu);
      const bare = signature.match(/^[\s,!.（(–—-]+(?:(?:also|currently|aged?)\s+)?(\d{1,2})(?=\s*(?:[,)!;.\n]|$|(?:from|based|and|as of|today)\b))/iu);
      const years = explicitlyAged || bare;
      if (years) ages.push(+years[1]);
    }
  }
  const turned = text.match(/\bI (?:just |recently )?turned (\d{1,2})(?=[,.!;\s]|$)/i);
  if (turned && !/\b(?:in |back in )\d{4}\b|years ago/i.test(text.slice(turned.index, turned.index+60))) ages.push(+turned[1]);
  const selfAge = /(?:^|[\n!;])\s*(\d{1,2})\s*(?:y\.?\/?o\.?|years? old)\b/i.exec(opening);
  if (selfAge) ages.push(+selfAge[1]);
  return unambiguous(ages.filter(n => n > 0 && n < 100));
}

function locationOf(text, name) {
  const labelled = factsLabel(text, 'location|city|based in');
  const opening = text.slice(0,500);
  const current = /(?:\bI (?:currently )?live (?:in|near|just outside of)\s+|\bI(?:['’]?m| am)\s+(?:(?:currently|now)\s+)?(?:based (?:out of|in)|located in|living in)\s+|(?:^|[,;!\n]|\bbut)\s*(?:currently\s+)?based in\s+)([^\n!.?;|()]+)/i.exec(text);
  const from = /\b(?:I(?:['’]?m| am)\s+(?:originally\s+)?from|joining (?:you )?from|I (?:was born and raised|grew up) in)\s+([^\n!.?;|()]+)/i.exec(opening);
  // A frequent first line is "I'm Name, 17, from Place". Limit the bare cue to
  // the introductory clause so project sites and descriptions of other people don't count.
  const identity = name && opening.toLowerCase().indexOf(name.toLowerCase());
  const tail = name && identity >= 0 ? opening.slice(identity + name.length).split(/[.!?;\n]/)[0] : '';
  const clause = /^.{0,80}?\b(?:from|based in|currently in)\s+([^\n!.?;|()]+)/i.exec(tail);
  const personalClause = clause && !/\b(?:my (?:friend|sister|brother|parents|project|team)|built|build|making|made|learn|work|graduat|moved|travel|visiting|team|bought|with|idea|heard|software)\w*\b/i.test(clause[0].slice(0,-clause[1].length));
  const inPlace = /\bI(?:['’]?m| am) (?:currently |now )?in ([^\n!.?;|()]+)/i.exec(opening);
  const studentPlace = /\bI(?:['’]?m| am) (?:a |an )?(?:high school (?:student|junior|senior)|student|\d{1,2}(?:st|nd|rd|th)[ -]grader) (?:based in|from|in) ([^\n!.?;|()]+)/i.exec(opening);
  const value = labelled || current?.[1] || from?.[1] || (personalClause && clause[1]) || studentPlace?.[1] || (inPlace && /^(?:the )?[\p{Lu}\p{Lo}]/u.test(inPlace[1]) && inPlace[1]);
  if (!value) return null;
  const field = value.split(/\s+(?:and|but|where|working|studying|currently|building|originally|for|with|to|as a|doing|I['’]m)\b|\s*[—–]|\p{Extended_Pictographic}|\p{Regional_Indicator}/iu)[0].trim();
  const parts = field.split(/,\s*/);
  let place = parts[0].trim();
  if (parts[1] && /^(?:[A-Z]{2,3}|[\p{Lu}][\p{L}.-]*(?: [\p{Lu}][\p{L}.-]*){0,2})$/u.test(parts[1].trim())) place += ', ' + parts[1].trim();
  if (!place || place.length > 65 || place.split(/\s+/).length > 8 || /(?:https?:|@|\d)/i.test(place)
      || /^(?:(?:the )?(?:world|internet|process|middle|market|works|club|team|field|class|industry|program|school|university|college|grade|high school|love|charge|tech|robotics|software|marketing|finance|engineering|research|town for)\b|(?:a|an|my|our|scratch|here|there)\b)/i.test(place)) return null;
  return place;
}

function gradeOf(text) {
  const label = factsLabel(text, 'grade|school year');
  if (label && /^(?:[1-9]|1[012])(?:st|nd|rd|th)?(?: grade)?[.!]?$/i.test(label)) return 'Grade ' + parseInt(label,10);
  const match = /\b(?:i['’]?m|i am|i['’]m currently|i am currently|i study)\s+(?:a |an |in |the |currently )*(?:(\d{1,2})(?:st|nd|rd|th)[ -]grade(?:r)?|grade (\d{1,2}))\b/i.exec(text);
  if (match && +(match[1] || match[2]) >= 1 && +(match[1] || match[2]) <= 12) return 'Grade ' + +(match[1] || match[2]);
  const year = /\b(?:i['’]?m|i am) (?:currently )?(?:a |an )?((?:high school |college )?(?:freshman|sophomore|junior|senior)(?: (?:in|at) (?:high school|college))?)\b(?!\s+(?:engineer|developer|designer|analyst))/i.exec(text);
  if (year && (/school|college/i.test(year[1]) || /^(?:[,!.;\n]|$)/.test(text.slice(year.index + year[0].length).trimStart()))) return year[1];
  return null;
}

const urlPattern = /(?<![@\w./-])(?:https?:\/\/[^\s<>"`]+|(?:www\.|(?:[\w-]+\.)+(?:com|org|net|dev|io|ai|app|me|co|edu|xyz|tech)\b)[^\s<>"`]*)(?=$|[\s<>"`])/gi;
const emailPattern = /\b[\w.!#$%&'*+/=?^_`{|}~-]+@[\w-]+(?:\.[\w-]+)+\b/g;

function linksIn(text) {
  const links = new Map();
  for (const match of text.matchAll(urlPattern)) {
    let address = match[0].replace(/[.,;:!?\]}]+$/g,'');
    while (address.endsWith(')') && address.split(')').length > address.split('(').length) address = address.slice(0,-1);
    if (!/^https?:\/\//i.test(address)) address = 'https://' + address;
    let url;
    try { url = new URL(address); } catch { continue; }
    if (url.username || url.password || !url.hostname.includes('.') || url.href.length > 300) continue;
    links.set(url.href, { label: labelFor(url.href), url: url.href });
  }
  return [...links.values()];
}

function contactsIn(text) {
  const contacts = [];
  for (const m of text.matchAll(emailPattern)) {
    const context = text.slice(Math.max(0, m.index - 80), m.index).split(/[.!?;\n]/).at(-1);
    if (/\b(?:their|her|his|team['’]s|(?:friend|parent|mentor|teacher|sister|brother)['’]s)\s+(?:contact|e-?mail|address)/i.test(context)) continue;
    contacts.push({ label: 'Email', value: m[0] });
  }
  for (const m of text.matchAll(/\b(instagram|insta|IG|telegram|twitter|X)(?:\s*[:：]\s*@?|\s+@)([\w.]{1,40})\b/gi)) {
    const label = /^(instagram|insta|ig)$/i.test(m[1]) ? 'Instagram' : /^telegram$/i.test(m[1]) ? 'Telegram' : 'X';
    contacts.push({ label, value: '@' + m[2] });
  }
  for (const m of text.matchAll(/\b(?:my (?:phone|cell|number)|phone|whatsapp|text me(?: at)?|call me at)\s*[:：-]?\s*(\+?\d[\d ()-]{6,24}\d)/gi)) {
    if (m[1].replace(/\D/g,'').length >= 7) contacts.push({ label: 'Phone', value: m[1] });
  }
  return contacts;
}

function subjectsIn(prose, reviewed = []) {
  const statements = prose.split(/[.!?;\n]|\bbut\b/i)
    .map(s => s.replace(/\b(?:not (?:into|interested in)|no interest in|don['’]?t (?:like|work (?:on|in)))\b.*$/i, ''));
  const explicit = (factsLabel(prose,'subjects?|interests?|topics?') || '').split(/[,;|]/).map(x => x.trim().toLowerCase());
  const interests = statements.flatMap(s => {
    const cue = /\b(?:interested in|interests? (?:include|are)|passionate about|I (?:study|enjoy|love|like)|I['’]?m into)\s+(.+)/i.exec(s);
    return cue ? [cue[1]] : [];
  });
  const firstAt = pattern => { const at = prose.search(pattern); return at < 0 ? Infinity : at; };
  const topics = knownTopics.map(({ name, words, literal }) => ({
    name,
    weight: (explicit.includes(name.toLowerCase()) ? 100 : 0) +
      (interests.some(s => literal.test(s)) ? 10 : 0) + statements.filter(s => words.test(s)).length,
    at: Math.min(firstAt(words), firstAt(literal)),
  }));
  // Reviewed labels capture projects described without a textbook subject name. Keep those
  // labels on ties, while explicit interests and repeated evidence can displace weaker ones.
  const scores = new Map(topics.map(topic => [topic.name, topic]));
  const labels = [...new Set([...reviewed, ...topics.map(topic => topic.name)])];
  const weight = name => (scores.get(name)?.weight || 0) + (reviewed.includes(name) ? 1 : 0);
  const selected = labels.filter(name => weight(name) > 0)
    .sort((a, b) => weight(b) - weight(a)).slice(0, MAX_SUBJECTS);
  const order = name => reviewed.includes(name) ? reviewed.indexOf(name) : reviewed.length + scores.get(name).at;
  return selected.sort((a, b) => order(a) - order(b));
}

const topicProse = text => text.replace(emailPattern, ' ').replace(urlPattern, ' ');

export function reviewedSubjects(intro, reviewed) {
  return subjectsIn(topicProse(intro.replace(/\*\*|__/g, '')), reviewed);
}

export function introductionFields(intro, reviewed = null) {
  const text = intro.replace(/\*\*|__/g, '');
  const prose = topicProse(text);
  const name = firstName(prose);
  const subjects = reviewed ?? subjectsIn(prose);
  return {
    name, age: ageOf(prose, name), grade: gradeOf(prose), location: locationOf(prose, name),
    subjects, links: linksIn(text), contact: contactsIn(text.replace(urlPattern, ' ')),
  };
}
