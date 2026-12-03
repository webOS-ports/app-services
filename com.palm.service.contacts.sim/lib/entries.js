// Copyright (c) 2026 Herman van Hazendonk
// Derived from the old service's simbookFacade.js and the contacts
// framework's SimContact.js, Contact.js and Name.js, Copyright (c) 2009-2013
// LG Electronics, Inc., licensed under the Apache License, Version 2.0.
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	A SIM entry ({index, name, number}) and the contact record that stands
	for it in db8 (com.palm.contact.sim:1), both ways.

	A SIM entry has a name and a number, nothing else. The name may end in a
	label, as some phones wrote them: "Ann\M" is Ann's mobile number; \W
	work, \H home, any other letter other. Without one the number is a
	"type_sim" number. The record has the name as Globalization parses it
	(the framework's Name.parseName) and the number with its type.

	The record is made the same way from the same entry, so a record and an
	entry are the same when the record made from the entry has the same name
	and number: that is how a read of the SIM finds what changed.
*/

const SIM_KIND = 'com.palm.contact.sim:1';
const ENTRY_TYPE = 'adn';

const TYPE = {SIM: 'type_sim', WORK: 'type_work', MOBILE: 'type_mobile', HOME: 'type_home', OTHER: 'type_other'};
const SUFFIX = {W: TYPE.WORK, M: TYPE.MOBILE, H: TYPE.HOME, O: TYPE.OTHER};
const NAME_FIELDS = ['givenName', 'middleName', 'familyName', 'honorificPrefix', 'honorificSuffix'];

function str(v) {
	return typeof v === 'string' ? v : '';
}

/*
	The name of a SIM entry without its label, and the type the label gives
	the number: {name, type, suffixed}. A name of one character has none,
	as in the old service ("\M" alone is a mobile number with no name).
*/
function splitLabel(simName) {
	const name = str(simName);
	if (name.length > 1 && name.charAt(name.length - 2) === '\\') {
		const letter = name.charAt(name.length - 1).toUpperCase();
		return {name: name.slice(0, -2), type: SUFFIX[letter] || TYPE.OTHER, suffixed: true};
	}
	return {name, type: TYPE.SIM, suffixed: false};
}

// The label a name gets for a number of that type, when the SIM's entry had one.
function addLabel(name, type) {
	for (const letter of Object.keys(SUFFIX)) {
		if (SUFFIX[letter] === type && letter !== 'O') {
			return name + '\\' + letter;
		}
	}
	return name + '\\O';
}

/*
	A number as the SIM takes it: digits, *, #, the pauses (",", and "p" as
	","), "?", and "+" at the start only. The spaces, dashes, brackets, dots
	and slashes of a formatted number are left out. -> null when anything
	else is left.
*/
function simNumber(number) {
	let n = str(number).trim().replace(/[\s\-().\/]/g, '').replace(/[pP]/g, ',');
	if (!/^\+?[0-9*#,?]*$/.test(n)) {
		return null;
	}
	return n;
}

// The digits a number takes on the SIM: all but a leading "+".
function digits(number) {
	return str(number).replace(/^\+/, '').length;
}

function createEntries({G}) {
	function parseName(full) {
		const p = G.Name.parsePersonalName(str(full).trim()) || {};
		return {
			givenName: str(p.givenName), middleName: str(p.middleName), familyName: str(p.familyName),
			honorificPrefix: str(p.prefix), honorificSuffix: str(p.suffix)
		};
	}

	// The framework's Name.getFullName.
	function fullName(name) {
		name = name || {};
		return str(G.Name.formatPersonalName({
			prefix: name.honorificPrefix, givenName: name.givenName, middleName: name.middleName,
			familyName: name.familyName, suffix: name.honorificSuffix
		}, G.Name.longName)).trim();
	}

	// The name and numbers of a record made from an entry: what is compared.
	function fields(entry) {
		const {name, type} = splitLabel(entry.name);
		const phoneNumbers = str(entry.number) ? [{value: entry.number, type, primary: false}] : [];
		return {name: parseName(name), phoneNumbers};
	}

	/*
		A new record for an entry, as the framework made a new SimContact: its
		fields in their order, with their defaults.
	*/
	function record(accountId, entry) {
		const f = fields(entry);
		return {
			_kind: SIM_KIND, accounts: [], accountId, addresses: [], anniversary: '', birthday: '', displayName: '',
			emails: [], gender: '', ims: [], name: f.name, nickname: '', note: '', organizations: [],
			phoneNumbers: f.phoneNumbers, photos: [], syncSource: {name: null, extended: {}}, tags: [], urls: [],
			relations: [], simIndex: entry.index, simEntryType: ENTRY_TYPE
		};
	}

	function key(name, phoneNumbers) {
		return JSON.stringify([NAME_FIELDS.map(k => str((name || {})[k])),
			(phoneNumbers || []).filter(p => p && str(p.value)).map(p => [str(p.value), str(p.type)])]);
	}

	// True when the record is what the entry makes.
	function same(rec, entry) {
		const f = fields(entry);
		return key(rec.name, rec.phoneNumbers) === key(f.name, f.phoneNumbers);
	}

	/*
		What to write to the SIM for a contact record: {name, number} with the
		name as the framework formatted it and the first number as the SIM
		takes it, the name labelled when keepLabel (the entry had a label).
		-> null for a number the SIM cannot take.
	*/
	function toSim(contact, keepLabel) {
		const first = (contact.phoneNumbers || []).filter(p => p && str(p.value).trim())[0];
		const number = simNumber(first ? first.value : '');
		if (number === null) {
			return null;
		}
		let name = fullName(contact.name);
		if (keepLabel && name) {
			name = addLabel(name, first ? str(first.type) : '');
		}
		return {name, number};
	}

	return {parseName, fullName, fields, record, same, toSim};
}

module.exports = {createEntries, splitLabel, addLabel, simNumber, digits, SIM_KIND, ENTRY_TYPE, TYPE};
