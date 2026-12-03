# com.palm.service.contacts.sim

The contacts on the SIM card. They appear as the contacts of a SIM account,
one account per SIM that has been in the phone. The SIM is read again whenever
its phonebook comes or goes. When the Contacts app changes or deletes a SIM
contact, the change is written back to the SIM.

This service replaces the legacy webOS service of the same name
(simService.js, simbookFacade.js, simAccountTransport.js and accountsFacade.js,
Copyright (c) 2010-2013 LG Electronics, Apache-2.0). It is rewritten for
Node >= 22, in the style of com.palm.service.contacts. Its bus methods, db8
kinds and activity are the ones the legacy service had.

## Pieces

| | |
|---|---|
| `service.js` | Starts the service. Loads Globalization for the system locale. |
| `lib/commands.js` | The bus methods. |
| `lib/telephony.js` | `com.palm.telephony`'s `simbook*`, `subscriberIdQuery` and `simStatusQuery` (webos-telephonyd). |
| `lib/entries.js` | Turns a SIM entry (one name string and one number) into a `com.palm.contact.sim:1` contact, and a contact back into an entry. |
| `lib/accounts.js` | The `com.palm.sim` accounts and their `com.palm.account.transport.sim:1` records. |
| `lib/bus.js`, `errors.js`, `mojo.js`, `db.js`, `frameworks.js` | Copies of com.palm.service.contacts' files. Keep them in step. |

The `simSubscribe` activity is created at boot from `activities/`. It
subscribes to `simbookStatusQuery` and calls `simStatusChanged` whenever the
reply's `_rev` changes. telephonyd raises `_rev` each time a slot's phonebook
appears, goes away or changes.

## Methods

| Method | |
|---|---|
| `onCreate`, `onEnabled` | Account provider hooks. They do nothing. |
| `onDelete {accountId}` | Deletes the account's contacts and its transport record. The SIM itself is not touched. |
| `sync {accountId}`, `updateAllSimContacts` | Read the SIM again. `updateAllSimContacts` answers `{message, _rev}`. |
| `simStatusChanged` | The activity callback. Reads the SIM, then rearms the activity for the new `_rev`. |
| `nameAndNumberLengthQuery` | `{name, number}`: the longest name and the longest number the SIM accepts. |
| `addContact {contact}` | Writes the contact's name and first phone number to a free SIM record. |
| `saveContact {contact}` | Writes a SIM contact (found by `_id`, with the fields given) back to its record. |
| `deleteContact {contact}` | Deletes a SIM contact (found by `_id`) from the SIM and from db8. |
| `isSimInserted {accountId}`, `getSimInfo {accountId}` | `{simInserted}`, and `{simInserted, phoneNumber}`. |

`contactssimservice.operation` holds `sync`, the queries and the three
contact writes: what the Contacts app calls. `contactssimservice.management`
holds the account hooks, `simStatusChanged` and `updateAllSimContacts`: the
accounts service and the service's own activity call those.

Only one method that reads or writes the SIM runs at a time. oFono takes a
single phonebook write at a time and refuses a second one with InProgress.

## Errors

A failure answers `returnValue: false`, with `errorCode` and `errorText`. The
codes are the legacy service's:

| Code | Meaning |
|---|---|
| 1 | Not an `adn` entry. Service numbers (`sdn`) are read-only. |
| 2 | The SIM phonebook is not ready. |
| 3 | The record is not on the SIM. |
| 5 | The name and number lengths could not be read. |
| 6 | The name is too long. |
| 7 | The number is too long. |
| 8 | Both the name and the number are too long. |
| 10 | The write failed. |
| 12 | The contact belongs to a SIM other than the one in the phone (IMSI mismatch). |
| 13 | The SIM is full. |
| 14 | The delete failed. |
| 16 | The SIM gives no IMSI. |
| 17 | No contact was given, or it is not a SIM contact. *(new)* |
| 18 | The number has characters a SIM cannot store. *(new)* |

## Where this differs from the legacy service, and why

- **Failures answer `returnValue: false`.** The legacy service answered
  `returnValue: true, success: false`, so a caller that checked only
  `returnValue` treated a failed write as saved. Success still carries
  `success: true, errorCode: 0`.
- **Reading the SIM again updates contacts in place.** The legacy service
  deleted every SIM contact and added them all back. That gave each one a new
  `_id`, so linked persons were relinked and favourites lost on every SIM
  change. Now an entry whose name or number changed is merged into its
  existing contact. Only entries that disappeared are deleted, and only new
  ones are added.
- **No `com.palm.sim.rev:1`.** telephonyd's `simbookStatusQuery` gives a `_rev`
  itself, so the activity compares that directly.
- **An entry can have a name and no number.** It is kept as a name-only
  contact. `saveContact` deletes the entry only when both the name and the
  number end up empty, as the legacy service did when the number was empty.
- **The SIM is called by its slot.** Each call passes the `simId` that the
  status query answered for, so a read and the write after it reach the same
  SIM.
- **`addContact` also answers `contactId`**, the `_id` of the new db8 contact.
- **A locked SIM is not a removed SIM.** The account is marked "SIMREMOVED"
  only when `simStatusQuery` says `simnotfound` or `siminvalid`. A SIM waiting
  for its PIN keeps its account as it was.
- **A trigger that fails cancels the activity.** This happens, for example,
  when there is no telephony at all. The activity is created again on the
  next boot.

## Tests

    CONTACTS_FRAMEWORKS=<a copy of a device's /usr/palm/frameworks> tests/run.sh

This runs the service end to end on a stand-in bus, with an in-memory db8 and a
fake SIM that answers as webos-telephonyd does. It then runs jshint (when
installed) and `node --check`. Without Globalization the tests are skipped, and
the run says so.
