import { enqueueMatches, wakeMatches } from './match-refresh.js';

const idPattern = /^\d{15,20}$/;
const reply = content => Response.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
const bytes = hex => Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));

export async function discordCommand(request, env, readDirectory, database, limitedText, ctx) {
  const publicKey = env.DISCORD_PUBLIC_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(publicKey)) return new Response('Command unavailable.', { status: 503 });
  const signature = request.headers.get('X-Signature-Ed25519') || '';
  const timestamp = request.headers.get('X-Signature-Timestamp') || '';
  if (!/^[0-9a-f]{128}$/i.test(signature) || !/^\d{10}$/.test(timestamp)
      || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return new Response(null, { status: 401 });
  const raw = await limitedText(request, 128 * 1024);
  if (raw == null) return new Response(null, { status: 413 });
  const key = await crypto.subtle.importKey('raw', bytes(publicKey), { name: 'Ed25519' }, false, ['verify']);
  if (!await crypto.subtle.verify('Ed25519', key, bytes(signature), new TextEncoder().encode(timestamp + raw))) {
    return new Response(null, { status: 401 });
  }

  let action;
  try { action = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }
  if (action?.application_id !== env.DISCORD_CLIENT_ID) return new Response(null, { status: 403 });
  if (action.type === 1) return Response.json({ type: 1 });
  if (action.type !== 2 || action.data?.type !== 3 || action.data.name !== 'Save to catalog') {
    return reply('Unknown catalog command.');
  }
  const operator = env.CATALOG_IMPORTER_ID;
  const requiredRoles = String(env.DISCORD_ROLE_ID || '').split(',').map((id) => id.trim()).filter(Boolean);
  if (!idPattern.test(operator || '') || action.member?.user?.id !== operator
      || action.authorizing_integration_owners?.['1'] !== operator || action.guild_id !== env.DISCORD_GUILD_ID
      || action.member.pending || (requiredRoles.length && !requiredRoles.some((roleId) => action.member.roles?.includes(roleId)))) {
    return reply('This command is available to the catalog operator in the SQS server.');
  }
  // Acknowledge before querying storage. Discord gives interactions three seconds.
  ctx.waitUntil((async () => {
    let message;
    try {
      message = await saveSelection(request, env, action, readDirectory, database);
    } catch {
      message = 'Could not save this introduction. Try again.';
    }
    const endpoint = 'https://discord.com/api/v10/webhooks/' + action.application_id + '/'
      + encodeURIComponent(action.token) + '/messages/@original';
    try {
      const result = await fetch(endpoint, { method: 'PATCH', redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }) });
      if (!result.ok) console.error('Could not deliver the catalog command result:', result.status);
    } catch {
      // The webhook URL contains the interaction token. Never log the request or error object.
      console.error('Could not deliver the catalog command result.');
    }
  })());
  return Response.json({ type: 5, data: { flags: 64 } });
}

async function saveSelection(request, env, action, readDirectory, database) {
  const { doc } = await readDirectory(request, env);
  const channel = 'https://discord.com/channels/' + action.guild_id + '/' + action.channel_id;
  if (doc.demo || doc.source?.channelUrl?.replace(/\/$/, '') !== channel) return 'Use this command in the introductions channel.';
  const target = action.data.target_id;
  const m = action.data.resolved?.messages?.[target];
  if (!idPattern.test(target || '') || m?.id !== target || m.channel_id !== action.channel_id
      || !idPattern.test(m.author?.id || '') || m.author.bot || m.webhook_id || ![0, 19].includes(m.type)
      || !m.author.username || !m.content?.trim() || m.content.length > 4000 || !Number.isFinite(Date.parse(m.timestamp))) {
    return 'Choose a member’s text introduction.';
  }
  if (doc.optOut?.includes(m.author.id) || doc.optOut?.includes(m.author.username)) return 'This entry is unavailable.';
  const existing = doc.students.find(s => s.messageIds?.includes(target));
  if (existing && existing.id !== m.author.id) return 'This entry is unavailable.';
  if (existing && !env.MATCH_REFRESH) return 'Already in the catalog.';
  const db = await database(env);
  const insert = db.prepare(`INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted)
    SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
    AND NOT EXISTS (SELECT 1 FROM additions WHERE member_id = ? AND hide IS NOT '[]')
    ON CONFLICT(message_id) DO NOTHING`)
    .bind(target, m.author.id, m.author.username, m.author.global_name || m.author.username, m.content, m.timestamp, m.author.id, m.author.id);
  const writes = existing ? [] : [insert];
  if (env.MATCH_REFRESH) writes.push(enqueueMatches(db, m.author.id, target, Boolean(existing)));
  const results = env.MATCH_REFRESH ? await db.batch(writes) : [await insert.run()];
  const saved = !existing && results[0].meta.changes;
  if (env.MATCH_REFRESH && results.at(-1).meta.changes) {
    const result = saved ? 'Saved to catalog.' : 'Already in the catalog.';
    try {
      await wakeMatches(env);
      return result + ' Jev matching queued.';
    } catch {
      // The durable pending record survives a failed wake. Hourly upkeep retries it.
      return result + ' Jev matching delayed. It will retry automatically.';
    }
  }
  if (saved) return 'Saved to catalog.';
  if (existing) return 'Already in the catalog.';
  const exists = await db.prepare('SELECT message_id FROM catalog_messages WHERE message_id = ?').bind(target).first();
  if (exists) return 'Already in the catalog.';
  const choice = await db.prepare('SELECT hide FROM additions WHERE member_id = ? AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)').bind(m.author.id, m.author.id).first();
  return choice?.hide && choice.hide !== '[]'
    ? 'This member has a privacy choice on their entry. Their message was not imported.'
    : 'This entry is unavailable.';
}
