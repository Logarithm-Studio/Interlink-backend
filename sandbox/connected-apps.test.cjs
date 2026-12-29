const test = require('node:test'), assert = require('node:assert/strict');
const { startSandbox } = require('./runtime.cjs');

test('Zoom, Google Meet and Discord requests reach the right app', async t => {
  const s = await startSandbox({ port: 4352 }), uid = s.config.userId;
  const composio = s.load('services/composio/composio.service.js');
  const agent = s.load('services/personal-assistant/personal-assistant.service.js');
  const model = s.load('services/ai/geminiClient.js');
  const connection = (slug, status = 'active') => s.db.query(
    'INSERT INTO composio_connections(user_id,toolkit_slug,connected_account_id,status) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,toolkit_slug) DO UPDATE SET status=$4', [uid, slug, 'fixture-' + slug, status]);
  const calls = [];
  composio.executeComposioTool = async (_user, slug, args = {}) => {
    calls.push({ slug, args });
    const reply = data => ({ ok: true, message: 'ok', data });
    switch (slug) {
      case 'DISCORDBOT_GET_CONNECTED_GUILD': return reply({ id: 'server-1' });
      case 'DISCORDBOT_LIST_GUILD_CHANNELS': assert.equal(args.guild_id, 'server-1'); return reply({ channels: [{ id: '10', name: 'general', type: 0 }, { id: '11', name: 'voice', type: 2 }] });
      case 'DISCORDBOT_SEARCH_GUILD_MEMBERS': return reply({ members: ['sam', 'samira'].filter(name => name.startsWith(args.query)).map((name, i) => ({ user: { id: String(i + 1), username: name } })) });
      case 'DISCORDBOT_LIST_MESSAGES': return reply({ messages: [{ author: { username: 'sam' }, content: 'hello' }] });
      case 'DISCORDBOT_CREATE_MESSAGE': return reply({ id: '99' });
      default: return { ok: false, message: 'Unexpected ' + slug };
    }
  };
  composio.getComposioToolsForUser = async () => [{ name: 'ZOOM_CREATE_A_MEETING', description: 'Create a Zoom meeting', parameters: { type: 'object', properties: { user_id: { type: 'string' }, type: { type: 'integer' } }, required: ['user_id'] } }];
  let replies = [], requests = [];
  model.isGeminiLive = () => true;
  model.geminiGenerateContent = async options => { requests.push(options); const next = replies.shift(); return typeof next === 'string' ? { raw: next } : { raw: '', functionCall: next }; };
  const plan = (message, calls, options = {}) => { replies = calls; requests = []; return agent.command(uid, message, options); };
  const meet = { name: 'schedule_meet', args: { title: 'Meeting', startTime: '2027-01-05T10:00:00', endTime: '2027-01-05T10:30:00' } };
  const zoom = { name: 'ZOOM_CREATE_A_MEETING', args: { user_id: 'me', type: 1 } };

  try {
    await t.test('"start a zoom meeting" never becomes a Google Meet', async () => {
      const disconnected = await plan('Start a zoom meeting', [meet, 'Connect Zoom first.']);
      assert.equal(disconnected.action, null);
      assert.match(JSON.stringify(requests[1].contents), /Zoom is not connected/);
      await connection('zoom');
      const corrected = await plan('Start a zoom meeting', [meet, zoom]);
      assert.equal(corrected.action.name, 'ZOOM_CREATE_A_MEETING');
      assert.equal(corrected.action.summary, 'Start a Zoom meeting now');
      const stubborn = await plan('Start a zoom meeting', [meet, meet]);
      assert.equal(stubborn.action, null);
      const followUp = await plan('make it now', [meet, zoom], { conversationId: corrected.conversationId });
      assert.equal(followUp.action.name, 'ZOOM_CREATE_A_MEETING');
      assert.equal((await plan('Start a google meet', [zoom, meet])).action.name, 'schedule_meet');
      assert.equal((await plan('Schedule a meeting with Ana', [meet])).action.name, 'schedule_meet');
    });

    await t.test('a Discord message names the real channel and person, and notifies only that person', async () => {
      await connection('discordbot');
      const planned = await plan('Tell sam on Discord that lunch is ready', [{ name: 'send_discord_message', args: { channel: 'General', text: '@everyone lunch is ready', mention: ['sam'] } }]);
      assert.match(planned.action.summary, /Post in #general on Discord, mentioning sam/);
      assert.equal(calls.some(call => call.slug === 'DISCORDBOT_CREATE_MESSAGE'), false);
      const sent = await agent.executeAction(uid, planned.action.name, planned.action.args);
      assert.equal(sent.ok, true, sent.message);
      assert.deepEqual(calls.at(-1), { slug: 'DISCORDBOT_CREATE_MESSAGE', args: { channel_id: '10', content: '<@1> @everyone lunch is ready', allowed_mentions: { parse: [], users: ['1'] } } });
    });

    await t.test('unknown channels, voice channels, unclear names and long texts send nothing', async () => {
      calls.length = 0;
      for (const [args, reason] of [[{ channel: 'voice', text: 'x' }, /#general/], [{ channel: '999', text: 'x' }, /No Discord channel/], [{ channel: 'general', text: 'x', mention: ['zed'] }, /Nobody named/], [{ channel: 'general', text: 'x'.repeat(2001) }, /2000 characters/]]) {
        const result = await agent.executeAction(uid, 'send_discord_message', args);
        assert.equal(result.ok, false);
        assert.match(result.message, reason);
      }
      assert.equal(calls.some(call => call.slug === 'DISCORDBOT_CREATE_MESSAGE'), false);
      assert.match((await agent.executeAction(uid, 'read_discord_messages', { channel: '#general' })).message, /sam: hello/);
    });

    await t.test('a private Discord message is explained, not posted publicly', async () => {
      const planned = await plan('DM sam on Discord', [{ name: 'send_discord_dm', args: { person: 'sam', text: 'hi' } }, 'Discord does not allow that. Which channel?']);
      assert.equal(planned.action, null);
      assert.match(JSON.stringify(requests[1].contents), /Never post a private message in a channel/);
      assert.equal((await agent.executeAction(uid, 'send_discord_dm', { person: 'sam', text: 'hi' })).ok, false);
    });

    await t.test('an old Discord connection asks to be reconnected once', async () => {
      await s.db.query("DELETE FROM composio_connections WHERE user_id=$1 AND toolkit_slug='discordbot'", [uid]);
      await connection('discord');
      const discord = async () => (await s.providers.original.listConnections(uid)).filter(item => item.name === 'Discord').map(({ toolkitSlug, status }) => ({ toolkitSlug, status }));
      assert.deepEqual(await discord(), [{ toolkitSlug: 'discordbot', status: 'failed' }]);
      assert.equal(await composio.isToolkitConnected(uid, 'discordbot'), false);
      await connection('discordbot');
      assert.deepEqual(await discord(), [{ toolkitSlug: 'discordbot', status: 'active' }]);
    });

    await t.test('Microsoft is gone, and older app versions still get an answer', async () => {
      const api = (path, init = {}) => fetch(s.config.base + path, { ...init, headers: { Authorization: 'Bearer ' + s.config.token, 'Content-Type': 'application/json' } });
      assert.equal((await api('/api/v1/microsoft/auth-url')).status, 404);
      assert.deepEqual(await (await api('/api/v1/settings/mail-provider')).json(), { provider: 'gmail' });
      assert.equal((await api('/api/v1/settings/mail-provider', { method: 'PATCH', body: '{"provider":"outlook"}' })).status, 400);
      assert.equal((await api('/api/v1/settings/mail-provider', { method: 'PATCH', body: '{"provider":"gmail"}' })).status, 200);
    });
  } finally { await s.close(); }
});
