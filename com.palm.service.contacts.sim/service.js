// Copyright (c) 2026 Herman van Hazendonk
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	com.palm.service.contacts.sim: the contacts on the SIM, as contacts of a
	SIM account in db8, read again when the SIM's phonebook comes or goes,
	and written back to the SIM when the Contacts app changes one.

	The launcher (run-js-service -> jsservicelauncher's bootstrap-node.js)
	requires this directory, as it has a package.json, and calls run().
	Nothing starts on require, so a test can start() it on a stand-in bus.
	The methods are in lib/commands.js.

	Globalization is loaded from the device's frameworks (lib/frameworks.js),
	for the locale the system has: it parses the names on the SIM as the
	contacts framework parsed them, and formats the account's phone number.
*/

const {createBus} = require('./lib/bus');
const {createDb} = require('./lib/db');
const {loadGlobalization} = require('./lib/frameworks');
const {createTelephony} = require('./lib/telephony');
const {createAccounts} = require('./lib/accounts');
const {createEntries} = require('./lib/entries');
const {createCommands, SERVICE, NAMES, LONG_TIMEOUT_S} = require('./lib/commands');
const {palmCall} = require('./lib/mojo');

const NAME = SERVICE;
const SYSTEM = 'luna://com.palm.systemservice';

// The system locale, as mojoservice read it for the frameworks: en/us when it cannot be had.
async function locale(call, log) {
	try {
		const r = await call(SYSTEM + '/getPreferences', {keys: ['locale']});
		const l = r.locale || {};
		return {language: l.languageCode || 'en', region: l.countryCode || 'us'};
	} catch (e) {
		log.error(NAME + ': no locale (' + ((e && e.message) || e) + '), using en_us');
		return {language: 'en', region: 'us'};
	}
}

/*
	start({palmbus, ...}): the service on that bus. frameworksRoot is where
	globalization is (the device's /usr/palm/frameworks by default);
	timeoutsS ({method: seconds}) is for tests.
*/
async function start({palmbus, exit, idleMs, log = console, frameworksRoot, timeoutsS} = {}) {
	const bus = createBus({palmbus, name: NAME, exit, idleMs, log});
	const call = palmCall(Object.assign((uri, args, opts) => bus.call(uri, args, opts), {subscribe: bus.subscribe}));
	// The methods answer from the start; a call that comes in while the frameworks load waits.
	const ready = (async () => {
		const {language, region} = await locale(call, log);
		const G = loadGlobalization({root: frameworksRoot, language, region});
		const db = createDb({call});
		const telephony = createTelephony({call});
		const accounts = createAccounts({call, db, G, log});
		const entries = createEntries({G});
		const methods = createCommands({db, call, telephony, accounts, entries, log, timeoutsS});
		log.log(NAME + ': up (' + Object.keys(methods).length + ' methods, ' + language + '_' + region + ', node ' +
			process.version + ')');
		return methods;
	})();
	const table = {};
	for (const name of NAMES) {
		table[name] = {
			raw: true,
			timeoutMs: (LONG_TIMEOUT_S + 10) * 1000,
			handler: async (params, ctx) => (await ready)[name].handler(params, ctx)
		};
	}
	bus.serve(table);
	const methods = await ready;
	return {bus, methods};
}

let running = null;
function run() {
	if (running) {
		return running;
	}
	process.title = NAME;
	// palmbus is the launcher's: it is there on the device and nowhere else.
	running = start({palmbus: require('palmbus')});
	running.catch(e => {
		console.error(NAME + ': failed to start: ' + ((e && e.stack) || e));
		process.exit(1);
	});
	return running;
}

module.exports = {start, run, NAME};

if (require.main === module) {
	run();
}
