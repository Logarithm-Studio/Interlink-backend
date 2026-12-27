const test = require('node:test');
const assert = require('node:assert/strict');
const { startSandbox } = require('./runtime.cjs');

test('professional work runs from start to a recorded end in every role', async t => {
  const s = await startSandbox({ port: 4354 });
  const uid = s.config.userId;
  const model = s.load('services/ai/geminiClient.js');
  model.isGeminiLive = () => false;
  const call = async (method, path, body) => {
    const response = await fetch(s.config.base + '/api/v1' + path, { method, headers: { authorization: 'Bearer ' + s.config.token, 'content-type': 'application/json', 'x-interlink-mode': 'professional' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const ok = async (...args) => { const r = await call(...args); assert(r.status < 300, `${args[0]} ${args[1]}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  const root = '/professional/workflows';
  const role = persona => s.db.query("INSERT INTO profession_profiles(user_id,mode,persona) VALUES($1,'professional',$2) ON CONFLICT(user_id,mode) DO UPDATE SET persona=EXCLUDED.persona", [uid, persona]);
  const one = async (sql, args = []) => (await s.db.query(sql, args)).rows[0];
  const current = work => work.stages.find(item => item.id === work.stageId);
  // Fill whatever the stage requires, using the published field list, exactly as the app does.
  const fill = (stage, chosen = {}) => {
    const values = { ...stage.values, ...chosen };
    for (const field of stage.fields) {
      const needed = field.required || field.requiredWhen?.in.includes(String(values[field.requiredWhen.field]));
      if (!needed || values[field.key] !== undefined) continue;
      values[field.key] = field.kind === 'number' ? Math.max(field.min ?? 1, 1) : field.kind === 'date' ? '2030-01-15' : field.kind === 'choice' ? field.options[0].value : field.kind === 'checklist' ? field.mustInclude ?? [field.options[0].value] : `${field.label} recorded`;
    }
    return values;
  };
  const step = async (work, chosen) => (await ok('POST', `${root}/${work.id}/advance`, { revision: work.revision, values: fill(current(work), chosen), approved: true })).workflow;
  const finish = async (work, choices = {}) => { for (let i = 0; work.status === 'active'; i++) { assert(i < 25, 'Workflow never ended'); work = await step(work, choices[work.stageId]); } return work; };

  try {
    await t.test('a role is required, and only its own workflows can start', async () => {
      await s.db.query('DELETE FROM profession_profiles WHERE user_id=$1', [uid]);
      assert.equal((await call('GET', root)).status, 409);
      await role('finance');
      assert.equal((await call('POST', root, { template: 'campaign', title: 'Wrong role' })).status, 409);
      assert.deepEqual((await ok('GET', root)).templates.map(item => item.id), ['client_review']);
    });

    await role('sales');
    let campaign, deal;
    await t.test('campaign: strategy approval creates one campaign and results close it', async () => {
      campaign = (await ok('POST', root, { template: 'campaign', title: 'Spring launch', values: { product: 'Planner', market: 'Agencies' } })).workflow;
      const blocked = await call('POST', `${root}/${campaign.id}/advance`, { revision: campaign.revision, values: { product: 'Planner', market: 'Agencies' } });
      assert.equal(blocked.status, 422); assert.match(blocked.data.error, /Still needed/);
      campaign = await step(campaign, { metric: 'qualified_leads', target: 20, budget: 150.5 });
      campaign = await step(campaign);
      const unreviewed = await call('POST', `${root}/${campaign.id}/advance`, { revision: campaign.revision, values: fill(current(campaign), { channels: ['email'] }), approved: false });
      assert.equal(unreviewed.status, 422);
      assert.equal(Number((await one('SELECT count(*) AS n FROM sales_marketing_campaigns WHERE user_id=$1 AND topic=$2', [uid, 'Spring launch'])).n), 0);
      campaign = await step(campaign, { channels: ['email'] });
      const saved = await one('SELECT * FROM sales_marketing_campaigns WHERE user_id=$1 AND topic=$2', [uid, 'Spring launch']);
      assert.equal(saved.status, 'draft'); assert.equal(saved.goal_metric, 'qualified_leads'); assert.equal(Number(saved.budget_cents), 15050);
      campaign = await step(campaign, { email_subject: 'Plan faster', email_body: 'Approved copy' });
      assert.equal((await one('SELECT body FROM sales_marketing_campaigns WHERE id=$1', [saved.id])).body, 'Approved copy');
      // Reopening strategy needs a new approval and updates the same campaign.
      campaign = (await ok('POST', `${root}/${campaign.id}/reopen`, { revision: campaign.revision, stage: 'strategy' })).workflow;
      assert.equal(campaign.stages.find(item => item.id === 'content').status, 'pending');
      assert.equal(campaign.stages.find(item => item.id === 'content').values.email_body, 'Approved copy');
      campaign = await finish(campaign);
      assert.equal(campaign.outcome, 'Target reached');
      assert.equal(Number((await one('SELECT count(*) AS n FROM sales_marketing_campaigns WHERE user_id=$1 AND topic=$2', [uid, 'Spring launch'])).n), 1);
    });

    await t.test('deal: same email links the saved contact, one deal, won, handed to onboarding', async () => {
      const contact = await one("INSERT INTO sales_contacts(user_id,name,email,company) VALUES($1,'Mira Buyer','Mira@Sandbox.invalid','Northwind') RETURNING id", [uid]);
      deal = (await ok('POST', `${root}/${campaign.id}/handoff`, { handoff: 'deal', title: 'Win Northwind', note: 'Asked for pricing' })).workflow;
      assert.equal(deal.parent.id, campaign.id);
      deal = await step(deal, { name: 'Mira B', email: 'mira@sandbox.invalid' });
      assert.equal(Number((await one('SELECT count(*) AS n FROM sales_contacts WHERE user_id=$1 AND lower(email)=$2', [uid, 'mira@sandbox.invalid'])).n), 1);
      assert.equal(deal.links.find(item => item.type === 'sales_contact').id, contact.id);
      const badCurrency = await call('POST', `${root}/${deal.id}/advance`, { revision: deal.revision, values: { fit: 'strong', interest: 'active', decision: 'qualified', value: 900 } });
      assert.equal(badCurrency.status, 400);
      deal = (await ok('GET', `${root}/${deal.id}`)).workflow;
      assert.match(deal.lastError, /three-letter currency/); assert.equal(deal.stageId, 'qualify'); assert.equal(current(deal).values.value, 900);
      const revision = deal.revision, values = { fit: 'strong', interest: 'active', decision: 'qualified', value: 900, currency: 'BDT' };
      const double = await Promise.all([1, 2].map(() => call('POST', `${root}/${deal.id}/advance`, { revision, values })));
      assert.deepEqual(double.map(item => item.status).sort(), [200, 409]);
      const rows = (await s.db.query('SELECT * FROM sales_deals WHERE contact_id=$1', [contact.id])).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].currency, 'BDT'); assert.equal(Number(rows[0].amount_cents), 90000);
      deal = (await ok('GET', `${root}/${deal.id}`)).workflow;
      deal = await step(deal, { reply: 'meeting' });
      assert.equal(current(deal).tools[0].href, '/(work)/contact/' + contact.id);
      deal = await step(deal); deal = await step(deal);
      assert.equal((await one('SELECT stage FROM sales_deals WHERE id=$1', [rows[0].id])).stage, 'proposal');
      const noEvidence = await call('POST', `${root}/${deal.id}/advance`, { revision: deal.revision, values: { outcome: 'won' }, approved: true });
      assert.equal(noEvidence.status, 422, JSON.stringify([noEvidence.data, deal.stageId, deal.status, deal.revision]));
      deal = await finish(deal, { decision: { outcome: 'won' } });
      assert.equal((await one('SELECT stage FROM sales_deals WHERE id=$1', [rows[0].id])).stage, 'won');
      const child = (await ok('POST', `${root}/${deal.id}/handoff`, { handoff: 'onboard' })).workflow;
      const again = (await ok('POST', `${root}/${deal.id}/handoff`, { handoff: 'onboard' })).workflow;
      assert.equal(again.id, child.id); assert.equal(child.persona, 'customer_support'); assert.equal(current(child).values.customer, 'Northwind');
      const timeline = await ok('GET', `/sales/contacts/${contact.id}/timeline`);
      assert(timeline.entries.some(item => item.title === 'Handed over')); assert.equal(timeline.deals.length, 1); assert(timeline.workflows.some(item => item.id === deal.id));
    });

    await t.test('opt-out withdraws permission, stops follow-ups and closes', async () => {
      const contact = await one("INSERT INTO sales_contacts(user_id,name,email,marketing_opt_in) VALUES($1,'Noor','noor@sandbox.invalid',true) RETURNING id", [uid]);
      const sequence = await one("INSERT INTO sales_marketing_email_sequences(user_id,contact_id,google_account_id,sender_email,recipient_email,initial_message_id,thread_id,initial_sent_at,steps,due_at) VALUES($1,$2,gen_random_uuid(),'me@sandbox.invalid','noor@sandbox.invalid','m','t',now(),'[]',now()+interval '1 day') RETURNING id", [uid, contact.id]);
      const suggested = (await ok('GET', root)).suggestions.find(item => item.recordId === contact.id);
      assert.equal(suggested.template, 'deal');
      let work = (await ok('POST', root, { template: 'deal', recordType: 'sales_contact', recordId: contact.id })).workflow;
      assert.equal((await ok('POST', root, { template: 'deal', recordType: 'sales_contact', recordId: contact.id })).workflow.id, work.id);
      work = await finish(work, { qualify: { decision: 'qualified' }, engage: { reply: 'opt_out' } });
      assert.equal(work.outcome, 'Opted out');
      assert.equal((await one('SELECT marketing_opt_in FROM sales_contacts WHERE id=$1', [contact.id])).marketing_opt_in, false);
      assert.equal((await one('SELECT status FROM sales_marketing_email_sequences WHERE id=$1', [sequence.id])).status, 'cancelled');
    });

    await role('customer_support');
    await t.test('case: one ticket follows the work through escalation, a failed fix and closing', async () => {
      const urgent = (await ok('POST', '/professional/entities', { type: 'support_ticket', data: { subject: 'Checkout down', body: 'Cannot pay', priority: 'urgent' } })).entity;
      const fromTicket = (await ok('POST', root, { template: 'case', recordType: 'support_ticket', recordId: urgent.id })).workflow;
      assert.equal(fromTicket.stages.find((stage) => stage.id === 'classify').values.priority, 'urgent', 'a chosen priority must survive into the case');
      let work = (await ok('POST', root, { template: 'case', title: 'Export fails', values: { subject: 'Export fails', details: 'CSV is empty' } })).workflow;
      work = await step(work);
      const id = work.links[0].id, ticket = () => one('SELECT * FROM support_tickets WHERE id=$1', [id]);
      work = await step(work, { priority: 'urgent', category: 'Bug' });
      let row = await ticket();
      assert.equal(row.priority, 'urgent'); assert.equal(Math.round((row.sla_due_at - row.created_at) / 3600000), 4);
      work = await step(work);
      assert.equal(work.stageId, 'respond');
      const mail = s.load('services/email/gmail.service.js'), sent = [], real = [mail.createGmailDraft, mail.sendGmailDraft];
      mail.createGmailDraft = async input => { sent.push(input); return { providerDraftId: 'draft' }; };
      mail.sendGmailDraft = async () => { throw Object.assign(new Error('timeout'), { status: 503 }); };
      const reply = { to: 'customer@sandbox.invalid', subject: 'Re: Export fails', body: 'Exact reviewed reply' };
      const send = extra => call('POST', `${root}/${work.id}/send`, { revision: work.revision, ...reply, ...extra });
      assert.equal((await send({ to: 'not-an-email' })).status, 400); assert.equal((await send({ subject: 'a\nBcc: x@y.z' })).status, 400); assert.equal(sent.length, 0);
      const unsure = await send(); work = unsure.data.workflow;
      assert.equal(current(work).email.last.status, 'unconfirmed'); assert.equal(current(work).values.sent, undefined, 'an unconfirmed email must not count as sent');
      assert.equal((await send()).status, 409, 'a retry after an unconfirmed send needs a deliberate choice');
      mail.sendGmailDraft = async () => ({ messageId: 'm', threadId: 't', alreadySent: false });
      const stale = work.revision; const twice = await Promise.all([send({ again: true }), send({ again: true })]);
      assert.deepEqual(twice.map(item => item.status).sort(), [200, 409]); assert.equal(sent.length, 2); assert.equal(sent[1].body, reply.body); assert.deepEqual(sent[1].recipients, [reply.to]);
      work = (await ok('GET', `${root}/${work.id}`)).workflow; assert(work.revision > stale);
      assert.deepEqual(current(work).values.sent, ['sent']); assert.equal(current(work).email.last.status, 'sent'); assert.equal((await send()).status, 409);
      [mail.createGmailDraft, mail.sendGmailDraft] = real;
      work = await step(work);
      work = await step(work, { result: 'escalate' });
      assert.equal(work.stageId, 'escalate'); assert.equal((await ticket()).status, 'escalated');
      work = await step(work); work = await step(work, { confirmed: 'no' });
      assert.equal(work.stageId, 'investigate'); assert.equal((await ticket()).status, 'open');
      work = await finish(work, { resolve: { result: 'solved' }, confirm: { confirmed: 'yes' }, learn: { recurring: 'yes' } });
      assert.equal((await ticket()).status, 'resolved'); assert.equal(work.progress.percent, 100);
      const product = (await ok('POST', `${root}/${work.id}/handoff`, { handoff: 'product' })).workflow;
      assert.equal(product.persona, 'product_manager'); assert.match(current(product).values.request, /CSV is empty/);
    });
    await t.test('incident and onboarding both finish', async () => {
      for (const template of ['incident', 'onboarding']) assert.equal((await finish((await ok('POST', root, { template, title: template })).workflow)).status, 'completed');
    });

    await role('product_manager');
    await t.test('initiative: failed release returns to delivery and scope change needs a new approval', async () => {
      let work = (await ok('POST', root, { template: 'initiative', title: 'Fix exports' })).workflow;
      while (work.stageId !== 'delivery') work = await step(work);
      assert.deepEqual(work.score, { label: "RICE score", value: 0 });
      work = await step(work, { status: 'scope' });
      assert.equal(work.stageId, 'requirements'); assert.equal(work.stages.find(item => item.id === 'backlog').approvedAt, undefined);
      while (work.stageId !== 'release') work = await step(work, work.stageId === 'delivery' ? { status: 'built' } : {});
      work = await step(work, { result: 'failed' });
      assert.equal(work.stageId, 'delivery');
      work = await finish(work, { delivery: { status: 'built' }, release: { result: 'released', checks: ['acceptance', 'defects', 'deployed', 'rollback'] } });
      assert.equal(work.outcome, 'Problem solved');
      const launch = (await ok('POST', `${root}/${work.id}/handoff`, { handoff: 'launch' })).workflow;
      assert.equal(launch.template, 'campaign'); assert.equal(current(launch).values.product, 'Fix exports');
    });
    await t.test('defect finishes', async () => assert.equal((await finish((await ok('POST', root, { template: 'defect', title: 'Crash' })).workflow)).outcome, 'Fix verified'));

    await role('finance');
    await t.test('client review: changes go back to advice, close saves the next date, private handover shares only typed text', async () => {
      let work = (await ok('POST', root, { template: 'client_review', title: 'Amina review', values: { client: 'Amina Rahman' } })).workflow;
      while (work.stageId !== 'decision') work = await step(work, work.stageId === 'goals' ? { goals: 'Private retirement goal' } : {});
      work = await step(work, { decision: 'changes' });
      assert.equal(work.stageId, 'plan');
      assert.equal((await call('POST', `${root}/${work.id}/draft`, { values: {} })).status, 409, 'Advice is never drafted');
      work = await finish(work, { decision: { decision: 'accepted' }, renewal: { next_review: '2031-04-01' } });
      const due = await one("SELECT due_date::text FROM advisor_compliance_items WHERE user_id=$1 AND title='Next client review'", [uid]);
      assert.equal(due.due_date, '2031-04-01');
      assert.equal((await call('POST', `${root}/${work.id}/handoff`, { handoff: 'service' })).status, 400);
      const request = (await ok('POST', `${root}/${work.id}/handoff`, { handoff: 'service', note: 'Book the large meeting room.' })).workflow;
      assert.equal(request.parent, null); assert.equal(request.links.length, 0);
      assert(!JSON.stringify(request).includes('Amina') && !JSON.stringify(request).includes('Private retirement goal'));
      assert.equal((await ok('POST', `${root}/${work.id}/handoff`, { handoff: 'next' })).workflow.dueAt, '2031-04-01');
    });

    await t.test('pause, resume, stop, stale screens and drafts', async () => {
      let work = (await ok('POST', root, { template: 'client_review', title: 'Pause me', values: { client: 'Pause Client' } })).workflow;
      const stale = work.revision;
      work = (await ok('POST', `${root}/${work.id}/save`, { revision: work.revision, values: { client: 'Pause Client', scope: 'Annual' } })).workflow;
      assert.equal((await call('POST', `${root}/${work.id}/save`, { revision: stale, values: {} })).status, 409);
      work = (await ok('POST', `${root}/${work.id}/wait`, { revision: work.revision, reason: 'Statements', until: '2020-01-01' })).workflow;
      assert.equal((await ok('GET', root)).attention[0].id, work.id);
      assert.equal((await call('POST', `${root}/${work.id}/advance`, { revision: work.revision, values: {} })).status, 409);
      work = (await ok('POST', `${root}/${work.id}/resume`, { revision: work.revision })).workflow;
      work = (await ok('POST', `${root}/${work.id}/cancel`, { revision: work.revision, reason: 'Client left' })).workflow;
      assert.equal(work.status, 'cancelled');
      assert.equal((await call('POST', `${root}/${work.id}/reopen`, { revision: work.revision, stage: 'engage' })).status, 409);
    });

    await t.test('drafts fill only blank, non-human answers and are not saved', async () => {
      await role('product_manager');
      let work = (await ok('POST', root, { template: 'initiative', title: 'Draft me' })).workflow;
      while (work.stageId !== 'problem') work = await step(work);
      assert.equal((await call('POST', `${root}/${work.id}/draft`, { values: {} })).status, 503);
      model.isGeminiLive = () => true;
      let request;
      model.geminiGenerateContent = async options => { request = options; return { raw: JSON.stringify({ statement: 'Drafted problem', alternatives: '', decision: 'validated' }), model: 'fixture', latencyMs: 1 }; };
      const draft = await ok('POST', `${root}/${work.id}/draft`, { values: {} });
      assert.deepEqual(draft.values, { statement: 'Drafted problem' });
      assert(!('decision' in request.responseSchema.properties));
      assert.deepEqual(current((await ok('GET', `${root}/${work.id}`)).workflow).values, {});
      model.isGeminiLive = () => false;
    });

    await t.test('another account cannot read or change this work', async () => {
      const other = await one("INSERT INTO users(id,email) VALUES(gen_random_uuid(),'other-stage@sandbox.invalid') RETURNING id");
      const foreign = await one("INSERT INTO professional_workflows(user_id,persona,template,title,current_stage,stages) VALUES($1,'finance','client_review','Private','engage','{\"engage\":{\"status\":\"active\",\"values\":{}}}') RETURNING id", [other.id]);
      assert.equal((await call('GET', `${root}/${foreign.id}`)).status, 404);
      assert.equal((await call('POST', `${root}/${foreign.id}/cancel`, { revision: 1, reason: 'x' })).status, 404);
      assert.equal((await call('GET', `${root}/not-an-id`)).status, 404);
    });

    await t.test('loading demo data never deletes real records', async () => {
      const count = async table => Number((await one(`SELECT count(*) AS n FROM ${table} WHERE user_id=$1 AND source<>'demo'`, [uid])).n);
      const tables = ['sales_contacts', 'sales_deals', 'support_tickets', 'advisor_clients'];
      const before = await Promise.all(tables.map(count));
      const activity = (await one('SELECT count(*) AS n FROM sales_activities WHERE user_id=$1', [uid])).n;
      assert(before.every(n => n > 0));
      for (const persona of ['sales', 'sales', 'customer_support', 'customer_support', 'hr', 'real_estate']) { await role(persona); await ok('POST', '/professional/seed-demo', {}); }
      for (let i = 0; i < 2; i++) await ok('POST', '/accountant/advisor/seed-demo', {});
      assert.deepEqual(await Promise.all(tables.map(count)), before);
      assert((await one('SELECT count(*) AS n FROM sales_activities WHERE user_id=$1', [uid])).n >= activity);
      assert.equal(Number((await one("SELECT count(*) AS n FROM sales_deals WHERE user_id=$1 AND source='demo'", [uid])).n), 4);
      assert.equal(Number((await one("SELECT count(*) AS n FROM sales_reps WHERE user_id=$1 AND email LIKE '%yourco.com'", [uid])).n), 2);
    });

    await t.test('a client email is sent only with the exact reviewed copy', async () => {
      const gmail = s.load('services/email/gmail.service.js'), sent = [];
      gmail.createGmailDraft = async input => { sent.push(input); return { providerDraftId: 'draft' }; };
      gmail.sendGmailDraft = async () => ({ messageId: 'm', threadId: 't', alreadySent: false });
      const client = await one("SELECT id,email FROM advisor_clients WHERE user_id=$1 AND source='demo' AND email IS NOT NULL LIMIT 1", [uid]);
      const base = `/accountant/advisor/clients/${client.id}/communication`;
      const preview = await ok('POST', base + '/preview', {});
      assert.equal(sent.length, 0); assert.equal(preview.toEmail, client.email);
      assert.equal((await call('POST', base, { topic: 'Quarterly update' })).status, 400);
      assert.equal((await call('POST', base, { ...preview, toEmail: 'someone@sandbox.invalid' })).status, 409);
      assert.equal(sent.length, 0);
      await ok('POST', base, { toEmail: preview.toEmail, subject: 'Edited subject', body: 'Edited body' });
      assert.equal(sent.length, 1); assert.equal(sent[0].subject, 'Edited subject'); assert.equal(sent[0].body, 'Edited body');
    });
  } finally { await s.close(); }
});
