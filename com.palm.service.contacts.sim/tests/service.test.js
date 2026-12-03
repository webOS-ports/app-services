// Copyright (c) 2026 Herman van Hazendonk
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	The service end to end on a stand-in bus, over an in-memory db8 and a
	fake SIM that answers as webos-telephonyd does.
*/

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {boot, NO_FRAMEWORKS, SIMBOOK} = require('./boot');

const SIM_KIND = 'com.palm.contact.sim:1';
const TRANSPORT = 'com.palm.account.transport.sim:1';
const AM = {service: 'com.palm.activitymanager'};

async function contacts(env) {
	return (await env.db.handle('find', {query: {from: SIM_KIND}})).results.sort((a, b) => a.simIndex - b.simIndex);
}

async function transports(env) {
	return (await env.db.handle('find', {query: {from: TRANSPORT}})).results;
}

// What a contact shows: "index given|middle|family number type"
function show(c) {
	const n = c.name;
	return c.simIndex + ' ' + [n.givenName, n.middleName, n.familyName].join('|') +
		c.phoneNumbers.map(p => ' ' + p.value + ' ' + p.type).join('');
}

function writes(env) {
	return env.sim.writes.map(w => w.method === 'simbookDelete' ? 'delete ' + w.index :
		'write ' + w.index + ' ' + JSON.stringify(w.name) + ' ' + JSON.stringify(w.number));
}

const BOOK = [
	{index: 1, name: 'Alice', number: '+31612345678'},
	{index: 2, name: 'John A. Smith', number: '0201234567'},
	{index: 4, name: 'Ann\\M', number: '0612345678'},
	{index: 5, name: 'Voicemail', number: ''},
	{index: 7, name: '', number: '112'},
	{index: 9, name: '', number: ''}
];

// A booted service whose SIM has BOOK, read once.
async function synced() {
	const env = await boot();
	env.sim.set(BOOK);
	const r = await env.ask('updateAllSimContacts');
	assert.equal(r.returnValue, true, JSON.stringify(r));
	return env;
}

describe('com.palm.service.contacts.sim', {skip: NO_FRAMEWORKS}, () => {
	it('registers the methods of the old service', async () => {
		const env = await boot();
		const methods = env.pb.services['com.palm.service.contacts.sim'].methods.map(m => m.replace(/^\//, ''));
		for (const m of ['onCreate', 'onEnabled', 'onDelete', 'sync', 'nameAndNumberLengthQuery', 'updateAllSimContacts',
			'simStatusChanged', 'addContact', 'saveContact', 'deleteContact', 'isSimInserted', 'getSimInfo']) {
			assert.ok(methods.includes(m), m);
		}
		env.stop();
	});

	it('every method is in one ACG group; the Contacts app\'s ones in operation', () => {
		const path = require('path');
		const {NAMES} = require('../lib/commands');
		const api = require(path.join(__dirname, '..', 'files', 'sysbus', 'com.palm.service.contacts.sim.api.json'));
		const listed = [].concat(...Object.values(api)).map(m => m.replace(/^com\.palm\.service\.contacts\.sim\//, ''));
		assert.deepEqual([...listed].sort(), [...NAMES].sort());
		for (const m of ['addContact', 'saveContact', 'deleteContact', 'sync', 'nameAndNumberLengthQuery']) {
			assert.ok(api['contactssimservice.operation'].includes('com.palm.service.contacts.sim/' + m), m);
		}
		for (const m of ['onDelete', 'simStatusChanged']) {
			assert.ok(api['contactssimservice.management'].includes('com.palm.service.contacts.sim/' + m), m);
		}
	});

	it('reads a new SIM into an account of its own', async () => {
		const env = await boot();
		env.sim.set(BOOK);
		const r = await env.ask('updateAllSimContacts');
		assert.equal(r._rev, env.sim.rev);
		assert.match(r.message, /Processed 6 contacts from the sim - Deleted 0 .* - Added 5 .* - Changed 0/);

		// The account: the SIM's number, as it is, since the phone is set to another country than the SIM's
		assert.equal(env.accounts.length, 1);
		assert.equal(env.accounts[0].templateId, 'com.palm.sim');
		assert.equal(env.accounts[0].username, '+31612345678');
		assert.deepEqual(env.accounts[0].capabilityProviders, [{capability: 'CONTACTS', id: 'com.palm.sim.contacts'}]);
		const t = await transports(env);
		assert.equal(t.length, 1);
		assert.deepEqual([t[0].accountId, t[0].imsi, t[0].phoneNumber, t[0].simInserted],
			['sim-acct-1', '204080123456789', '+31612345678', 1]);

		// Every entry with a name or a number; a label gives the number its type
		const c = await contacts(env);
		assert.deepEqual(c.map(show), [
			'1 Alice|| +31612345678 type_sim',
			'2 John|A.|Smith 0201234567 type_sim',
			'4 Ann|| 0612345678 type_mobile',
			'5 Voicemail||',
			'7 || 112 type_sim'
		]);
		for (const x of c) {
			assert.equal(x.accountId, 'sim-acct-1');
			assert.equal(x.simEntryType, 'adn');
		}
		assert.equal(c[0].displayName, '');
		assert.deepEqual(c[0].emails, []);
		env.stop();
	});

	it('reads the SIM again: what changed is changed in place, what went goes, what came is added', async () => {
		const env = await synced();
		const before = await contacts(env);
		const id = i => before.filter(c => c.simIndex === i)[0];
		env.sim.set([
			{index: 1, name: 'Alice', number: '+31612345678'},
			{index: 2, name: 'John Smith', number: '0201234567'},
			{index: 4, name: 'Ann\\H', number: '0612345678'},
			{index: 7, name: '', number: '112'},
			{index: 8, name: 'Bob', number: '555'}
		]);
		env.sim.rev++;
		const r = await env.ask('updateAllSimContacts');
		assert.match(r.message, /Deleted 1 .* Added 1 .* Changed 2/);
		assert.equal(r._rev, env.sim.rev);
		const after = await contacts(env);
		assert.deepEqual(after.map(show), [
			'1 Alice|| +31612345678 type_sim',
			'2 John||Smith 0201234567 type_sim',
			'4 Ann|| 0612345678 type_home',
			'7 || 112 type_sim',
			'8 Bob|| 555 type_sim'
		]);
		// The same contacts, so that they stay their persons'; the unchanged ones not written
		assert.equal(after[1]._id, id(2)._id);
		assert.equal(after[2]._id, id(4)._id);
		assert.equal(after[0]._rev, id(1)._rev);
		assert.equal(after[3]._rev, id(7)._rev);
		env.stop();
	});

	it('another SIM: an account of its own, and the first one marked removed', async () => {
		const env = await synced();
		env.sim.imsi = '204160000000001';
		env.sim.msisdn = '';
		env.sim.set([{index: 1, name: 'Carol', number: '1'}]);
		await env.ask('updateAllSimContacts');
		assert.deepEqual(env.accounts.map(a => a.username), ['SIMREMOVED +31612345678', '204160000000001']);
		const t = (await transports(env)).sort((a, b) => a.accountId < b.accountId ? -1 : 1);
		assert.deepEqual(t.map(x => [x.accountId, x.simInserted]), [['sim-acct-1', 0], ['sim-acct-2', 1]]);
		// The first SIM's contacts stay, in its account
		const c = await contacts(env);
		assert.equal(c.filter(x => x.accountId === 'sim-acct-1').length, 5);
		assert.deepEqual(c.filter(x => x.accountId === 'sim-acct-2').map(show), ['1 Carol|| 1 type_sim']);

		// The first SIM back: no longer removed, the other one is
		env.sim.imsi = '204080123456789';
		env.sim.msisdn = '+31612345678';
		env.sim.set(BOOK);
		await env.ask('updateAllSimContacts');
		assert.deepEqual(env.accounts.map(a => a.username), ['+31612345678', 'SIMREMOVED 204160000000001']);
		assert.equal(env.accounts.length, 2);
		env.stop();
	});

	it('a SIM of the phone\'s country is named by its number, formatted', async () => {
		const env = await boot();
		env.sim.imsi = '310410123456789';
		env.sim.msisdn = '6505551234';
		await env.ask('updateAllSimContacts');
		assert.deepEqual(env.accounts.map(a => a.username), ['(650) 555-1234']);
		env.stop();
	});

	it('a SIM taken out marks its account removed; a locked one does not', async () => {
		const env = await synced();
		env.sim.ready = false;
		env.sim.state = 'pinrequired';
		let r = await env.ask('updateAllSimContacts');
		assert.match(r.message, /not ready \(pinrequired\)/);
		assert.equal(env.accounts[0].username, '+31612345678');
		assert.equal((await transports(env))[0].simInserted, 1);

		env.sim.state = 'simnotfound';
		env.sim.imsi = '';
		r = await env.ask('updateAllSimContacts');
		assert.match(r.message, /not ready \(simnotfound\)/);
		assert.equal(env.accounts[0].username, 'SIMREMOVED +31612345678');
		assert.equal((await transports(env))[0].simInserted, 0);
		// Its contacts stay
		assert.equal((await contacts(env)).length, 5);
		env.stop();
	});

	it('a SIM account whose transport was lost is the SIM\'s again', async () => {
		const env = await synced();
		const t = await transports(env);
		await env.db.handle('del', {ids: [t[0]._id]});
		const r = await env.ask('updateAllSimContacts');
		assert.equal(r.returnValue, true, JSON.stringify(r));
		assert.equal(env.accounts.length, 1);
		assert.equal((await transports(env))[0].accountId, 'sim-acct-1');
		env.stop();
	});

	it('simStatusChanged reads the SIM and rearms the watch for the new _rev', async () => {
		const env = await boot();
		env.sim.set(BOOK);
		const activity = {activityId: 77, trigger: {returnValue: true, _rev: env.sim.rev}, callback: {serial: 3}};
		const r = await env.ask('simStatusChanged', {$activity: activity, revChangedStart: -1}, AM);
		assert.equal(r.returnValue, true);
		await env.settle(50);
		assert.equal((await contacts(env)).length, 5);
		const adopt = env.of('com.palm.activitymanager', 'adopt');
		assert.equal(adopt.length, 1);
		const complete = env.of('com.palm.activitymanager', 'complete');
		assert.equal(complete.length, 1);
		assert.deepEqual(complete[0].args, {activityId: 77, restart: true,
			trigger: {method: 'palm://com.palm.telephony/simbookStatusQuery', params: {subscribe: true},
				compare: {key: '_rev', value: env.sim.rev}},
			callback: {method: 'palm://com.palm.service.contacts.sim/simStatusChanged',
				params: {revChangedStart: env.sim.rev}}});
		assert.equal(env.of('com.palm.activitymanager', 'create').length, 0);
		env.stop();
	});

	it('simStatusChanged makes the watch again when it cannot be completed', async () => {
		const env = await synced();
		env.am.completeFails = true;
		await env.ask('simStatusChanged', {$activity: {activityId: 78, trigger: {returnValue: true}}}, AM);
		await env.settle(50);
		const create = env.of('com.palm.activitymanager', 'create');
		assert.equal(create.length, 1);
		assert.equal(create[0].args.replace, true);
		assert.equal(create[0].args.activity.name, 'simSubscribe');
		assert.deepEqual(create[0].args.activity.trigger.compare, {key: '_rev', value: env.sim.rev});
		assert.deepEqual(create[0].args.activity.type, {persist: true});
		env.stop();
	});

	it('simStatusChanged stops the watch when its trigger failed, and reads nothing', async () => {
		const env = await boot();
		env.sim.set(BOOK);
		await env.ask('simStatusChanged', {$activity: {activityId: 79,
			trigger: {returnValue: false, errorCode: -1, errorText: 'Service does not exist'}}}, AM);
		await env.settle(50);
		assert.deepEqual(env.of('com.palm.activitymanager', 'cancel').map(c => c.args), [{activityId: 79}]);
		assert.equal(env.of('com.palm.activitymanager', 'complete').length, 0);
		assert.equal(env.of('com.palm.telephony', 'simbookRead').length, 0);
		assert.equal((await contacts(env)).length, 0);
		env.stop();
	});

	it('simStatusChanged rearms even when reading the SIM fails', async () => {
		const env = await boot();
		env.sim.set(BOOK);
		env.sim.fail.simbookRead = SIMBOOK.FAILED;
		await env.ask('simStatusChanged', {$activity: {activityId: 80, trigger: {returnValue: true, _rev: 5}}}, AM);
		await env.settle(50);
		const complete = env.of('com.palm.activitymanager', 'complete');
		assert.equal(complete.length, 1);
		// the rev of the status the read was for
		assert.deepEqual(complete[0].args.trigger.compare, {key: '_rev', value: env.sim.rev});
		env.stop();
	});

	it('addContact writes the name and the first number to a free record, and saves the contact', async () => {
		const env = await synced();
		const r = await env.ask('addContact', {contact: {name: {givenName: 'Dave', familyName: 'Jones'},
			phoneNumbers: [{value: '(650) 555-1234 p 2', type: 'type_work'}, {value: '999'}], emails: [{value: 'x@y'}]}});
		assert.equal(r.returnValue, true, JSON.stringify(r));
		assert.deepEqual([r.success, r.errorCode, r.message, r.extended, r.imsiNumber, r.accountId],
			[true, 0, 'Saved contact successfully', {newIndex: 3}, '204080123456789', 'sim-acct-1']);
		assert.deepEqual(writes(env), ['write 0 "Dave Jones" "6505551234,2"']);
		const c = (await contacts(env)).filter(x => x.simIndex === 3)[0];
		assert.equal(c._id, r.contactId);
		assert.equal(show(c), '3 Dave||Jones 6505551234,2 type_sim');
		assert.deepEqual(c.emails, []);
		// and a read of the SIM finds nothing to change
		const again = await env.ask('updateAllSimContacts');
		assert.match(again.message, /Deleted 0 .* Added 0 .* Changed 0/);
		env.stop();
	});

	it('addContact refuses what the SIM cannot take', async () => {
		const env = await synced();
		let r = await env.ask('addContact', {contact: {name: {givenName: 'A name far too long'}, phoneNumbers: [{value: '1'}]}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 6]);
		r = await env.ask('addContact', {contact: {name: {givenName: 'A'}, phoneNumbers: [{value: '123456789012345678901'}]}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 7]);
		r = await env.ask('addContact', {contact: {name: {givenName: 'A name far too long'},
			phoneNumbers: [{value: '123456789012345678901'}]}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 8]);
		// the "+" of an international number is no digit
		r = await env.ask('addContact', {contact: {name: {givenName: 'A'}, phoneNumbers: [{value: '+12345678901234567890'}]}});
		assert.equal(r.returnValue, true, JSON.stringify(r));
		r = await env.ask('addContact', {contact: {name: {givenName: 'A'}, phoneNumbers: [{value: 'call me'}]}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 18]);
		r = await env.ask('addContact', {contact: {name: {}, phoneNumbers: []}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 17]);
		r = await env.ask('addContact', {});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 17]);
		assert.equal(env.sim.writes.length, 1);
		env.stop();
	});

	it('addContact on a full SIM, and one that is not ready', async () => {
		const env = await synced();
		env.sim.capacity = 5;
		env.sim.set(BOOK.filter(e => e.index <= 5).concat([{index: 3, name: 'x', number: '1'}]));
		let r = await env.ask('addContact', {contact: {name: {givenName: 'Z'}, phoneNumbers: [{value: '1'}]}});
		assert.deepEqual([r.returnValue, r.errorCode, r.errorText], [false, 13, 'Error saving to sim: Out of space!']);
		env.sim.ready = false;
		r = await env.ask('addContact', {contact: {name: {givenName: 'Z'}, phoneNumbers: [{value: '1'}]}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 2]);
		env.stop();
	});

	it('saveContact writes a SIM contact again, as a read will find it', async () => {
		const env = await synced();
		const john = (await contacts(env)).filter(c => c.simIndex === 2)[0];
		const r = await env.ask('saveContact', {contact: {_id: john._id,
			name: {givenName: 'Mary Ann', familyName: 'Smith'}, phoneNumbers: [{value: '020-765 4321', type: 'type_sim'}]}});
		assert.equal(r.returnValue, true, JSON.stringify(r));
		assert.deepEqual([r.success, r.extended], [true, {newIndex: 2}]);
		assert.deepEqual(writes(env), ['write 2 "Mary Ann Smith" "0207654321"']);
		const c = (await contacts(env)).filter(x => x.simIndex === 2)[0];
		assert.equal(c._id, john._id);
		// The SIM has one string: the name is what Globalization parses of it
		assert.equal(show(c), '2 Mary|Ann|Smith 0207654321 type_sim');
		const again = await env.ask('updateAllSimContacts');
		assert.match(again.message, /Deleted 0 .* Added 0 .* Changed 0/);
		env.stop();
	});

	it('saveContact keeps the label of a labelled entry, for the number\'s type', async () => {
		const env = await synced();
		const ann = (await contacts(env)).filter(c => c.simIndex === 4)[0];
		await env.ask('saveContact', {contact: {_id: ann._id, name: {givenName: 'Ann', familyName: 'B'},
			phoneNumbers: [{value: '0612345678', type: 'type_work'}]}});
		assert.deepEqual(writes(env), ['write 4 "Ann B\\\\W" "0612345678"']);
		assert.equal(show((await contacts(env)).filter(x => x.simIndex === 4)[0]), '4 Ann||B 0612345678 type_work');
		env.stop();
	});

	it('saveContact with no name and no number left deletes the entry', async () => {
		const env = await synced();
		const alice = (await contacts(env)).filter(c => c.simIndex === 1)[0];
		const r = await env.ask('saveContact', {contact: {_id: alice._id, name: {}, phoneNumbers: []}});
		assert.deepEqual([r.returnValue, r.success, r.message], [true, true, 'Deleted contact successfully']);
		assert.deepEqual(writes(env), ['delete 1']);
		assert.equal((await contacts(env)).filter(c => c.simIndex === 1).length, 0);
		// a name alone stays a name alone
		const john = (await contacts(env)).filter(c => c.simIndex === 2)[0];
		await env.ask('saveContact', {contact: {_id: john._id, phoneNumbers: []}});
		assert.deepEqual(writes(env), ['delete 1', 'write 2 "John A. Smith" ""']);
		env.stop();
	});

	it('saveContact and deleteContact only for a SIM contact of the SIM in the phone', async () => {
		const env = await synced();
		const alice = (await contacts(env)).filter(c => c.simIndex === 1)[0];
		let r = await env.ask('saveContact', {contact: {_id: 'nope'}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 17]);
		r = await env.ask('deleteContact', {});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 17]);
		await env.db.handle('put', {objects: [{_id: 'g1', _kind: 'com.palm.contact.google:1', accountId: 'g'}]});
		r = await env.ask('deleteContact', {contact: {_id: 'g1'}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 17]);
		await env.db.handle('merge', {objects: [{_id: alice._id, simEntryType: 'sdn'}]});
		r = await env.ask('saveContact', {contact: {_id: alice._id}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 1]);
		await env.db.handle('merge', {objects: [{_id: alice._id, simEntryType: 'adn'}]});
		// another SIM in the phone
		env.sim.imsi = '204160000000001';
		r = await env.ask('deleteContact', {contact: {_id: alice._id}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 12]);
		assert.match(r.errorText, /IMSI number does not match/);
		assert.equal(env.sim.writes.length, 0);
		env.stop();
	});

	it('deleteContact deletes the entry and the contact; an entry already gone is no error', async () => {
		const env = await synced();
		const c = await contacts(env);
		let r = await env.ask('deleteContact', {contact: {_id: c[1]._id}});
		assert.deepEqual([r.returnValue, r.success, r.errorCode], [true, true, 0]);
		assert.equal(env.sim.entries.has(2), false);
		env.sim.entries.delete(4);
		r = await env.ask('deleteContact', {contact: {_id: c[2]._id}});
		assert.equal(r.returnValue, true, JSON.stringify(r));
		assert.deepEqual((await contacts(env)).map(x => x.simIndex), [1, 5, 7]);
		env.sim.fail.simbookDelete = SIMBOOK.FAILED;
		r = await env.ask('deleteContact', {contact: {_id: c[0]._id}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 14]);
		assert.equal((await contacts(env)).length, 3);
		env.stop();
	});

	it('writes one at a time', async () => {
		const env = await synced();
		const c = await contacts(env);
		const replies = await Promise.all([
			env.ask('saveContact', {contact: {_id: c[0]._id, phoneNumbers: [{value: '1'}]}}),
			env.ask('deleteContact', {contact: {_id: c[1]._id}}),
			env.ask('addContact', {contact: {name: {givenName: 'New'}, phoneNumbers: [{value: '2'}]}}),
			env.ask('updateAllSimContacts')
		]);
		for (const r of replies) {
			assert.equal(r.returnValue, true, JSON.stringify(r));
		}
		assert.equal(env.sim.overlapped, false);
		assert.equal(env.sim.writes.length, 3);
		env.stop();
	});

	it('a failed write keeps the contact as it was', async () => {
		const env = await synced();
		const alice = (await contacts(env)).filter(c => c.simIndex === 1)[0];
		env.sim.fail.simbookWrite = SIMBOOK.BUSY;
		const r = await env.ask('saveContact', {contact: {_id: alice._id, phoneNumbers: [{value: '1'}]}});
		assert.deepEqual([r.returnValue, r.errorCode], [false, 10]);
		assert.match(r.errorText, /^Error saving to sim: .* - code - 5$/);
		assert.equal(show((await contacts(env)).filter(c => c.simIndex === 1)[0]), '1 Alice|| +31612345678 type_sim');
		env.stop();
	});

	it('onDelete takes the account\'s contacts and transport', async () => {
		const env = await synced();
		const r = await env.ask('onDelete', {accountId: 'sim-acct-1'});
		assert.equal(r, true);
		assert.equal((await contacts(env)).length, 0);
		assert.equal((await transports(env)).length, 0);
		// the SIM itself is left as it is
		assert.equal(env.sim.entries.size, 6);
		env.stop();
	});

	it('isSimInserted, getSimInfo and nameAndNumberLengthQuery', async () => {
		const env = await synced();
		assert.deepEqual(await env.ask('isSimInserted', {accountId: 'sim-acct-1'}), {simInserted: true, returnValue: true});
		assert.deepEqual(await env.ask('getSimInfo', {accountId: 'sim-acct-1'}),
			{simInserted: true, phoneNumber: '+31612345678', returnValue: true});
		const r = await env.ask('isSimInserted', {accountId: 'nope'});
		assert.equal(r.returnValue, false);
		assert.match(r.errorText, /did not exist/);
		assert.deepEqual(await env.ask('nameAndNumberLengthQuery'), {name: 14, number: 20, returnValue: true});
		env.sim.ready = false;
		assert.deepEqual(await env.ask('nameAndNumberLengthQuery'), {returnValue: true});
		env.stop();
	});

	it('sync reads the SIM, and onCreate and onEnabled have nothing to do', async () => {
		const env = await boot();
		env.sim.set(BOOK);
		assert.equal(await env.ask('onCreate', {accountId: 'x'}), true);
		assert.equal(await env.ask('onEnabled', {accountId: 'x', enabled: true}), true);
		assert.equal((await contacts(env)).length, 0);
		assert.equal(await env.ask('sync', {accountId: 'x'}), true);
		assert.equal((await contacts(env)).length, 5);
		env.stop();
	});
});
