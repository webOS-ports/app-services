// Copyright (c) 2026 Herman van Hazendonk
// Derived from the old service's accountsFacade.js and
// simAccountTransport.js, Copyright (c) 2010-2013 LG Electronics, Inc.,
// licensed under the Apache License, Version 2.0.
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

/*
	The SIM accounts: one com.palm.sim account per SIM that was ever in the
	phone, and its transport record (com.palm.account.transport.sim:1),
	which ties the account to the SIM's IMSI and says whether that SIM is
	the one inserted.

	The account's username is the SIM's number, formatted for its country,
	or its IMSI when the SIM does not give its number; "SIMREMOVED " before
	it while the SIM is out (the accounts app shows that as "SIM removed").
*/

const ACCOUNTS = 'luna://com.palm.service.accounts';
const TRANSPORT_KIND = 'com.palm.account.transport.sim:1';
const TEMPLATE = 'com.palm.sim';
const PROVIDER = 'com.palm.sim.contacts';
const REMOVED = 'SIMREMOVED ';

// simInserted, as the old service stored it
const SIM_STATUS = {NOT_FOUND: 0, READY: 1, NOT_READY: 2};

function createAccounts({call, db, G, log = console}) {
	// AccountsFacade.makeUserName
	function userName(phoneNumber, imsi) {
		if (!phoneNumber || typeof phoneNumber !== 'string') {
			return imsi || '';
		}
		let name = '';
		try {
			const parsed = imsi ? G.Phone.parseImsi(imsi) : null;
			if (parsed && parsed.mcc) {
				// Not formatted for the SIM's country when the phone is set to another
				const here = G.Phone._getNormalizedPhoneRegion(G.Locale.getCurrentPhoneRegion());
				const there = G.Phone._getNormalizedPhoneRegion(G.Phone.getCountryCodeForMCC(parsed.mcc) || 'us');
				name = here === there ?
					G.Format.formatPhoneNumber(G.Phone.parsePhoneNumber(phoneNumber, undefined, parsed.mcc), undefined,
						parsed.mcc) : phoneNumber;
			}
			if (!name) {
				name = G.Format.formatPhoneNumber(G.Phone.parsePhoneNumber(phoneNumber));
			}
		} catch (e) {
			log.error('sim: formatting ' + phoneNumber + ' failed: ' + ((e && e.message) || e));
		}
		return name || phoneNumber;
	}

	/*
		-> the new account's id. When a SIM account of that name is there
		already (its transport record was lost), that account is the SIM's.
	*/
	async function create(phoneNumber, imsi) {
		const username = userName(phoneNumber, imsi);
		let r;
		try {
			r = await call(ACCOUNTS + '/createAccount', {
				templateId: TEMPLATE,
				capabilityProviders: [{capability: 'CONTACTS', id: PROVIDER}],
				credentials: {},
				config: {},
				username
			});
		} catch (e) {
			if (!e || e.errorCode !== 'DUPLICATE_ACCOUNT') {
				throw e;
			}
			const list = await call(ACCOUNTS + '/listAccounts', {templateId: TEMPLATE});
			const same = (list.results || []).filter(a => a.username === username)[0];
			if (!same) {
				throw e;
			}
			log.log('sim: the account ' + same._id + ' of ' + username + ' was there already');
			return same._id;
		}
		const id = r.result && r.result._id;
		if (!id) {
			throw new Error('createAccount gave no account');
		}
		return id;
	}

	// The account's username, with the SIM removed or not.
	async function setRemoved(transport, removed) {
		const name = userName(transport.phoneNumber, transport.imsi);
		await call(ACCOUNTS + '/modifyAccount', {accountId: transport.accountId,
			object: {username: removed ? REMOVED + name : name}});
	}

	async function find(where) {
		return db.find({from: TRANSPORT_KIND, where});
	}

	async function byImsi(imsi) {
		return (await find([{prop: 'imsi', op: '=', val: imsi}]))[0] || null;
	}

	async function byAccountId(accountId) {
		return (await find([{prop: 'accountId', op: '=', val: accountId}]))[0] || null;
	}

	/*
		The transport of the SIM with that IMSI, marked inserted (its account
		no longer "removed"); the account and the transport are made for a SIM
		that was not in the phone before. Every other SIM is marked not
		inserted.
	*/
	async function inserted(imsi, phoneNumber) {
		let t = await byImsi(imsi);
		if (!t) {
			const accountId = await create(phoneNumber, imsi);
			t = {_kind: TRANSPORT_KIND, accountId, imsi, phoneNumber: phoneNumber || '', simInserted: SIM_STATUS.READY};
			const r = await db.put([t]);
			t._id = r[0] && r[0].id;
			log.log('sim: account ' + accountId + ' for a new SIM');
		} else if (t.simInserted !== SIM_STATUS.READY || (phoneNumber && t.phoneNumber !== phoneNumber)) {
			t.simInserted = SIM_STATUS.READY;
			t.phoneNumber = phoneNumber || t.phoneNumber;
			await db.merge([{_id: t._id, simInserted: t.simInserted, phoneNumber: t.phoneNumber}]);
			await setRemoved(t, false);
		}
		await othersRemoved(imsi);
		return t;
	}

	// Every SIM but the one with that IMSI (none: every SIM) marked not inserted.
	async function othersRemoved(imsi) {
		const ready = await find([{prop: 'simInserted', op: '=', val: SIM_STATUS.READY}]);
		for (const t of ready) {
			if (t.imsi === imsi) {
				continue;
			}
			await db.merge([{_id: t._id, simInserted: SIM_STATUS.NOT_FOUND}]);
			try {
				await setRemoved(t, true);
			} catch (e) {
				log.error('sim: marking account ' + t.accountId + ' removed failed: ' + ((e && e.message) || e));
			}
		}
	}

	return {userName, create, setRemoved, byImsi, byAccountId, inserted, othersRemoved};
}

module.exports = {createAccounts, SIM_STATUS, TRANSPORT_KIND, TEMPLATE, REMOVED};
