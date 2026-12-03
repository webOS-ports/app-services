// Copyright (c) 2026 Herman van Hazendonk
// Derived from the old service's simbookFacade.js, Copyright (c) 2010-2013
// LG Electronics, Inc., licensed under the Apache License, Version 2.0.
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	The SIM's phonebook (ADN) through com.palm.telephony's simbook* methods,
	and who the SIM is through subscriberIdQuery. The old service called a
	TIL that had imsiQuery and phoneNumberQuery; LuneOS's telephony has
	subscriberIdQuery for both.

	Every call names the slot (simId) the status query answered for, so that
	the phonebook read, written and identified is the same SIM's even if the
	default voice SIM changes in between.

	A call that fails throws, as palmCall throws (mojo.js): errorCode the
	telephony's, which for the simbook methods is its TELEPHONY_ERROR_* plus
	one (SIMBOOK_ERROR below).
*/

const TELEPHONY = 'luna://com.palm.telephony';

// webos-telephonyd's simbook errorCodes (telephonyservice_simbook.c)
const SIMBOOK_ERROR = {
	NOT_SUPPORTED: 1, INTERNAL: 2, INVALID: 3, NOT_AVAILABLE: 4, BUSY: 5, FAILED: 6, NOT_FOUND: 7, FULL: 8
};

function withSim(simId, args) {
	return simId === undefined || simId === null ? args : Object.assign({simId}, args);
}

function createTelephony({call}) {
	/*
		-> {ready, rev, simId}: ready when the ADN phonebook can be read and
		written; rev the reply's _rev (-1 without one). A failed call is not
		ready, rev -1, as the old service took a TIL that did not answer.
	*/
	async function status() {
		let r;
		try {
			r = await call(TELEPHONY + '/simbookStatusQuery', {});
		} catch (e) {
			return {ready: false, rev: -1, simId: undefined, error: e};
		}
		const extended = r.extended || {};
		return {
			ready: typeof extended.adnReady === 'number' && extended.adnReady > -1,
			rev: typeof r._rev === 'number' ? r._rev : -1,
			simId: r.simId
		};
	}

	// -> {used, capacity, nameLength, numberLength}, each only when the SIM says it
	async function capacity(simId) {
		const r = await call(TELEPHONY + '/simbookCapacityQuery', withSim(simId, {type: 'adn'}));
		return r.extended || {};
	}

	// -> {name, number}: the longest name and number an entry takes, when the SIM says
	async function maxLength(simId) {
		const r = await call(TELEPHONY + '/simbookEntryMaxLengthQuery', withSim(simId, {type: 'adn'}));
		return r.extended || {};
	}

	// -> [{index, name, number}], every entry
	async function read(simId) {
		const r = await call(TELEPHONY + '/simbookRead', withSim(simId, {type: 'adn', index: 0, indexEnd: 0}));
		return (r.entries || []).filter(e => e && typeof e.index === 'number' && e.index > 0).map(e => ({
			index: e.index,
			name: typeof e.name === 'string' ? e.name : '',
			number: typeof e.number === 'string' ? e.number : ''
		}));
	}

	// index 0 adds the entry in a free record: -> the entry's index
	async function write(simId, index, name, number) {
		const r = await call(TELEPHONY + '/simbookWrite', withSim(simId, {type: 'adn', index, name, number}));
		const newIndex = r.extended && r.extended.newIndex;
		if (typeof newIndex !== 'number' || newIndex < 1) {
			const e = new Error('simbookWrite gave no index');
			e.errorCode = SIMBOOK_ERROR.INTERNAL;
			throw e;
		}
		return newIndex;
	}

	async function del(simId, index) {
		await call(TELEPHONY + '/simbookDelete', withSim(simId, {type: 'adn', index}));
	}

	// -> {imsi, number}, either '' when the SIM does not say it
	async function subscriber(simId) {
		const r = await call(TELEPHONY + '/subscriberIdQuery', withSim(simId, {}));
		const extended = r.extended || {};
		return {
			imsi: typeof extended.imsi === 'string' ? extended.imsi : '',
			number: typeof extended.msisdn === 'string' ? extended.msisdn : ''
		};
	}

	/*
		The SIM's state as simStatusQuery has it ("simnotfound", "siminvalid",
		"simready", "pinrequired", ...); '' when it cannot be had.
	*/
	async function simState(simId) {
		try {
			const r = await call(TELEPHONY + '/simStatusQuery', withSim(simId, {}));
			return (r.extended && typeof r.extended.state === 'string') ? r.extended.state : '';
		} catch (e) {
			return '';
		}
	}

	return {status, capacity, maxLength, read, write, del, subscriber, simState};
}

module.exports = {createTelephony, SIMBOOK_ERROR, TELEPHONY};
