// Copyright (c) 2026 Herman van Hazendonk
// Derived from the old service's simService.js and simbookFacade.js,
// Copyright (c) 2010-2013 LG Electronics, Inc., licensed under the Apache
// License, Version 2.0.
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	The bus methods of com.palm.service.contacts.sim. README.md says where
	they answer otherwise than the old service did, and why.

	onCreate, onEnabled         the SIM account's provider: nothing to do
	onDelete {accountId}        its contacts and transport go
	sync {accountId}            the SIM read again (Sync Now)
	simStatusChanged            the simSubscribe activity's callback: the SIM
	                            read again, the activity rearmed with the new _rev
	updateAllSimContacts        the SIM read again -> {message, _rev}
	nameAndNumberLengthQuery    -> {name, number}: the longest name and number
	addContact {contact}        a new SIM entry from a contact's name and first number
	saveContact {contact}       a SIM contact (its _id) written again
	deleteContact {contact}     a SIM contact (its _id) deleted
	isSimInserted {accountId}   -> {simInserted}
	getSimInfo {accountId}      -> {simInserted, phoneNumber}

	The methods that read or write the SIM run one at a time: oFono takes one
	write at a time and refuses another with InProgress.
*/

const mojo = require('./mojo');
const {SIM_KIND, ENTRY_TYPE, splitLabel, digits} = require('./entries');
const {SIM_STATUS, TRANSPORT_KIND} = require('./accounts');
const {SIMBOOK_ERROR} = require('./telephony');

const SERVICE = 'com.palm.service.contacts.sim';
const AM = 'luna://com.palm.activitymanager';
const LONG_TIMEOUT_S = 3600;
const TIMEOUTS = {onDelete: 3600, onEnabled: 3600, simStatusChanged: 3600, updateAllSimContacts: 3600, sync: 3600,
	addContact: 300, saveContact: 300, deleteContact: 300};

const NAMES = ['onCreate', 'onEnabled', 'onDelete', 'sync', 'nameAndNumberLengthQuery', 'updateAllSimContacts',
	'simStatusChanged', 'addContact', 'saveContact', 'deleteContact', 'isSimInserted', 'getSimInfo'];

// The old service's errorCodes, and one of its own for a contact that is not there or not given.
const ERROR = {WRONG_TYPE: 1, NOT_READY: 2, OUT_OF_RANGE: 3, NO_LENGTHS: 5, NAME_TOO_LONG: 6, NUMBER_TOO_LONG: 7,
	BOTH_TOO_LONG: 8, WRITE_FAILED: 10, OTHER_SIM: 12, FULL: 13, DELETE_FAILED: 14, NO_SIM: 16, NO_CONTACT: 17,
	BAD_NUMBER: 18};

// The simSubscribe activity: simbookStatusQuery's _rev not the one last read.
function trigger(rev) {
	return {method: 'palm://com.palm.telephony/simbookStatusQuery', params: {subscribe: true},
		compare: {key: '_rev', value: rev}};
}

function callback(rev) {
	return {method: 'palm://' + SERVICE + '/simStatusChanged', params: {revChangedStart: rev}};
}

function activitySpec(rev) {
	return {
		activity: {
			type: {persist: true},
			name: 'simSubscribe',
			description: 'This is the activity for subscribing to sim changes',
			trigger: trigger(rev),
			callback: callback(rev)
		},
		start: true,
		replace: true
	};
}

function fail(code, message) {
	const e = new Error(message);
	e.errorCode = code;
	return e;
}

function isObject(v) {
	return !!v && typeof v === 'object' && !Array.isArray(v);
}

function createCommands({db, call, telephony, accounts, entries, log = console, timeoutsS = {}}) {
	let queue = Promise.resolve();
	// fn run after every SIM operation before it.
	function serial(fn) {
		const run = queue.then(fn, fn);
		queue = run.catch(() => {});
		return run;
	}

	async function simContacts(accountId) {
		return db.find({from: SIM_KIND, where: [{prop: 'accountId', op: '=', val: accountId}]});
	}

	/*
		The SIM read again: its account made or marked inserted, and its
		contacts in db8 made what its entries are. -> {message, _rev}. What
		it throws has the _rev of the status it was for, as _rev.
	*/
	async function updateAll() {
		const st = await telephony.status();
		try {
			return await readSim(st);
		} catch (e) {
			if (e && typeof e === 'object') {
				e._rev = st.rev;
			}
			throw e;
		}
	}

	async function readSim(st) {
		if (!st.ready) {
			// No phonebook: the SIM is out, locked, or not read yet. Only an absent SIM is marked removed.
			const state = await telephony.simState(st.simId);
			if (state === 'simnotfound' || state === 'siminvalid') {
				await accounts.othersRemoved(null);
			}
			return {message: 'The SIM phonebook is not ready' + (state ? ' (' + state + ')' : ''), _rev: st.rev};
		}
		const sub = await telephony.subscriber(st.simId);
		if (!sub.imsi) {
			throw fail(ERROR.NO_SIM, 'SimAssistant.createSimAccountIfNeeded: could not get the imsi number from the sim');
		}
		const transport = await accounts.inserted(sub.imsi, sub.number);
		const onSim = await telephony.read(st.simId);
		const stored = await simContacts(transport.accountId);

		// The contact of each index; a second one for an index, or one of another type, goes.
		const byIndex = new Map(), gone = [];
		for (const c of stored) {
			if (c.simEntryType === ENTRY_TYPE && typeof c.simIndex === 'number' && !byIndex.has(c.simIndex)) {
				byIndex.set(c.simIndex, c);
			} else {
				gone.push(c._id);
			}
		}
		const added = [], changed = [];
		for (const e of onSim) {
			if (!e.name && !e.number) {
				continue;
			}
			const c = byIndex.get(e.index);
			byIndex.delete(e.index);
			if (!c) {
				added.push(entries.record(transport.accountId, e));
			} else if (!entries.same(c, e)) {
				// In place, so that the contact stays the person's
				const f = entries.fields(e);
				changed.push({_id: c._id, name: f.name, phoneNumbers: f.phoneNumbers});
			}
		}
		for (const c of byIndex.values()) {
			gone.push(c._id);
		}
		await db.put(added);
		await db.merge(changed);
		await db.del(gone);
		const message = 'Done - Processed ' + onSim.length + ' contacts from the sim - Deleted ' + gone.length +
			' contacts from the db - Added ' + added.length + ' contacts to the db - Changed ' + changed.length;
		log.log(SERVICE + ': ' + message);
		return {message, _rev: st.rev};
	}

	// The activity started again for the new _rev; made again when it cannot be.
	async function rearm(rev, activity) {
		try {
			await call(AM + '/complete', {activityId: activity.activityId, restart: true, trigger: trigger(rev),
				callback: callback(rev)});
			return;
		} catch (e) {
			log.log(SERVICE + ': completing simSubscribe (' + activity.activityId + ') failed (' +
				((e && e.message) || e) + '), creating it again');
		}
		await call(AM + '/create', activitySpec(rev));
	}

	async function simStatusChanged(params) {
		const activity = params.$activity;
		const fired = activity && activity.trigger;
		if (fired && fired.returnValue === false) {
			// No SIM phonebook to watch (no telephony, or an error that would come back on every
			// try): the watch stops; the boot activity starts it again on the next boot.
			if (activity.activityId !== undefined) {
				await call(AM + '/cancel', {activityId: activity.activityId});
			}
			return {message: 'Not a sim enabled device (' + (fired.errorText || fired.errorCode) + '). ' +
				'Subscribing to simbook changes will be no longer be performed'};
		}
		let result;
		try {
			result = await serial(updateAll);
		} catch (e) {
			// Rearmed for the _rev it failed on: tried again when the phonebook comes or goes, not at once
			log.error(SERVICE + ': reading the SIM failed: ' + ((e && e.stack) || e));
			result = {message: (e && e.message) || String(e), _rev: typeof (e && e._rev) === 'number' ? e._rev : -1};
		}
		let rev = result._rev;
		if (rev === -1 && fired && typeof fired._rev === 'number') {
			rev = fired._rev;
		}
		if (activity && activity.activityId !== undefined) {
			await rearm(rev, activity);
		}
		return result;
	}

	// The checks of the old service's doPrepWorkForASaveOrAdd: name and number lengths.
	async function checkLengths(simId, out) {
		let max;
		try {
			max = await telephony.maxLength(simId);
		} catch (e) {
			throw fail(ERROR.NO_LENGTHS, 'Error saving to sim: Getting name and number length failed!');
		}
		const nameOk = typeof max.name !== 'number' || out.name.length <= max.name;
		const numberOk = typeof max.number !== 'number' || digits(out.number) <= max.number;
		if (!nameOk && !numberOk) {
			throw fail(ERROR.BOTH_TOO_LONG, 'Error saving to sim: Name and Number are to long. Max name is ' + max.name +
				' characters and Max number is ' + max.number + 'characters');
		}
		if (!nameOk) {
			throw fail(ERROR.NAME_TOO_LONG, 'Error saving to sim: Name is to long. Max is ' + max.name + ' characters');
		}
		if (!numberOk) {
			throw fail(ERROR.NUMBER_TOO_LONG, 'Error saving to sim: Number is to long. Max is ' + max.number +
				' characters');
		}
	}

	function writeFailed(e) {
		const code = e && e.errorCode;
		if (code === SIMBOOK_ERROR.FULL) {
			return fail(ERROR.FULL, 'Error saving to sim: Out of space!');
		}
		if (code === SIMBOOK_ERROR.NOT_FOUND) {
			return fail(ERROR.OUT_OF_RANGE, 'Error saving to sim: Index to save to is out of range!');
		}
		return fail(ERROR.WRITE_FAILED, 'Error saving to sim: ' + ((e && e.message) || e) + ' - code - ' + code);
	}

	// The SIM a request is for: ready, with its IMSI. -> {simId, imsi, number}
	async function readySim(what) {
		const st = await telephony.status();
		if (!st.ready) {
			throw fail(ERROR.NOT_READY, 'Error ' + what + ' sim: Simbook to write to is not ready!');
		}
		const sub = await telephony.subscriber(st.simId);
		if (!sub.imsi) {
			throw fail(ERROR.NO_SIM, 'Error ' + what + ' sim: could not get the imsi number from the sim');
		}
		return {simId: st.simId, imsi: sub.imsi, number: sub.number};
	}

	// A stored SIM contact, on the SIM that is in the phone: -> {stored, sim}
	async function storedOnSim(params, what) {
		const contact = params.contact;
		const id = isObject(contact) ? contact._id : undefined;
		const stored = id ? (await db.get([id]))[0] : null;
		if (!stored || stored._del || stored._kind !== SIM_KIND) {
			throw fail(ERROR.NO_CONTACT, 'You must specify a contact object to ' + what + '!');
		}
		if (stored.simEntryType !== ENTRY_TYPE) {
			throw fail(ERROR.WRONG_TYPE, 'Error ' + what + ' sim: You can only ' + what + ' contacts of the type adn! ' +
				'The type tried was: ' + stored.simEntryType);
		}
		const sim = await readySim(what === 'save' ? 'saving to' : 'deleting from');
		const transport = await accounts.byAccountId(stored.accountId);
		if (!transport || transport.imsi !== sim.imsi) {
			throw fail(ERROR.OTHER_SIM, 'Error ' + (what === 'save' ? 'saving to' : 'deleting from') +
				' sim: IMSI number does not match current sim IMSI number');
		}
		return {stored, sim};
	}

	async function deleteEntry(stored, sim) {
		try {
			await telephony.del(sim.simId, stored.simIndex);
		} catch (e) {
			// Gone from the SIM already: what was asked for
			if (!e || e.errorCode !== SIMBOOK_ERROR.NOT_FOUND) {
				throw fail(ERROR.DELETE_FAILED, 'Error deleting from sim: ' + ((e && e.message) || e) + ' - code - ' +
					(e && e.errorCode));
			}
		}
		await db.del([stored._id]);
		return {success: true, errorCode: 0, message: 'Deleted contact successfully'};
	}

	async function addContact(params) {
		const contact = params.contact;
		if (!isObject(contact)) {
			throw fail(ERROR.NO_CONTACT, 'You must specify a contact object to add!');
		}
		return serial(async () => {
			const sim = await readySim('saving to');
			const out = entries.toSim(contact, false);
			if (!out) {
				throw fail(ERROR.BAD_NUMBER, 'Error saving to sim: the SIM cannot take this number');
			}
			if (!out.name && !out.number) {
				throw fail(ERROR.NO_CONTACT, 'Error saving to sim: the contact has no name and no number');
			}
			await checkLengths(sim.simId, out);
			const transport = await accounts.inserted(sim.imsi, sim.number);
			let index;
			try {
				index = await telephony.write(sim.simId, 0, out.name, out.number);
			} catch (e) {
				throw writeFailed(e);
			}
			const put = await db.put([entries.record(transport.accountId, {index, name: out.name, number: out.number})]);
			return {success: true, errorCode: 0, message: 'Saved contact successfully', extended: {newIndex: index},
				imsiNumber: sim.imsi, accountId: transport.accountId, contactId: put[0] && put[0].id};
		});
	}

	async function saveContact(params) {
		return serial(async () => {
			const {stored, sim} = await storedOnSim(params, 'save');
			const merged = Object.assign({}, stored, params.contact);
			// A name with a label on the SIM keeps one, for the number's type
			const entry = (await telephony.read(sim.simId)).filter(e => e.index === stored.simIndex)[0];
			const out = entries.toSim(merged, !!entry && splitLabel(entry.name).suffixed);
			if (!out) {
				throw fail(ERROR.BAD_NUMBER, 'Error saving to sim: the SIM cannot take this number');
			}
			if (!out.name && !out.number) {
				// Nothing left of the entry
				return deleteEntry(stored, sim);
			}
			await checkLengths(sim.simId, out);
			try {
				await telephony.write(sim.simId, stored.simIndex, out.name, out.number);
			} catch (e) {
				throw writeFailed(e);
			}
			// What a read of the SIM makes of it, so that the next read finds nothing changed
			const f = entries.fields({name: out.name, number: out.number});
			await db.merge([{_id: stored._id, name: f.name, phoneNumbers: f.phoneNumbers}]);
			return {success: true, errorCode: 0, message: 'Saved contact successfully',
				extended: {newIndex: stored.simIndex}, imsiNumber: sim.imsi};
		});
	}

	async function deleteContact(params) {
		return serial(async () => {
			const {stored, sim} = await storedOnSim(params, 'delete');
			return deleteEntry(stored, sim);
		});
	}

	async function onDelete(params) {
		const accountId = params.accountId;
		if (!accountId) {
			throw new Error('SimAssistant.simOnDeleteAccount: you must specify an accountId');
		}
		const contacts = await simContacts(accountId);
		log.log(SERVICE + ': deleting the ' + contacts.length + ' contacts of account ' + accountId);
		await db.del(contacts.map(c => c._id));
		const transport = await accounts.byAccountId(accountId);
		if (transport) {
			await db.del([transport._id]);
		}
		return true;
	}

	async function transportOf(params, what) {
		if (!params.accountId) {
			throw new Error('SimAssistant.' + what + ': you must specify an accountId for the sim account');
		}
		const t = await accounts.byAccountId(params.accountId);
		if (!t) {
			throw new Error('SimAssistant.' + what + ': the accountId you passed in did not exist in the list of ' +
				'available sim transports');
		}
		return t;
	}

	async function isSimInserted(params) {
		const t = await transportOf(params, 'isSimInserted');
		return {simInserted: t.simInserted === SIM_STATUS.READY};
	}

	async function getSimInfo(params) {
		const t = await transportOf(params, 'getSimInfo');
		return {simInserted: t.simInserted === SIM_STATUS.READY, phoneNumber: t.phoneNumber};
	}

	async function nameAndNumberLengthQuery() {
		const st = await telephony.status();
		try {
			const max = await telephony.maxLength(st.simId);
			const out = {};
			for (const k of ['name', 'number']) {
				if (typeof max[k] === 'number') {
					out[k] = max[k];
				}
			}
			return out;
		} catch (e) {
			log.error(SERVICE + ': name and number length: ' + ((e && e.message) || e));
			return {};
		}
	}

	const commands = {
		onCreate: () => true,
		onEnabled: () => true,
		onDelete,
		sync: () => serial(updateAll).then(() => true),
		nameAndNumberLengthQuery,
		updateAllSimContacts: () => serial(updateAll),
		simStatusChanged,
		addContact, saveContact, deleteContact, isSimInserted, getSimInfo
	};
	const methods = {};
	for (const name of NAMES) {
		methods[name] = mojo.method(SERVICE, name, commands[name], {timeoutS: timeoutsS[name] || TIMEOUTS[name] ||
			mojo.DEFAULT_TIMEOUT_S, log, subscribe: call.subscribe});
	}
	return methods;
}

module.exports = {createCommands, SERVICE, NAMES, LONG_TIMEOUT_S, TIMEOUTS, ERROR, trigger, callback, activitySpec,
	TRANSPORT_KIND};
