const test = require('node:test');
const assert = require('node:assert/strict');
const { startSandbox } = require('./runtime.cjs');

test('deal emails are only recorded as sent when Gmail confirms delivery', async t => {
  const s = await startSandbox({ port: 4353 });
  const uid = s.config.userId;
  const gmail = s.load('services/email/gmail.service.js');
  const api = async (path, body) => {
    const response = await fetch(s.config.base + '/api/v1/sales' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + s.config.token, 'content-type': 'application/json', 'x-interlink-mode': 'professional' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, data: await response.json() };
  };
  const newDeal = async email => {
    const contact = (await s.db.query('INSERT INTO sales_contacts(user_id,name,email) VALUES($1,$2,$3) RETURNING id', [uid, 'Mira Buyer', email])).rows[0].id;
    return (await s.db.query("INSERT INTO sales_deals(user_id,title,contact_id,contact_name,stage,amount_cents,currency) VALUES($1,'Launch plan',$2,'Mira Buyer','lead',50000,'USD') RETURNING id", [uid, contact])).rows[0].id;
  };
  const contracts = async deal => (await s.db.query('SELECT status,sent_at FROM sales_contracts WHERE deal_id=$1', [deal])).rows;
  const stage = async deal => (await s.db.query('SELECT stage FROM sales_deals WHERE id=$1', [deal])).rows[0].stage;
  const notes = async deal => (await s.db.query("SELECT 1 FROM sales_activities WHERE deal_id=$1 AND kind='meeting_logged'", [deal])).rows.length;
  let createDraft, sendDraft;
  gmail.createGmailDraft = async input => createDraft(input);
  gmail.sendGmailDraft = async input => sendDraft(input);
  const accept = () => { createDraft = async () => ({ providerDraftId: 'draft' }); sendDraft = async () => ({ messageId: 'message', threadId: 'thread', alreadySent: false }); };

  const failures = [
    ['a disconnected Google account', () => { accept(); createDraft = async () => { throw new gmail.AuthError('Gmail: token refresh failed'); }; }, /Reconnect your Google account/],
    ['a rejected send', () => { accept(); sendDraft = async () => { throw Object.assign(new Error('Invalid recipient'), { code: 400 }); }; }, /nothing was sent/],
    ['an unconfirmed send', () => { accept(); sendDraft = async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }; }, /Check your Sent folder/],
  ];
  try {
    for (const [name, arrange, message] of failures) {
      await t.test(name + ' keeps the contract a draft and the deal in its stage', async () => {
        arrange();
        const deal = await newDeal('mira@sandbox.invalid');
        const contract = await api(`/deals/${deal}/contract`);
        assert.equal(contract.status, 200, JSON.stringify(contract.data));
        assert.equal(contract.data.ok, false);
        assert.match(contract.data.message, message);
        assert.deepEqual(await contracts(deal), [{ status: 'draft', sent_at: null }]);
        const meeting = await api(`/deals/${deal}/meeting-followup`, { transcript: 'The buyer needs a launch plan by March.' });
        assert.equal(meeting.status, 200, JSON.stringify(meeting.data));
        assert.equal(meeting.data.ok, false);
        assert.match(meeting.data.message, message);
        assert.equal(await stage(deal), 'lead');
        assert.equal(await notes(deal), 1);
      });
    }
    await t.test('a confirmed send marks the contract sent and advances the deal once', async () => {
      accept();
      const deal = await newDeal('mira@sandbox.invalid');
      const contract = await api(`/deals/${deal}/contract`);
      assert.equal(contract.data.ok, true);
      assert.equal(contract.data.contract.status, 'sent');
      const [row] = await contracts(deal);
      assert.equal(row.status, 'sent');
      assert(row.sent_at);
      assert.equal((await api(`/deals/${deal}/meeting-followup`, { transcript: 'The buyer agreed to next steps.' })).data.ok, true);
      assert.equal(await stage(deal), 'qualified');
    });
    await t.test('a contact without an email leaves an unsent draft', async () => {
      accept();
      const deal = await newDeal(null);
      const contract = await api(`/deals/${deal}/contract`);
      assert.equal(contract.data.ok, true);
      assert.equal(contract.data.contract.status, 'draft');
      assert.match(contract.data.message, /not emailed/);
    });
  } finally { await s.close(); }
});
