// Copyright (c) 2026 Herman van Hazendonk
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	The service on a stand-in bus, with an in-memory db8 (fakedb.js), and
	behind it a SIM (com.palm.telephony's simbook*, subscriberIdQuery and
	simStatusQuery answering as webos-telephonyd does), the accounts
	service, activitymanager and systemservice.

	Globalization is the device's own (lib/frameworks.js), so the service
	needs a frameworks root: CONTACTS_FRAMEWORKS, or /usr/palm/frameworks on
	a device. FRAMEWORKS is null when there is none, and the tests skip,
	saying so.
*/

const fs = require('fs');
const path = require('path');
const {createPalmbus} = require('./palmbus');
const {createFakeDb} = require('./fakedb');

const SERVICE = path.join(__dirname, '..');
const NAME = 'com.palm.service.contacts.sim';

function frameworksRoot() {
	for (const root of [process.env.CONTACTS_FRAMEWORKS, '/usr/palm/frameworks']) {
		if (root && fs.existsSync(path.join(root, 'globalization'))) {
			return root;
		}
	}
	return null;
}
const FRAMEWORKS = frameworksRoot();
const NO_FRAMEWORKS = FRAMEWORKS ? false : 'needs globalization: set CONTACTS_FRAMEWORKS';

const quiet = {log() {}, warn() {}, error() {}, info() {}, debug() {}};

// webos-telephonyd's simbook errorCodes: the TELEPHONY_ERROR_* plus one
const SIMBOOK = {NOT_SUPPORTED: 1, INVALID: 3, NOT_AVAILABLE: 4, BUSY: 5, FAILED: 6, NOT_FOUND: 7, FULL: 8};

/*
	A SIM: entries by index, as oFono keeps them. The test changes it
	directly (sim.entries, sim.ready, sim.imsi...); fail[method] makes the
	next call of that method fail with that errorCode.
*/
function createSim() {
	const sim = {
		simId: 0, ready: true, rev: 1700000000, imsi: '204080123456789', msisdn: '+31612345678', state: 'simready',
		capacity: 10, nameLength: 14, numberLength: 20, entries: new Map(), fail: {}, writing: 0, overlapped: false,
		writes: []
	};
	sim.set = list => {
		sim.entries = new Map(list.map(e => [e.index, {index: e.index, name: e.name || '', number: e.number || ''}]));
	};

	function error(code, text) {
		return {returnValue: false, simId: sim.simId, errorCode: code, errorText: text || 'fake error ' + code};
	}

	function ok(extra) {
		return Object.assign({returnValue: true, simId: sim.simId, errorCode: 0, errorText: 'success'}, extra);
	}

	async function handle(method, args) {
		if (sim.fail[method] !== undefined) {
			const code = sim.fail[method];
			delete sim.fail[method];
			return error(code);
		}
		if (method === 'subscriberIdQuery') {
			const extended = {simId: sim.simId, platformType: 'gsm'};
			if (sim.imsi) {
				extended.imsi = sim.imsi;
			}
			if (sim.msisdn) {
				extended.msisdn = sim.msisdn;
			}
			return {returnValue: true, simId: sim.simId, extended};
		}
		if (method === 'simStatusQuery') {
			return {returnValue: true, simId: sim.simId, extended: {simId: sim.simId, state: sim.state}};
		}
		if (method === 'simbookStatusQuery') {
			return ok({_rev: sim.rev, extended: {ready: sim.ready, adnReady: sim.ready ? 0 : -1, sdnReady: -1}});
		}
		if (args.simId !== undefined && args.simId !== sim.simId) {
			return error(SIMBOOK.INVALID, 'another slot');
		}
		if (args.type !== 'adn') {
			return error(SIMBOOK.NOT_SUPPORTED);
		}
		if (!sim.ready) {
			return error(SIMBOOK.NOT_AVAILABLE);
		}
		if (method === 'simbookCapacityQuery') {
			return ok({extended: {used: sim.entries.size, capacity: sim.capacity, nameLength: sim.nameLength,
				numberLength: sim.numberLength}});
		}
		if (method === 'simbookEntryMaxLengthQuery') {
			return ok({extended: {name: sim.nameLength, number: sim.numberLength}});
		}
		if (method === 'simbookRead') {
			const entries = [...sim.entries.values()].sort((a, b) => a.index - b.index)
				.filter(e => e.index >= (args.index || 0) && (!args.indexEnd || e.index <= args.indexEnd));
			return ok({entries: entries.map(e => Object.assign({}, e))});
		}
		if (method === 'simbookWrite' || method === 'simbookDelete') {
			// One write at a time, as oFono: another while one is going is refused
			if (sim.writing) {
				sim.overlapped = true;
				return error(SIMBOOK.BUSY);
			}
			sim.writing++;
			try {
				await new Promise(r => setTimeout(r, 5));
				sim.writes.push(Object.assign({method}, args));
				if (method === 'simbookDelete') {
					if (!sim.entries.has(args.index)) {
						return error(SIMBOOK.NOT_FOUND);
					}
					sim.entries.delete(args.index);
					return ok();
				}
				let index = args.index;
				if (!index) {
					for (index = 1; index <= sim.capacity && sim.entries.has(index); index++) {
						// the first free record
					}
					if (index > sim.capacity) {
						return error(SIMBOOK.FULL);
					}
				} else if (!sim.entries.has(index)) {
					return error(SIMBOOK.NOT_FOUND);
				}
				sim.entries.set(index, {index, name: args.name, number: args.number});
				return ok({extended: {newIndex: index}});
			} finally {
				sim.writing--;
			}
		}
		return error(SIMBOOK.NOT_SUPPORTED, 'no ' + method);
	}

	return {sim, handle};
}

async function boot({timeoutsS} = {}) {
	const db = createFakeDb({prefix: 'S'});
	const {sim, handle: telephony} = createSim();
	const calls = [];
	const accounts = [];
	const am = {completeFails: false};
	let pending = 0, last = Date.now(), nextAccount = 1;

	async function onCall(uri, args) {
		pending++;
		last = Date.now();
		try {
			const [, service, method] = /^luna:\/\/([^/]+)\/(.+)$/.exec(uri);
			calls.push({service, method, args});
			if (service === 'com.palm.db') {
				await new Promise(r => setImmediate(r));
				return await db.handle(method, args);
			}
			if (service === 'com.palm.telephony') {
				return await telephony(method, args);
			}
			if (service === 'com.palm.systemservice' && method === 'getPreferences') {
				return {returnValue: true, locale: {languageCode: 'en', countryCode: 'us'}};
			}
			if (service === 'com.palm.service.accounts' && method === 'createAccount') {
				if (accounts.some(a => a.username === args.username)) {
					return {returnValue: false, errorCode: 'DUPLICATE_ACCOUNT', errorText: 'Unable to create a duplicate account'};
				}
				const a = {_id: 'sim-acct-' + nextAccount++, templateId: args.templateId, username: args.username,
					capabilityProviders: args.capabilityProviders};
				accounts.push(a);
				return {returnValue: true, result: a};
			}
			if (service === 'com.palm.service.accounts' && method === 'modifyAccount') {
				const a = accounts.filter(x => x._id === args.accountId)[0];
				if (!a) {
					return {returnValue: false, errorCode: -3, errorText: 'no account ' + args.accountId};
				}
				Object.assign(a, args.object);
				return {returnValue: true};
			}
			if (service === 'com.palm.service.accounts' && method === 'listAccounts') {
				return {returnValue: true, results: accounts.filter(a => !args.templateId || a.templateId === args.templateId)};
			}
			if (service === 'com.palm.activitymanager' && (method === 'adopt' || method === 'monitor')) {
				return [{returnValue: true, adopted: true, subscribed: true}];
			}
			if (service === 'com.palm.activitymanager' && method === 'complete' && am.completeFails) {
				return {returnValue: false, errorCode: -1, errorText: 'no such activity'};
			}
			if (service === 'com.palm.activitymanager' && method === 'create') {
				return {returnValue: true, activityId: 901};
			}
			return {returnValue: true};
		} finally {
			pending--;
			last = Date.now();
		}
	}

	const pb = createPalmbus(onCall);
	const {start} = require(path.join(SERVICE, 'service'));
	const service = await start({palmbus: pb, idleMs: 0, log: quiet, frameworksRoot: FRAMEWORKS, exit() {}, timeoutsS});

	async function settle(ms = 30) {
		for (;;) {
			await new Promise(r => setTimeout(r, 5));
			if (pending === 0 && Date.now() - last >= ms) {
				return;
			}
		}
	}

	async function ask(method, params, caller) {
		const reply = JSON.parse(await pb.request(NAME, method, params || {}, caller));
		await settle();
		return reply;
	}

	return {db, sim, calls, accounts, am, ask, settle, pb, service,
		of: (service2, method) => calls.filter(c => c.service === service2 && c.method === method),
		stop() {
			if (service.bus.stop) {
				service.bus.stop();
			}
		}};
}

module.exports = {boot, FRAMEWORKS, NO_FRAMEWORKS, SERVICE, NAME, SIMBOOK, quiet};
